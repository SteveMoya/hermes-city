package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Las pruebas del paquete (también las del cliente) no deben ver el OpenCode ni el Antigravity
// reales de la máquina: NewHermesReader solo lee Hermes dentro del binario de pruebas.
func init() {
	defaultAgentSources = func() []agentSource { return nil }
}

// Canario de las tablas de credenciales y mensajes: no debe aparecer nunca en la instantánea.
const openCodeCanary = "CANARY-OPENCODE-CREDENTIAL-AND-MESSAGE-31337"

// Esquema real de session_v2 en OpenCode 2.5.x (copiado de `.schema session_v2`).
const openCodeSessionSchema = "CREATE TABLE `session_v2` (" +
	"`id` text PRIMARY KEY, `project_id` text NOT NULL, `workspace_id` text, `parent_id` text," +
	"`fork_session_id` text, `fork_boundary` text, `slug` text NOT NULL, `directory` text NOT NULL, `path` text," +
	"`title` text, `version` text NOT NULL, `share_url` text, `summary_additions` integer, `summary_deletions` integer," +
	"`summary_files` integer, `summary_diffs` text, `metadata` text, `cost` real DEFAULT 0 NOT NULL," +
	"`tokens_input` integer DEFAULT 0 NOT NULL, `tokens_output` integer DEFAULT 0 NOT NULL," +
	"`tokens_reasoning` integer DEFAULT 0 NOT NULL, `tokens_cache_read` integer DEFAULT 0 NOT NULL," +
	"`tokens_cache_write` integer DEFAULT 0 NOT NULL, `revert` text, `permission` text, `agent` text, `model` text," +
	"`time_created` integer NOT NULL, `time_updated` integer NOT NULL, `time_busy` integer, `time_idle` integer," +
	"`time_viewed` integer, `idle_outcome` text, `time_compacting` integer, `time_archived` integer," +
	"`time_suspended` integer, `resume_attempts` integer DEFAULT 0 NOT NULL);"

// Tablas con aspecto de credenciales y mensajes, rellenas con el canario.
const openCodeOtherTables = `
CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT);
CREATE TABLE account (id TEXT PRIMARY KEY, email TEXT, token TEXT);
CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);`

var ocBase = time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)

func ms(t time.Time) int64 { return t.UnixMilli() }

type fakeProcess struct {
	pid     int
	comm    string
	cmdline []string
	start   time.Time
}

const fakeBootTime = int64(1_700_000_000)

// fakeProcRoot crea un /proc falso: stat con btime y, por proceso, comm, cmdline y stat (campo
// 22 = arranque en ticks desde el boot).
func fakeProcRoot(t *testing.T, procs ...fakeProcess) string {
	t.Helper()
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "stat"), fmt.Sprintf("cpu  1 2 3 4\nbtime %d\nprocesses 10\n", fakeBootTime))
	for _, p := range procs {
		dir := filepath.Join(root, strconv.Itoa(p.pid))
		ticks := (p.start.UnixMilli() - fakeBootTime*1000) * clockTicksPerS / 1000
		fields := append([]string{"S"}, strings.Fields(strings.Repeat("0 ", 18))...)
		fields = append(fields, strconv.FormatInt(ticks, 10), "0", "0")
		writeFile(t, filepath.Join(dir, "stat"), fmt.Sprintf("%d (%s) %s", p.pid, p.comm, strings.Join(fields, " ")))
		writeFile(t, filepath.Join(dir, "comm"), p.comm+"\n")
		writeFile(t, filepath.Join(dir, "cmdline"), strings.Join(p.cmdline, "\x00")+"\x00")
	}
	return root
}

func noBinary(string) (string, error) { return "", errors.New("no encontrado") }

func withBinary(names ...string) func(string) (string, error) {
	return func(name string) (string, error) {
		for _, n := range names {
			if n == name {
				return "/usr/local/bin/" + name, nil
			}
		}
		return "", errors.New("no encontrado")
	}
}

// openCodeFixture crea $XDG_DATA_HOME/opencode/opencode.db con el esquema real y el canario en
// las demás tablas. Devuelve la ruta y un escritor abierto.
func openCodeFixture(t *testing.T, schema string) (string, *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "opencode", "opencode.db")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(schema + openCodeOtherTables); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"credential", "session_message", "session_part"} {
		col := "value"
		if table != "credential" {
			col = "data"
		}
		if _, err := db.Exec("INSERT INTO "+table+" (id, "+col+") VALUES ('x', ?)", openCodeCanary); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec("INSERT INTO account (id, email, token) VALUES ('a', ?, ?)", openCodeCanary, openCodeCanary); err != nil {
		t.Fatal(err)
	}
	return path, db
}

