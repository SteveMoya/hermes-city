package main

// Lector del estado REAL de Hermes (S1: "ver que estan haciendo los agentes en tiempo real").
// Todo es SOLO LECTURA sobre HERMES_HOME:
//   - gateway_state.json → gateway en marcha (pid vivo y con la misma hora de arranque), versión.
//   - config.yaml        → SOLO model.default y model.provider, leídos línea a línea, y solo si
//     son un nombre ESCALAR (nunca un mapping/secuencia en línea ni claves más profundas).
//   - state.db (SQLite)  → abierta con mode=ro + query_only + busy_timeout (WAL en vivo: nada de
//     immutable). Se leen METADATOS: título, modelo, marcas de tiempo, descripción de actividad,
//     tokens y nombre de herramienta. Nunca cuerpos de mensaje, argumentos ni archivos.
//   - profiles/<nombre>/ → cada perfil es un HERMES_HOME propio con los mismos archivos.
//
// Nunca se abren .env, auth.json, vault/ ni archivos de tokens.
//
// Estado de cada agente (perfil):
//   - working/thinking: hay un turno en curso (lease en session_turn_leases vigente, o
//     last_activity_description no vacía y fresca). "thinking" si la descripción indica que se
//     espera/recibe la respuesta del modelo; si nombra una herramienta, esa es `tool`.
//   - offline: el gateway no corre y no hubo actividad en los últimos 60 s.
//   - error: el último mensaje de la sesión más reciente es un turno fallido (failed_turn).
//   - working: hubo actividad hace < 60 s aunque el turno ya terminó.
//   - idle: el gateway corre y no hay actividad reciente.
// Los subagentes delegados con turno en curso aparecen como agentes transitorios.
//
// Todos los agentes de Hermes llevan runtime "hermes". Tras ellos se añaden los de otros
// lectores (opencode.go, antigravity.go, claude.go y codex.go, cada uno con su propia cabecera
// de qué lee); que Hermes no esté no oculta a los demás: `available` sigue refiriéndose solo a
// Hermes.

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	_ "modernc.org/sqlite" // driver SQLite en Go puro (sin cgo)
)

const (
	recentActivityWindow = 60 * time.Second
	staleTurnWindow      = 10 * time.Minute
	maxSubagents         = 16
	maxTaskRunes         = 80
	maxNameRunes         = 64
)

// HermesAgent es lo único que sale de esta máquina sobre cada agente.
type HermesAgent struct {
	Key         string  `json:"key"`
	Kind        string  `json:"kind"` // profile | subagent (hermes) · app | session (opencode, antigravity) · app (claude, codex)
	Name        string  `json:"name"`
	Profile     string  `json:"profile"`
	State       string  `json:"state"` // working | thinking | idle | error | offline
	Model       string  `json:"model"`
	Task        *string `json:"task"`
	Tool        *string `json:"tool"`
	TokensToday int64   `json:"tokensToday"`
	LastSeenAt  string  `json:"lastSeenAt"`
	Runtime     string  `json:"runtime"` // hermes | opencode | antigravity | claude | codex
}

type HermesSnapshot struct {
	Available      bool          `json:"available"`
	GatewayRunning bool          `json:"gatewayRunning"`
	CodeVersion    *string       `json:"codeVersion"`
	Agents         []HermesAgent `json:"agents"`
}

// HermesReader mantiene un manejador SQLite por perfil y la última lectura buena (por si la
// base está ocupada en un sondeo concreto).
type HermesReader struct {
	mu       sync.Mutex
	home     string
	procRoot string
	now      func() time.Time
	dbs      map[string]*hermesDB
	last     map[string]profileFacts
	sources  []agentSource // otros runtimes, en este orden tras los agentes de Hermes
}

// agentSource es otro lector de agentes del servidor (OpenCode, Antigravity, Claude Code, Codex).
type agentSource interface {
	Agents(ctx context.Context) []HermesAgent
	Close()
}

