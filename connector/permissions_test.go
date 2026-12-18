package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func permissionsConfig(t *testing.T, mutate func(*Config)) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "connector.json")
	cfg := Config{URL: "https://agents.example.com", ConnectorID: "c-1", Secret: "secret-abc"}
	if mutate != nil {
		mutate(&cfg)
	}
	if err := saveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	return path
}

func mustLoad(t *testing.T, path string) Config {
	t.Helper()
	cfg, err := loadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func permissionsPayload(actions, pty bool, roots []string, write bool) map[string]any {
	return map[string]any{"allowActions": actions, "allowPty": pty, "fileRoots": roots, "filesWrite": write, "allowTasks": false}
}

func isType(kind string) func(map[string]any) bool {
	return func(m map[string]any) bool { return m["type"] == kind }
}

func TestDecodePermissionsIsStrict(t *testing.T) {
	many := make([]string, maxFileRoots+1)
	for i := range many {
		many[i] = "/srv/" + strings.Repeat("a", i+1)
	}
	tooMany, _ := json.Marshal(permissionsPayload(true, false, many, false))
	for name, raw := range map[string]string{
		"ausente":            ``,
		"null":               `null`,
		"falta un campo":     `{"allowActions":true,"allowPty":false,"fileRoots":[],"allowTasks":false}`,
		"sin allowTasks":     `{"allowActions":true,"allowPty":false,"fileRoots":[],"filesWrite":false}`,
		"allowTasks null":    `{"allowActions":true,"allowPty":false,"fileRoots":[],"filesWrite":false,"allowTasks":null}`,
		"campo desconocido":  `{"allowActions":true,"allowPty":false,"fileRoots":[],"filesWrite":false,"root":true}`,
		"tipo incorrecto":    `{"allowActions":"true","allowPty":false,"fileRoots":[],"filesWrite":false,"allowTasks":false}`,
		"raíces null":        `{"allowActions":true,"allowPty":false,"fileRoots":null,"filesWrite":false,"allowTasks":false}`,
		"datos detrás":       `{"allowActions":true,"allowPty":false,"fileRoots":[],"filesWrite":false,"allowTasks":false}{}`,
		"relativa":           `{"allowActions":true,"allowPty":false,"fileRoots":["srv"],"filesWrite":false,"allowTasks":false}`,
		"puntos":             `{"allowActions":true,"allowPty":false,"fileRoots":["/srv/../etc"],"filesWrite":false,"allowTasks":false}`,
		"coma":               `{"allowActions":true,"allowPty":false,"fileRoots":["/srv,/etc"],"filesWrite":false,"allowTasks":false}`,
		"raíz con otras":     `{"allowActions":true,"allowPty":false,"fileRoots":["/","/srv"],"filesWrite":false,"allowTasks":false}`,
		"raíz disfrazada":    `{"allowActions":true,"allowPty":false,"fileRoots":["//"],"filesWrite":false,"allowTasks":false}`,
		"ficheros sin actos": `{"allowActions":false,"allowPty":false,"fileRoots":["/srv"],"filesWrite":false,"allowTasks":false}`,
		"escribir sin raíz":  `{"allowActions":true,"allowPty":false,"fileRoots":[],"filesWrite":true,"allowTasks":false}`,
		"demasiadas":         string(tooMany),
	} {
		if _, err := decodePermissions(json.RawMessage(raw)); err == nil {
			t.Errorf("%s: debía rechazarse", name)
		}
	}
	got, err := decodePermissions(json.RawMessage(`{"allowActions":true,"allowPty":true,"fileRoots":["/srv/app/","/srv/app"],"filesWrite":true,"allowTasks":true}`))
	want := Permissions{AllowActions: true, AllowPty: true, FileRoots: []string{"/srv/app"}, FilesWrite: true, AllowTasks: true}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v %v", got, err)
	}
	if got, err := decodePermissions(json.RawMessage(`{"allowActions":true,"allowPty":false,"fileRoots":["/"],"filesWrite":false,"allowTasks":false}`)); err != nil || !reflect.DeepEqual(got.FileRoots, []string{"/"}) {
		t.Fatalf("la raíz sola es «todo el sistema»: %+v %v", got, err)
	}
}

