package main

// Acciones de administración (Fase 5, T22-A). Contrato: src/lib/admin-protocol.ts.
//
// Solo existen si el connector se arrancó con --allow-actions. La lista de acciones es CERRADA y
// cada argumento se valida aquí aunque el Worker ya lo haya hecho: los mensajes del Worker se
// tratan como no confiables. Nunca se usa `sh -c`: siempre exec.Command con argumentos separados,
// entorno limpio y salida acotada. Lo que exige root pasa por el helper privilegiado
// (scripts/agents-city-helper.sh, instalado aparte) con `sudo -n`.
//
// Solo se ejecuta UNA acción a la vez; el resultado se envía como `action.result` y los datos
// medidos como `state` (siempre con measuredAt). Si algo no está disponible se dice, no se simula.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	defaultHelperPath  = "/usr/local/libexec/agents-city-helper"
	rebootRequiredFlag = "/var/run/reboot-required"
	// PATH fijo con el que corre todo lo que lanza el connector para las acciones.
	fixedPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

	summaryMax        = 300
	maxCapturedOutput = 4 << 20
	maxPendingListed  = 300 // el recuento (count) es siempre el real; solo se acota la lista enviada

	checkInterval   = 6 * time.Hour
	firstCheckDelay = 30 * time.Second
	schedulerTick   = time.Minute

	updatesCheckTimeout = 110 * time.Second // el Worker marca timeout a los 120 s
	updatesApplyTimeout = 29 * time.Minute  // ... y a los 30 min
	avScanTimeout       = 29 * time.Minute  // ... idem (el brief dice 30 min; se deja margen al Worker)
	// El Worker corta clamav.install a los 15 min (ACTION_TIMEOUT_MS).
	clamavInstallTimeout = 14 * time.Minute
	helperQuickTimeout   = 12 * time.Second // kill, reboot y shutdown: el Worker corta a los 15 s / 30 s
)

// allowedRoots son las únicas rutas que av.scan puede recorrer.
var allowedRoots = []string{"/home", "/tmp", "/var/tmp", "/srv"}

var processSignals = map[string]syscall.Signal{"TERM": syscall.SIGTERM, "KILL": syscall.SIGKILL, "HUP": syscall.SIGHUP}

var actionNames = []string{"updates.check", "updates.apply", "av.scan", "reboot", "proc.list", "proc.signal", "connector.update", "clamav.install", "cache.clean", "shutdown", "crowdsec.install", "crowdsec.refresh", "crowdsec.enroll"}

// SupportedActions devuelve la lista cerrada de acciones (copia de SERVER_ACTIONS).
func SupportedActions() []string { return append([]string(nil), actionNames...) }

// --- ejecución de órdenes ---

type cmdResult struct {
	Stdout []byte
	Stderr []byte
	Code   int // -1 si no llegó a ejecutarse o se canceló
	Err    error
}

type cmdRunner func(ctx context.Context, name string, args ...string) cmdResult

// limitedBuffer descarta lo que exceda el límite (sin error: el proceso no debe bloquearse).
type limitedBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := b.limit - b.buf.Len(); room > 0 {
		b.buf.Write(p[:min(room, len(p))])
	}
	return len(p), nil
}

// defaultRun ejecuta name con args (sin shell), entorno limpio y su propio grupo de procesos.
func defaultRun(ctx context.Context, name string, args ...string) cmdResult {
	return defaultRunInput(ctx, nil, name, args...)
}

// defaultRunInput es defaultRun con `input` en la entrada estándar (nil = sin entrada). Sirve para pasar
// un secreto al helper sin ponerlo en la línea de órdenes, que sudo registra y `ps` muestra.
func defaultRunInput(ctx context.Context, input []byte, name string, args ...string) cmdResult {
	cmd := exec.CommandContext(ctx, name, args...)
	if input != nil {
		cmd.Stdin = bytes.NewReader(input)
	}
	cmd.Env = []string{"PATH=" + fixedPath, "LC_ALL=C", "HOME=/"}
	stdout := &limitedBuffer{limit: maxCapturedOutput}
	stderr := &limitedBuffer{limit: 16 << 10}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 5 * time.Second
	err := cmd.Run()
	res := cmdResult{Stdout: stdout.buf.Bytes(), Stderr: stderr.buf.Bytes()}
	var exitErr *exec.ExitError
	switch {
	case ctx.Err() != nil:
		res.Code, res.Err = -1, ctx.Err()
	case errors.As(err, &exitErr):
		res.Code = exitErr.ExitCode()
	case err != nil:
		res.Code, res.Err = -1, err
	}
	return res
}

