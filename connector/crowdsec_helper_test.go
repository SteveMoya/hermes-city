package main

// Pruebas de los subcomandos de CrowdSec del helper (install-crowdsec, crowdsec-status, crowdsec-enroll).
// Corren con stubs en un PATH falso y con las rutas de /etc desviadas a un directorio de la prueba: no se
// descarga ni se instala nada. Lo que se comprueba: repositorio oficial firmado (nada de `curl | sh`),
// huella de la clave fijada ANTES de escribir nada, bouncer según el cortafuegos, y que la clave de
// inscripción llega por la entrada estándar y se valida.

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

const (
	pinnedPackagecloudFpr = "6A89E3C2303A901A889971D3376ED5326E93CD0C"
	pinnedRpmC822Fpr      = "79B8CC3F94472AC862A8AD8DB06F1981145CE2F2"
	pinnedRpmFED7Fpr      = "9082D8CACBBEB0DAB218BAB04C3D386C3CDF0DB4"
	crowdsecEtcLine       = "CROWDSEC_ETC=/etc"
)

type crowdsecHelperEnv struct {
	*helperEnv
	etc string
}

func (h *crowdsecHelperEnv) stub(t *testing.T, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(h.bin, name), []byte("#!/bin/sh\nprintf '%s|' \""+name+"\" >> '"+h.log+"'\nprintf '%s ' \"$@\" >> '"+h.log+"'\nprintf '\\n' >> '"+h.log+"'\n"+body), 0o755); err != nil {
		t.Fatal(err)
	}
}

// newCrowdSecHelperEnv: stubs registradores para `binaries`, herramientas reales para lo que el helper
// necesita de verdad (mktemp, mkdir, install…), y curl/gpg con comportamiento. `mainFpr` es la huella que
// el gpg falso dice ver en la clave de packagecloud.
func newCrowdSecHelperEnv(t *testing.T, mainFpr string, binaries ...string) *crowdsecHelperEnv {
	t.Helper()
	base := newHelperEnv(t, binaries...)
	for _, tool := range []string{"mktemp", "mkdir", "rm", "install", "mv", "chmod"} {
		real, err := exec.LookPath(tool)
		if err != nil {
			t.Skipf("falta %s: %v", tool, err)
		}
		if err := os.Symlink(real, filepath.Join(base.bin, tool)); err != nil {
			t.Fatal(err)
		}
	}
	h := &crowdsecHelperEnv{helperEnv: base, etc: filepath.Join(filepath.Dir(base.script), "etc")}
	// curl: anota y escribe en -o un «fichero de clave» que lleva la URL dentro.
	h.stub(t, "curl", `out=""; url=""
while [ $# -gt 0 ]; do case $1 in -o) out=$2; shift 2 ;; --proto) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
printf 'CLAVE %s\n' "$url" > "$out"
`)
	// gpg: --show-keys imprime el listado con dos puntos de la huella que «tiene» el fichero; --dearmor escribe -o.
	h.stub(t, "gpg", `out=""; show=0; last=""
while [ $# -gt 0 ]; do case $1 in -o|--output) out=$2; shift 2 ;; --show-keys) show=1; shift ;; *) last=$1; shift ;; esac; done
if [ "$show" = 1 ]; then
  IFS= read -r content < "$last"
  case $content in
    *C822EDD6B39954A1*) fpr=`+pinnedRpmC822Fpr+` ;;
    *FED78314A2468CCF*) fpr=`+pinnedRpmFED7Fpr+` ;;
    *) fpr=`+mainFpr+` ;;
  esac
  printf 'pub:-:4096:1:376ED5326E93CD0C:1623225161:::-:::escaESCA::::::23::0:\nfpr:::::::::%s:\nuid:-::::1623225161::X::packagecloud::::::::::0:\nsub:-:4096:1:9EB2753BF09DFB77:1623225161::::::esa::::::23:\nfpr:::::::::C358C5638A13ACC3A665A9419EB2753BF09DFB77:\n' "$fpr"
  exit 0
fi
printf 'binaria\n' > "$out"
`)
	text, err := os.ReadFile(h.script)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(text), crowdsecEtcLine+"\n") {
		t.Fatalf("el helper debe fijar las rutas de CrowdSec con la línea exacta %q", crowdsecEtcLine)
	}
	patched := strings.Replace(string(text), crowdsecEtcLine+"\n", "CROWDSEC_ETC="+h.etc+"\n", 1)
	if err := os.WriteFile(h.script, []byte(patched), 0o755); err != nil {
		t.Fatal(err)
	}
	return h
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	return string(data)
}