// Caso de ataque: un Worker comprometido no puede ampliar permisos en un servidor instalado con --locked.
func TestPermissionsSetRejectedWhenNotManaged(t *testing.T) {
	path := permissionsConfig(t, func(c *Config) { c.Managed = true }) // la marca del fichero no concede nada
	before, _ := os.ReadFile(path)
	runSession(t, runOptions{configPath: path}, nil, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		if hello := nextMatching(t, in, isType("hello")); hello["managed"] != false {
			t.Fatalf("hello: %+v", hello)
		}
		out(map[string]any{"type": "permissions.set", "actionId": "p-1", "permissions": permissionsPayload(true, true, []string{"/"}, true)})
		if res := nextMatching(t, in, isType("action.result")); res["actionId"] != "p-1" || res["status"] != "rejected" {
			t.Fatalf("%+v", res)
		}
		out(map[string]any{"type": "action", "actionId": "a-1", "action": "proc.list", "args": nil})
		if res := nextMatching(t, in, isType("action.result")); res["status"] != "rejected" {
			t.Fatalf("las acciones siguen cerradas: %+v", res)
		}
	})
	if after, _ := os.ReadFile(path); !bytes.Equal(before, after) {
		t.Fatal("un rechazo no debe tocar la configuración")
	}
}

func TestPermissionsSetAppliesLiveAndPersists(t *testing.T) {
	path := permissionsConfig(t, func(c *Config) { c.Managed = true })
	root := t.TempDir()
	runSession(t, runOptions{managed: true, configPath: path}, nil, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		hello := nextMatching(t, in, isType("hello"))
		if roots, ok := hello["fileRoots"].([]any); hello["managed"] != true || hello["allowActions"] != false || hello["allowPty"] != false || !ok || len(roots) != 0 {
			t.Fatalf("hello: %+v", hello)
		}
		out(map[string]any{"type": "permissions.set", "actionId": "p-1", "permissions": permissionsPayload(true, true, []string{root}, true)})
		caps := nextMatching(t, in, isType("capabilities"))["data"].(map[string]any)
		if caps["allowActions"] != true || caps["allowPty"] != true || caps["filesWrite"] != true || caps["managed"] != true || !reflect.DeepEqual(caps["fileRoots"], []any{root}) {
			t.Fatalf("capabilities: %+v", caps)
		}
		if res := nextMatching(t, in, isType("action.result")); res["actionId"] != "p-1" || res["status"] != "ok" {
			t.Fatalf("%+v", res)
		}
		out(map[string]any{"type": "action", "actionId": "a-1", "action": "storage.list", "args": map[string]any{"path": root}})
		if res := nextMatching(t, in, isType("action.result")); res["status"] != "ok" {
			t.Fatalf("la carpeta queda abierta sin reiniciar: %+v", res)
		}
		out(map[string]any{"type": "pty.open", "sessionId": "s-1", "cols": 80, "rows": 24})
		nextMatching(t, in, isType("pty.opened"))

		out(map[string]any{"type": "permissions.set", "actionId": "p-2", "permissions": permissionsPayload(false, false, []string{}, false)})
		nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "pty.exit" && m["sessionId"] == "s-1" })
		out(map[string]any{"type": "pty.open", "sessionId": "s-2", "cols": 80, "rows": 24})
		nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "error" && m["sessionId"] == "s-2" })
		out(map[string]any{"type": "action", "actionId": "a-2", "action": "proc.list", "args": nil})
		if res := nextMatching(t, in, func(m map[string]any) bool { return m["actionId"] == "a-2" }); res["status"] != "rejected" {
			t.Fatalf("%+v", res)
		}
	})
	if cfg := mustLoad(t, path); cfg.AllowActions || cfg.AllowPty || len(cfg.AllowFiles) != 0 || cfg.AllowFilesWrite || !cfg.Managed || cfg.Secret != "secret-abc" {
		t.Fatalf("%+v", cfg)
	}
}

// Si no se puede guardar, no se aplica: lo que anuncia el panel debe sobrevivir a un reinicio.
func TestPermissionsSetNotAppliedWhenConfigCannotBeSaved(t *testing.T) {
	blocked := filepath.Join(t.TempDir(), "fichero")
	if err := os.WriteFile(blocked, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	runSession(t, runOptions{managed: true, configPath: filepath.Join(blocked, "connector.json")}, nil, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		out(map[string]any{"type": "permissions.set", "actionId": "p-1", "permissions": permissionsPayload(true, true, []string{}, false)})
		if res := nextMatching(t, in, isType("action.result")); res["status"] != "failed" {
			t.Fatalf("%+v", res)
		}
		out(map[string]any{"type": "action", "actionId": "a-1", "action": "proc.list", "args": nil})
		if res := nextMatching(t, in, isType("action.result")); res["status"] != "rejected" {
			t.Fatalf("%+v", res)
		}
	})
}

