package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Secretos de relleno: si aparecen en la instantánea, el lector filtró algo que no debía.
const (
	secretEnv   = "SECRET-ENV-VALUE-123"
	secretBody  = "SECRET-MESSAGE-BODY-456"
	secretArgs  = "SECRET-TOOL-ARGS-789"
	secretKey   = "SECRET-API-KEY-000"
	longTitle   = "Construir la Fase 3 de agents.city con connector Go, terminal web, auditoría AES-GCM y revocación inmediata"
	schemaFixed = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, session_key TEXT, model TEXT, parent_session_id TEXT,
  started_at REAL NOT NULL, ended_at REAL, title TEXT, last_activity_at REAL,
  last_activity_description TEXT, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0
);
CREATE INDEX idx_sessions_effective_activity ON sessions(COALESCE(last_activity_at, started_at) DESC, started_at DESC);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT,
  tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, display_kind TEXT
);
CREATE INDEX idx_messages_session_id ON messages(session_id, id);
CREATE TABLE session_turn_leases (
  conversation_id TEXT PRIMARY KEY, holder TEXT NOT NULL, acquired_at REAL NOT NULL, expires_at REAL NOT NULL
);`
)

// fixtureHome crea un HERMES_HOME falso: gateway vivo (este mismo proceso), config con
// secretos alrededor del bloque model, .env/auth.json con secretos y una state.db en WAL que
// queda ABIERTA por un escritor (como un Hermes en marcha).
func fixtureHome(t *testing.T, gatewayRunning bool) (string, *sql.DB) {
	t.Helper()
	home := t.TempDir()
	state := "running"
	if !gatewayRunning {
		state = "stopped"
	}
	gw := map[string]any{"pid": os.Getpid(), "gateway_state": state, "code_version": "0.23.4", "active_agents": 1}
	if st, ok := selfStartTime(); ok {
		gw["start_time"] = st
	}
	writeJSON(t, filepath.Join(home, "gateway_state.json"), gw)
	writeFile(t, filepath.Join(home, "config.yaml"), "openrouter:\n  api_key: "+secretKey+"\nmodel:\n  default: claude-sonnet-5-5\n  provider: claude-subscription\n  api_key: "+secretKey+"\ntoolsets:\n- hermes-cli\n")
	writeFile(t, filepath.Join(home, ".env"), "OPENAI_API_KEY="+secretEnv+"\n")
	writeFile(t, filepath.Join(home, "auth.json"), `{"token":"`+secretEnv+`"}`)

	db, err := sql.Open("sqlite", "file:"+filepath.Join(home, "state.db")+"?_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(schemaFixed); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return home, db
}

func selfStartTime() (int64, bool) {
	data, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		return 0, false
	}
	stat := string(data)
	fields := strings.Fields(stat[strings.LastIndexByte(stat, ')')+1:])
	var v int64
	if _, err := fmt.Sscan(fields[19], &v); err != nil {
		return 0, false
	}
	return v, true
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeJSON(t *testing.T, path string, v any) {
	t.Helper()
	data, _ := json.Marshal(v)
	writeFile(t, path, string(data))
}

func sec(t time.Time) float64 { return unixSeconds(t) }

func insertSession(t *testing.T, db *sql.DB, id, source string, parent any, started, activity time.Time, ended any, title, desc string, tokens int) {
	t.Helper()
	_, err := db.Exec(`INSERT INTO sessions (id, source, model, parent_session_id, started_at, ended_at, title, last_activity_at, last_activity_description, input_tokens, output_tokens)
	                   VALUES (?, ?, 'claude-opus-5-5', ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, source, parent, sec(started), ended, title, sec(activity), desc, tokens/2, tokens-tokens/2)
	if err != nil {
		t.Fatal(err)
	}
}