type ocSession struct {
	id      string
	title   any // nil = NULL
	model   any
	agent   any
	updated time.Time
	busy    *time.Time
	idle    *time.Time
}

func insertOpenCodeSession(t *testing.T, db *sql.DB, s ocSession) {
	t.Helper()
	var busy, idle any
	if s.busy != nil {
		busy = ms(*s.busy)
	}
	if s.idle != nil {
		idle = ms(*s.idle)
	}
	_, err := db.Exec("INSERT INTO session_v2 (id, project_id, slug, directory, version, title, agent, model, time_created, time_updated, time_busy, time_idle) VALUES (?, 'p', 'slug', '/srv/secret-dir', '2.5.1', ?, ?, ?, ?, ?, ?, ?)",
		s.id, s.title, s.agent, s.model, ms(s.updated.Add(-time.Hour)), ms(s.updated), busy, idle)
	if err != nil {
		t.Fatal(err)
	}
}

func tp(t time.Time) *time.Time { return &t }

func openCodeAgents(t *testing.T, r *OpenCodeReader) []HermesAgent {
	t.Helper()
	t.Cleanup(r.Close)
	agents := r.Agents(context.Background())
	data, _ := json.Marshal(agents)
	if strings.Contains(string(data), openCodeCanary) || strings.Contains(string(data), "secret-dir") {
		t.Fatalf("la lectura de OpenCode filtra datos ajenos a session_v2: %s", data)
	}
	return agents
}

func findAgent(agents []HermesAgent, key string) (HermesAgent, bool) {
	for _, a := range agents {
		if a.Key == key {
			return a, true
		}
	}
	return HermesAgent{}, false
}

func mustAgent(t *testing.T, agents []HermesAgent, key string) HermesAgent {
	t.Helper()
	a, ok := findAgent(agents, key)
	if !ok {
		t.Fatalf("no hay agente %s en %+v", key, agents)
	}
	return a
}

func fixedNow(t time.Time) func() time.Time { return func() time.Time { return t } }

func TestOpenCodeBusyWithEarlierProcessIsWorking(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	busy := ocBase.Add(-2 * time.Minute)
	insertOpenCodeSession(t, db, ocSession{id: "ses_work1", title: "Refactor del lector", model: "claude-opus-5-5", agent: "build", updated: ocBase.Add(-time.Minute), busy: &busy, idle: tp(busy.Add(-time.Hour))})
	proc := fakeProcRoot(t, fakeProcess{pid: 4242, comm: "opencode", cmdline: []string{"/usr/local/bin/opencode"}, start: busy.Add(-10 * time.Minute)})
	agents := openCodeAgents(t, newOpenCodeReader(path, proc, noBinary, fixedNow(ocBase)))

	s := mustAgent(t, agents, "opencode:session:ses_work1")
	if s.State != "working" || s.Kind != "session" || s.Runtime != "opencode" || s.Model != "claude-opus-5-5" {
		t.Fatalf("sesión ocupada con proceso previo: %+v", s)
	}
	if s.Task == nil || *s.Task != "Refactor del lector" || s.Name != "Refactor del lector" {
		t.Fatalf("título: %+v", s)
	}
	if s.LastSeenAt != "2026-12-18T11:59:00.000Z" {
		t.Fatalf("lastSeenAt: %s", s.LastSeenAt)
	}
	app := mustAgent(t, agents, "opencode:app")
	if app.State != "working" || app.Kind != "app" || app.Runtime != "opencode" {
		t.Fatalf("la ficha de la app no refleja la sesión en marcha: %+v", app)
	}
	if agents[0].Key != "opencode:app" {
		t.Fatalf("la ficha de la app va primero: %+v", agents)
	}
}

