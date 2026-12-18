package main

// Tareas a los perfiles de Hermes (pestaña «Agentes»). Contrato en src/lib/tasks-protocol.ts: si
// cambias un estado, un límite o un mensaje aquí, cámbialo allí también.
//
// - `task.create` exige el permiso «Tareas» (allowTasks, solo modo gestionado) y ejecuta, SIN shell,
//   `hermes kanban create --json --assignee <perfil> --idempotency-key <taskId> --body-file - -- <título>`
//   con las instrucciones por stdin. El taskId es la clave de idempotencia: reenviarlo no duplica nada.
// - El seguimiento lee <HERMES_HOME>/kanban.db en solo lectura cada 5 s mientras haya tareas vivas y
//   envía `task.update` solo cuando cambian el estado, el resultado o el id de kanban.
// - `task.cancel` ejecuta `hermes kanban archive -- <id>`; vale aunque el permiso esté apagado (parar
//   nunca abre nada). Kanban tarda unos segundos en matar al worker: el sondeo dice `cancelled` cuando
//   el tablero lo marca como archivado.
//
// El manager vive en el connector, no en la sesión WebSocket: las tareas siguen entre reconexiones y
// solo se cambia la función de envío.

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	taskTitleMax  = 200
	taskBodyMax   = 8000
	taskResultMax = 16000
	taskErrorMax  = 500

	taskExecTimeout  = 30 * time.Second
	taskOutputCap    = 64 << 10
	taskPollInterval = 5 * time.Second
	taskMaxCreating  = 2

	taskPermissionOff    = "El permiso «Tareas» está apagado en este servidor"
	taskHermesIncompat   = "Versión de Hermes no compatible"
	taskBadHermesAnswer  = "Hermes respondió algo que no se entiende: no se sabe si la tarea se creó"
	taskHermesNotFound   = "Hermes no está instalado en este servidor (no se encontró el ejecutable hermes)"
	taskInvalidProfile   = "El perfil debe empezar por letra o número y usar solo letras, números, «.», «_» o «-» (máximo 64)"
	taskInvalidTitle     = "El título es obligatorio, de una línea y de 200 caracteres como mucho"
	taskInvalidBody      = "Las instrucciones son obligatorias, sin caracteres de control y de 8000 caracteres como mucho"
	taskStatusCancelled  = "cancelled"
	taskStatusDone       = "done"
	taskStatusFailed     = "failed"
	taskStatusQueued     = "queued"
	taskKanbanBoard      = "default"
	taskKanbanDBFileName = "kanban.db"
)

var (
	taskIDPattern      = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	taskProfilePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	kanbanIDPattern    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

	// kanbanToPanel replica KANBAN_TO_PANEL de tasks-protocol.ts.
	kanbanToPanel = map[string]string{
		"triage": "queued", "todo": "queued", "scheduled": "queued", "ready": "queued",
		"running": "running",
		"blocked": "attention", "review": "attention",
		"done":     taskStatusDone,
		"archived": taskStatusCancelled,
	}

	errKanbanIncompatible = errors.New("kanban.db sin las columnas esperadas")
)

// statusFromKanban traduce el estado del tablero al del panel; "" si es desconocido (se ignora).
func statusFromKanban(kanban string) string {
	return kanbanToPanel[kanban]
}

// taskUpdateMessage es `task.update` (TaskUpdate del contrato).
type taskUpdateMessage struct {
	Type     string `json:"type"`
	TaskID   string `json:"taskId"`
	Status   string `json:"status"`
	KanbanID string `json:"kanbanId,omitempty"`
	Result   string `json:"result,omitempty"`
	Error    string `json:"error,omitempty"`
	At       string `json:"at"`
}

// trackedTask es lo último que se observó (y se comunicó) de una tarea viva.
type trackedTask struct {
	kanbanID string
	status   string
	result   string
}

func (t *trackedTask) update(taskID string) taskUpdateMessage {
	return newTaskUpdate(taskID, t.status, t.kanbanID, t.result, "")
}

