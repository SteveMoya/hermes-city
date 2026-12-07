package main

// Pruebas del subcomando `self-update` del helper. Todo corre con stubs en un PATH falso: no se
// descarga nada ni se escribe fuera del directorio de la prueba. Lo que se comprueba es el orden
// (firma y checksum ANTES de reemplazar) y que una firma inválida no toca el sistema.

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	// Las mismas líneas fijas que el helper; la prueba las sustituye en una copia.
	helperRepoLine   = "RELEASE_REPO=SteveMoya/hermes-city"
	helperPubkeyLine = `RELEASE_PUBKEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGKDKKrjbp4PapiwK/NAlSswcvoBFNUOauloI4yrPPJW"`
)

type updateEnv struct {
	script string
	log    string
}

// newUpdateEnv crea una copia del helper cuyo PATH apunta a stubs. badSignature hace fallar
// `ssh-keygen -Y verify`; sinFirma simula una Release sin SHA256SUMS.sig.
func newUpdateEnv(t *testing.T, badSignature bool) *updateEnv {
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

	write := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"+body), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// curl: anota la llamada y crea el fichero pedido (o imprime la URL efectiva si es -o /dev/null).
	write("curl", `
out=""; url=""; w=""; follow=1
while [ $# -gt 0 ]; do
  case $1 in
    -o) out=$2; shift 2 ;;
    -w) w=$2; shift 2 ;;
    -L|--location) follow=0; shift ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
printf 'curl|%s|%s\n' "$out" "$url" >> `+logPath+`
if [ "$out" = /dev/null ]; then
  # Realidad de GitHub: la PRIMERA redirección lleva el tag; si se sigue (-L) se acaba en el CDN firmado.
  if [ "$follow" = 1 ]; then
    printf 'https://github.com/o/r/releases/download/v9.9.9/SHA256SUMS'
  else
    printf 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r&sig=x'
  fi
  exit 0
fi
case $out in
  *SHA256SUMS) printf '%064d  agents-city-connector-linux-amd64\n%064d  agents-city-helper.sh\n' 0 0 > "$out" ;;
  *) printf 'binario' > "$out" ;;
esac
`)
	verifyCode := "0"
	if badSignature {
		verifyCode = "1"
	}
	write("ssh-keygen", "printf 'ssh-keygen|%s\\n' \"$*\" >> "+logPath+"\nexit "+verifyCode+"\n")
	write("sha256sum", "printf 'sha256sum|%s\\n' \"$*\" >> "+logPath+"\n")
	write("install", "printf 'install|%s\\n' \"$*\" >> "+logPath+"\n")
	write("mv", "printf 'mv|%s\\n' \"$*\" >> "+logPath+"\n")
	write("systemd-run", "printf 'systemd-run|%s\\n' \"$*\" >> "+logPath+"\n")
	write("uname", "echo x86_64\n")

	for _, tool := range []string{"env", "mktemp", "rm", "grep", "head"} {
		real, err := exec.LookPath(tool)
		if err != nil {
			t.Skipf("falta %s: %v", tool, err)
		}
		if err := os.Symlink(real, filepath.Join(bin, tool)); err != nil {
			t.Fatal(err)
		}
	}

	text := string(original)
	for _, pair := range [][2]string{
		{"HELPER_PATH=/usr/sbin:/usr/bin:/sbin:/bin\n", "HELPER_PATH=" + bin + "\n"},
		{helperRepoLine + "\n", helperRepoLine + "\n"},
		{helperPubkeyLine + "\n", helperPubkeyLine + "\n"},
	} {
		if !strings.Contains(text, pair[0]) {
			t.Fatalf("el helper debe conservar la línea %q", strings.TrimSpace(pair[0]))
		}
		text = strings.Replace(text, pair[0], pair[1], 1)
	}
	// curl necesita la ruta del log dentro del stub: ya va interpolada arriba.
	script := filepath.Join(dir, "helper.sh")
	if err := os.WriteFile(script, []byte(text), 0o755); err != nil {
		t.Fatal(err)
	}
	return &updateEnv{script: script, log: logPath}
}

func (u *updateEnv) run(t *testing.T, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command("/bin/sh", append([]string{u.script}, args...)...)
	cmd.Env = []string{"PATH=/definitely/not/here", "HOME=/nonexistent"}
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

func (u *updateEnv) calls(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(u.log)
	if errors.Is(err, os.ErrNotExist) {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// Las versiones se validan ANTES de descargar nada: cualquier otra cosa muere con 64.
func TestHelperSelfUpdateRejectsBadVersions(t *testing.T) {
	u := newUpdateEnv(t, false)
	for _, args := range [][]string{
		{"self-update", "1.2.3"},
		{"self-update", "v1"},
		{"self-update", "v1.2"},
		{"self-update", "v1.2.3.4"},
		{"self-update", "v1..3"},
		{"self-update", "v1.2.x"},
		{"self-update", "v-1.2.3"},
		{"self-update", "v1.2.3 extra"},
		{"self-update", "$(touch /tmp/pwned)"},
		{"self-update", "latest", "otra"},
	} {
		out, code := u.run(t, args...)
		if code != 64 || strings.TrimSpace(out) == "" {
			t.Errorf("%q: código %d salida %q (se espera 64 con mensaje)", args, code, out)
		}
	}
	if got := u.calls(t); got != "" {
		t.Fatalf("una versión inválida no debe descargar nada: %q", got)
	}
}

// El orden importa: firma y checksum primero, reemplazo después, reinicio al final.
func TestHelperSelfUpdateVerifiesBeforeReplacing(t *testing.T) {
	u := newUpdateEnv(t, false)
	out, code := u.run(t, "self-update")
	if code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	calls := u.calls(t)
	order := []string{"curl|", "ssh-keygen|", "sha256sum|", "install|", "mv|", "systemd-run|"}
	at := -1
	for _, want := range order {
		next := strings.Index(calls[at+1:], want)
		if next < 0 {
			t.Fatalf("falta %q en el orden esperado; llamadas:\n%s", want, calls)
		}
		at += 1 + next
	}
	if !strings.Contains(calls, "https://github.com/SteveMoya/hermes-city/releases/latest/download/agents-city-connector-linux-amd64") {
		t.Fatalf("no se pidió la Release correcta:\n%s", calls)
	}
	if !strings.Contains(out, "v9.9.9") {
		t.Fatalf("no se informó la versión instalada: %q", out)
	}
	if !strings.Contains(calls, "restart agents-city-connector.service") {
		t.Fatalf("no se programó el reinicio:\n%s", calls)
	}
}

// Una firma inválida no reemplaza NADA (es el invariante de seguridad del subcomando).
func TestHelperSelfUpdateAbortsOnBadSignature(t *testing.T) {
	u := newUpdateEnv(t, true)
	out, code := u.run(t, "self-update", "v1.2.3")
	if code != 70 {
		t.Fatalf("código %d (se espera 70): %s", code, out)
	}
	if !strings.Contains(out, "firma") {
		t.Fatalf("el mensaje debe hablar de la firma: %q", out)
	}
	calls := u.calls(t)
	for _, forbidden := range []string{"install|", "mv|", "systemd-run|"} {
		if strings.Contains(calls, forbidden) {
			t.Fatalf("con firma inválida no debe llamarse %q:\n%s", forbidden, calls)
		}
	}
}