func TestOpenCodeBusyWithoutProcessIsIdle(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	busy := ocBase.Add(-2 * time.Minute)
	insertOpenCodeSession(t, db, ocSession{id: "ses_crash", title: "t", updated: ocBase.Add(-time.Minute), busy: &busy})
	// Un proceso ajeno no cuenta.
	proc := fakeProcRoot(t, fakeProcess{pid: 10, comm: "bash", cmdline: []string{"bash"}, start: busy.Add(-time.Hour)})
	agents := openCodeAgents(t, newOpenCodeReader(path, proc, noBinary, fixedNow(ocBase)))
	if s := mustAgent(t, agents, "opencode:session:ses_crash"); s.State != "idle" {
		t.Fatalf("un cierre brusco deja time_busy para siempre; sin proceso vivo es idle: %+v", s)
	}
	if app := mustAgent(t, agents, "opencode:app"); app.State != "idle" {
		t.Fatalf("app: %+v", app)
	}
}

func TestOpenCodeBusyWithLaterProcessIsIdle(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	busy := ocBase.Add(-20 * time.Minute)
	insertOpenCodeSession(t, db, ocSession{id: "ses_old", title: "t", updated: ocBase.Add(-time.Minute), busy: &busy})
	// Lanzado con node: argv[1] es el binario de opencode.
	proc := fakeProcRoot(t, fakeProcess{pid: 77, comm: "node", cmdline: []string{"node", "/opt/x/bin/opencode"}, start: busy.Add(5 * time.Minute)})
	agents := openCodeAgents(t, newOpenCodeReader(path, proc, noBinary, fixedNow(ocBase)))
	if s := mustAgent(t, agents, "opencode:session:ses_old"); s.State != "idle" {
		t.Fatalf("un proceso arrancado después de time_busy no es el que la marcó: %+v", s)
	}
}

func TestOpenCodeNodeLaunchedProcessCounts(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	busy := ocBase.Add(-2 * time.Minute)
	insertOpenCodeSession(t, db, ocSession{id: "ses_node", title: "t", updated: ocBase, busy: &busy})
	proc := fakeProcRoot(t, fakeProcess{pid: 78, comm: "node", cmdline: []string{"node", "/opt/x/bin/opencode"}, start: busy.Add(-time.Minute)})
	agents := openCodeAgents(t, newOpenCodeReader(path, proc, noBinary, fixedNow(ocBase)))
	if s := mustAgent(t, agents, "opencode:session:ses_node"); s.State != "working" {
		t.Fatalf("opencode lanzado con node también cuenta: %+v", s)
	}
}