func newTaskUpdate(taskID, status, kanbanID, result, errText string) taskUpdateMessage {
	return taskUpdateMessage{Type: "task.update", TaskID: taskID, Status: status, KanbanID: kanbanID, Result: result, Error: errText,
		At: time.Now().UTC().Format(time.RFC3339)}
}

type taskManager struct {
	home string
	log  *slog.Logger
	// hermesBin es la ruta del ejecutable; vacía = se busca en el PATH del entorno de ejecución.
	hermesBin string
	pollEvery time.Duration

	ctx    context.Context
	cancel context.CancelFunc
	slots  chan struct{}
	jobs   sync.WaitGroup // creaciones y cancelaciones en curso
	loops  sync.WaitGroup // el sondeo
	pollMu sync.Mutex     // un sondeo cada vez: dos lecturas iguales no emiten dos veces

	mu          sync.Mutex
	closed      bool
	allowed     bool
	send        func(any) error
	tracked     map[string]*trackedTask
	creating    map[string]bool
	cancelAfter map[string]bool
	polling     bool
}

func newTaskManager(home string, allowed bool, logger *slog.Logger) *taskManager {
	if abs, err := filepath.Abs(home); err == nil {
		home = abs
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &taskManager{home: home, log: logger, pollEvery: taskPollInterval, ctx: ctx, cancel: cancel,
		slots: make(chan struct{}, taskMaxCreating), allowed: allowed,
		tracked: map[string]*trackedTask{}, creating: map[string]bool{}, cancelAfter: map[string]bool{}}
}

// close detiene el sondeo y espera a que terminen las órdenes en curso (las corta el contexto).
func (m *taskManager) close() {
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	m.cancel()
	m.jobs.Wait()
	m.loops.Wait()
}

// wait espera a las creaciones y cancelaciones en curso (pruebas).
func (m *taskManager) wait() { m.jobs.Wait() }

func (m *taskManager) attach(send func(any) error) {
	m.mu.Lock()
	m.send = send
	m.mu.Unlock()
}

func (m *taskManager) detach() { m.attach(nil) }

func (m *taskManager) setAllowed(allowed bool) {
	m.mu.Lock()
	m.allowed = allowed
	m.mu.Unlock()
}

func (m *taskManager) trackedCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.tracked)
}

// emit envía sin bloquear el estado: sin sesión, el cambio se pierde y el reenvío de `task.create`
// tras reconectar devuelve el estado actual.
func (m *taskManager) emit(u taskUpdateMessage) {
	m.mu.Lock()
	send := m.send
	m.mu.Unlock()
	if send == nil {
		return
	}
	if err := send(u); err != nil {
		m.log.Warn("no se pudo enviar el estado de una tarea", "taskId", u.TaskID, "error", err)
	}
}

// --- crear ---

