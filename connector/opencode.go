package main

// Lector de OpenCode (S2: "agrega que pueda ver si tiene Opencode"). Todo es SOLO LECTURA:
//   - PATH del connector (defaultLookPath) → si existe el binario `opencode`.
//   - $XDG_DATA_HOME/opencode/opencode.db (por defecto ~/.local/share/opencode/opencode.db),
//     abierta con openReadOnlySQLite (mode=ro + query_only + busy_timeout). Se consulta SOLO la
//     tabla session_v2 y SOLO las columnas id, title, model, agent, time_busy, time_idle y
//     time_updated (milisegundos, como Date.now()). Antes se comprueba que existan con
//     pragma_table_info; si falta alguna, no se leen sesiones y solo se informa de la app.
//   - /proc/<pid>/comm, /proc/<pid>/cmdline y /proc/<pid>/stat (arranque) → si hay un proceso
//     `opencode` vivo; /proc/stat → btime para pasar el arranque a hora real.
//
// Nunca se leen las tablas de credenciales (credential, account…), las de mensajes
// (session_message, session_part…) ni otras columnas de session_v2 (directorio, ruta, resumen,
// permisos, metadatos…). Nunca se abren auth.json ni ningún otro archivo de OpenCode.
//
// Estado de una sesión: time_busy sin un time_idle posterior es "working" SOLO si hay un proceso
// opencode vivo arrancado antes de time_busy (un cierre brusco deja time_busy para siempre,
// resultado 6 de A0); si no, "idle". Se informa de las sesiones en curso y de las activas en
// los últimos 30 min, como mucho 8, de la más reciente a la más antigua.

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	openCodeMaxSessions   = 8
	openCodeRecentWindow  = 30 * time.Minute
	openCodeQueryLimit    = 64
	openCodeUntitledLabel = "Sesión sin título"
)

// openCodeColumns: las únicas columnas de session_v2 que se consultan.
var openCodeColumns = []string{"id", "title", "model", "agent", "time_busy", "time_idle", "time_updated"}

// openCodeSessionID: ids como "ses_…"; cualquier otra forma no sale de la máquina.
var openCodeSessionID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// OpenCodeReader conserva la conexión de solo lectura entre sondeos.
type OpenCodeReader struct {
	mu       sync.Mutex
	dbPath   string
	procRoot string
	lookPath func(string) (string, error)
	now      func() time.Time
	db       *sql.DB
	usable   bool // session_v2 tiene todas las columnas necesarias
}

func newOpenCodeReader(dbPath, procRoot string, lookPath func(string) (string, error), now func() time.Time) *OpenCodeReader {
	return &OpenCodeReader{dbPath: dbPath, procRoot: procRoot, lookPath: lookPath, now: now}
}

// openCodeDBPath: $XDG_DATA_HOME/opencode/opencode.db o ~/.local/share/opencode/opencode.db.
func openCodeDBPath() string {
	base := strings.TrimSpace(os.Getenv("XDG_DATA_HOME"))
	if base == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			home = "."
		}
		base = filepath.Join(home, ".local", "share")
	}
	return filepath.Join(base, "opencode", "opencode.db")
}

func (r *OpenCodeReader) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closeDB()
}

func (r *OpenCodeReader) closeDB() {
	if r.db != nil {
		_ = r.db.Close()
		r.db = nil
	}
}

type openCodeSession struct {
	id, title, model, agent string
	updated                 time.Time
	busy                    bool // time_busy sin time_idle posterior
	busyAt                  time.Time
	working                 bool
}