func TestOpenCodeAtMostEightNewestFirst(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	for i := range 10 {
		insertOpenCodeSession(t, db, ocSession{id: fmt.Sprintf("ses_recent%02d", i), title: "r", updated: ocBase.Add(-time.Duration(i+1) * time.Minute)})
	}
	insertOpenCodeSession(t, db, ocSession{id: "ses_stale", title: "viejo", updated: ocBase.Add(-31 * time.Minute)})
	agents := openCodeAgents(t, newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	var sessions []string
	for _, a := range agents {
		if a.Kind == "session" {
			sessions = append(sessions, strings.TrimPrefix(a.Key, "opencode:session:"))
		}
	}
	want := []string{"ses_recent00", "ses_recent01", "ses_recent02", "ses_recent03", "ses_recent04", "ses_recent05", "ses_recent06", "ses_recent07"}
	if strings.Join(sessions, ",") != strings.Join(want, ",") {
		t.Fatalf("sesiones %v, esperado %v", sessions, want)
	}
}

func TestOpenCodeInactiveOldSessionExcluded(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	insertOpenCodeSession(t, db, ocSession{id: "ses_stale", title: "viejo", updated: ocBase.Add(-2 * time.Hour)})
	agents := openCodeAgents(t, newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if _, ok := findAgent(agents, "opencode:session:ses_stale"); ok || len(agents) != 1 {
		t.Fatalf("una sesión inactiva de hace 2 h no se reporta: %+v", agents)
	}
}

func TestOpenCodeNullTitle(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	insertOpenCodeSession(t, db, ocSession{id: "ses_untitled", title: nil, updated: ocBase})
	agents := openCodeAgents(t, newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	s := mustAgent(t, agents, "opencode:session:ses_untitled")
	if s.Name != "Sesión sin título" || s.Task != nil {
		t.Fatalf("título nulo: %+v", s)
	}
}

func TestOpenCodeRedactsSecretTitle(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	secret := "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWX"
	insertOpenCodeSession(t, db, ocSession{id: "ses_secret", title: "usar " + secret + " en prod", model: secret, updated: ocBase})
	agents := openCodeAgents(t, newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	data, _ := json.Marshal(agents)
	if strings.Contains(string(data), "sk-ant") {
		t.Fatalf("el título o el modelo filtran un secreto: %s", data)
	}
	s := mustAgent(t, agents, "opencode:session:ses_secret")
	if !strings.Contains(s.Name, redactedMark) || s.Task == nil || !strings.Contains(*s.Task, redactedMark) {
		t.Fatalf("título sin redactar: %+v", s)
	}
}

func TestOpenCodeCapsLongTitleAndModel(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	insertOpenCodeSession(t, db, ocSession{id: "ses_long", title: longTitle, model: strings.Repeat("m", 200), updated: ocBase})
	agents := openCodeAgents(t, newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	s := mustAgent(t, agents, "opencode:session:ses_long")
	if len([]rune(s.Name)) > maxNameRunes || len([]rune(s.Model)) > maxNameRunes || s.Task == nil || len([]rune(*s.Task)) > maxTaskRunes {
		t.Fatalf("sin recortar: %+v", s)
	}
}

func TestOpenCodeCanaryNeverInSnapshot(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	busy := ocBase.Add(-time.Minute)
	insertOpenCodeSession(t, db, ocSession{id: "ses_c", title: "t", model: "gpt-6", agent: "build", updated: ocBase, busy: &busy})
	r := newHermesReaderWith(filepath.Join(t.TempDir(), "sin-hermes"), newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	t.Cleanup(r.Close)
	data, _ := json.Marshal(r.Snapshot(context.Background()))
	if strings.Contains(string(data), openCodeCanary) {
		t.Fatalf("la instantánea contiene el canario de credenciales o mensajes: %s", data)
	}
	if !strings.Contains(string(data), "opencode:session:ses_c") {
		t.Fatalf("falta la sesión: %s", data)
	}
}

func TestOpenCodeMissingColumnsReportsOnlyApp(t *testing.T) {
	schema := strings.Replace(openCodeSessionSchema, "`time_busy` integer, ", "", 1)
	path, db := openCodeFixture(t, schema)
	if _, err := db.Exec("INSERT INTO session_v2 (id, project_id, slug, directory, version, title, time_created, time_updated) VALUES ('ses_x', 'p', 's', '/', '1', 't', ?, ?)", ms(ocBase), ms(ocBase)); err != nil {
		t.Fatal(err)
	}
	agents := openCodeAgents(t, newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].Key != "opencode:app" || agents[0].State != "idle" {
		t.Fatalf("con columnas que faltan solo sale la app: %+v", agents)
	}
}

func TestOpenCodeNotInstalled(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opencode", "opencode.db")
	agents := openCodeAgents(t, newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 0 {
		t.Fatalf("sin binario ni base no se reporta nada: %+v", agents)
	}
}

func TestOpenCodeBinaryWithoutDatabaseReportsApp(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opencode", "opencode.db")
	agents := openCodeAgents(t, newOpenCodeReader(path, fakeProcRoot(t), withBinary("opencode"), fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].Key != "opencode:app" || agents[0].State != "idle" {
		t.Fatalf("binario sin base: solo la app, en espera: %+v", agents)
	}
}

func TestOpenCodeDatabasePathFollowsXDG(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", "/srv/data")
	if got := openCodeDBPath(); got != "/srv/data/opencode/opencode.db" {
		t.Fatalf("con XDG_DATA_HOME: %s", got)
	}
	t.Setenv("XDG_DATA_HOME", "")
	t.Setenv("HOME", "/home/demo")
	if got := openCodeDBPath(); got != "/home/demo/.local/share/opencode/opencode.db" {
		t.Fatalf("por defecto: %s", got)
	}
}

func TestOpenCodeDatabaseIsReadOnly(t *testing.T) {
	path, db := openCodeFixture(t, openCodeSessionSchema)
	insertOpenCodeSession(t, db, ocSession{id: "ses_ro", title: "t", updated: ocBase})
	r := newOpenCodeReader(path, fakeProcRoot(t), noBinary, fixedNow(ocBase))
	openCodeAgents(t, r)
	if r.db == nil {
		t.Fatal("el lector no conserva la conexión")
	}
	if _, err := r.db.Exec("DELETE FROM session_v2"); err == nil {
		t.Fatal("la conexión de OpenCode permitió escribir")
	}
}