// defaultLookPath busca el binario en el PATH fijo y, si no está, en el PATH del proceso.
func defaultLookPath(name string) (string, error) {
	for _, dir := range filepath.SplitList(fixedPath) {
		candidate := filepath.Join(dir, name)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0 {
			return candidate, nil
		}
	}
	return exec.LookPath(name)
}

// --- mensajes ---

type stateMessage struct {
	Type string `json:"type"`
	Kind string `json:"kind"`
	Data any    `json:"data"`
}

type actionResultMessage struct {
	Type     string `json:"type"`
	ActionID string `json:"actionId"`
	Status   string `json:"status"`
	Summary  string `json:"summary"`
	// Solo en el canal de almacenamiento: StorageResponse de la operación.
	Data any `json:"data,omitempty"`
}

// helloActionsFields replica HelloActionsFields del contrato: lo que el connector anuncia.
type helloActionsFields struct {
	AllowActions   bool    `json:"allowActions"`
	PackageManager *string `json:"packageManager"`
	Clamav         bool    `json:"clamav"`
	Crowdsec       bool    `json:"crowdsec"`
	AllowPty       bool    `json:"allowPty"`
	permissionFields
}

// capabilitiesMessage es el mensaje `capabilities`: el connector reanuncia lo que puede hacer sin
// reconectar (p. ej. después de instalar ClamAV).
type capabilitiesMessage struct {
	Type string             `json:"type"`
	Data helloActionsFields `json:"data"`
}

type autoSettings struct {
	AutoUpdate bool
	Hour       int
}

// actionRequest es una petición ya validada.
type actionRequest struct {
	Action string
	Pid    int
	Signal string
	Paths  []string
	// Key: clave de inscripción de crowdsec.enroll (secreto: nunca se registra).
	Key string
	// Storage, si la acción es del canal de almacenamiento.
	Storage *storageRequest
}

// ActionManager ejecuta las acciones. Vive tanto como el connector (sobrevive a reconexiones);
// cada sesión del WebSocket le entrega su función de envío con attach.
type ActionManager struct {
	log *slog.Logger
	// allow (bajo mu): cambia en caliente en modo gestionado.
	allow bool
	// permissions completa lo que anuncia `capabilities`; nil en las pruebas que no lo necesitan.
	permissions *permissionStore

	helperPath     string
	rebootFlagPath string
	procRoot       string
	roots          []string
	// Raíces del almacenamiento (--allow-files) y si se puede escribir (--allow-files-write).
	fsRoots    []string
	fsWrite    bool
	mountPoint string

	// crowdsecDir: si existe, CrowdSec cuenta como instalado aunque cscli no esté en el PATH.
	crowdsecDir string

	// ganchos sustituibles en pruebas
	run          cmdRunner
	runInput     func(ctx context.Context, input []byte, name string, args ...string) cmdResult
	lookPath     func(string) (string, error)
	isOwnProcess func(pid int) (bool, error)
	users        func(uid string) string
	now          func() time.Time
	selfPID      int
	parentPID    int
	tickEvery    time.Duration
	nextCheck    time.Time

	rootCtx context.Context
	wg      sync.WaitGroup

	mu   sync.Mutex
	busy bool
	// writeMu serializa las escrituras del almacenamiento, que ya no ocupan el hueco de acciones.
	writeMu      sync.Mutex
	send         func(any) error
	settings     autoSettings
	lastAutoDate string
	procPrev     *procSamples
	lastScan     *ScanResult
}

func newActionManager(allow bool, logger *slog.Logger) *ActionManager {
	m := &ActionManager{
		log:            logger,
		allow:          allow,
		helperPath:     defaultHelperPath,
		rebootFlagPath: rebootRequiredFlag,
		procRoot:       "/proc",
		roots:          append([]string(nil), allowedRoots...),
		mountPoint:     "/",
		crowdsecDir:    defaultCrowdSecDir,
		run:            defaultRun,
		runInput:       defaultRunInput,
		lookPath:       defaultLookPath,
		users:          lookupUserName,
		now:            time.Now,
		selfPID:        os.Getpid(),
		parentPID:      os.Getppid(),
		tickEvery:      schedulerTick,
		rootCtx:        context.Background(),
		settings:       autoSettings{Hour: 4},
	}
	m.isOwnProcess = m.defaultIsOwnProcess
	m.nextCheck = m.now().Add(firstCheckDelay)
	return m
}