func TestManagedOptionsFailClosed(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	for name, cfg := range map[string]Config{
		"permisos guardados antes del modo gestionado": {AllowActions: true, AllowFilesAll: true, AllowFilesWrite: true},
		"configuración incoherente":                    {Managed: true, AllowActions: true, AllowPty: true, AllowFiles: []string{"relativa"}},
	} {
		got := managedOptions(cfg, runOptions{}, "/x", logger)
		if !got.managed || got.allowActions || got.allowPty || len(got.allowFiles) != 0 || got.allowFilesWrite {
			t.Errorf("%s: todo debe empezar apagado: %+v", name, got)
		}
	}
	got := managedOptions(Config{Managed: true, AllowActions: true, AllowPty: true, AllowFilesAll: true}, runOptions{}, "/x", logger)
	if !got.allowActions || !got.allowPty || !reflect.DeepEqual(got.allowFiles, []string{"/"}) || got.allowFilesWrite || got.allowTasks {
		t.Fatalf("%+v", got)
	}
	if got := managedOptions(Config{AllowTasks: true}, runOptions{}, "/x", logger); got.allowTasks {
		t.Fatalf("sin modo gestionado no se heredan las tareas: %+v", got)
	}
}

// save y announce: el permiso «Tareas» fijado desde el panel sobrevive a un reinicio.
func TestAllowTasksPersistsAcrossRestart(t *testing.T) {
	path := permissionsConfig(t, func(c *Config) { c.Managed = true })
	store := newPermissionStore(mustLoad(t, path), runOptions{managed: true, configPath: path})
	if _, fields := store.announce(); fields.AllowTasks {
		t.Fatal("las tareas empiezan apagadas")
	}
	if err := store.save(Permissions{AllowTasks: true}); err != nil {
		t.Fatal(err)
	}
	if _, fields := store.announce(); !fields.AllowTasks {
		t.Fatal("announce no refleja el cambio")
	}
	cfg := mustLoad(t, path)
	opts := managedOptions(cfg, runOptions{}, path, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if !cfg.AllowTasks || !opts.allowTasks {
		t.Fatalf("%+v %+v", cfg, opts)
	}
	if _, fields := newPermissionStore(cfg, opts).announce(); !fields.AllowTasks {
		t.Fatal("tras reiniciar se anuncia apagado")
	}
}

func TestPermissionsCommand(t *testing.T) {
	run := func(args ...string) (int, string) {
		var out, errOut bytes.Buffer
		code := runCLI(append([]string{"permissions", "--allow-root"}, args...), &out, &errOut)
		return code, errOut.String()
	}
	legacy := func(c *Config) { c.AllowActions, c.AllowFilesAll, c.AllowFilesWrite = true, true, true }

	// De una instalación anterior al modo gestionado no se hereda nada en silencio.
	path := permissionsConfig(t, legacy)
	if code, msg := run("--managed", "--config", path); code != exitOK {
		t.Fatal(msg)
	}
	if cfg := mustLoad(t, path); !cfg.Managed || cfg.AllowActions || cfg.AllowFilesAll || cfg.AllowFilesWrite || cfg.AllowPty {
		t.Fatalf("%+v", cfg)
	}
	// Los flags son el estado inicial…
	if code, msg := run("--managed", "--config", path, "--allow-actions", "--allow-pty", "--allow-files=/srv/app"); code != exitOK {
		t.Fatal(msg)
	}
	want := mustLoad(t, path)
	if !want.AllowActions || !want.AllowPty || !reflect.DeepEqual(want.AllowFiles, []string{"/srv/app"}) {
		t.Fatalf("%+v", want)
	}
	// …y una reinstalación sin flags conserva lo que fijó el panel.
	if code, msg := run("--managed", "--config", path); code != exitOK {
		t.Fatal(msg)
	}
	if got := mustLoad(t, path); !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
	// Con flags, el comando fija el estado completo: las tareas (sin flag propio) quedan apagadas.
	tasksOn := permissionsConfig(t, func(c *Config) { c.Managed, c.AllowTasks = true, true })
	if code, msg := run("--managed", "--config", tasksOn, "--allow-actions"); code != exitOK {
		t.Fatal(msg)
	}
	if cfg := mustLoad(t, tasksOn); cfg.AllowTasks || !cfg.AllowActions {
		t.Fatalf("%+v", cfg)
	}
	// Volver a --locked no arrastra lo activado desde el panel.
	if code, msg := run("--locked", "--config", path); code != exitOK {
		t.Fatal(msg)
	}
	if cfg := mustLoad(t, path); cfg.Managed || cfg.AllowActions || cfg.AllowPty || len(cfg.AllowFiles) != 0 {
		t.Fatalf("%+v", cfg)
	}
	for name, args := range map[string][]string{
		"sin modo":             {"--config", path},
		"los dos modos":        {"--managed", "--locked", "--config", path},
		"ficheros sin actos":   {"--managed", "--config", path, "--allow-files=/srv"},
		"todo y una carpeta":   {"--managed", "--config", path, "--allow-actions", "--allow-files=/srv", "--allow-files-all"},
		"escribir sin carpeta": {"--managed", "--config", path, "--allow-actions", "--allow-files-write"},
	} {
		if code, _ := run(args...); code != exitUsage {
			t.Errorf("%s: código %d", name, code)
		}
	}
}

func TestRunManagedRejectsAllowFlags(t *testing.T) {
	path := permissionsConfig(t, nil)
	for _, flag := range []string{"--allow-actions", "--allow-pty", "--allow-files=/srv", "--allow-files-all", "--allow-files-write"} {
		var errOut bytes.Buffer
		if code := runCLI([]string{"run", "--allow-root", "--managed", "--config", path, flag}, io.Discard, &errOut); code != exitUsage || !strings.Contains(errOut.String(), "--managed") {
			t.Errorf("%s: %d %s", flag, code, errOut.String())
		}
	}
}

// Una carpeta que es un enlace a / no se abre, así que tampoco puede darse por confirmada.
func TestPermissionsSetRejectsLinkToWholeSystem(t *testing.T) {
	path := permissionsConfig(t, func(c *Config) { c.Managed = true })
	link := filepath.Join(t.TempDir(), "enlace")
	if err := os.Symlink("/", link); err != nil {
		t.Fatal(err)
	}
	runSession(t, runOptions{managed: true, configPath: path}, nil, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		out(map[string]any{"type": "permissions.set", "actionId": "p-1", "permissions": permissionsPayload(true, false, []string{link}, false)})
		if res := nextMatching(t, in, isType("action.result")); res["status"] != "rejected" {
			t.Fatalf("%+v", res)
		}
	})
	if cfg := mustLoad(t, path); cfg.AllowActions || len(cfg.AllowFiles) != 0 {
		t.Fatalf("%+v", cfg)
	}
}