func insertMessage(t *testing.T, db *sql.DB, session string, at time.Time, kind any) {
	t.Helper()
	_, err := db.Exec(`INSERT INTO messages (session_id, role, content, tool_calls, tool_name, timestamp, display_kind) VALUES (?, 'assistant', ?, ?, 'terminal', ?, ?)`,
		session, secretBody, `{"arguments":"`+secretArgs+`"}`, sec(at), kind)
	if err != nil {
		t.Fatal(err)
	}
}

func snapshotOf(t *testing.T, home string) (HermesSnapshot, string) {
	t.Helper()
	r := newHermesReaderWith(home) // sin lectores de OpenCode ni Antigravity: no leer la máquina real
	t.Cleanup(r.Close)
	snap := r.Snapshot(context.Background())
	data, _ := json.Marshal(snap)
	out := string(data)
	for _, secret := range []string{secretEnv, secretBody, secretArgs, secretKey} {
		if strings.Contains(out, secret) {
			t.Fatalf("la instantánea filtra un secreto (%s): %s", secret, out)
		}
	}
	return snap, out
}

func agentByKey(t *testing.T, snap HermesSnapshot, key string) HermesAgent {
	t.Helper()
	for _, a := range snap.Agents {
		if a.Key == key {
			return a
		}
	}
	t.Fatalf("no hay agente %s en %+v", key, snap.Agents)
	return HermesAgent{}
}

func TestHermesWorkingWithToolAndSubagents(t *testing.T) {
	home, db := fixtureHome(t, true)
	now := time.Now()
	// `started_at` al mediodía local (siempre es «hoy») y la actividad reciente aparte: los tokens del
	// día se suman desde la MEDIANOCHE LOCAL, así que con `now.Add(-10m)` la prueba se rompía cuando
	// corría en los diez minutos siguientes a la medianoche (el CI falló a las 00:04 UTC).
	started := time.Date(now.Year(), now.Month(), now.Day(), 12, 0, 0, 0, now.Location())
	insertSession(t, db, "main-1", "local", nil, started, now.Add(-5*time.Second), nil, longTitle, "delegate_task: subagent receiving stream response (iteration 8/250)", 1000)
	insertMessage(t, db, "main-1", now.Add(-5*time.Second), nil)
	insertSession(t, db, "20261126_180625_7a30fb", "subagent", "main-1", started, now.Add(-30*time.Second), nil, "Subagent: CONTEXT: #7", "receiving stream response", 300)
	if _, err := db.Exec(`INSERT INTO session_turn_leases VALUES ('20261126_180625_7a30fb', 'pid=1', ?, ?)`, sec(now.Add(-time.Minute)), sec(now.Add(5*time.Minute))); err != nil {
		t.Fatal(err)
	}
	// Subagente terminado: no debe aparecer.
	insertSession(t, db, "20261126_170000_aaaaaa", "subagent", "main-1", now.Add(-time.Hour), now.Add(-50*time.Minute), sec(now.Add(-50*time.Minute)), "Subagent: viejo", "", 50)

	snap, _ := snapshotOf(t, home)
	if !snap.Available || !snap.GatewayRunning || snap.CodeVersion == nil || *snap.CodeVersion != "0.23.4" {
		t.Fatalf("cabecera inesperada: %+v", snap)
	}
	profile := agentByKey(t, snap, "profile:default")
	if profile.State != "working" || profile.Tool == nil || *profile.Tool != "delegate_task" {
		t.Fatalf("perfil: %+v", profile)
	}
	if profile.Task == nil || len([]rune(*profile.Task)) != 80 || !strings.HasSuffix(*profile.Task, "…") {
		t.Fatalf("tarea no truncada a 80: %v", profile.Task)
	}
	if profile.Model != "claude-opus-5-5" || profile.TokensToday != 1000 {
		t.Fatalf("modelo/tokens: %+v", profile)
	}
	sub := agentByKey(t, snap, "subagent:20261126_180625_7a30fb")
	if sub.State != "thinking" || sub.Kind != "subagent" || sub.Name != "Subagente 7a30fb" || sub.Task == nil || *sub.Task != "CONTEXT: #7" || sub.TokensToday != 300 {
		t.Fatalf("subagente: %+v", sub)
	}
	if len(snap.Agents) != 2 {
		t.Fatalf("se esperaban 2 agentes, hay %d", len(snap.Agents))
	}
}