// setRoot fija el contexto del que cuelgan las acciones (el del proceso, no el de la sesión:
// una reconexión no debe matar una actualización a medias).
func (m *ActionManager) setRoot(ctx context.Context) {
	m.mu.Lock()
	m.rootCtx = ctx
	m.mu.Unlock()
}

func (m *ActionManager) root() context.Context {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.rootCtx
}

// setFileAccess fija las raíces del almacenamiento (--allow-files) y si se puede escribir dentro
// de ellas (--allow-files-write). Sin raíces, toda operación de almacenamiento se rechaza.
func (m *ActionManager) setFileAccess(roots []string, write bool) {
	// `/` solo se acepta si se declaró tal cual (`--allow-files-all`): llegar a `/` por un enlace
	// (`/srv/app -> /`) abriría el sistema entero sin que nadie lo dijera, así que esa raíz se
	// descarta. El resto se guarda ya resuelto, para comparar contra la ruta real y no contra el
	// nombre del enlace.
	kept := make([]string, 0, len(roots))
	for _, root := range roots {
		if root == "/" {
			kept = append(kept, "/")
			continue
		}
		resolved := root
		if r, err := filepath.EvalSymlinks(root); err == nil {
			resolved = r
		}
		if resolved == "/" {
			continue
		}
		kept = append(kept, resolved)
	}
	m.mu.Lock()
	m.fsRoots = kept
	m.fsWrite = write
	m.mu.Unlock()
}

func (m *ActionManager) attach(send func(any) error) {
	m.mu.Lock()
	m.send = send
	m.mu.Unlock()
}

func (m *ActionManager) detach() {
	m.mu.Lock()
	m.send = nil
	m.mu.Unlock()
}

// wait espera a que terminen las acciones en vuelo (pruebas y cierre ordenado).
func (m *ActionManager) wait() { m.wg.Wait() }

func (m *ActionManager) emit(v any) {
	m.mu.Lock()
	send := m.send
	m.mu.Unlock()
	if send == nil {
		return
	}
	if err := send(v); err != nil {
		m.log.Warn("no se pudo enviar un mensaje de acción", "error", err)
	}
}

func (m *ActionManager) emitState(kind string, data any) {
	m.emit(stateMessage{Type: "state", Kind: kind, Data: data})
}

func (m *ActionManager) emitResult(actionID, status, summary string) {
	m.emitResultData(actionID, status, summary, nil)
}

// emitResultData lleva además la carga útil del canal de almacenamiento (StorageResponse).
func (m *ActionManager) emitResultData(actionID, status, summary string, data any) {
	m.emitAction(actionID, status, summarize(summary), data)
}

// emitPathResult es igual que emitResultData pero sanea el resumen SIN la heurística base64: sus
// resúmenes son rutas del sistema (almacenamiento y escaneo), no títulos de sesión (ver summarizePaths).
func (m *ActionManager) emitPathResult(actionID, status, summary string, data any) {
	m.emitAction(actionID, status, summarizePaths(summary), data)
}

func (m *ActionManager) emitAction(actionID, status, summary string, data any) {
	m.emit(actionResultMessage{Type: "action.result", ActionID: actionID, Status: status, Summary: summary, Data: nilablePayload(data)})
}

// nilablePayload convierte un puntero nulo tipado en nil de verdad: dentro de un `any`, un
// `*StorageResponse` nil NO es nil, así que `omitempty` no lo omitía y viajaba como `"data":null`.
func nilablePayload(v any) any {
	if v == nil {
		return nil
	}
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Ptr, reflect.Interface, reflect.Map, reflect.Slice, reflect.Func, reflect.Chan:
		if rv.IsNil() {
			return nil
		}
	}
	return v
}

// emitCapabilities reanuncia las capacidades sin reconectar (mensaje `capabilities` del contrato).
func (m *ActionManager) emitCapabilities() {
	data := helloActionsFields{AllowActions: m.allowed(), PackageManager: m.packageManager(), Clamav: m.hasClamAV(), Crowdsec: m.hasCrowdSec()}
	if m.permissions != nil {
		data.AllowPty, data.permissionFields = m.permissions.announce()
	}
	m.emit(capabilitiesMessage{Type: "capabilities", Data: data})
}