// Agents devuelve la ficha de la app (si está instalada) y la de sus sesiones recientes.
func (r *OpenCodeReader) Agents(ctx context.Context) []HermesAgent {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, binErr := r.lookPath("opencode")
	_, dbErr := os.Stat(r.dbPath)
	if binErr != nil && dbErr != nil {
		r.closeDB()
		return nil
	}
	now := r.now()
	sessions := r.sessions(ctx)
	starts := processStarts(r.procRoot, isOpenCodeProcess)
	selected := make([]openCodeSession, 0, len(sessions))
	for _, s := range sessions {
		if s.busy {
			for _, start := range starts {
				// Sin hora de arranque no se puede probar que sea anterior: no cuenta.
				if !start.IsZero() && !start.After(s.busyAt) {
					s.working = true
					break
				}
			}
		}
		if s.working || now.Sub(s.updated) <= openCodeRecentWindow {
			selected = append(selected, s)
		}
	}
	// Las que trabajan tienen prioridad para entrar en el límite; luego, por recencia.
	sort.SliceStable(selected, func(i, j int) bool {
		if selected[i].working != selected[j].working {
			return selected[i].working
		}
		return selected[i].updated.After(selected[j].updated)
	})
	if len(selected) > openCodeMaxSessions {
		selected = selected[:openCodeMaxSessions]
	}
	sort.SliceStable(selected, func(i, j int) bool { return selected[i].updated.After(selected[j].updated) })

	app := HermesAgent{Key: "opencode:app", Kind: "app", Runtime: "opencode", Name: "OpenCode", State: "idle", LastSeenAt: isoTime(time.Time{})}
	if len(sessions) > 0 {
		app.LastSeenAt = isoTime(sessions[0].updated)
	}
	out := []HermesAgent{app}
	for _, s := range selected {
		if s.working {
			out[0].State = "working"
		}
		out = append(out, s.report())
	}
	return out
}

func (s openCodeSession) report() HermesAgent {
	task := taskText(s.title)
	name := openCodeUntitledLabel
	if task != nil {
		name = truncateRunes(*task, maxNameRunes)
	}
	state := "idle"
	if s.working {
		state = "working"
	}
	profile := ""
	if profileNamePattern.MatchString(s.agent) {
		profile = s.agent
	}
	return HermesAgent{
		Key:        "opencode:session:" + s.id,
		Kind:       "session",
		Runtime:    "opencode",
		Name:       name,
		Profile:    profile,
		State:      state,
		Model:      openCodeModel(s.model),
		Task:       task,
		LastSeenAt: isoTime(s.updated),
	}
}

// openCodeModel acepta el nombre tal cual o un objeto JSON {providerID, modelID}; solo sale si
// tiene forma de nombre de modelo, redactado y recortado.
func openCodeModel(raw string) string {
	value := strings.TrimSpace(raw)
	if strings.HasPrefix(value, "{") {
		var m struct {
			ProviderID string `json:"providerID"`
			ModelID    string `json:"modelID"`
			ID         string `json:"id"`
		}
		if json.Unmarshal([]byte(value), &m) != nil {
			return ""
		}
		value = m.ModelID
		if value == "" {
			value = m.ID
		}
		if m.ProviderID != "" && value != "" {
			value = m.ProviderID + "/" + value
		}
	}
	value = truncateRunes(redactKnownSecrets(value), maxNameRunes)
	if strings.Contains(value, "://") || !modelNamePattern.MatchString(value) {
		return ""
	}
	return value
}

// sessions lee session_v2; ante cualquier error o columnas que faltan devuelve nil (solo app).
func (r *OpenCodeReader) sessions(ctx context.Context) []openCodeSession {
	if r.db == nil {
		db, err := openReadOnlySQLite(r.dbPath)
		if err != nil {
			return nil
		}
		cols, err := tableColumns(ctx, db, "session_v2")
		if err != nil {
			_ = db.Close()
			return nil
		}
		r.db, r.usable = db, true
		for _, c := range openCodeColumns {
			if !cols[c] {
				r.usable = false
			}
		}
	}
	if !r.usable {
		return nil
	}
	queryCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	sessions, err := queryOpenCodeSessions(queryCtx, r.db)
	if err != nil {
		r.closeDB() // se reabre (y se revisa el esquema) en el siguiente sondeo
		return nil
	}
	return sessions
}