func TestHelperCrowdSecNeverPipesRemoteScripts(t *testing.T) {
	text := readFile(t, helperScriptPath)
	if loc := regexp.MustCompile(`\|\s*(sudo\s+)?(sh|bash|dash|zsh)\b`).FindStringIndex(text); loc != nil {
		t.Fatalf("el helper no debe pasar nada a un intérprete por tubería: %q", text[loc[0]:loc[1]])
	}
	for _, banned := range []string{"install.crowdsec.net", "script.deb.sh", "script.rpm.sh"} {
		if strings.Contains(text, banned) {
			t.Fatalf("el helper no debe contener %q", banned)
		}
	}
	for _, want := range []string{"https://packagecloud.io/crowdsec/crowdsec", pinnedPackagecloudFpr, "docs.crowdsec.net"} {
		if !strings.Contains(text, want) {
			t.Fatalf("el helper debe contener %q", want)
		}
	}
}

func TestHelperCrowdSecSubcommandsAreClosed(t *testing.T) {
	h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, "apt-get", "cscli")
	for _, args := range [][]string{{"install-crowdsec", "ahora"}, {"crowdsec-status", "--all"}, {"crowdsec-enroll", "cl5r8zvzs000009l8bkf4e1fs"}} {
		if out, code := h.run(t, nil, args...); code != 64 {
			t.Fatalf("%q: código %d salida %q", args, code, out)
		}
	}
	if got := h.calls(t); got != "" {
		t.Fatalf("los argumentos extra no deben llamar a nada: %q", got)
	}
}

func TestHelperInstallCrowdSecIsIdempotent(t *testing.T) {
	h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, "cscli", "crowdsec-firewall-bouncer", "apt-get")
	out, code := h.run(t, nil, "install-crowdsec")
	if code != 0 || !strings.Contains(out, "ya") {
		t.Fatalf("código %d salida %q", code, out)
	}
	if got := h.calls(t); got != "" {
		t.Fatalf("no debía llamar a nada: %q", got)
	}
}

func TestHelperInstallCrowdSecAptUsesSignedRepoAndNftablesBouncer(t *testing.T) {
	h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, "apt-get")
	h.stub(t, "iptables", "echo 'iptables v1.8.9 (nf_tables)'\n")
	out, code := h.run(t, nil, "install-crowdsec")
	if code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	keyring := filepath.Join(h.etc, "apt/keyrings/crowdsec_crowdsec-archive-keyring.gpg")
	if got := readFile(t, keyring); got != "binaria\n" {
		t.Fatalf("anillo de claves: %q", got)
	}
	list := readFile(t, filepath.Join(h.etc, "apt/sources.list.d/crowdsec_crowdsec.list"))
	if list != "deb [signed-by="+keyring+"] https://packagecloud.io/crowdsec/crowdsec/any any main\n" {
		t.Fatalf("fuente apt: %q", list)
	}
	calls := h.calls(t)
	for _, want := range []string{"curl|", "https://packagecloud.io/crowdsec/crowdsec/gpgkey", "apt-get|update", "apt-get|install -y crowdsec |", "apt-get|install -y crowdsec-firewall-bouncer-nftables |", "DF=noninteractive"} {
		if !strings.Contains(calls, want) {
			t.Fatalf("falta %q en %q", want, calls)
		}
	}
	// La clave se descarga y comprueba ANTES de tocar apt; el motor va antes que el bouncer.
	if i, j, k := strings.Index(calls, "curl|"), strings.Index(calls, "apt-get|update"), strings.Index(calls, "crowdsec-firewall-bouncer"); !(i < j && j < k) {
		t.Fatalf("orden: %q", calls)
	}
	if !strings.Contains(out, "nftables") {
		t.Fatalf("la salida dice qué bouncer instaló: %q", out)
	}
}