// fileRoots y filesWritable leen el alcance del almacenamiento bajo mu: en modo gestionado cambia con
// operaciones en marcha. setFileAccess sustituye la lista entera, así que quien la recibe no la ve variar.
func (m *ActionManager) fileRoots() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.fsRoots
}

func (m *ActionManager) filesWritable() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.fsWrite
}

func (m *ActionManager) allowed() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.allow
}

func (m *ActionManager) setAllowed(allow bool) {
	m.mu.Lock()
	m.allow = allow
	m.mu.Unlock()
}

func (m *ActionManager) measuredAt() string {
	return m.now().UTC().Format("2006-01-02T15:04:05.000Z")
}

// --- capacidades (hello) ---

// packageManager detecta el gestor por el binario presente (apt, dnf, pacman); nil si ninguno.
func (m *ActionManager) packageManager() *string {
	for _, c := range []struct{ bin, name string }{{"apt-get", "apt"}, {"dnf", "dnf"}, {"pacman", "pacman"}} {
		if _, err := m.lookPath(c.bin); err == nil {
			name := c.name
			return &name
		}
	}
	return nil
}

func (m *ActionManager) hasClamAV() bool {
	_, err := m.lookPath("clamscan")
	return err == nil
}

// --- resumen legible ---

var (
	whitespaceRun = regexp.MustCompile(`\s+`)
	// Opciones de línea de comandos que suelen llevar secretos (--password=…, --token …).
	secretFlagPattern = regexp.MustCompile(`(?i)(--?(?:password|passwd|pass|token|secret|api[-_]?key|auth)[=\s])\S+`)
)

// summarize redacta, aplana y corta a 300 caracteres (la redacción va ANTES del corte).
func summarize(text string) string {
	flat := strings.TrimSpace(whitespaceRun.ReplaceAllString(redactSecrets(text), " "))
	return truncateRunes(flat, summaryMax)
}

// summarizePaths aplana y corta igual, pero solo aplica la redacción por prefijo conocido y rachas
// hex. La heurística base64 de summarize existe para títulos y tareas, y aplicada a una ruta la
// destruye: «/home/usuario/Proyecto2024/app.log» es una racha de 32+ caracteres con mayúsculas,
// minúsculas y dígitos, así que el mensaje de error llegaba al panel como «[redactado]» y sin la
// única información que explicaba el fallo.
func summarizePaths(text string) string {
	flat := strings.TrimSpace(whitespaceRun.ReplaceAllString(redactKnownSecrets(text), " "))
	return truncateRunes(flat, summaryMax)
}

// --- validación ---

type rawActionArgs struct {
	Pid    json.RawMessage `json:"pid"`
	Signal *string         `json:"signal"`
	Paths  *[]string       `json:"paths"`
	Key    *string         `json:"key"`
}

var pidLiteral = regexp.MustCompile(`^[0-9]{1,9}$`)

// validate comprueba acción y argumentos. Devuelve el motivo del rechazo si no son válidos.
func (m *ActionManager) validate(action string, raw json.RawMessage) (actionRequest, string) {
	known := false
	for _, n := range actionNames {
		if n == action {
			known = true
		}
	}
	if !known {
		return actionRequest{}, "Acción no permitida"
	}
	var args rawActionArgs
	if trimmed := bytes.TrimSpace(raw); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&args); err != nil {
			return actionRequest{}, "Argumentos no válidos"
		}
	}
	hasPid, hasSignal, hasPaths, hasKey := len(args.Pid) > 0 && string(args.Pid) != "null", args.Signal != nil, args.Paths != nil, args.Key != nil
	req := actionRequest{Action: action}
	switch action {
	case "crowdsec.enroll":
		// El motivo del rechazo nunca repite la clave.
		if hasPid || hasSignal || hasPaths || !hasKey {
			return req, "Argumentos no válidos: se requiere la clave de inscripción"
		}
		if !crowdsecEnrollKey.MatchString(*args.Key) {
			return req, "La clave de inscripción no tiene el formato de la CrowdSec Console"
		}
		req.Key = *args.Key
	case "proc.signal":
		if hasKey || hasPaths || !hasPid || !hasSignal {
			return req, "Argumentos no válidos: se requieren pid y signal"
		}
		if !pidLiteral.Match(args.Pid) {
			return req, "pid no válido"
		}
		pid := 0
		for _, d := range args.Pid {
			pid = pid*10 + int(d-'0')
		}
		if pid <= 1 {
			return req, "pid no permitido"
		}
		if pid == m.selfPID || pid == m.parentPID {
			return req, "No se puede señalar al propio connector"
		}
		if _, ok := processSignals[*args.Signal]; !ok {
			return req, "Señal no permitida (TERM, KILL o HUP)"
		}
		req.Pid, req.Signal = pid, *args.Signal
	case "av.scan":
		if hasPid || hasSignal || hasKey {
			return req, "Argumentos no válidos"
		}
		if hasPaths {
			paths, reason := m.cleanPaths(*args.Paths)
			if reason != "" {
				return req, reason
			}
			req.Paths = paths
		}
	default:
		if hasPid || hasSignal || hasPaths || hasKey {
			return req, "Esta acción no admite argumentos"
		}
	}
	return req, ""
}