func queryOpenCodeSessions(ctx context.Context, db *sql.DB) ([]openCodeSession, error) {
	rows, err := db.QueryContext(ctx, "SELECT id, title, model, agent, time_busy, time_idle, time_updated FROM session_v2 ORDER BY time_updated DESC LIMIT ?", openCodeQueryLimit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []openCodeSession
	for rows.Next() {
		var id string
		var title, model, agent sql.NullString
		var busy, idle, updated sql.NullInt64
		if err := rows.Scan(&id, &title, &model, &agent, &busy, &idle, &updated); err != nil {
			return nil, err
		}
		if !openCodeSessionID.MatchString(id) {
			continue
		}
		s := openCodeSession{id: id, title: title.String, model: model.String, agent: agent.String, updated: unixMillis(updated.Int64)}
		if busy.Valid && busy.Int64 > 0 && (!idle.Valid || idle.Int64 < busy.Int64) {
			s.busy, s.busyAt = true, unixMillis(busy.Int64)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func unixMillis(v int64) time.Time {
	if v <= 0 {
		return time.Time{}
	}
	return time.UnixMilli(v)
}

// isOpenCodeProcess: comm "opencode" o lanzado como `node|bun …/opencode`.
func isOpenCodeProcess(comm string, argv []string) bool {
	if comm == "opencode" || comm == ".opencode" {
		return true
	}
	for i, arg := range argv {
		if i > 1 {
			break
		}
		if base := filepath.Base(arg); base == "opencode" || base == ".opencode" {
			return true
		}
	}
	return false
}

// processStarts recorre procRoot y devuelve la hora de arranque de cada proceso que cumple
// `match` (lo comparte antigravity.go). Solo lee comm, cmdline y stat de cada pid y btime de
// /proc/stat. Si no se sabe la hora de arranque, se devuelve la hora cero (desconocida).
func processStarts(procRoot string, match func(comm string, argv []string) bool) []time.Time {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil
	}
	boot, bootOK := bootTime(procRoot)
	var out []time.Time
	for _, e := range entries {
		if !e.IsDir() || !isPID(e.Name()) {
			continue
		}
		dir := filepath.Join(procRoot, e.Name())
		comm, err := readLimited(filepath.Join(dir, "comm"), 64)
		if err != nil {
			continue
		}
		var argv []string
		if raw, err := readLimited(filepath.Join(dir, "cmdline"), 4096); err == nil {
			argv = strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00")
		}
		if !match(strings.TrimSpace(string(comm)), argv) {
			continue
		}
		var start time.Time
		if ticks, ok := procStartTicks(dir); ok && bootOK {
			start = time.UnixMilli(boot*1000 + ticks*1000/clockTicksPerS)
		}
		out = append(out, start)
	}
	return out
}

func isPID(name string) bool {
	if name == "" {
		return false
	}
	for _, c := range name {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// bootTime: segundos Unix del arranque del sistema (línea "btime" de /proc/stat).
func bootTime(procRoot string) (int64, bool) {
	data, err := readLimited(filepath.Join(procRoot, "stat"), 1<<20)
	if err != nil {
		return 0, false
	}
	for _, line := range strings.Split(string(data), "\n") {
		if rest, ok := strings.CutPrefix(line, "btime "); ok {
			v, err := strconv.ParseInt(strings.TrimSpace(rest), 10, 64)
			return v, err == nil
		}
	}
	return 0, false
}

// procStartTicks: campo 22 de /proc/<pid>/stat (arranque en ticks desde el boot).
func procStartTicks(dir string) (int64, bool) {
	data, err := readLimited(filepath.Join(dir, "stat"), 4096)
	if err != nil {
		return 0, false
	}
	stat := string(data)
	closing := strings.LastIndexByte(stat, ')')
	if closing < 0 {
		return 0, false
	}
	fields := strings.Fields(stat[closing+1:])
	if len(fields) < 20 {
		return 0, false
	}
	v, err := strconv.ParseInt(fields[19], 10, 64)
	return v, err == nil
}
