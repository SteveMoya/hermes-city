package main

import (
	"context"
	"database/sql"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

const testTaskID = "0b6f2c1e-8d4a-4f3b-9c2e-1a2b3c4d5e6f"

// taskFixture monta un HERMES_HOME con un perfil extra, un `hermes` falso que apunta lo que recibe y
// un kanban.db mínimo, y recoge los task.update que emite el manager.
type taskFixture struct {
	t       *testing.T
	home    string
	scratch string
	m       *taskManager
	db      *sql.DB

	mu   sync.Mutex
	msgs []taskUpdateMessage
}

const fakeHermes = `#!/bin/sh
printf '%s\n' "$@" >> "SCRATCH/argv"
echo '---' >> "SCRATCH/argv"
env > "SCRATCH/env"
case "$2" in
  create)
    cat > "SCRATCH/stdin"
    if [ -f "SCRATCH/create-fail" ]; then echo "aviso previo" >&2; echo "error: tablero bloqueado sk-abcdefghijklmnopqrstuvwx" >&2; exit 3; fi
    cat "SCRATCH/create-out"
    ;;
  archive)
    echo '{"ok":true}'
    ;;
esac
`

func newTaskFixture(t *testing.T, allowed bool) *taskFixture {
	t.Helper()
	home := t.TempDir()
	scratch := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, "profiles", "research"), 0o700); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(scratch, "hermes")
	if err := os.WriteFile(script, []byte(strings.ReplaceAll(fakeHermes, "SCRATCH", scratch)), 0o700); err != nil {
		t.Fatal(err)
	}
	f := &taskFixture{t: t, home: home, scratch: scratch}
	f.setCreateOutput(`{"id":"t_abc123","status":"todo","assignee":"research"}`)
	db, err := sql.Open("sqlite", "file:"+filepath.Join(home, "kanban.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT NOT NULL, result TEXT, idempotency_key TEXT)`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	f.db = db
	f.m = newTaskManager(home, allowed, slog.New(slog.NewTextHandler(io.Discard, nil)))
	f.m.hermesBin = script
	f.m.pollEvery = time.Hour // los sondeos los lanza cada prueba con f.poll()
	f.m.attach(func(v any) error {
		msg, ok := v.(taskUpdateMessage)
		if !ok {
			t.Errorf("mensaje inesperado: %#v", v)
			return nil
		}
		f.mu.Lock()
		f.msgs = append(f.msgs, msg)
		f.mu.Unlock()
		return nil
	})
	t.Cleanup(f.m.close)
	return f
}

func (f *taskFixture) setCreateOutput(out string) {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(f.scratch, "create-out"), []byte(out), 0o600); err != nil {
		f.t.Fatal(err)
	}
}

func (f *taskFixture) create(profile, title, body string) {
	f.m.handleCreate(inboundMessage{Type: "task.create", TaskID: testTaskID, Profile: profile, Title: title, Body: body})
	f.m.wait()
}

// take devuelve los mensajes emitidos desde la última llamada.
func (f *taskFixture) take() []taskUpdateMessage {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.msgs
	f.msgs = nil
	return out
}

func (f *taskFixture) one() taskUpdateMessage {
	f.t.Helper()
	msgs := f.take()
	if len(msgs) != 1 {
		f.t.Fatalf("se esperaba un task.update y llegaron %d: %+v", len(msgs), msgs)
	}
	if msgs[0].Type != "task.update" || msgs[0].TaskID != testTaskID || msgs[0].At == "" {
		f.t.Fatalf("task.update mal formado: %+v", msgs[0])
	}
	return msgs[0]
}