func TestHelperInstallCrowdSecAptPicksIptablesOnLegacyFirewall(t *testing.T) {
	h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, "apt-get")
	h.stub(t, "iptables", "echo 'iptables v1.8.7 (legacy)'\n")
	if out, code := h.run(t, nil, "install-crowdsec"); code != 0 || !strings.Contains(h.calls(t), "install -y crowdsec-firewall-bouncer-iptables ") {
		t.Fatalf("%d %s %q", code, out, h.calls(t))
	}
}

func TestHelperInstallCrowdSecAbortsOnFingerprintMismatch(t *testing.T) {
	h := newCrowdSecHelperEnv(t, "0000000000000000000000000000000000000000", "apt-get")
	out, code := h.run(t, nil, "install-crowdsec")
	if code == 0 || !strings.Contains(out, "huella") {
		t.Fatalf("debía abortar por la huella: %d %q", code, out)
	}
	for _, p := range []string{"apt/keyrings/crowdsec_crowdsec-archive-keyring.gpg", "apt/sources.list.d/crowdsec_crowdsec.list"} {
		if _, err := os.Stat(filepath.Join(h.etc, p)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("con la huella distinta no se escribe %s", p)
		}
	}
	if strings.Contains(h.calls(t), "apt-get|install") || strings.Contains(h.calls(t), "apt-get|update") {
		t.Fatalf("no se instala nada: %q", h.calls(t))
	}
}

func TestHelperInstallCrowdSecDnfPinsLocalKeys(t *testing.T) {
	h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, "dnf")
	h.stub(t, "nft", "")
	out, code := h.run(t, nil, "install-crowdsec")
	if code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	repo := readFile(t, filepath.Join(h.etc, "yum.repos.d/crowdsec_crowdsec.repo"))
	keys := filepath.Join(h.etc, "pki/rpm-gpg")
	for _, want := range []string{
		"[crowdsec_crowdsec]\n",
		"baseurl=https://packagecloud.io/crowdsec/crowdsec/rpm_any/rpm_any/$basearch\n",
		"gpgcheck=1\n",
		"repo_gpgcheck=1\n",
		"sslverify=1\n",
		"gpgkey=file://" + keys + "/RPM-GPG-KEY-crowdsec-packagecloud file://" + keys + "/RPM-GPG-KEY-crowdsec-C822EDD6B39954A1 file://" + keys + "/RPM-GPG-KEY-crowdsec-FED78314A2468CCF\n",
	} {
		if !strings.Contains(repo, want) {
			t.Fatalf("falta %q en el .repo:\n%s", want, repo)
		}
	}
	calls := h.calls(t)
	for _, want := range []string{"gpgkey/crowdsec-crowdsec-C822EDD6B39954A1.pub.gpg", "gpgkey/crowdsec-crowdsec-FED78314A2468CCF.pub.gpg", "dnf|install -y crowdsec |", "dnf|install -y crowdsec-firewall-bouncer-nftables |"} {
		if !strings.Contains(calls, want) {
			t.Fatalf("falta %q en %q", want, calls)
		}
	}
}

func TestHelperInstallCrowdSecRefusesPacmanAndUnknown(t *testing.T) {
	for _, bins := range [][]string{{"pacman"}, {}} {
		h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, bins...)
		out, code := h.run(t, nil, "install-crowdsec")
		if code == 0 || !strings.Contains(out, "apt") || !strings.Contains(out, "dnf") {
			t.Fatalf("%v: %d %q", bins, code, out)
		}
		if got := h.calls(t); strings.Contains(got, "curl|") || strings.Contains(got, "pacman|") {
			t.Fatalf("%v: no debía descargar ni instalar: %q", bins, got)
		}
	}
}