// --keep pasa a gestionado sin perder nada: es lo que usa «Reinstalar» desde el panel.
func TestPermissionsKeepPreservesFolders(t *testing.T) {
	run := func(args ...string) (int, string) {
		var out, errOut bytes.Buffer
		return runCLI(append([]string{"permissions", "--allow-root", "--managed", "--keep"}, args...), &out, &errOut), errOut.String()
	}
	for name, tc := range map[string]struct {
		before func(*Config)
		flags  []string
		want   Permissions
	}{
		"carpetas y terminal": {func(c *Config) { c.AllowFiles, c.AllowFilesWrite = []string{"/srv/app"}, true }, []string{"--allow-actions", "--allow-pty"}, Permissions{true, true, []string{"/srv/app"}, true, false}},
		"todo el sistema":     {func(c *Config) { c.AllowFilesAll = true }, []string{"--allow-actions"}, Permissions{true, false, []string{"/"}, false, false}},
		"sin acciones":        {func(c *Config) { c.AllowFilesAll, c.AllowFilesWrite, c.AllowActions = true, true, true }, nil, Permissions{}},
		"tareas del panel":    {func(c *Config) { c.Managed, c.AllowTasks = true, true }, nil, Permissions{AllowTasks: true}},
	} {
		path := permissionsConfig(t, tc.before)
		if code, msg := run(append([]string{"--config", path}, tc.flags...)...); code != exitOK {
			t.Fatalf("%s: %s", name, msg)
		}
		cfg := mustLoad(t, path)
		opts := managedOptions(cfg, runOptions{}, path, slog.New(slog.NewTextHandler(io.Discard, nil)))
		got := Permissions{opts.allowActions, opts.allowPty, opts.allowFiles, opts.allowFilesWrite, opts.allowTasks}
		if !cfg.Managed || cfg.Secret != "secret-abc" || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: %+v (se espera %+v)", name, got, tc.want)
		}
	}
	path := permissionsConfig(t, nil)
	if code, _ := run("--config", path, "--allow-actions", "--allow-files=/srv"); code != exitUsage {
		t.Errorf("--keep con --allow-files: %d", code)
	}
}