// cleanPaths normaliza y exige que cada ruta quede dentro de las raíces de av.scan.
func (m *ActionManager) cleanPaths(in []string) ([]string, string) {
	if len(in) > 8 {
		return nil, "Demasiadas rutas"
	}
	seen := map[string]bool{}
	var out []string
	for _, p := range in {
		clean, reason := cleanPath(m.roots, p)
		if reason != "" {
			return nil, reason
		}
		if !seen[clean] {
			seen[clean] = true
			out = append(out, clean)
		}
	}
	return out, ""
}

// cleanPath valida UNA ruta contra las raíces dadas: absoluta, sin «..» y con el enlace resuelto
// dentro de la raíz. Es la ÚNICA comprobación de rutas del connector (av.scan y almacenamiento).
func cleanPath(roots []string, p string) (string, string) {
	if len(p) == 0 || len(p) > 4096 || strings.ContainsRune(p, 0) || !filepath.IsAbs(p) {
		return "", "Ruta no válida"
	}
	for _, el := range strings.Split(p, "/") {
		if el == ".." {
			return "", "Ruta no válida"
		}
	}
	clean := filepath.Clean(p)
	if !insideRoots(roots, clean) {
		return "", "Ruta fuera de las permitidas"
	}
	// Un enlace simbólico no puede sacar la ruta de las raíces permitidas.
	resolved, err := filepath.EvalSymlinks(clean)
	if err != nil {
		// La ruta puede no existir todavía (subir un fichero, crear uno nuevo): entonces manda el
		// directorio REAL, porque un enlace dentro de la raíz apuntando fuera escribiría fuera.
		// Si el directorio tampoco existe no hay nada que resolver: la escritura fallará más adelante
		// con su propio mensaje.
		parent, perr := filepath.EvalSymlinks(filepath.Dir(clean))
		if perr == nil && !insideRootsResolved(roots, filepath.Join(parent, filepath.Base(clean))) {
			return "", "Ruta fuera de las permitidas"
		}
		return clean, ""
	}
	if resolved != clean && !insideRootsResolved(roots, resolved) {
		return "", "Ruta fuera de las permitidas"
	}
	return clean, ""
}

// underRoot dice si path cuelga de root. Con la raíz `/` (sistema completo) cualquier ruta absoluta
// cuelga de ella; con cualquier otra raíz el prefijo lleva su separador, así que `/srv/app` NO casa
// `/srv/app-otro`.
func underRoot(root, path string) bool {
	if path == root {
		return true
	}
	if root == "/" {
		return strings.HasPrefix(path, "/")
	}
	return strings.HasPrefix(path, root+"/")
}

func insideRoots(roots []string, path string) bool {
	for _, root := range roots {
		if underRoot(root, path) {
			return true
		}
	}
	return false
}

func insideRootsResolved(roots []string, path string) bool {
	for _, root := range roots {
		resolved := root
		if r, err := filepath.EvalSymlinks(root); err == nil {
			resolved = r
		}
		if underRoot(resolved, path) {
			return true
		}
	}
	return false
}

// --- recepción y ocupación ---

func (m *ActionManager) acquire() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.busy {
		return false
	}
	m.busy = true
	return true
}

func (m *ActionManager) release() {
	m.mu.Lock()
	m.busy = false
	m.mu.Unlock()
}

