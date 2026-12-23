package main

// Pruebas del helper privilegiado scripts/agents-city-helper.sh. Se ejecuta con un PATH FALSO
// (binarios de pega que solo anotan la llamada): nada peligroso corre de verdad.

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const helperScriptPath = "../scripts/agents-city-helper.sh"

type helperEnv struct {
	script string // copia del script con el PATH fijo apuntando a los stubs
	bin    string
	log    string
}

// newHelperEnv prepara stubs para los binarios que el helper puede invocar. El script fija su
// PATH (no lo hereda): la prueba sustituye solo esa línea, en una copia.
func newHelperEnv(t *testing.T, binaries ...string) *helperEnv {
	t.Helper()
	original, err := os.ReadFile(helperScriptPath)
	if err != nil {
		t.Fatalf("no se pudo leer el helper: %v", err)
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "calls.log")
	for _, name := range binaries {
		stub := "#!/bin/sh\nprintf '%s|' \"" + name + "\" >> '" + logPath + "'\nprintf '%s ' \"$@\" >> '" + logPath + "'\nprintf '|DF=%s|EVIL=%s\\n' \"${DEBIAN_FRONTEND:-}\" \"${EVIL:-}\" >> '" + logPath + "'\n"
		if err := os.WriteFile(filepath.Join(bin, name), []byte(stub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, tool := range []string{"env"} { // herramientas reales que el helper necesita
		real, err := exec.LookPath(tool)
		if err != nil {
			t.Skipf("falta %s: %v", tool, err)
		}
		if err := os.Symlink(real, filepath.Join(bin, tool)); err != nil {
			t.Fatal(err)
		}
	}
	text := string(original)
	const fixed = "HELPER_PATH=/usr/sbin:/usr/bin:/sbin:/bin"
	if !strings.Contains(text, fixed+"\n") {
		t.Fatalf("el helper debe fijar su PATH con la línea exacta %q", fixed)
	}
	text = strings.Replace(text, fixed+"\n", "HELPER_PATH="+bin+"\n", 1)
	script := filepath.Join(dir, "helper.sh")
	if err := os.WriteFile(script, []byte(text), 0o755); err != nil {
		t.Fatal(err)
	}
	return &helperEnv{script: script, bin: bin, log: logPath}
}

func (h *helperEnv) run(t *testing.T, extraEnv []string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command("/bin/sh", append([]string{h.script}, args...)...)
	cmd.Env = append([]string{"PATH=/definitely/not/here", "HOME=/nonexistent"}, extraEnv...)
	out, err := cmd.CombinedOutput()
	code := 0
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code = exitErr.ExitCode()
	} else if err != nil {
		t.Fatalf("no se pudo ejecutar el helper: %v", err)
	}
	return string(out), code
}

func (h *helperEnv) calls(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(h.log)
	if errors.Is(err, os.ErrNotExist) {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestHelperScriptSyntaxAndShape(t *testing.T) {
	data, err := os.ReadFile(helperScriptPath)
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	if !strings.HasPrefix(text, "#!/bin/sh\n") || !strings.Contains(text, "set -eu") {
		t.Fatal("el helper debe ser POSIX sh con set -eu")
	}
	var code []string
	for _, line := range strings.Split(text, "\n") {
		if !strings.HasPrefix(strings.TrimSpace(line), "#") {
			code = append(code, line)
		}
	}
	body := strings.Join(code, "\n")
	for _, banned := range []string{"eval ", "bash", "sh -c"} {
		if strings.Contains(body, banned) {
			t.Fatalf("el helper no debe usar %q", banned)
		}
	}
	if out, err := exec.Command("/bin/sh", "-n", helperScriptPath).CombinedOutput(); err != nil {
		t.Fatalf("sh -n: %v %s", err, out)
	}
}

func TestHelperRejectsHostileArguments(t *testing.T) {
	h := newHelperEnv(t, "apt-get", "dnf", "pacman", "systemctl", "reboot")
	marker := filepath.Join(t.TempDir(), "pwned")
	cases := [][]string{
		nil,
		{""},
		{"desconocido"},
		{"updates-apply", "extra"},
		{"reboot", "now"},
		{"shutdown", "now"},
		{"shutdown", "-r"},
		{"poweroff"},
		{"shutdown;reboot"},
		{"kill"},
		{"kill", "123"},
		{"kill", "", "TERM"},
		{"kill", "123", ""},
		{"kill", "; rm -rf /", "TERM"},
		{"kill", "$(touch " + marker + ")", "TERM"},
		{"kill", "`touch " + marker + "`", "TERM"},
		{"kill", "1 2", "TERM"},
		{"kill", "-1", "TERM"},
		{"kill", "0", "TERM"},
		{"kill", "00", "TERM"},
		{"kill", "1", "TERM"},
		{"kill", "2", "TERM"}, // kthreadd
		{"kill", "12345678901234567890", "TERM"},
		{"kill", "123", "STOP"},
		{"kill", "123", "term"},
		{"kill", "123", "TERM; reboot"},
		{"kill", "123", "9"},
		{"kill", "123", "-s"},
		{"kill", "123", "TERM", "KILL"},
		{"kill", strconv.Itoa(os.Getppid()), "TERM"}, // su padre (el connector en el uso real)
		{"updates-apply;reboot"},
		{"-c", "touch " + marker},
		{"kill", "*", "TERM"},
		{"kill", "1*", "TERM"},
	}
	for _, args := range cases {
		out, code := h.run(t, nil, args...)
		if code == 0 {
			t.Errorf("%q debía rechazarse (salida %q)", args, out)
		}
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("un argumento hostil ejecutó código")
	}
	if got := h.calls(t); got != "" {
		t.Fatalf("los argumentos hostiles no deben llamar a nada, se llamó: %q", got)
	}
}

func TestHelperUsageErrorsExit64(t *testing.T) {
	h := newHelperEnv(t, "apt-get")
	for _, args := range [][]string{nil, {"desconocido"}, {"kill", "1 2", "TERM"}, {"updates-apply", "x"}} {
		out, code := h.run(t, nil, args...)
		if code != 64 || strings.TrimSpace(out) == "" {
			t.Errorf("%q: código %d salida %q (se espera 64 con mensaje)", args, code, out)
		}
	}
}

func TestHelperUpdatesApplyApt(t *testing.T) {
	h := newHelperEnv(t, "apt-get", "dnf", "pacman")
	out, code := h.run(t, []string{"EVIL=1", "LD_PRELOAD=/nonexistent.so", "DEBIAN_FRONTEND=dialog"}, "updates-apply")
	if code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	lines := strings.Split(strings.TrimSpace(h.calls(t)), "\n")
	if len(lines) != 2 || !strings.HasPrefix(lines[0], "apt-get|update ") || !strings.HasPrefix(lines[1], "apt-get|-y upgrade ") {
		t.Fatalf("llamadas: %q", lines)
	}
	for _, l := range lines {
		if !strings.Contains(l, "DF=noninteractive") || !strings.Contains(l, "EVIL=\n") && !strings.HasSuffix(l, "EVIL=") {
			t.Fatalf("el helper debe ignorar el entorno y fijar DEBIAN_FRONTEND: %q", l)
		}
	}
}

func TestHelperUpdatesApplyDnfAndPacman(t *testing.T) {
	h := newHelperEnv(t, "dnf")
	if out, code := h.run(t, nil, "updates-apply"); code != 0 || !strings.HasPrefix(h.calls(t), "dnf|-y upgrade ") {
		t.Fatalf("dnf: %d %s %q", code, out, h.calls(t))
	}
	h = newHelperEnv(t, "pacman")
	if out, code := h.run(t, nil, "updates-apply"); code != 0 || !strings.HasPrefix(h.calls(t), "pacman|-Syu --noconfirm ") {
		t.Fatalf("pacman: %d %s %q", code, out, h.calls(t))
	}
	h = newHelperEnv(t)
	if _, code := h.run(t, nil, "updates-apply"); code == 0 {
		t.Fatal("sin gestor de paquetes debe fallar")
	}
}

func TestHelperReboot(t *testing.T) {
	h := newHelperEnv(t, "systemctl")
	if out, code := h.run(t, nil, "reboot"); code != 0 || !strings.HasPrefix(h.calls(t), "systemctl|reboot ") {
		t.Fatalf("%d %s %q", code, out, h.calls(t))
	}
	h = newHelperEnv(t, "reboot")
	if out, code := h.run(t, nil, "reboot"); code != 0 || !strings.HasPrefix(h.calls(t), "reboot|") {
		t.Fatalf("%d %s %q", code, out, h.calls(t))
	}
}

func TestHelperShutdown(t *testing.T) {
	h := newHelperEnv(t, "systemctl")
	if out, code := h.run(t, nil, "shutdown"); code != 0 || !strings.HasPrefix(h.calls(t), "systemctl|poweroff ") {
		t.Fatalf("%d %s %q", code, out, h.calls(t))
	}
	h = newHelperEnv(t, "poweroff")
	if out, code := h.run(t, nil, "shutdown"); code != 0 || !strings.HasPrefix(h.calls(t), "poweroff|") {
		t.Fatalf("%d %s %q", code, out, h.calls(t))
	}
	h = newHelperEnv(t)
	if _, code := h.run(t, nil, "shutdown"); code == 0 {
		t.Fatal("sin systemctl ni poweroff debe fallar")
	}
}

func TestHelperInstallClamavIsIdempotentAndClosed(t *testing.T) {
	// Con clamscan presente no se instala nada: sale 0 y lo dice.
	h := newHelperEnv(t, "clamscan", "apt-get", "dnf", "pacman")
	out, code := h.run(t, nil, "install-clamav")
	if code != 0 || !strings.Contains(out, "ya") {
		t.Fatalf("idempotente: código %d salida %q", code, out)
	}
	if got := h.calls(t); got != "" {
		t.Fatalf("no debía llamar a ningún gestor: %q", got)
	}
	// Cualquier argumento extra se rechaza con 64 y sin ejecutar nada.
	for _, args := range [][]string{{"install-clamav", "ahora"}, {"install-clamav", "--force"}} {
		if out, code := h.run(t, nil, args...); code != 64 {
			t.Fatalf("%q: código %d salida %q", args, code, out)
		}
	}
	if got := h.calls(t); got != "" {
		t.Fatalf("los argumentos extra no deben llamar a nada: %q", got)
	}
}

func TestHelperInstallClamavUsesDetectedManager(t *testing.T) {
	h := newHelperEnv(t, "apt-get", "freshclam")
	out, code := h.run(t, nil, "install-clamav")
	if code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	calls := h.calls(t)
	if !strings.Contains(calls, "apt-get|install -y clamav ") {
		t.Fatalf("apt-get: %q", calls)
	}
	if !strings.Contains(calls, "freshclam|") {
		t.Fatalf("freshclam best-effort: %q", calls)
	}
	if !strings.Contains(calls, "DF=noninteractive") {
		t.Fatalf("apt-get debe ir sin preguntas: %q", calls)
	}

	h = newHelperEnv(t, "dnf", "freshclam")
	if out, code := h.run(t, nil, "install-clamav"); code != 0 || !strings.Contains(h.calls(t), "dnf|install -y clamav clamav-update ") {
		t.Fatalf("dnf: %d %s %q", code, out, h.calls(t))
	}
	h = newHelperEnv(t, "pacman", "freshclam")
	if out, code := h.run(t, nil, "install-clamav"); code != 0 || !strings.Contains(h.calls(t), "pacman|-S --noconfirm clamav ") {
		t.Fatalf("pacman: %d %s %q", code, out, h.calls(t))
	}
}

func TestHelperInstallClamavWithoutManagerFails(t *testing.T) {
	h := newHelperEnv(t) // ni clamscan ni gestores
	out, code := h.run(t, nil, "install-clamav")
	if code == 0 {
		t.Fatalf("sin gestor debe fallar: %q", out)
	}
	if !strings.Contains(out, "apt") {
		t.Fatalf("el mensaje debe decir qué falta: %q", out)
	}
}

func TestHelperInstallClamavWithoutFreshclamStillSucceeds(t *testing.T) {
	// Sin freshclam (o sin red) la instalación no falla: la base de firmas se actualiza sola.
	h := newHelperEnv(t, "apt-get")
	out, code := h.run(t, nil, "install-clamav")
	if code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	if calls := h.calls(t); strings.Contains(calls, "freshclam") {
		t.Fatalf("no hay freshclam que llamar: %q", calls)
	}
}

func TestHelperKillsAValidProcess(t *testing.T) {
	h := newHelperEnv(t)
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Skipf("sleep no disponible: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	if out, code := h.run(t, nil, "kill", strconv.Itoa(cmd.Process.Pid), "TERM"); code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("el proceso sigue vivo tras kill TERM")
	}
	// Un pid que ya no existe se rechaza.
	if _, code := h.run(t, nil, "kill", strconv.Itoa(cmd.Process.Pid), "TERM"); code == 0 {
		t.Fatal("matar un pid inexistente debe fallar")
	}
}

func TestHelperCleanCacheUsesTheFixedCommandPerManager(t *testing.T) {
	cases := []struct {
		name     string
		binaries []string
		want     string
		manager  string
	}{
		{"apt", []string{"apt-get"}, "apt-get|clean ", "apt"},
		{"dnf", []string{"dnf"}, "dnf|clean all ", "dnf"},
		{"pacman", []string{"pacman", "paccache"}, "paccache|-r -k 2 ", "pacman"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := newHelperEnv(t, c.binaries...)
			out, code := h.run(t, nil, "clean-cache")
			if code != 0 {
				t.Fatalf("código %d: %s", code, out)
			}
			if !strings.Contains(h.calls(t), c.want) {
				t.Fatalf("llamadas: %s (se esperaba %q)", h.calls(t), c.want)
			}
			if !strings.Contains(out, "manager="+c.manager) {
				t.Fatalf("la salida debe nombrar el gestor: %q", out)
			}
			if !strings.Contains(out, "freed=") {
				t.Fatalf("la salida debe traer freed= (aunque venga vacío): %q", out)
			}
		})
	}
}

func TestHelperCleanCachePacmanNeedsPaccache(t *testing.T) {
	h := newHelperEnv(t, "pacman")
	out, code := h.run(t, nil, "clean-cache")
	if code != 69 || !strings.Contains(out, "paccache") {
		t.Fatalf("sin paccache no debe limpiar: %d %s", code, out)
	}
	if strings.Contains(h.calls(t), "pacman|") {
		t.Fatalf("no debe invocar pacman sin paccache: %s", h.calls(t))
	}
}

func TestHelperCleanCacheRejectsArguments(t *testing.T) {
	h := newHelperEnv(t, "apt-get")
	if _, code := h.run(t, nil, "clean-cache", "extra"); code != 64 {
		t.Fatalf("clean-cache no admite argumentos (código %d)", code)
	}
	if strings.Contains(h.calls(t), "apt-get|") {
		t.Fatalf("al rechazar argumentos no debe ejecutar nada: %s", h.calls(t))
	}
}

func TestHelperCleanCacheWithoutPackageManagerFails(t *testing.T) {
	h := newHelperEnv(t)
	out, code := h.run(t, nil, "clean-cache")
	if code != 69 || !strings.Contains(out, "no se detectó") {
		t.Fatalf("sin gestor debe salir 69 con motivo: %d %s", code, out)
	}
}