// realAgentSources: OpenCode, Antigravity, Claude Code y Codex en sus rutas reales. Construirlos
// no lee nada: cada lector mira la máquina en su propio sondeo.
func realAgentSources() []agentSource {
	return []agentSource{
		newOpenCodeReader(openCodeDBPath(), "/proc", defaultLookPath, time.Now),
		newAntigravityReader(antigravityDataDirs(), "/proc", defaultLookPath, time.Now),
		newClaudeReader(claudeConfigDirs(), "/proc", defaultLookPath, time.Now),
		newCodexReader(codexConfigDirs(), "/proc", defaultLookPath, time.Now),
	}
}

// defaultAgentSources es variable para que las pruebas no lean la máquina en la que corren.
var defaultAgentSources = realAgentSources

// NewHermesReader lee Hermes en `home` y, además, los demás runtimes (defaultAgentSources).
func NewHermesReader(home string) *HermesReader {
	return newHermesReaderWith(home, defaultAgentSources()...)
}

// newHermesReaderWith permite inyectar los demás lectores (las pruebas no leen la máquina real).
func newHermesReaderWith(home string, sources ...agentSource) *HermesReader {
	return &HermesReader{home: home, procRoot: "/proc", now: time.Now, dbs: map[string]*hermesDB{}, last: map[string]profileFacts{}, sources: sources}
}

func (r *HermesReader) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, s := range r.sources {
		s.Close()
	}
	for path, h := range r.dbs {
		_ = h.db.Close()
		delete(r.dbs, path)
	}
}

type hermesProfile struct {
	name string
	home string
}

var profileNamePattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// profiles: el HERMES_HOME raíz es el perfil "default"; cada profiles/<nombre>/ es otro.
func (r *HermesReader) profiles() []hermesProfile {
	out := []hermesProfile{{name: "default", home: r.home}}
	entries, err := os.ReadDir(filepath.Join(r.home, "profiles"))
	if err != nil {
		return out
	}
	for _, e := range entries {
		if !e.IsDir() || !profileNamePattern.MatchString(e.Name()) || e.Name() == "default" {
			continue
		}
		out = append(out, hermesProfile{name: e.Name(), home: filepath.Join(r.home, "profiles", e.Name())})
	}
	sort.Slice(out[1:], func(i, j int) bool { return out[1+i].name < out[1+j].name })
	return out
}

// Snapshot lee el estado actual de todos los perfiles y subagentes de Hermes y añade después
// los agentes de los demás lectores.
func (r *HermesReader) Snapshot(ctx context.Context) HermesSnapshot {
	r.mu.Lock()
	defer r.mu.Unlock()
	snap := r.hermesSnapshot(ctx)
	for _, s := range r.sources {
		snap.Agents = append(snap.Agents, s.Agents(ctx)...)
	}
	return snap
}

func (r *HermesReader) hermesSnapshot(ctx context.Context) HermesSnapshot {
	now := r.now()
	snap := HermesSnapshot{Agents: []HermesAgent{}}
	info, err := os.Stat(r.home)
	if err != nil || !info.IsDir() {
		return snap
	}
	snap.Available = true
	root := readGatewayState(filepath.Join(r.home, "gateway_state.json"))
	snap.GatewayRunning = root.running(r.procRoot)
	if v := strings.TrimSpace(root.CodeVersion); v != "" {
		v = truncateRunes(v, 32)
		snap.CodeVersion = &v
	}
	subagents := 0
	for _, p := range r.profiles() {
		facts := r.readProfile(ctx, p, root, now)
		snap.Agents = append(snap.Agents, deriveProfileAgent(p.name, facts, now))
		for _, s := range facts.subagents {
			if subagents >= maxSubagents {
				break
			}
			snap.Agents = append(snap.Agents, deriveSubagent(p.name, s, facts.model()))
			subagents++
		}
	}
	return snap
}

// --- gateway_state.json ---