func TestHermesIdleWhenGatewayRunsWithoutActivity(t *testing.T) {
	home, db := fixtureHome(t, true)
	now := time.Now()
	insertSession(t, db, "old", "local", nil, now.Add(-3*time.Hour), now.Add(-2*time.Hour), sec(now.Add(-2*time.Hour)), "Algo de ayer", "", 10)
	insertMessage(t, db, "old", now.Add(-2*time.Hour), nil)
	snap, _ := snapshotOf(t, home)
	a := agentByKey(t, snap, "profile:default")
	if a.State != "idle" || a.Task != nil {
		t.Fatalf("esperado idle sin tarea: %+v", a)
	}
}

func TestHermesOfflineWhenGatewayStopped(t *testing.T) {
	home, db := fixtureHome(t, false)
	now := time.Now()
	insertSession(t, db, "old", "local", nil, now.Add(-3*time.Hour), now.Add(-2*time.Hour), sec(now.Add(-2*time.Hour)), "Algo", "", 10)
	snap, _ := snapshotOf(t, home)
	if a := agentByKey(t, snap, "profile:default"); a.State != "offline" || snap.GatewayRunning {
		t.Fatalf("esperado offline: %+v", a)
	}
}

func TestHermesErrorWhenLastTurnFailed(t *testing.T) {
	home, db := fixtureHome(t, true)
	now := time.Now()
	insertSession(t, db, "s1", "local", nil, now.Add(-30*time.Minute), now.Add(-10*time.Minute), nil, "Publicar el blog", "", 10)
	insertMessage(t, db, "s1", now.Add(-10*time.Minute), "failed_turn")
	snap, _ := snapshotOf(t, home)
	a := agentByKey(t, snap, "profile:default")
	if a.State != "error" || a.Task == nil || *a.Task != "Publicar el blog" {
		t.Fatalf("esperado error: %+v", a)
	}
}

func TestHermesRecentActivityIsWorking(t *testing.T) {
	home, db := fixtureHome(t, true)
	now := time.Now()
	insertSession(t, db, "s1", "local", nil, now.Add(-2*time.Minute), now.Add(-20*time.Second), sec(now.Add(-20*time.Second)), "Revisar PR", "", 10)
	snap, _ := snapshotOf(t, home)
	if a := agentByKey(t, snap, "profile:default"); a.State != "working" || a.Tool != nil {
		t.Fatalf("esperado working reciente: %+v", a)
	}
}

func TestHermesStaleDescriptionIsNotATurn(t *testing.T) {
	home, db := fixtureHome(t, true)
	now := time.Now()
	// Sesión colgada: descripción sin limpiar pero sin actividad desde hace 1 h y sin lease.
	insertSession(t, db, "zombie", "local", nil, now.Add(-2*time.Hour), now.Add(-time.Hour), nil, "Colgada", "receiving stream response", 10)
	snap, _ := snapshotOf(t, home)
	if a := agentByKey(t, snap, "profile:default"); a.State != "idle" {
		t.Fatalf("una descripción vieja no es un turno en curso: %+v", a)
	}
}