// handle procesa un mensaje `action` del Worker (no confiable). Nunca bloquea al llamador.
func (m *ActionManager) handle(msg inboundMessage) {
	if !validSessionID(msg.ActionID) {
		m.log.Warn("acción sin actionId válido; se ignora")
		return
	}
	if !m.allowed() {
		m.emitResult(msg.ActionID, "rejected", "Acciones deshabilitadas en este servidor")
		return
	}
	var req actionRequest
	var reason string
	if strings.HasPrefix(msg.Action, "storage.") {
		req, reason = m.validateStorage(msg.Action, msg.Args)
	} else {
		req, reason = m.validate(msg.Action, msg.Args)
	}
	if reason != "" {
		m.log.Warn("acción rechazada", "action", truncateRunes(msg.Action, 40), "motivo", reason)
		if strings.HasPrefix(msg.Action, "storage.") {
			m.emitPathResult(msg.ActionID, "rejected", reason, nil)
		} else {
			m.emitResult(msg.ActionID, "rejected", reason)
		}
		return
	}
	if strings.HasPrefix(req.Action, "storage.") {
		m.log.Info("almacenamiento", "id", msg.ActionID, "op", req.Action)
		m.startStorage(msg.ActionID, req)
		return
	}
	if !m.acquire() {
		m.emitResult(msg.ActionID, "rejected", "Hay otra acción en curso")
		return
	}
	m.log.Info("acción", "id", msg.ActionID, "action", req.Action)
	m.start(msg.ActionID, req, false)
}

// startStorage ejecuta una operación de almacenamiento SIN ocupar el hueco de acciones: navegar por las
// carpetas o abrir un fichero no puede esperar a que termine un escaneo de 29 minutos. Antes compartían
// hueco y el panel devolvía «Hay otra acción en curso» o, si el escaneo era largo, un 504 del Durable
// Object al no recibir respuesta a tiempo. Las escrituras se serializan entre sí para no pisarse.
func (m *ActionManager) startStorage(actionID string, req actionRequest) {
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		if req.Storage != nil && req.Storage.Op == "write" {
			m.writeMu.Lock()
			defer m.writeMu.Unlock()
		}
		status, summary, data, _ := m.execute(req)
		if status != "ok" {
			// Un fallo del almacenamiento se registra con su motivo: sin esto, un fallo del connector se
			// ve en el panel como un 504 del Durable Object y en el servidor no queda ni rastro.
			m.log.Warn("almacenamiento fallido", "id", truncateRunes(actionID, 40), "op", truncateRunes(req.Action, 40), "estado", status, "motivo", truncateRunes(summary, 120))
		}
		m.emitPathResult(actionID, status, summary, data)
	}()
}

// start lanza la acción ya validada. El llamador ha tomado la ocupación (acquire).
// silent: no envía action.result (chequeo periódico sin petición asociada).
func (m *ActionManager) start(actionID string, req actionRequest, silent bool) {
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		status, summary, data, after := m.execute(req)
		if after == nil {
			m.release() // antes del resultado: quien lo reciba ya puede pedir otra acción
		}
		if !silent {
			// El escaneo resume rutas del sistema: misma excepción que el almacenamiento.
			if req.Action == "av.scan" {
				m.emitPathResult(actionID, status, summary, data)
			} else {
				m.emitResultData(actionID, status, summary, data)
			}
		}
		if after != nil {
			// Un fallo posterior (p. ej. el reinicio) se reporta con el mismo actionId.
			if st, sm := after(); st != "" && !silent {
				m.emitResult(actionID, st, sm)
			}
			m.release()
		}
	}()
}

// execute corre la acción. `data` es la carga útil del canal de almacenamiento (nil en el resto).
// `after`, si existe, se ejecuta tras enviar el resultado (reboot y shutdown).
func (m *ActionManager) execute(req actionRequest) (status, summary string, data any, after func() (string, string)) {
	switch req.Action {
	case "proc.list":
		status, summary = m.actProcList()
	case "proc.signal":
		status, summary = m.actProcSignal(req.Pid, req.Signal)
	case "updates.check":
		status, summary = m.actUpdatesCheck()
	case "updates.apply":
		status, summary = m.actUpdatesApply()
	case "av.scan":
		status, summary = m.actAVScan(req.Paths)
	case "clamav.install":
		status, summary = m.actClamavInstall()
	case "cache.clean":
		status, summary = m.actCacheClean()
	case "crowdsec.install":
		status, summary = m.actCrowdSecInstall()
	case "crowdsec.refresh":
		status, summary = m.actCrowdSecRefresh()
	case "crowdsec.enroll":
		status, summary = m.actCrowdSecEnroll(req.Key)
	case "connector.update":
		status, summary = m.actConnectorUpdate()
	case "reboot":
		status, summary, after = m.actReboot()
		return status, summary, nil, after
	case "shutdown":
		status, summary, after = m.actShutdown()
		return status, summary, nil, after
	case "storage.audit", "storage.list", "storage.read", "storage.text", "storage.write", "storage.remove":
		if req.Storage == nil {
			return "rejected", "Acción no permitida", nil, nil
		}
		var response *StorageResponse
		status, summary, response = m.executeStorage(*req.Storage)
		return status, summary, response, nil
	default:
		status, summary = "rejected", "Acción no permitida"
	}
	return status, summary, nil, nil
}