// handleCreate atiende `task.create` desde el bucle de lectura: valida y lanza la orden en otra goroutine.
func (m *taskManager) handleCreate(msg inboundMessage) {
	id := msg.TaskID
	if !taskIDPattern.MatchString(id) {
		m.log.Warn("task.create sin taskId válido; se ignora")
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	// Un reenvío de una tarea que ya se sigue contesta con su estado actual: no se vuelve a crear.
	if t, ok := m.tracked[id]; ok {
		u := t.update(id)
		m.mu.Unlock()
		m.emit(u)
		return
	}
	if m.creating[id] {
		m.mu.Unlock()
		return // la creación en curso contestará
	}
	allowed := m.allowed
	m.mu.Unlock()
	if !allowed {
		m.emit(newTaskUpdate(id, taskStatusFailed, "", "", taskPermissionOff))
		return
	}
	profile, title, body, reason := m.checkCreate(msg)
	if reason != "" {
		m.emit(newTaskUpdate(id, taskStatusFailed, "", "", reason))
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.creating[id] = true
	m.jobs.Add(1)
	m.mu.Unlock()
	go func() {
		defer m.jobs.Done()
		m.runCreate(id, profile, title, body)
	}()
}

// checkCreate replica checkTaskRequest del contrato y comprueba que el perfil existe en este host.
func (m *taskManager) checkCreate(msg inboundMessage) (profile, title, body, reason string) {
	profile = msg.Profile
	if !taskProfilePattern.MatchString(profile) {
		return "", "", "", taskInvalidProfile
	}
	title = strings.TrimSpace(msg.Title)
	if n := utf8.RuneCountInString(title); n == 0 || n > taskTitleMax || !utf8.ValidString(title) || hasControl(title, false) {
		return "", "", "", taskInvalidTitle
	}
	body = msg.Body
	if strings.TrimSpace(body) == "" || utf8.RuneCountInString(body) > taskBodyMax || !utf8.ValidString(body) || hasControl(body, true) {
		return "", "", "", taskInvalidBody
	}
	if !m.profileExists(profile) {
		return "", "", "", fmt.Sprintf("El perfil «%s» no existe en este servidor", profile)
	}
	return profile, title, body, ""
}

// hasControl detecta caracteres de control; con multiline se admiten tabulador, salto de línea y retorno.
func hasControl(s string, multiline bool) bool {
	for _, r := range s {
		if multiline && (r == '\t' || r == '\n' || r == '\r') {
			continue
		}
		if unicode.Is(unicode.Cc, r) {
			return true
		}
	}
	return false
}

// profileExists: el HERMES_HOME raíz es el perfil «default»; cada profiles/<nombre>/ es otro (como
// HermesReader.profiles, sin depender de su estado).
func (m *taskManager) profileExists(profile string) bool {
	dir := m.home
	if profile != "default" {
		dir = filepath.Join(m.home, "profiles", profile)
	}
	info, err := os.Stat(dir)
	return err == nil && info.IsDir()
}

func (m *taskManager) runCreate(id, profile, title, body string) {
	select {
	case m.slots <- struct{}{}:
	case <-m.ctx.Done():
		m.mu.Lock()
		delete(m.creating, id)
		delete(m.cancelAfter, id)
		m.mu.Unlock()
		return
	}
	// Si el tablero ya tiene una tarea con esta clave (reenvío tras reiniciar o reconectar), se responde
	// desde ella: kanban solo deduplica contra las NO archivadas, y su resultado no se perdería.
	if existing, found := m.existingRow(id); found {
		<-m.slots
		m.mu.Lock()
		delete(m.creating, id)
		cancelLater := m.cancelAfter[id]
		delete(m.cancelAfter, id)
		m.mu.Unlock()
		m.adopt(id, existing, cancelLater)
		return
	}
	out, errLine, err := m.runHermes(body, "kanban", "create", "--json", "--assignee", profile, "--idempotency-key", id, "--body-file", "-", "--", title)
	<-m.slots
	m.mu.Lock()
	delete(m.creating, id)
	cancelLater := m.cancelAfter[id]
	delete(m.cancelAfter, id)
	m.mu.Unlock()
	if err != nil {
		m.log.Warn("no se pudo crear la tarea en kanban", "taskId", id, "perfil", profile, "error", errLine)
		m.emit(newTaskUpdate(id, taskStatusFailed, "", "", errLine))
		return
	}
	kanbanID, kanbanStatus, ok := parseCreateOutput(out)
	if !ok {
		m.log.Warn("respuesta de hermes kanban create ilegible", "taskId", id)
		m.emit(newTaskUpdate(id, taskStatusFailed, "", "", taskBadHermesAnswer))
		return
	}
	status := statusFromKanban(kanbanStatus)
	if status == "" {
		status = taskStatusQueued // creada, aunque el tablero use un estado que no conocemos
	}
	m.mu.Lock()
	t := &trackedTask{kanbanID: kanbanID, status: status}
	m.tracked[id] = t
	u := t.update(id)
	m.ensurePollerLocked()
	m.mu.Unlock()
	m.log.Info("tarea creada en kanban", "taskId", id, "kanbanId", kanbanID, "perfil", profile)
	m.emit(u)
	if cancelLater {
		m.runCancel(id, kanbanID)
	}
}

// existingRow busca en kanban.db una tarea con esta clave, archivadas incluidas. Sin tablero o con uno
// incompatible responde que no hay ninguna: se crea y el seguimiento informará del problema.
func (m *taskManager) existingRow(id string) (kanbanRow, bool) {
	rows, err := m.readKanban(m.ctx, []string{id})
	if err != nil || len(rows) == 0 || !kanbanIDPattern.MatchString(rows[0].id) || statusFromKanban(rows[0].status) == "" {
		return kanbanRow{}, false
	}
	return rows[0], true
}

// adopt responde con el estado de una tarea que ya estaba en el tablero y la sigue si aún no terminó.
func (m *taskManager) adopt(id string, row kanbanRow, cancelLater bool) {
	status := statusFromKanban(row.status)
	t := &trackedTask{kanbanID: row.id, status: status, result: cleanTaskText(row.result, taskResultMax)}
	m.mu.Lock()
	u := t.update(id)
	final := status == taskStatusDone || status == taskStatusCancelled
	if !final {
		m.tracked[id] = t
		m.ensurePollerLocked()
	}
	m.mu.Unlock()
	m.log.Info("tarea ya presente en kanban; se retoma", "taskId", id, "kanbanId", row.id, "estado", status)
	m.emit(u)
	if cancelLater && !final {
		m.runCancel(id, row.id)
	}
}

// parseCreateOutput lee `id` y `status` del JSON de `kanban create --json` (en la raíz o bajo `task`).
func parseCreateOutput(out []byte) (kanbanID, status string, ok bool) {
	start := bytes.IndexByte(out, '{')
	if start < 0 {
		return "", "", false
	}
	dec := json.NewDecoder(bytes.NewReader(out[start:]))
	dec.UseNumber()
	var doc map[string]any
	if err := dec.Decode(&doc); err != nil {
		return "", "", false
	}
	if nested, isMap := doc["task"].(map[string]any); isMap && doc["id"] == nil {
		doc = nested
	}
	switch v := doc["id"].(type) {
	case string:
		kanbanID = v
	case json.Number:
		kanbanID = v.String()
	}
	status, _ = doc["status"].(string)
	return kanbanID, status, kanbanIDPattern.MatchString(kanbanID)
}

// --- cancelar ---

// handleCancel atiende `task.cancel`. No depende del permiso «Tareas».
func (m *taskManager) handleCancel(msg inboundMessage) {
	id := msg.TaskID
	if !taskIDPattern.MatchString(id) {
		m.log.Warn("task.cancel sin taskId válido; se ignora")
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	if m.creating[id] {
		m.cancelAfter[id] = true // se archiva en cuanto kanban devuelva su id
		m.mu.Unlock()
		return
	}
	kanbanID := ""
	if t, ok := m.tracked[id]; ok {
		kanbanID = t.kanbanID
	}
	m.jobs.Add(1)
	m.mu.Unlock()
	go func() {
		defer m.jobs.Done()
		m.runCancel(id, kanbanID)
	}()
}

func (m *taskManager) runCancel(id, kanbanID string) {
	if kanbanID == "" {
		rows, err := m.readKanban(m.ctx, []string{id})
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			m.log.Warn("no se pudo cancelar la tarea: kanban.db ilegible", "taskId", id, "error", err)
			return
		}
		if len(rows) == 0 {
			// Nunca llegó a crearse: no hay nada que parar.
			m.mu.Lock()
			delete(m.tracked, id)
			m.mu.Unlock()
			m.emit(newTaskUpdate(id, taskStatusCancelled, "", "", ""))
			return
		}
		row := rows[0]
		if status := statusFromKanban(row.status); status == taskStatusDone || status == taskStatusCancelled {
			m.emit(newTaskUpdate(id, status, row.id, cleanTaskText(row.result, taskResultMax), ""))
			return
		}
		kanbanID = row.id
	}
	if !kanbanIDPattern.MatchString(kanbanID) {
		m.log.Warn("no se pudo cancelar la tarea: id de kanban no válido", "taskId", id)
		return
	}
	if _, errLine, err := m.runHermes("", "kanban", "archive", "--", kanbanID); err != nil {
		// El Worker sigue mostrando «Cancelando»: se puede volver a intentar.
		m.log.Warn("no se pudo cancelar la tarea", "taskId", id, "kanbanId", kanbanID, "error", errLine)
		return
	}
	m.log.Info("tarea archivada en kanban", "taskId", id, "kanbanId", kanbanID)
	m.mu.Lock()
	if _, ok := m.tracked[id]; !ok {
		m.tracked[id] = &trackedTask{kanbanID: kanbanID}
	}
	m.ensurePollerLocked()
	m.mu.Unlock()
}

// --- ejecutar hermes ---

// runHermes ejecuta hermes sin shell con el entorno del connector, HERMES_HOME raíz y el tablero por
// defecto. Devuelve stdout y, si falla, la última línea de stderr ya redactada y acotada.
func (m *taskManager) runHermes(stdin string, args ...string) (stdout []byte, errLine string, err error) {
	bin, err := m.binary()
	if err != nil {
		return nil, taskHermesNotFound, err
	}
	ctx, cancel := context.WithTimeout(m.ctx, taskExecTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = m.env()
	cmd.Stdin = strings.NewReader(stdin)
	cmd.WaitDelay = 2 * time.Second
	var out, errOut cappedBuffer
	out.max, errOut.max = taskOutputCap, taskOutputCap
	cmd.Stdout, cmd.Stderr = &out, &errOut
	if err := cmd.Run(); err != nil {
		line := lastStderrLine(errOut.buf.String())
		if line == "" {
			line = "hermes " + strings.Join(args[:min(2, len(args))], " ") + " falló: " + err.Error()
		}
		return nil, cleanTaskText(line, taskErrorMax), err
	}
	return out.buf.Bytes(), "", nil
}

// binary busca hermes en el PATH que tendrá la orden y, si no, en ~/.local/bin (instalación por usuario).
func (m *taskManager) binary() (string, error) {
	if m.hermesBin != "" {
		return m.hermesBin, nil
	}
	pathValue := ""
	for _, kv := range execEnv() {
		if v, ok := strings.CutPrefix(kv, "PATH="); ok {
			pathValue = v
		}
	}
	candidates := []string{}
	for _, dir := range filepath.SplitList(pathValue) {
		if filepath.IsAbs(dir) {
			candidates = append(candidates, filepath.Join(dir, "hermes"))
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, filepath.Join(home, ".local", "bin", "hermes"))
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0 {
			return c, nil
		}
	}
	return "", errors.New("hermes no encontrado")
}

func (m *taskManager) env() []string {
	base := execEnv()
	env := make([]string, 0, len(base)+2)
	for _, kv := range base {
		if strings.HasPrefix(kv, "HERMES_HOME=") || strings.HasPrefix(kv, "HERMES_KANBAN_BOARD=") {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "HERMES_HOME="+m.home, "HERMES_KANBAN_BOARD="+taskKanbanBoard)
}

// cappedBuffer guarda hasta max bytes y descarta el resto sin cortar la orden.
type cappedBuffer struct {
	buf bytes.Buffer
	max int
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	if room := b.max - b.buf.Len(); room > 0 {
		b.buf.Write(p[:min(len(p), room)])
	}
	return len(p), nil
}

func lastStderrLine(s string) string {
	lines := strings.Split(s, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if line := strings.TrimSpace(lines[i]); line != "" {
			return line
		}
	}
	return ""
}

// cleanTaskText redacta secretos ANTES de cortar (un secreto partido no se reconocería).
func cleanTaskText(s string, limit int) string {
	return truncateRunes(redactSecrets(strings.ToValidUTF8(s, "�")), limit)
}

// --- seguimiento ---

// ensurePollerLocked arranca el sondeo si hay tareas vivas y no está ya en marcha. Exige m.mu.
func (m *taskManager) ensurePollerLocked() {
	if m.polling || m.closed || len(m.tracked) == 0 {
		return
	}
	m.polling = true
	m.loops.Add(1)
	go m.pollLoop()
}

func (m *taskManager) pollLoop() {
	defer m.loops.Done()
	ticker := time.NewTicker(m.pollEvery)
	defer ticker.Stop()
	for {
		select {
		case <-m.ctx.Done():
			m.mu.Lock()
			m.polling = false
			m.mu.Unlock()
			return
		case <-ticker.C:
		}
		m.pollOnce(m.ctx)
		m.mu.Lock()
		if len(m.tracked) == 0 {
			m.polling = false
			m.mu.Unlock()
			return
		}
		m.mu.Unlock()
	}
}

// pollOnce lee el tablero y emite solo lo que cambió. Las tareas terminadas dejan de seguirse.
func (m *taskManager) pollOnce(ctx context.Context) {
	m.pollMu.Lock()
	defer m.pollMu.Unlock()
	m.mu.Lock()
	ids := make([]string, 0, len(m.tracked))
	for id := range m.tracked {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	if len(ids) == 0 {
		return
	}
	rows, err := m.readKanban(ctx, ids)
	var updates []taskUpdateMessage
	switch {
	case errors.Is(err, errKanbanIncompatible):
		m.log.Warn("kanban.db no tiene las columnas esperadas; se dejan de seguir las tareas")
		m.mu.Lock()
		for _, id := range ids {
			if t, ok := m.tracked[id]; ok {
				updates = append(updates, newTaskUpdate(id, taskStatusFailed, t.kanbanID, t.result, taskHermesIncompat))
				delete(m.tracked, id)
			}
		}
		m.mu.Unlock()
	case err != nil:
		if !errors.Is(err, fs.ErrNotExist) && ctx.Err() == nil {
			m.log.Warn("no se pudo leer kanban.db", "error", err)
		}
		return
	default:
		m.mu.Lock()
		for _, row := range rows {
			t, ok := m.tracked[row.key]
			status := statusFromKanban(row.status)
			if !ok || status == "" || !kanbanIDPattern.MatchString(row.id) {
				continue
			}
			result := cleanTaskText(row.result, taskResultMax)
			if status != t.status || result != t.result || row.id != t.kanbanID {
				t.status, t.result, t.kanbanID = status, result, row.id
				updates = append(updates, t.update(row.key))
			}
			if status == taskStatusDone || status == taskStatusCancelled {
				delete(m.tracked, row.key)
			}
		}
		m.mu.Unlock()
	}
	for _, u := range updates {
		m.emit(u)
	}
}

type kanbanRow struct {
	key    string // idempotency_key = taskId
	id     string
	status string
	result string
}

// readKanban abre kanban.db en solo lectura (mismas opciones que openReadOnly de hermes.go, que exige
// la tabla sessions de state.db) y lee las filas de esas tareas. fs.ErrNotExist si aún no existe.
func (m *taskManager) readKanban(ctx context.Context, keys []string) ([]kanbanRow, error) {
	path := filepath.Join(m.home, taskKanbanDBFileName)
	if _, err := os.Stat(path); err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "busy_timeout(1500)")
	q.Add("_pragma", "query_only(1)")
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: path, RawQuery: q.Encode()}).String())
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	cols, err := tableColumns(ctx, db, "tasks")
	if err != nil {
		return nil, err
	}
	for _, c := range []string{"id", "status", "result", "idempotency_key"} {
		if !cols[c] {
			return nil, errKanbanIncompatible
		}
	}
	args := make([]any, len(keys))
	marks := make([]string, len(keys))
	for i, k := range keys {
		args[i], marks[i] = k, "?"
	}
	rows, err := db.QueryContext(ctx, "SELECT idempotency_key, id, status, result FROM tasks WHERE idempotency_key IN ("+strings.Join(marks, ",")+") ORDER BY rowid", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []kanbanRow
	// Una fila por clave, siempre la más antigua: con un duplicado de una versión anterior el estado no
	// alterna entre las dos.
	seen := map[string]bool{}
	for rows.Next() {
		var key, id, status, result sql.NullString
		if err := rows.Scan(&key, &id, &status, &result); err != nil {
			return nil, err
		}
		if seen[key.String] {
			continue
		}
		seen[key.String] = true
		out = append(out, kanbanRow{key: key.String, id: id.String, status: status.String, result: result.String})
	}
	return out, rows.Err()
}