func TestHermesProfilesDirectory(t *testing.T) {
	home, _ := fixtureHome(t, true)
	writeFile(t, filepath.Join(home, "profiles", "marketing", "config.yaml"), "model: gpt-6-mini\n")
	writeFile(t, filepath.Join(home, "profiles", "no válido!", "config.yaml"), "model: x\n") // nombre inválido: se ignora
	snap, _ := snapshotOf(t, home)
	m := agentByKey(t, snap, "profile:marketing")
	if m.State != "offline" || m.Model != "gpt-6-mini" || m.Name != "marketing" {
		t.Fatalf("perfil sin gateway propio: %+v", m)
	}
	// El gateway raíz multiplexado lo sirve → idle.
	gw := map[string]any{"pid": os.Getpid(), "gateway_state": "running", "served_profiles": []string{"marketing"}}
	writeJSON(t, filepath.Join(home, "gateway_state.json"), gw)
	snap, _ = snapshotOf(t, home)
	if m := agentByKey(t, snap, "profile:marketing"); m.State != "idle" {
		t.Fatalf("perfil servido por el gateway raíz: %+v", m)
	}
}

func TestHermesMissingHome(t *testing.T) {
	snap := newHermesReaderWith(filepath.Join(t.TempDir(), "nope")).Snapshot(context.Background())
	if snap.Available || len(snap.Agents) != 0 {
		t.Fatalf("sin HERMES_HOME no hay agentes: %+v", snap)
	}
}

func TestHermesAgentsCarryRuntime(t *testing.T) {
	home, db := fixtureHome(t, true)
	now := time.Now()
	insertSession(t, db, "parent", "local", nil, now.Add(-time.Minute), now, nil, "principal", "running tool terminal", 10)
	insertSession(t, db, "child", "subagent", "parent", now.Add(-time.Minute), now, nil, "Subagent: algo", "running tool terminal", 10)
	snap, out := snapshotOf(t, home)
	if len(snap.Agents) < 2 {
		t.Fatalf("faltan agentes: %s", out)
	}
	for _, a := range snap.Agents {
		if a.Runtime != "hermes" {
			t.Fatalf("todo agente de Hermes lleva runtime hermes: %+v", a)
		}
	}
	if !strings.Contains(out, `"runtime":"hermes"`) {
		t.Fatalf("el JSON no lleva runtime: %s", out)
	}
}