func (f *taskFixture) argv() []string {
	data, err := os.ReadFile(filepath.Join(f.scratch, "argv"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		f.t.Fatal(err)
	}
	return strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
}

func (f *taskFixture) setRow(id, status, result string) {
	f.t.Helper()
	if _, err := f.db.Exec(`INSERT INTO tasks (id, title, status, result, idempotency_key) VALUES (?, 't', ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET status = excluded.status, result = excluded.result`, id, status, result, testTaskID); err != nil {
		f.t.Fatal(err)
	}
}

func (f *taskFixture) poll() {
	f.m.pollOnce(context.Background())
}

func TestTaskCreateRejectedWhenPermissionOff(t *testing.T) {
	f := newTaskFixture(t, false)
	f.create("research", "Revisar logs", "Mira los logs de ayer")
	got := f.one()
	if got.Status != "failed" || got.Error != "El permiso «Tareas» está apagado en este servidor" {
		t.Fatalf("%+v", got)
	}
	if argv := f.argv(); argv != nil {
		t.Fatalf("hermes no debía ejecutarse: %q", argv)
	}
}

func TestTaskCreateRejectsOptionShapedAndUnknownProfiles(t *testing.T) {
	f := newTaskFixture(t, true)
	for _, profile := range []string{"--yolo", "-z", "nope", "", "../research"} {
		f.create(profile, "Revisar logs", "Mira los logs")
		if got := f.one(); got.Status != "failed" || got.Error == "" {
			t.Errorf("%q: %+v", profile, got)
		}
	}
	if argv := f.argv(); argv != nil {
		t.Fatalf("hermes no debía ejecutarse: %q", argv)
	}
}

func TestTaskCreateRejectsInvalidTitleAndBody(t *testing.T) {
	f := newTaskFixture(t, true)
	for name, tc := range map[string][2]string{
		"título vacío":         {"   ", "cuerpo"},
		"título multilínea":    {"a\nb", "cuerpo"},
		"título largo":         {strings.Repeat("a", 201), "cuerpo"},
		"cuerpo vacío":         {"título", " \n\t "},
		"cuerpo con control":   {"título", "hola\x1b[31m"},
		"cuerpo demasiado ext": {"título", strings.Repeat("a", 8001)},
	} {
		f.create("research", tc[0], tc[1])
		if got := f.one(); got.Status != "failed" || got.Error == "" {
			t.Errorf("%s: %+v", name, got)
		}
	}
	if argv := f.argv(); argv != nil {
		t.Fatalf("hermes no debía ejecutarse: %q", argv)
	}
}

// Caso de ataque: un título con forma de opción llega como texto detrás de «--» y las instrucciones
// viajan por stdin, nunca en argv.
func TestTaskCreateTitleAfterDashDashAndBodyOnStdin(t *testing.T) {
	f := newTaskFixture(t, true)
	body := "Instrucciones privadas\n\tsegunda línea"
	f.create("research", "  --yolo  ", body)
	want := []string{"kanban", "create", "--json", "--assignee", "research", "--idempotency-key", testTaskID, "--body-file", "-", "--", "--yolo", "---"}
	if argv := f.argv(); !reflect.DeepEqual(argv, want) {
		t.Fatalf("argv %q", argv)
	}
	for _, arg := range f.argv() {
		if strings.Contains(arg, "Instrucciones") {
			t.Fatal("las instrucciones no pueden ir en argv")
		}
	}
	if stdin, _ := os.ReadFile(filepath.Join(f.scratch, "stdin")); string(stdin) != body {
		t.Fatalf("stdin %q", stdin)
	}
	env, _ := os.ReadFile(filepath.Join(f.scratch, "env"))
	if !strings.Contains(string(env), "HERMES_HOME="+f.home+"\n") || !strings.Contains(string(env), "HERMES_KANBAN_BOARD=default\n") {
		t.Fatalf("entorno sin HERMES_HOME o tablero: %s", env)
	}
	if got := f.one(); got.Status != "queued" || got.KanbanID != "t_abc123" || got.Error != "" {
		t.Fatalf("%+v", got)
	}
	// El perfil raíz es «default».
	f.create("default", "Otra", "cuerpo")
	if got := f.one(); got.Status != "queued" {
		t.Fatalf("default: %+v", got)
	}
}

func TestTaskCreateFailureReportsRedactedStderr(t *testing.T) {
	f := newTaskFixture(t, true)
	if err := os.WriteFile(filepath.Join(f.scratch, "create-fail"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	f.create("research", "Revisar", "cuerpo")
	got := f.one()
	if got.Status != "failed" || !strings.HasPrefix(got.Error, "error: tablero bloqueado") || !strings.Contains(got.Error, redactedMark) || strings.Contains(got.Error, "sk-abc") {
		t.Fatalf("%+v", got)
	}
}

func TestStatusFromKanban(t *testing.T) {
	for kanban, want := range map[string]string{
		"triage": "queued", "todo": "queued", "scheduled": "queued", "ready": "queued",
		"running": "running", "blocked": "attention", "review": "attention",
		"done": "done", "archived": "cancelled", "otro": "",
	} {
		if got := statusFromKanban(kanban); got != want {
			t.Errorf("%s → %q (se espera %q)", kanban, got, want)
		}
	}
}

func TestTaskPollEmitsOnlyOnChange(t *testing.T) {
	f := newTaskFixture(t, true)
	f.create("research", "Revisar", "cuerpo")
	f.one()
	f.setRow("t_abc123", "todo", "")
	f.poll()
	f.poll()
	if msgs := f.take(); len(msgs) != 0 {
		t.Fatalf("sin cambios no se emite nada: %+v", msgs)
	}
	f.setRow("t_abc123", "running", "")
	f.poll()
	if got := f.one(); got.Status != "running" || got.KanbanID != "t_abc123" {
		t.Fatalf("%+v", got)
	}
	f.poll()
	if msgs := f.take(); len(msgs) != 0 {
		t.Fatalf("dos sondeos iguales no emiten: %+v", msgs)
	}
	f.setRow("t_abc123", "mystery", "")
	f.poll()
	if msgs := f.take(); len(msgs) != 0 {
		t.Fatalf("un estado desconocido se ignora: %+v", msgs)
	}
	f.setRow("t_abc123", "review", "")
	f.poll()
	if got := f.one(); got.Status != "attention" {
		t.Fatalf("%+v", got)
	}
	f.setRow("t_abc123", "done", "Listo")
	f.poll()
	if got := f.one(); got.Status != "done" || got.Result != "Listo" {
		t.Fatalf("%+v", got)
	}
	if n := f.m.trackedCount(); n != 0 {
		t.Fatalf("una tarea terminada deja de seguirse: %d", n)
	}
}

func TestTaskResultIsRedactedAndCapped(t *testing.T) {
	f := newTaskFixture(t, true)
	f.create("research", "Revisar", "cuerpo")
	f.one()
	secret := "ghp_" + strings.Repeat("A1b2", 8)
	f.setRow("t_abc123", "running", "token "+secret+" "+strings.Repeat("ñ", 20000))
	f.poll()
	got := f.one()
	if strings.Contains(got.Result, secret) || !strings.Contains(got.Result, redactedMark) {
		t.Fatalf("resultado sin redactar: %.80s", got.Result)
	}
	if n := utf8.RuneCountInString(got.Result); n > 16000 {
		t.Fatalf("resultado de %d caracteres", n)
	}
}

func TestTaskIncompatibleKanbanFailsTracked(t *testing.T) {
	f := newTaskFixture(t, true)
	f.create("research", "Revisar", "cuerpo")
	f.one()
	if _, err := f.db.Exec(`ALTER TABLE tasks DROP COLUMN result`); err != nil {
		t.Fatal(err)
	}
	f.poll()
	if got := f.one(); got.Status != "failed" || got.Error != "Versión de Hermes no compatible" {
		t.Fatalf("%+v", got)
	}
	if n := f.m.trackedCount(); n != 0 {
		t.Fatalf("%d", n)
	}
}

func TestTaskCancelArchivesByIdempotencyKey(t *testing.T) {
	f := newTaskFixture(t, false) // cancelar no depende del permiso
	f.setRow("t_xyz789", "running", "")
	f.m.handleCancel(inboundMessage{Type: "task.cancel", TaskID: testTaskID})
	f.m.wait()
	if argv := f.argv(); !reflect.DeepEqual(argv, []string{"kanban", "archive", "--", "t_xyz789", "---"}) {
		t.Fatalf("argv %q", argv)
	}
	if msgs := f.take(); len(msgs) != 0 {
		t.Fatalf("archivar no confirma hasta que kanban lo dice: %+v", msgs)
	}
	f.setRow("t_xyz789", "archived", "")
	f.poll()
	if got := f.one(); got.Status != "cancelled" || got.KanbanID != "t_xyz789" {
		t.Fatalf("%+v", got)
	}
}

func TestTaskCancelUnknownTaskIsCancelled(t *testing.T) {
	f := newTaskFixture(t, true)
	f.m.handleCancel(inboundMessage{Type: "task.cancel", TaskID: testTaskID})
	f.m.wait()
	if got := f.one(); got.Status != "cancelled" {
		t.Fatalf("%+v", got)
	}
	if argv := f.argv(); argv != nil {
		t.Fatalf("no hay nada que archivar: %q", argv)
	}
}

func TestTaskCreateResendAnswersCurrentState(t *testing.T) {
	f := newTaskFixture(t, true)
	f.create("research", "Revisar", "cuerpo")
	f.one()
	f.setRow("t_abc123", "running", "a medias")
	f.poll()
	f.one()
	f.create("research", "Revisar", "cuerpo")
	if got := f.one(); got.Status != "running" || got.KanbanID != "t_abc123" || got.Result != "a medias" {
		t.Fatalf("%+v", got)
	}
	creates := 0
	for _, arg := range f.argv() {
		if arg == "create" {
			creates++
		}
	}
	if creates != 1 {
		t.Fatalf("un reenvío de una tarea seguida no vuelve a ejecutar hermes: %d", creates)
	}
}

// Por el WebSocket: el permiso «Tareas» se anuncia y se aplica en vivo desde el panel.
func TestTaskOverWebSocketFollowsPermission(t *testing.T) {
	path := permissionsConfig(t, func(c *Config) { c.Managed = true })
	scratch := t.TempDir()
	script := filepath.Join(scratch, "hermes")
	if err := os.WriteFile(script, []byte("#!/bin/sh\ncat > /dev/null\necho '{\"id\":\"t_ws1\",\"status\":\"ready\"}'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	runSession(t, runOptions{managed: true, configPath: path}, func(c *connector) { c.tasks.hermesBin = script }, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		if hello := nextMatching(t, in, isType("hello")); hello["allowTasks"] != false {
			t.Fatalf("hello: %+v", hello)
		}
		create := map[string]any{"type": "task.create", "taskId": testTaskID, "profile": "default", "title": "Hola", "body": "cuerpo"}
		out(create)
		if res := nextMatching(t, in, isType("task.update")); res["status"] != "failed" {
			t.Fatalf("%+v", res)
		}
		perms := permissionsPayload(false, false, []string{}, false)
		perms["allowTasks"] = true
		out(map[string]any{"type": "permissions.set", "actionId": "p-1", "permissions": perms})
		if caps := nextMatching(t, in, isType("capabilities"))["data"].(map[string]any); caps["allowTasks"] != true {
			t.Fatalf("capabilities: %+v", caps)
		}
		nextMatching(t, in, isType("action.result"))
		out(create)
		if res := nextMatching(t, in, isType("task.update")); res["status"] != "queued" || res["kanbanId"] != "t_ws1" {
			t.Fatalf("%+v", res)
		}
	})
	if cfg := mustLoad(t, path); !cfg.AllowTasks {
		t.Fatalf("%+v", cfg)
	}
}

// Tras reiniciar (o perder la conexión) el Worker reenvía task.create; si la tarea ya terminó en el
// tablero, se responde desde él CON su resultado y sin volver a ejecutar hermes.
func TestTaskResendAfterRestartAnswersFinishedRowWithResult(t *testing.T) {
	f := newTaskFixture(t, true)
	f.setRow("t_abc123", "done", "RESULT_X")
	f.create("research", "Revisar", "cuerpo")
	if got := f.one(); got.Status != "done" || got.KanbanID != "t_abc123" || got.Result != "RESULT_X" {
		t.Fatalf("%+v", got)
	}
	if len(f.argv()) != 0 {
		t.Fatalf("no debía ejecutar hermes: %v", f.argv())
	}
	if f.m.trackedCount() != 0 {
		t.Fatal("una tarea terminada no se sigue")
	}
}

// kanban solo deduplica contra tareas no archivadas: reenviar la clave de una archivada crearía otra.
func TestTaskResendOfArchivedTaskDoesNotCreateDuplicate(t *testing.T) {
	f := newTaskFixture(t, true)
	f.setRow("t_abc123", "archived", "")
	f.create("research", "Revisar", "cuerpo")
	if got := f.one(); got.Status != "cancelled" || got.KanbanID != "t_abc123" {
		t.Fatalf("%+v", got)
	}
	if len(f.argv()) != 0 {
		t.Fatalf("no debía crear un duplicado: %v", f.argv())
	}
}

// Si ya hay dos filas con la misma clave (duplicado de una versión anterior), se sigue siempre la
// primera: el estado no alterna entre las dos.
func TestTaskPollPicksOneRowPerKey(t *testing.T) {
	f := newTaskFixture(t, true)
	f.create("research", "Revisar", "cuerpo")
	f.one()
	f.setRow("t_abc123", "running", "")
	if _, err := f.db.Exec(`INSERT INTO tasks (id, title, status, result, idempotency_key) VALUES ('t_dup999', 't', 'archived', '', ?)`, testTaskID); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		f.poll()
	}
	msgs := f.take()
	if len(msgs) != 1 || msgs[0].Status != "running" || msgs[0].KanbanID != "t_abc123" {
		t.Fatalf("%+v", msgs)
	}
}