// --- helper privilegiado ---

// runHelper ejecuta `sudo -n <helper> args...`. El helper valida otra vez todo por su cuenta.
func (m *ActionManager) runHelper(ctx context.Context, args ...string) (cmdResult, string) {
	if _, err := os.Stat(m.helperPath); err != nil {
		return cmdResult{}, fmt.Sprintf("El helper privilegiado no está instalado en %s", m.helperPath)
	}
	sudo, err := m.lookPath("sudo")
	if err != nil {
		return cmdResult{}, "sudo no está disponible para el helper privilegiado"
	}
	return m.run(ctx, sudo, append([]string{"-n", m.helperPath}, args...)...), ""
}

// runHelperInput es runHelper con `input` en la entrada estándar del helper (sudo -n la deja pasar).
func (m *ActionManager) runHelperInput(ctx context.Context, input []byte, args ...string) (cmdResult, string) {
	if _, err := os.Stat(m.helperPath); err != nil {
		return cmdResult{}, fmt.Sprintf("El helper privilegiado no está instalado en %s", m.helperPath)
	}
	sudo, err := m.lookPath("sudo")
	if err != nil {
		return cmdResult{}, "sudo no está disponible para el helper privilegiado"
	}
	return m.runInput(ctx, input, sudo, append([]string{"-n", m.helperPath}, args...)...), ""
}

// helperFailure resume un fallo del helper sin volcar la salida completa.
func helperFailure(what string, res cmdResult) string {
	if res.Err != nil {
		if errors.Is(res.Err, context.DeadlineExceeded) {
			return what + ": se agotó el tiempo"
		}
		return fmt.Sprintf("%s: %v", what, res.Err)
	}
	return fmt.Sprintf("%s (código %d)%s", what, res.Code, lastLine(res.Stderr, res.Stdout))
}

func lastLine(outputs ...[]byte) string {
	for _, out := range outputs {
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		if line := strings.TrimSpace(lines[len(lines)-1]); line != "" {
			return ": " + line
		}
	}
	return ""
}

// --- clamav.install ---

// actClamavInstall instala ClamAV con el subcomando CERRADO `install-clamav` del helper root. Tras
// el éxito reanuncia las capacidades para que av.scan se habilite sin reinstalar el connector.
func (m *ActionManager) actClamavInstall() (string, string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), clamavInstallTimeout)
	defer cancel()
	res, problem := m.runHelper(ctx, "install-clamav")
	if problem != "" {
		return "failed", problem
	}
	if res.Err != nil || res.Code != 0 {
		return "failed", helperFailure("La instalación de ClamAV falló", res)
	}
	m.emitCapabilities()
	if !m.hasClamAV() {
		// Honestidad: el helper terminó bien, pero sin clamscan el escaneo sigue sin poder ofrecerse.
		return "failed", "El helper terminó pero clamscan no está disponible"
	}
	return "ok", "ClamAV instalado"
}

// --- reboot ---

func (m *ActionManager) actReboot() (string, string, func() (string, string)) {
	if _, err := os.Stat(m.helperPath); err != nil {
		return "failed", fmt.Sprintf("El helper privilegiado no está instalado en %s", m.helperPath), nil
	}
	if _, err := m.lookPath("sudo"); err != nil {
		return "failed", "sudo no está disponible para el helper privilegiado", nil
	}
	return "ok", "Reiniciando", func() (string, string) {
		ctx, cancel := context.WithTimeout(m.root(), helperQuickTimeout)
		defer cancel()
		res, problem := m.runHelper(ctx, "reboot")
		if problem != "" || res.Code != 0 {
			if problem == "" {
				problem = helperFailure("El reinicio falló", res)
			}
			m.log.Error("el reinicio falló tras responder ok", "motivo", problem)
			return "failed", problem
		}
		return "", ""
	}
}

// --- shutdown ---