type gatewayState struct {
	Pid            int               `json:"pid"`
	StartTime      *int64            `json:"start_time"`
	GatewayState   string            `json:"gateway_state"`
	CodeVersion    string            `json:"code_version"`
	ServedProfiles []json.RawMessage `json:"served_profiles"`
}

func readGatewayState(path string) gatewayState {
	var gs gatewayState
	data, err := readLimited(path, 1<<20)
	if err != nil {
		return gs
	}
	_ = json.Unmarshal(data, &gs)
	return gs
}

func (g gatewayState) running(procRoot string) bool {
	return g.GatewayState == "running" && g.Pid > 0 && processAlive(procRoot, g.Pid, g.StartTime)
}

// serves indica si un gateway multiplexado sirve también a otro perfil.
func (g gatewayState) serves(profile string) bool {
	for _, raw := range g.ServedProfiles {
		var name string
		if json.Unmarshal(raw, &name) == nil && name == profile {
			return true
		}
	}
	return false
}

// processAlive comprueba /proc/<pid>; si se conoce la hora de arranque (campo 22 de stat, en
// ticks desde el arranque) debe coincidir, para no confundir un pid reutilizado.
func processAlive(procRoot string, pid int, startTime *int64) bool {
	data, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return false
	}
	if startTime == nil {
		return true
	}
	stat := string(data)
	closing := strings.LastIndexByte(stat, ')')
	if closing < 0 {
		return true
	}
	fields := strings.Fields(stat[closing+1:])
	// Tras ")" vienen los campos 3..N: starttime (22) es el índice 19.
	if len(fields) < 20 {
		return true
	}
	value, err := strconv.ParseInt(fields[19], 10, 64)
	if err != nil {
		return true
	}
	return value == *startTime
}

// --- config.yaml (solo model.default / model.provider) ---