func TestHelperCrowdSecStatusFramesCscliOutput(t *testing.T) {
	h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr)
	h.stub(t, "cscli", `case "$1 $2" in
  "version ") echo 'version: v1.6.4' ;;
  "alerts list") echo '[]' ;;
  "decisions list") echo '[]' ;;
esac
`)
	out, code := h.run(t, nil, "crowdsec-status")
	if code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	want := "@@agents-city version\nversion: v1.6.4\n@@agents-city alerts\n[]\n@@agents-city decisions\n[]\n@@agents-city end\n"
	if out != want {
		t.Fatalf("salida:\n%q\nesperada:\n%q", out, want)
	}
	calls := h.calls(t)
	for _, wantCall := range []string{"cscli|alerts list -o json --limit 50 ", "cscli|decisions list -o json --limit 100 "} {
		if !strings.Contains(calls, wantCall) {
			t.Fatalf("falta %q en %q", wantCall, calls)
		}
	}
	// La salida completa se analiza igual que en el connector.
	if _, err := parseCrowdSecStatus([]byte(out), crowdsecNow); err != nil {
		t.Fatalf("el connector no entiende la salida del helper: %v", err)
	}

	h = newCrowdSecHelperEnv(t, pinnedPackagecloudFpr)
	if _, code := h.run(t, nil, "crowdsec-status"); code != 69 {
		t.Fatalf("sin cscli debe salir con 69, salió %d", code)
	}
}

func (h *crowdsecHelperEnv) runStdin(t *testing.T, stdin string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command("/bin/sh", append([]string{h.script}, args...)...)
	cmd.Env = []string{"PATH=/definitely/not/here", "HOME=/nonexistent"}
	cmd.Stdin = strings.NewReader(stdin)
	out, err := cmd.CombinedOutput()
	code := 0
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code = exitErr.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return string(out), code
}

func TestHelperCrowdSecEnrollReadsKeyFromStdin(t *testing.T) {
	h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, "cscli", "systemctl")
	out, code := h.runStdin(t, testEnrollKey+"\n", "crowdsec-enroll")
	if code != 0 {
		t.Fatalf("código %d: %s", code, out)
	}
	calls := h.calls(t)
	if !strings.Contains(calls, "cscli|console enroll "+testEnrollKey+" ") || !strings.Contains(calls, "systemctl|reload crowdsec ") {
		t.Fatalf("llamadas: %q", calls)
	}
	if strings.Contains(out, testEnrollKey) {
		t.Fatalf("el helper no repite la clave: %q", out)
	}
}

func TestHelperCrowdSecEnrollRejectsBadKeys(t *testing.T) {
	h := newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, "cscli", "systemctl")
	for _, key := range []string{"", "corta", "-" + testEnrollKey, "--overwrite", "_" + testEnrollKey, "cl5r8zvzs 000009l8bkf4e1fs", "cl5r8zvzs;reboot000000", "cl5r8zvzs$(id)0000000", strings.Repeat("a", 65), "cl5r8*zvzs000009l8bkf4"} {
		out, code := h.runStdin(t, key+"\n", "crowdsec-enroll")
		if code != 64 {
			t.Fatalf("%q: código %d salida %q", key, code, out)
		}
		if key != "" && strings.Contains(out, key) {
			t.Fatalf("el mensaje no repite la clave: %q", out)
		}
	}
	if got := h.calls(t); got != "" {
		t.Fatalf("una clave inválida no llama a nada: %q", got)
	}
	h = newCrowdSecHelperEnv(t, pinnedPackagecloudFpr, "systemctl")
	if _, code := h.runStdin(t, testEnrollKey+"\n", "crowdsec-enroll"); code != 69 {
		t.Fatalf("sin cscli debe salir con 69, salió %d", code)
	}
}