// actShutdown apaga el servidor con el subcomando CERRADO `shutdown` del helper root. Como reboot,
// responde ok ANTES de ejecutar (después ya no habría conexión para contestar); si el helper falla,
// manda un `failed` con el mismo id. El servidor NO vuelve a encenderse solo.
func (m *ActionManager) actShutdown() (string, string, func() (string, string)) {
	if _, err := os.Stat(m.helperPath); err != nil {
		return "failed", fmt.Sprintf("El helper privilegiado no está instalado en %s", m.helperPath), nil
	}
	if _, err := m.lookPath("sudo"); err != nil {
		return "failed", "sudo no está disponible para el helper privilegiado", nil
	}
	return "ok", "Apagando", func() (string, string) {
		ctx, cancel := context.WithTimeout(m.root(), helperQuickTimeout)
		defer cancel()
		res, problem := m.runHelper(ctx, "shutdown")
		if problem != "" || res.Code != 0 {
			if problem == "" {
				problem = helperFailure("El apagado falló", res)
			}
			m.log.Error("el apagado falló tras responder ok", "motivo", problem)
			return "failed", problem
		}
		return "", ""
	}
}

// --- proc.signal ---

func (m *ActionManager) defaultIsOwnProcess(pid int) (bool, error) {
	info, err := os.Stat(filepath.Join(m.procRoot, fmt.Sprint(pid)))
	if err != nil {
		return false, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false, errors.New("sin información de propietario")
	}
	return int(st.Uid) == os.Geteuid(), nil
}

func (m *ActionManager) actProcSignal(pid int, signal string) (string, string) {
	own, err := m.isOwnProcess(pid)
	if err != nil {
		return "failed", "El proceso no existe"
	}
	sent := fmt.Sprintf("Señal %s enviada al proceso %d", signal, pid)
	if own {
		switch err := syscall.Kill(pid, processSignals[signal]); {
		case err == nil:
			return "ok", sent
		case errors.Is(err, syscall.ESRCH):
			return "failed", "El proceso no existe"
		case !errors.Is(err, syscall.EPERM):
			return "failed", fmt.Sprintf("No se pudo enviar la señal: %v", err)
		}
	}
	ctx, cancel := context.WithTimeout(m.root(), helperQuickTimeout)
	defer cancel()
	res, problem := m.runHelper(ctx, "kill", fmt.Sprint(pid), signal)
	switch {
	case problem != "":
		return "failed", problem
	case res.Code != 0 || res.Err != nil:
		return "failed", helperFailure("No se pudo enviar la señal", res)
	}
	return "ok", sent
}

// --- ajustes y planificador ---

func (m *ActionManager) settingsSnapshot() autoSettings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.settings
}

// applySettings guarda los ajustes del Worker en memoria; una hora fuera de 0-23 se ignora.
func (m *ActionManager) applySettings(autoUpdate bool, hour int) {
	if hour < 0 || hour > 23 {
		m.log.Warn("ajustes con hora inválida; se ignoran", "hora", hour)
		return
	}
	m.mu.Lock()
	m.settings = autoSettings{AutoUpdate: autoUpdate, Hour: hour}
	m.mu.Unlock()
}

// tick lo llama el planificador cada minuto: actualización automática a la hora indicada (como
// mucho una vez al día) y updates.check cada 6 h. Todo exige --allow-actions.
func (m *ActionManager) tick(now time.Time) {
	if !m.allowed() {
		return
	}
	m.mu.Lock()
	settings, lastAuto, nextCheck := m.settings, m.lastAutoDate, m.nextCheck
	m.mu.Unlock()

	date := now.Format("2006-01-02")
	if settings.AutoUpdate && now.Hour() == settings.Hour && lastAuto != date {
		if !m.acquire() {
			return // hay otra acción: se reintenta en el siguiente tick
		}
		m.mu.Lock()
		m.lastAutoDate = date
		m.mu.Unlock()
		m.log.Info("actualización automática", "fecha", date)
		m.start("auto-"+date, actionRequest{Action: "updates.apply"}, false)
		return
	}
	if !now.Before(nextCheck) {
		if !m.acquire() {
			return
		}
		m.mu.Lock()
		m.nextCheck = now.Add(checkInterval)
		m.mu.Unlock()
		m.start("", actionRequest{Action: "updates.check"}, true)
	}
}

// schedulerLoop corre mientras dure la sesión.
func (m *ActionManager) schedulerLoop(ctx context.Context) {
	// El bucle corre siempre: el permiso puede activarse en caliente y tick lo comprueba cada vez.
	ticker := time.NewTicker(m.tickEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.tick(m.now())
		}
	}
}