// modelNamePattern: nombres de modelo reales ("gpt-6", "anthropic/claude-opus-5-5",
// "claude-sonnet-5-5[1m]", "claude-3-5-sonnet@20240620"). Nada de espacios, llaves, comas ni
// comillas: un valor con otra forma no es un nombre de modelo y no sale de la máquina.
var modelNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/@+()\[\]-]{0,63}$`)

// readConfigModel recorre el YAML línea a línea y solo conserva el bloque `model:`; el resto de
// líneas (claves, tokens…) se descartan sin guardarse (T10, aviso A2):
//   - forma corta `model: nombre` → solo si `nombre` es un escalar con forma de modelo;
//   - forma de bloque → solo `default:` y `provider:` del PRIMER nivel del bloque.
//
// Un mapping o una secuencia en línea (`model: {name: x, api_key: …}`), un bloque literal,
// anclas, URLs o claves más profundas se ignoran: nunca se copian a ningún campo.
func readConfigModel(path string) (model, provider string) {
	f, err := os.Open(path)
	if err != nil {
		return "", ""
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64*1024), 1<<20)
	inModel := false
	childIndent := -1
	for scanner.Scan() {
		line := scanner.Text()
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(line) - len(strings.TrimLeft(line, " \t"))
		if indent == 0 {
			if rest, ok := strings.CutPrefix(line, "model:"); ok {
				if value := strings.TrimSpace(rest); value != "" && !strings.HasPrefix(value, "#") {
					return modelScalar(rest), provider // forma corta: `model: nombre` (o nada)
				}
				inModel, childIndent = true, -1
				continue
			}
			if inModel {
				break // terminó el bloque model
			}
			continue
		}
		if !inModel {
			continue
		}
		if childIndent < 0 {
			childIndent = indent
		}
		if indent != childIndent {
			continue // claves anidadas más profundas: nunca
		}
		if rest, ok := strings.CutPrefix(trimmed, "default:"); ok {
			model = modelScalar(rest)
		} else if rest, ok := strings.CutPrefix(trimmed, "provider:"); ok {
			provider = modelScalar(rest)
		}
	}
	return model, provider
}

// modelScalar devuelve el escalar (sin comentario ni comillas) si tiene forma de nombre de
// modelo; si no (mapping, secuencia, bloque, ancla, URL…), "".
func modelScalar(raw string) string {
	value := strings.TrimSpace(raw)
	if i := strings.Index(value, " #"); i >= 0 {
		value = strings.TrimSpace(value[:i])
	}
	if n := len(value); n >= 2 && ((value[0] == '"' && value[n-1] == '"') || (value[0] == '\'' && value[n-1] == '\'')) {
		value = value[1 : n-1]
	}
	if strings.Contains(value, "://") || !modelNamePattern.MatchString(value) {
		return ""
	}
	return value
}

// --- state.db ---

type hermesDB struct {
	db         *sql.DB
	sessionCol map[string]bool
	messageCol map[string]bool
	hasLeases  bool
}

// openReadOnlySQLite abre una base SQLite SIN permiso de escritura: mode=ro (SQLite) +
// query_only (pragma) + busy_timeout (WAL en vivo: nada de immutable). Lo comparten Hermes y
// OpenCode.
func openReadOnlySQLite(path string) (*sql.DB, error) {
	if _, err := os.Stat(path); err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "busy_timeout(1500)")
	q.Add("_pragma", "query_only(1)")
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: q.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetConnMaxIdleTime(time.Minute)
	return db, nil
}

// openReadOnly abre la state.db de Hermes en solo lectura y comprueba su esquema.
func openReadOnly(ctx context.Context, path string) (*hermesDB, error) {
	db, err := openReadOnlySQLite(path)
	if err != nil {
		return nil, err
	}
	h := &hermesDB{db: db}
	if h.sessionCol, err = tableColumns(ctx, db, "sessions"); err != nil {
		db.Close()
		return nil, err
	}
	if len(h.sessionCol) == 0 {
		db.Close()
		return nil, errors.New("state.db sin tabla sessions")
	}
	if h.messageCol, err = tableColumns(ctx, db, "messages"); err != nil {
		db.Close()
		return nil, err
	}
	leases, err := tableColumns(ctx, db, "session_turn_leases")
	if err != nil {
		db.Close()
		return nil, err
	}
	h.hasLeases = leases["conversation_id"] && leases["expires_at"]
	return h, nil
}

func tableColumns(ctx context.Context, db *sql.DB, table string) (map[string]bool, error) {
	// El nombre de tabla es una constante del código, nunca un dato externo.
	rows, err := db.QueryContext(ctx, "SELECT name FROM pragma_table_info('"+table+"')")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		cols[name] = true
	}
	return cols, rows.Err()
}

func (r *HermesReader) db(ctx context.Context, path string) (*hermesDB, error) {
	if h, ok := r.dbs[path]; ok {
		return h, nil
	}
	h, err := openReadOnly(ctx, path)
	if err != nil {
		return nil, err
	}
	r.dbs[path] = h
	return h, nil
}

func (r *HermesReader) dropDB(path string) {
	if h, ok := r.dbs[path]; ok {
		_ = h.db.Close()
		delete(r.dbs, path)
	}
}

// sessionFact: metadatos de una sesión (nunca su contenido).
type sessionFact struct {
	id          string
	title       string
	model       string
	description string
	activity    time.Time
	startedAt   time.Time
	child       bool
	tokens      int64
}

type profileFacts struct {
	gatewayRunning bool
	configModel    string
	active         *sessionFact // turno en curso más reciente (sesión principal)
	latest         *sessionFact // sesión principal más reciente
	latestErrored  bool
	lastMessageAt  time.Time
	tokensToday    int64
	subagents      []sessionFact
}

func (f profileFacts) model() string {
	switch {
	case f.active != nil && f.active.model != "":
		return f.active.model
	case f.latest != nil && f.latest.model != "":
		return f.latest.model
	default:
		return f.configModel
	}
}

func (f profileFacts) lastActivity() time.Time {
	var t time.Time
	for _, s := range []*sessionFact{f.active, f.latest} {
		if s != nil && s.activity.After(t) {
			t = s.activity
		}
	}
	if f.lastMessageAt.After(t) {
		t = f.lastMessageAt
	}
	return t
}

func (r *HermesReader) readProfile(ctx context.Context, p hermesProfile, root gatewayState, now time.Time) profileFacts {
	running := root.running(r.procRoot)
	if p.home != r.home {
		own := readGatewayState(filepath.Join(p.home, "gateway_state.json"))
		running = own.running(r.procRoot) || (running && root.serves(p.name))
	}
	model, _ := readConfigModel(filepath.Join(p.home, "config.yaml"))
	facts := profileFacts{gatewayRunning: running, configModel: model}

	path := filepath.Join(p.home, "state.db")
	h, err := r.db(ctx, path)
	if err == nil {
		queryCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		err = queryFacts(queryCtx, h, now, &facts)
		cancel()
		if err != nil {
			r.dropDB(path) // se reabre en el siguiente sondeo
		}
	}
	if err != nil {
		// Base ocupada o ilegible: se reutiliza la última lectura buena del perfil (solo la
		// parte de la base); el estado del gateway sí es el actual.
		if prev, ok := r.last[p.name]; ok {
			prev.gatewayRunning, prev.configModel = facts.gatewayRunning, facts.configModel
			return prev
		}
		return facts
	}
	r.last[p.name] = facts
	return facts
}

// sessionSelect construye las columnas según el esquema real (Hermes cambia de versión).
func sessionSelect(h *hermesDB) (cols, activity, child string) {
	col := func(name, expr, fallback string) string {
		if h.sessionCol[name] {
			return expr
		}
		return fallback
	}
	activity = col("last_activity_at", "COALESCE(s.last_activity_at, s.started_at)", "s.started_at")
	childParts := []string{}
	if h.sessionCol["parent_session_id"] {
		childParts = append(childParts, "s.parent_session_id IS NOT NULL")
	}
	if h.sessionCol["source"] {
		childParts = append(childParts, "s.source = 'subagent'")
	}
	child = "0"
	if len(childParts) > 0 {
		child = "(" + strings.Join(childParts, " OR ") + ")"
	}
	tokens := "0"
	if h.sessionCol["input_tokens"] && h.sessionCol["output_tokens"] {
		tokens = "COALESCE(s.input_tokens, 0) + COALESCE(s.output_tokens, 0)"
	}
	cols = strings.Join([]string{
		"s.id",
		col("title", "COALESCE(s.title, '')", "''"),
		col("model", "COALESCE(s.model, '')", "''"),
		col("last_activity_description", "COALESCE(s.last_activity_description, '')", "''"),
		activity,
		"s.started_at",
		child,
		tokens,
	}, ", ")
	return cols, activity, child
}

func scanSession(rows *sql.Rows) (sessionFact, error) {
	var s sessionFact
	var activity, started sql.NullFloat64
	var child int64
	if err := rows.Scan(&s.id, &s.title, &s.model, &s.description, &activity, &started, &child, &s.tokens); err != nil {
		return s, err
	}
	s.activity = unixFloat(activity.Float64)
	s.startedAt = unixFloat(started.Float64)
	s.child = child != 0
	return s, nil
}

func unixFloat(v float64) time.Time {
	if v <= 0 {
		return time.Time{}
	}
	sec := int64(v)
	return time.Unix(sec, int64((v-float64(sec))*1e9))
}

func unixSeconds(t time.Time) float64 {
	return float64(t.UnixNano()) / 1e9
}

// queryFacts hace 4 consultas indexadas y cortas (cada una es su propia transacción de lectura,
// así no se bloquean los checkpoints del WAL de Hermes).
func queryFacts(ctx context.Context, h *hermesDB, now time.Time, facts *profileFacts) error {
	cols, activity, child := sessionSelect(h)
	nowSec := unixSeconds(now)

	// 1) Sesiones con turno en curso (principal y subagentes).
	conds := []string{}
	args := []any{}
	if h.hasLeases {
		leaseMatch := "s.id IN (SELECT conversation_id FROM session_turn_leases WHERE expires_at > ?)"
		args = append(args, nowSec)
		if h.sessionCol["session_key"] {
			leaseMatch = "(" + leaseMatch + " OR s.session_key IN (SELECT conversation_id FROM session_turn_leases WHERE expires_at > ?))"
			args = append(args, nowSec)
		}
		conds = append(conds, leaseMatch)
	}
	if h.sessionCol["last_activity_description"] {
		conds = append(conds, "(COALESCE(s.last_activity_description, '') <> '' AND "+activity+" > ?)")
		args = append(args, unixSeconds(now.Add(-staleTurnWindow)))
	}
	if len(conds) > 0 {
		where := "(" + strings.Join(conds, " OR ") + ")"
		if h.sessionCol["ended_at"] {
			where = "s.ended_at IS NULL AND " + where
		}
		rows, err := h.db.QueryContext(ctx, "SELECT "+cols+" FROM sessions s WHERE "+where+" ORDER BY "+activity+" DESC LIMIT 64", args...)
		if err != nil {
			return err
		}
		for rows.Next() {
			s, err := scanSession(rows)
			if err != nil {
				rows.Close()
				return err
			}
			if s.child {
				facts.subagents = append(facts.subagents, s)
			} else if facts.active == nil {
				active := s
				facts.active = &active
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		sort.SliceStable(facts.subagents, func(i, j int) bool { return facts.subagents[i].startedAt.Before(facts.subagents[j].startedAt) })
	}

	// 2) Sesión principal más reciente (usa el índice de actividad efectiva de Hermes).
	rows, err := h.db.QueryContext(ctx, "SELECT "+cols+" FROM sessions s WHERE NOT "+child+" ORDER BY "+activity+" DESC, s.started_at DESC LIMIT 1")
	if err != nil {
		return err
	}
	if rows.Next() {
		s, err := scanSession(rows)
		if err != nil {
			rows.Close()
			return err
		}
		facts.latest = &s
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	// 3) Último mensaje de esa sesión: SOLO su tipo de presentación y hora (nunca el contenido).
	if facts.latest != nil && h.messageCol["session_id"] && h.messageCol["timestamp"] {
		kindExpr := "''"
		if h.messageCol["display_kind"] {
			kindExpr = "COALESCE(display_kind, '')"
		}
		var kind string
		var ts sql.NullFloat64
		err := h.db.QueryRowContext(ctx, "SELECT "+kindExpr+", timestamp FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 1", facts.latest.id).Scan(&kind, &ts)
		switch {
		case errors.Is(err, sql.ErrNoRows):
		case err != nil:
			return err
		default:
			facts.latestErrored = kind == "failed_turn"
			facts.lastMessageAt = unixFloat(ts.Float64)
		}
	}

	// 4) Tokens de hoy (hora local): suma de las sesiones principales iniciadas hoy.
	y, m, d := now.Date()
	startOfDay := time.Date(y, m, d, 0, 0, 0, 0, now.Location())
	tokensExpr := "0"
	if h.sessionCol["input_tokens"] && h.sessionCol["output_tokens"] {
		tokensExpr = "COALESCE(s.input_tokens, 0) + COALESCE(s.output_tokens, 0)"
	}
	var tokens sql.NullInt64
	if err := h.db.QueryRowContext(ctx, "SELECT SUM("+tokensExpr+") FROM sessions s WHERE s.started_at >= ? AND NOT "+child, unixSeconds(startOfDay)).Scan(&tokens); err != nil {
		return err
	}
	facts.tokensToday = tokens.Int64
	return nil
}

// --- Derivación de estados (funciones puras) ---

var (
	toolPrefix   = regexp.MustCompile(`^([a-z][a-z0-9_]{1,48}):\s`)
	runningTool  = regexp.MustCompile(`(?:running|executing|calling|using)(?: tool)?[: ]+([a-z][a-z0-9_]{1,48})`)
	genericWords = map[string]bool{"waiting": true, "receiving": true, "running": true, "executing": true, "calling": true, "using": true, "status": true, "error": true}
)

// classifyActivity: "thinking" si se espera o recibe al modelo; si nombra herramienta, working.
func classifyActivity(description string) (string, *string) {
	d := strings.ToLower(strings.TrimSpace(description))
	if m := toolPrefix.FindStringSubmatch(d); m != nil && !genericWords[m[1]] {
		tool := m[1]
		return "working", &tool
	}
	if strings.HasPrefix(d, "waiting for stream") || strings.HasPrefix(d, "receiving stream") ||
		strings.Contains(d, "waiting for model") || strings.Contains(d, "thinking") || strings.Contains(d, "reasoning") {
		return "thinking", nil
	}
	if m := runningTool.FindStringSubmatch(d); m != nil && !genericWords[m[1]] {
		tool := m[1]
		return "working", &tool
	}
	return "working", nil
}

func deriveProfileAgent(name string, f profileFacts, now time.Time) HermesAgent {
	agent := HermesAgent{
		Key:         "profile:" + name,
		Kind:        "profile",
		Runtime:     "hermes",
		Name:        truncateRunes(name, maxNameRunes),
		Profile:     name,
		Model:       truncateRunes(redactKnownSecrets(f.model()), maxNameRunes),
		TokensToday: f.tokensToday,
		LastSeenAt:  isoTime(f.lastActivity()),
	}
	last := f.lastActivity()
	recent := !last.IsZero() && now.Sub(last) < recentActivityWindow
	switch {
	case f.active != nil:
		agent.State, agent.Tool = classifyActivity(f.active.description)
		agent.Task = taskText(f.active.title)
	case !f.gatewayRunning && !recent:
		agent.State = "offline"
	case f.latestErrored:
		agent.State = "error"
		agent.Task = taskText(f.latest.title)
	case recent:
		agent.State = "working"
		if f.latest != nil {
			agent.Task = taskText(f.latest.title)
		}
	default:
		agent.State = "idle"
	}
	return agent
}

func deriveSubagent(profile string, s sessionFact, fallbackModel string) HermesAgent {
	state, tool := classifyActivity(s.description)
	model := s.model
	if model == "" {
		model = fallbackModel
	}
	title := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(s.title), "Subagent:"))
	return HermesAgent{
		Key:         "subagent:" + s.id,
		Kind:        "subagent",
		Runtime:     "hermes",
		Name:        "Subagente " + shortID(s.id),
		Profile:     profile,
		State:       state,
		Model:       truncateRunes(redactKnownSecrets(model), maxNameRunes),
		Task:        taskText(title),
		Tool:        tool,
		TokensToday: s.tokens,
		LastSeenAt:  isoTime(s.activity),
	}
}

// shortID: últimos 6 caracteres alfanuméricos del id de sesión.
func shortID(id string) string {
	clean := strings.Map(func(r rune) rune {
		if r < 128 && (unicode.IsLetter(r) || unicode.IsDigit(r)) {
			return r
		}
		return -1
	}, id)
	if len(clean) > 6 {
		return clean[len(clean)-6:]
	}
	if clean == "" {
		return "?"
	}
	return clean
}

// taskText limpia el título (sin caracteres de control, espacios colapsados), redacta lo que
// parezca un secreto (A3; ANTES de cortar, para que un secreto partido no se cuele) y lo
// corta a 80.
func taskText(title string) *string {
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, title)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if cleaned == "" {
		return nil
	}
	cleaned = truncateRunes(redactSecrets(cleaned), maxTaskRunes)
	return &cleaned
}

func isoTime(t time.Time) string {
	if t.IsZero() {
		t = time.Unix(0, 0)
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func readLimited(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, 0, 4096)
	chunk := make([]byte, 4096)
	for int64(len(buf)) < limit {
		n, err := f.Read(chunk)
		buf = append(buf, chunk[:n]...)
		if err != nil {
			break
		}
	}
	if int64(len(buf)) > limit {
		buf = buf[:limit]
	}
	return buf, nil
}
