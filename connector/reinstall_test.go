package main

// «Reinstalar» desde el panel. El helper se ejecuta de verdad sobre una unidad y un sudoers temporales,
// con systemctl, visudo y runuser falsos: nunca toca el sistema.

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	oldExec    = "ExecStart=/usr/local/bin/agents-city-connector run --config /var/lib/agents-city/connector.json"
	helperFile = "/usr/local/libexec/agents-city-helper"
	oldSudoers = "# Agents City\nDefaults!" + helperFile + " !requiretty\nana ALL=(root) NOPASSWD: " + helperFile + " updates-apply, " + helperFile + " self-update *\n"
)

func oldUnit(flags string) string {
	return "[Unit]\nDescription=Agents City connector\n\n[Service]\nUser=ana\nEnvironment=HOME=/home/ana\n" + oldExec + flags + "\nRestart=always\nProtectHome=no\n"
}

type reinstallEnv struct{ dir, script, unit, sudoers string }

func newReinstallEnv(t *testing.T, unit, sudoers string) *reinstallEnv {
	t.Helper()
	data, err := os.ReadFile(helperScriptPath)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	e := &reinstallEnv{dir: dir, script: filepath.Join(dir, "helper.sh"), unit: filepath.Join(dir, "connector.service"), sudoers: filepath.Join(dir, "sudoers")}
	bin := filepath.Join(dir, "bin")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	// Un fichero `fail-<nombre>` en dir hace fallar ese programa. systemctl falla según la unidad vigente.
	for name, body := range map[string]string{
		"visudo":      "",
		"runuser":     "",
		"systemd-run": "",
		"sleep":       "",
		"systemctl":   "case \"$1\" in is-active) [ ! -e " + dir + "/fail-managed ] || ! grep -q -e --managed " + e.unit + " ;; show) echo NRestarts=0 ;; esac\nexit $?\n",
	} {
		text := "#!/bin/sh\necho \"" + name + " $*\" >> " + dir + "/calls.log\n[ ! -e " + dir + "/fail-" + name + " ] || exit 1\n" + body
		if err := os.WriteFile(filepath.Join(bin, name), []byte(text), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, tool := range []string{"env", "grep", "cp", "mv", "rm", "chmod"} {
		real, err := exec.LookPath(tool)
		if err != nil {
			t.Skipf("falta %s", tool)
		}
		if err := os.Symlink(real, filepath.Join(bin, tool)); err != nil {
			t.Fatal(err)
		}
	}
	text := string(data)
	for from, to := range map[string]string{
		"HELPER_PATH=/usr/sbin:/usr/bin:/sbin:/bin\n":                   "HELPER_PATH=" + bin + "\n",
		"UNIT_FILE=/etc/systemd/system/agents-city-connector.service\n": "UNIT_FILE=" + e.unit + "\n",
		"SUDOERS_FILE=/etc/sudoers.d/agents-city\n":                     "SUDOERS_FILE=" + e.sudoers + "\n",
	} {
		if !strings.Contains(text, from) {
			t.Fatalf("el helper debe conservar la línea %q", from)
		}
		text = strings.Replace(text, from, to, 1)
	}
	for path, content := range map[string]string{e.script: text, e.unit: unit, e.sudoers: sudoers} {
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return e
}

func (e *reinstallEnv) run(t *testing.T, arg string) (string, int) {
	t.Helper()
	cmd := exec.Command("/bin/sh", e.script, "self-update", arg)
	cmd.Env = []string{"PATH=/no/existe"}
	out, err := cmd.CombinedOutput()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return string(out), exitErr.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return string(out), 0
}

func (e *reinstallEnv) fail(t *testing.T, name string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(e.dir, "fail-"+name), nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

func readText(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// Nada cambió y no quedan restos que un paso posterior pudiera usar.
func (e *reinstallEnv) assertUntouched(t *testing.T, unit, sudoers string) {
	t.Helper()
	if got := readText(t, e.unit); got != unit {
		t.Errorf("la unidad cambió:\n%s", got)
	}
	if got := readText(t, e.sudoers); got != sudoers {
		t.Errorf("el sudoers cambió:\n%s", got)
	}
	for _, path := range []string{e.unit, e.sudoers} {
		for _, suffix := range []string{".new", ".prev"} {
			if _, err := os.Stat(path + suffix); err == nil {
				t.Errorf("queda %s%s", filepath.Base(path), suffix)
			}
		}
	}
}

func TestHelperManagedConvertsOldInstall(t *testing.T) {
	e := newReinstallEnv(t, oldUnit(" --allow-pty --allow-actions=true"), oldSudoers)
	if out, code := e.run(t, "managed"); code != 0 {
		t.Fatalf("%d %s", code, out)
	}
	if got, want := readText(t, e.unit), oldUnit(" --managed"); got != want {
		t.Errorf("unidad:\n%s", got)
	}
	want := "# Agents City\nDefaults!" + helperFile + " !requiretty\nana ALL=(root) NOPASSWD: " + helperFile + "\n"
	if got := readText(t, e.sudoers); got != want {
		t.Errorf("sudoers:\n%s", got)
	}
	if info, _ := os.Stat(e.sudoers); info.Mode().Perm() != 0o440 {
		t.Errorf("modo del sudoers: %v", info.Mode())
	}
	calls := readText(t, filepath.Join(e.dir, "calls.log"))
	for _, want := range []string{
		"runuser -u ana -- /usr/local/bin/agents-city-connector permissions --managed --keep --config /var/lib/agents-city/connector.json --allow-pty --allow-actions",
		"systemd-run --quiet --collect --on-active=3 --unit=agents-city-reinstall /bin/sh " + helperFile + " self-update managed-finish",
	} {
		if !strings.Contains(calls, want) {
			t.Errorf("falta %q en:\n%s", want, calls)
		}
	}
	if strings.Contains(calls, "systemctl restart") {
		t.Error("no debe reiniciar en el acto: mataría a quien lo pidió")
	}

	if out, code := e.run(t, "managed-finish"); code != 0 {
		t.Fatalf("%d %s", code, out)
	}
	e.assertUntouched(t, oldUnit(" --managed"), want)
	// Repetirlo no cambia nada.
	if out, code := e.run(t, "managed"); code != 0 || !strings.Contains(out, "ya se gestiona") {
		t.Errorf("%d %s", code, out)
	}
	e.assertUntouched(t, oldUnit(" --managed"), want)
}

func TestHelperManagedKeepsRootInstall(t *testing.T) {
	unit := strings.Replace(oldUnit(" --allow-root --allow-actions=true"), "User=ana", "User=root", 1)
	e := newReinstallEnv(t, unit, strings.Replace(oldSudoers, "ana ALL", "root ALL", 1))
	if out, code := e.run(t, "managed"); code != 0 {
		t.Fatalf("%d %s", code, out)
	}
	if !strings.Contains(readText(t, e.unit), oldExec+" --allow-root --managed\n") {
		t.Error(readText(t, e.unit))
	}
}

func TestHelperManagedRollsBackWhenServiceDies(t *testing.T) {
	unit := oldUnit(" --allow-actions=true")
	e := newReinstallEnv(t, unit, oldSudoers)
	e.fail(t, "managed")
	if out, code := e.run(t, "managed"); code != 0 {
		t.Fatalf("%d %s", code, out)
	}
	if out, code := e.run(t, "managed-finish"); code != 70 || !strings.Contains(out, "configuración anterior") {
		t.Fatalf("%d %s", code, out)
	}
	e.assertUntouched(t, unit, oldSudoers)
	if calls := readText(t, filepath.Join(e.dir, "calls.log")); strings.Count(calls, "systemctl restart") != 2 {
		t.Errorf("debe volver a arrancar con lo anterior:\n%s", calls)
	}
}

// Ataque: quien controle el connector (o el panel) no puede abrir un servidor que el host bloqueó.
func TestHelperManagedRefusesLockedHost(t *testing.T) {
	unit := "# agents-city-mode: locked\n" + oldUnit(" --allow-actions=true")
	e := newReinstallEnv(t, unit, oldSudoers)
	if out, code := e.run(t, "managed"); code != 70 || !strings.Contains(out, "--locked") {
		t.Fatalf("%d %s", code, out)
	}
	e.assertUntouched(t, unit, oldSudoers)
	// Tampoco recuperando una copia anterior al bloqueo, aunque el servicio se caiga.
	for _, path := range []string{e.unit, e.sudoers} {
		if err := os.WriteFile(path+".prev", []byte("copia sin bloqueo"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	e.fail(t, "systemctl")
	if _, code := e.run(t, "managed-finish"); code != 70 {
		t.Fatalf("código %d", code)
	}
	e.assertUntouched(t, unit, oldSudoers)
}

// Ataque: el usuario del servicio retiene `permissions` (es dueño del directorio) mientras el host reinstala con --locked.
func TestHelperManagedRechecksLockAfterUserStep(t *testing.T) {
	e := newReinstallEnv(t, oldUnit(" --allow-actions=true"), oldSudoers)
	locked := "# agents-city-mode: locked\n" + oldUnit(" --allow-actions=true")
	stub := "#!/bin/sh\nprintf '%s' '" + locked + "' > " + e.unit + "\n"
	if err := os.WriteFile(filepath.Join(e.dir, "bin", "runuser"), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, code := e.run(t, "managed"); code != 70 || !strings.Contains(out, "--locked") {
		t.Fatalf("%d %s", code, out)
	}
	e.assertUntouched(t, locked, oldSudoers)
}

func TestHelperManagedLeavesUnknownSetupsAlone(t *testing.T) {
	good := oldUnit(" --allow-actions=true")
	for name, tc := range map[string]struct{ unit, sudoers, fail string }{
		"flag desconocido":       {oldUnit(" --allow-actions=true --hermes-home /x"), oldSudoers, ""},
		"otro binario":           {strings.Replace(good, "/usr/local/bin/", "/opt/", 1), oldSudoers, ""},
		"dos ExecStart":          {good + oldExec + "\n", oldSudoers, ""},
		"sin usuario":            {strings.Replace(good, "User=ana\n", "", 1), oldSudoers, ""},
		"usuario raro":           {strings.Replace(good, "User=ana", "User=ana ALL", 1), oldSudoers, ""},
		"sudoers de otro":        {good, strings.Replace(oldSudoers, "ana ALL", "eva ALL", 1), ""},
		"sudoers con más reglas": {good, oldSudoers + "ana ALL=(ALL) ALL\n", ""},
		"visudo lo rechaza":      {good, oldSudoers, "visudo"},
		"permisos no guardados":  {good, oldSudoers, "runuser"},
		"sin reinicio":           {good, oldSudoers, "systemd-run"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newReinstallEnv(t, tc.unit, tc.sudoers)
			if tc.fail != "" {
				e.fail(t, tc.fail)
			}
			if out, code := e.run(t, "managed"); code != 70 {
				t.Errorf("%d %s", code, out)
			}
			e.assertUntouched(t, tc.unit, tc.sudoers)
		})
	}
}

func TestHelperManagedFinishWithoutPendingChange(t *testing.T) {
	unit := oldUnit(" --allow-actions=true")
	e := newReinstallEnv(t, unit, oldSudoers)
	if out, code := e.run(t, "managed-finish"); code != 0 {
		t.Fatalf("%d %s", code, out)
	}
	if _, err := os.Stat(filepath.Join(e.dir, "calls.log")); err == nil {
		t.Error("sin cambio pendiente no debe reiniciar nada")
	}
	e.assertUntouched(t, unit, oldSudoers)
}

func TestReinstallMessage(t *testing.T) {
	ask := func(t *testing.T, allow bool, opts func(*ActionManager), reply cmdResult) (map[string]any, *fakeRunner) {
		t.Helper()
		m := newTestManager(t, allow)
		withBinaries(m, "sudo")
		runner := &fakeRunner{reply: func(string, []string) cmdResult { return reply }}
		m.run = runner.run
		if opts != nil {
			opts(m)
		}
		col := newMsgCollector()
		m.attach(col.send)
		m.startReinstall("r-1")
		return col.waitFor(t, isResult("r-1")), runner
	}
	res, runner := ask(t, true, nil, cmdResult{Stdout: []byte("servidor preparado\n")})
	if res["status"] != "ok" || res["summary"] != "servidor preparado" {
		t.Errorf("%+v", res)
	}
	if calls := runner.called(); len(calls) != 1 || !strings.HasSuffix(strings.Join(calls[0].Args, " "), " self-update managed") {
		t.Errorf("%+v", calls)
	}
	if res, _ = ask(t, true, nil, cmdResult{Code: 70, Stderr: []byte("se instaló con --locked\n")}); res["status"] != "failed" || !strings.Contains(res["summary"].(string), "--locked") {
		t.Errorf("%+v", res)
	}
	if res, runner = ask(t, false, nil, cmdResult{}); res["status"] != "rejected" || len(runner.called()) != 0 {
		t.Errorf("sin acciones: %+v", res)
	}
	if res, runner = ask(t, true, func(m *ActionManager) { m.acquire() }, cmdResult{}); res["status"] != "rejected" || len(runner.called()) != 0 {
		t.Errorf("con otra acción en curso: %+v", res)
	}
}

func TestReinstallRejectedWhenAlreadyManaged(t *testing.T) {
	runSession(t, runOptions{managed: true, allowActions: true, configPath: permissionsConfig(t, nil)}, nil, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		out(map[string]any{"type": "connector.reinstall", "actionId": "r-1"})
		if res := nextMatching(t, in, isType("action.result")); res["actionId"] != "r-1" || res["status"] != "rejected" {
			t.Fatalf("%+v", res)
		}
	})
}