func TestSnapshotWithoutHermesKeepsOpenCode(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	insertOpenCodeSession(t, db, ocSession{id: "ses_solo", title: "t", updated: ocBase})
	missing := filepath.Join(t.TempDir(), "sin-hermes")
	r := newHermesReaderWith(missing, newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	t.Cleanup(r.Close)
	snap := r.Snapshot(context.Background())
	if snap.Available {
		t.Fatalf("Hermes no está: available debe seguir en false: %+v", snap)
	}
	if _, ok := findAgent(snap.Agents, "opencode:app"); !ok {
		t.Fatalf("sin Hermes, OpenCode sigue apareciendo: %+v", snap.Agents)
	}
	if _, ok := findAgent(snap.Agents, "opencode:session:ses_solo"); !ok {
		t.Fatalf("falta la sesión: %+v", snap.Agents)
	}
}

func TestSnapshotAppendsOtherRuntimesAfterHermes(t *testing.T) {
	home, _ := fixtureHome(t, true)
	agy := newAntigravityReader(nil, fakeProcRoot(t), withBinary("agy"), fixedNow(ocBase))
	r := newHermesReaderWith(home, agy)
	t.Cleanup(r.Close)
	snap := r.Snapshot(context.Background())
	if len(snap.Agents) != 2 || snap.Agents[0].Key != "profile:default" || snap.Agents[1].Key != "antigravity:app" {
		t.Fatalf("orden: Hermes primero y después los demás: %+v", snap.Agents)
	}
}

func TestReadConfigModelOnlyModelKeys(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	writeFile(t, path, "# comentario\nmodel:\n  default: \"claude-sonnet-5-5[1m]\"  # el de siempre\n  provider: anthropic\n  api_key: "+secretKey+"\nother:\n  default: nada\n")
	model, provider := readConfigModel(path)
	if model != "claude-sonnet-5-5[1m]" || provider != "anthropic" {
		t.Fatalf("model=%q provider=%q", model, provider)
	}
	writeFile(t, path, "model: gpt-6\n")
	if model, _ := readConfigModel(path); model != "gpt-6" {
		t.Fatalf("forma corta: %q", model)
	}
}

func TestClassifyActivity(t *testing.T) {
	cases := []struct {
		desc, state, tool string
	}{
		{"receiving stream response", "thinking", ""},
		{"waiting for stream response (1s, no chunks yet)", "thinking", ""},
		{"delegate_task: subagent receiving stream response", "working", "delegate_task"},
		{"running tool terminal", "working", "terminal"},
		{"waiting: something", "working", ""}, // "waiting" es genérico: no es una herramienta
		{"compressing context", "working", ""},
	}
	for _, c := range cases {
		state, tool := classifyActivity(c.desc)
		got := ""
		if tool != nil {
			got = *tool
		}
		if state != c.state || got != c.tool {
			t.Errorf("%q → %s/%s, esperado %s/%s", c.desc, state, got, c.state, c.tool)
		}
	}
}

func TestOpenReadOnlyRefusesWrites(t *testing.T) {
	home, db := fixtureHome(t, true)
	insertSession(t, db, "s", "local", nil, time.Now(), time.Now(), nil, "t", "", 1)
	h, err := openReadOnly(context.Background(), filepath.Join(home, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer h.db.Close()
	if _, err := h.db.Exec("CREATE TABLE intruso (a)"); err == nil {
		t.Fatal("la conexión de solo lectura permitió escribir")
	}
	if _, err := h.db.Exec("DELETE FROM sessions"); err == nil {
		t.Fatal("la conexión de solo lectura permitió borrar")
	}
	var n int
	if err := h.db.QueryRow("SELECT COUNT(*) FROM sessions").Scan(&n); err != nil || n != 1 {
		t.Fatalf("lectura: n=%d err=%v", n, err)
	}
}

func TestProcessAlive(t *testing.T) {
	st, ok := selfStartTime()
	if !ok {
		t.Skip("sin /proc")
	}
	wrong := st + 12345
	if !processAlive("/proc", os.Getpid(), &st) || processAlive("/proc", os.Getpid(), &wrong) || processAlive("/proc", 0x7ffffff0, nil) {
		t.Fatal("processAlive no distingue vivo / pid reutilizado / inexistente")
	}
}

// Prueba manual contra el HERMES_HOME real (solo lectura): AGENTS_CITY_LIVE_HERMES=1 go test -run Live -v
func TestLiveHermesSnapshot(t *testing.T) {
	if os.Getenv("AGENTS_CITY_LIVE_HERMES") != "1" {
		t.Skip("define AGENTS_CITY_LIVE_HERMES=1 para leer el ~/.hermes real")
	}
	r := NewHermesReader(resolveHermesHome(""))
	defer r.Close()
	started := time.Now()
	snap := r.Snapshot(context.Background())
	elapsed := time.Since(started)
	for _, a := range snap.Agents {
		task := "-"
		if a.Task != nil {
			task = *a.Task
		}
		t.Logf("%-10s %-28s %-9s model=%s tokensToday=%d lastSeen=%s task=%q", a.Kind, a.Name, a.State, a.Model, a.TokensToday, a.LastSeenAt, task)
	}
	t.Logf("gatewayRunning=%v agentes=%d lectura=%s", snap.GatewayRunning, len(snap.Agents), elapsed)
}

// Construir los lectores reales no lee nada: solo calcula rutas.
func TestRealAgentSourcesIncludeEveryRuntime(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	var opencode, antigravity, claude, codex bool
	for _, s := range realAgentSources() {
		switch s.(type) {
		case *OpenCodeReader:
			opencode = true
		case *AntigravityReader:
			antigravity = true
		case *ClaudeReader:
			claude = true
		case *CodexReader:
			codex = true
		}
		s.Close()
	}
	if !opencode || !antigravity || !claude || !codex {
		t.Fatalf("faltan lectores: opencode=%v antigravity=%v claude=%v codex=%v", opencode, antigravity, claude, codex)
	}
}
