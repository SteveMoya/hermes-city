package main

// Pruebas de CrowdSec en el connector (S6): crowdsec.install, crowdsec.refresh y crowdsec.enroll.
// La salida de cscli es NO confiable: se acota, se sanea y lo malformado se descarta. La clave de
// inscripción de la Console es un secreto: viaja al helper por la entrada estándar (nunca en la línea
// de órdenes, que sudo registra) y no aparece en ningún resultado.
//
// Las IP de las pruebas son de documentación (RFC 5737): 192.0.2.x, 198.51.100.x y 203.0.113.x.

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const testEnrollKey = "cl5r8zvzs000009l8bkf4e1fs"

const cscliVersionFixture = "version: v1.6.4-debian-pragmatic-amd64-f209766e\nCodename: alphaga\nBuildDate: 2024-11-05_10:16:52\nGoVersion: 1.22.0\nPlatform: linux\n"

const cscliAlertsFixture = `[
 {
  "id": 12,
  "scenario": "crowdsecurity/ssh-bf",
  "created_at": "2026-12-20T10:15:02Z",
  "events_count": 6,
  "source": {"ip": "192.0.2.10", "cn": "DO", "as_name": "EXAMPLE-AS", "scope": "Ip", "value": "192.0.2.10"},
  "decisions": [],
  "events": [{"meta": [{"key": "user", "value": "root"}]}]
 },
 {
  "id": 11,
  "scenario": "crowdsecurity/http-probing",
  "created_at": "2026-12-20T09:00:00Z",
  "events_count": 11,
  "source": {"range": "203.0.113.0/24", "scope": "Range", "value": "203.0.113.0/24"},
  "decisions": null
 }
]`

const cscliDecisionsFixture = `[
 {
  "id": 12,
  "scenario": "crowdsecurity/ssh-bf",
  "source": {"ip": "192.0.2.10", "scope": "Ip", "value": "192.0.2.10"},
  "decisions": [
   {"id": 501, "duration": "3h59m12s", "origin": "crowdsec", "scenario": "crowdsecurity/ssh-bf", "scope": "Ip", "type": "ban", "value": "192.0.2.10"}
  ]
 },
 {
  "id": 13,
  "scenario": "manual 'ban' from 'localhost'",
  "decisions": [
   {"id": 502, "duration": "23h00m00s", "origin": "cscli", "scope": "Range", "type": "ban", "value": "198.51.100.0/24"}
  ]
 }
]`

func statusOutput(version, alerts, decisions string) []byte {
	return []byte("@@agents-city version\n" + version + "@@agents-city alerts\n" + alerts + "\n@@agents-city decisions\n" + decisions + "\n@@agents-city end\n")
}

var crowdsecNow = time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

/* --- análisis de la salida de cscli --- */

func TestParseCrowdSecStatusMapsAlertsAndDecisions(t *testing.T) {
	state, err := parseCrowdSecStatus(statusOutput(cscliVersionFixture, cscliAlertsFixture, cscliDecisionsFixture), crowdsecNow)
	if err != nil {
		t.Fatal(err)
	}
	if !state.Installed || state.Version == nil || *state.Version != "v1.6.4-debian-pragmatic-amd64-f209766e" || state.MeasuredAt != "2026-12-20T12:00:00.000Z" {
		t.Fatalf("estado: %+v", state)
	}
	if len(state.Alerts) != 2 {
		t.Fatalf("alertas: %+v", state.Alerts)
	}
	a := state.Alerts[0]
	if a.ID != 12 || a.Scenario != "crowdsecurity/ssh-bf" || a.SourceIP != "192.0.2.10" || a.SourceCountry == nil || *a.SourceCountry != "DO" || a.CreatedAt != "2026-12-20T10:15:02.000Z" || a.EventsCount == nil || *a.EventsCount != 6 {
		t.Fatalf("alerta 0: %+v", a)
	}
	// Sin IP, el origen es el rango; sin país, null.
	if b := state.Alerts[1]; b.SourceIP != "203.0.113.0/24" || b.SourceCountry != nil {
		t.Fatalf("alerta 1: %+v", b)
	}
	if len(state.Decisions) != 2 {
		t.Fatalf("decisiones: %+v", state.Decisions)
	}
	d := state.Decisions[0]
	if d.ID != 501 || d.Value != "192.0.2.10" || d.Type != "ban" || d.Scope != "Ip" || d.Duration != "3h59m12s" || d.Origin != "crowdsec" || d.Scenario == nil || *d.Scenario != "crowdsecurity/ssh-bf" {
		t.Fatalf("decisión 0: %+v", d)
	}
	if e := state.Decisions[1]; e.Value != "198.51.100.0/24" || e.Scenario != nil || e.Origin != "cscli" {
		t.Fatalf("decisión 1: %+v", e)
	}
}

func TestParseCrowdSecStatusAcceptsEmptyAndNullLists(t *testing.T) {
	for _, lists := range [][2]string{{"[]", "[]"}, {"null", "null"}} {
		state, err := parseCrowdSecStatus(statusOutput(cscliVersionFixture, lists[0], lists[1]), crowdsecNow)
		if err != nil || state.Alerts == nil || state.Decisions == nil || len(state.Alerts) != 0 || len(state.Decisions) != 0 {
			t.Fatalf("%q: %+v %v", lists, state, err)
		}
	}
}

func TestParseCrowdSecStatusRejectsMalformedOutput(t *testing.T) {
	cases := map[string][]byte{
		"vacío":              nil,
		"sin marcas":         []byte(cscliAlertsFixture),
		"json roto":          statusOutput(cscliVersionFixture, `[{"id": 1,`, "[]"),
		"no es lista":        statusOutput(cscliVersionFixture, `{"id": 1}`, "[]"),
		"sin fin (truncado)": []byte("@@agents-city version\n" + cscliVersionFixture + "@@agents-city alerts\n[]\n@@agents-city decisions\n[]\n"),
		"marcas desordenadas": []byte("@@agents-city alerts\n[]\n@@agents-city version\n" + cscliVersionFixture + "@@agents-city decisions\n[]\n@@agents-city end\n"),
	}
	for name, out := range cases {
		if _, err := parseCrowdSecStatus(out, crowdsecNow); err == nil {
			t.Errorf("%s: debía fallar", name)
		}
	}
}

func TestParseCrowdSecStatusDropsBadEntriesAndStripsControls(t *testing.T) {
	alerts := `[
 {"id": 1, "scenario": "crowdsecurity/ssh-bf\u001b[31m\u0007", "created_at": "2026-12-20T10:00:00Z", "source": {"ip": "192.0.2.1\n"}},
 {"id": -4, "scenario": "x", "created_at": "2026-12-20T10:00:00Z", "source": {"ip": "192.0.2.2"}},
 {"id": 3, "scenario": "", "created_at": "2026-12-20T10:00:00Z", "source": {"ip": "192.0.2.3"}},
 {"id": 4, "scenario": "s", "created_at": "ayer", "source": {"ip": "192.0.2.4"}},
 {"id": 5, "scenario": "s", "created_at": "2026-12-20T10:00:00Z"},
 "no-soy-un-objeto",
 {"id": 6, "scenario": "` + strings.Repeat("z", 5000) + `", "created_at": "2026-12-20T10:00:00Z", "source": {"ip": "192.0.2.6", "cn": "` + strings.Repeat("Q", 40) + `"}}
]`
	decisions := `[{"id": 9, "decisions": [
 {"id": 1, "duration": "1h", "origin": "crowdsec", "scope": "Ip", "type": "ban", "value": "198.51.100.1"},
 {"id": 2, "duration": "1h", "origin": "crowdsec", "scope": "Ip", "type": "ban", "value": ""},
 {"id": 3, "duration": "1h", "origin": "crowdsec", "scope": "Ip", "type": "ban"},
 null
]}, {"id": 10, "decisions": "x"}]`
	state, err := parseCrowdSecStatus(statusOutput("version: v1.6.4\u0007\u001b]0;x\n", alerts, decisions), crowdsecNow)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Alerts) != 2 || state.Alerts[0].ID != 1 || state.Alerts[1].ID != 6 {
		t.Fatalf("alertas: %+v", state.Alerts)
	}
	for _, a := range state.Alerts {
		for _, s := range []string{a.Scenario, a.SourceIP} {
			if strings.ContainsAny(s, "\x00\x07\x1b\n\r\t") {
				t.Fatalf("control sin quitar: %q", s)
			}
		}
	}
	if state.Alerts[0].Scenario != "crowdsecurity/ssh-bf[31m" || state.Alerts[0].SourceIP != "192.0.2.1" {
		t.Fatalf("saneado: %+v", state.Alerts[0])
	}
	if n := len([]rune(state.Alerts[1].Scenario)); n != 128 {
		t.Fatalf("escenario acotado a 128, tiene %d", n)
	}
	if state.Alerts[1].SourceCountry == nil || len([]rune(*state.Alerts[1].SourceCountry)) != 8 {
		t.Fatalf("país acotado a 8: %+v", state.Alerts[1].SourceCountry)
	}
	if state.Version == nil || strings.ContainsAny(*state.Version, "\x07\x1b") {
		t.Fatalf("versión: %+v", state.Version)
	}
	if len(state.Decisions) != 1 || state.Decisions[0].ID != 1 {
		t.Fatalf("decisiones: %+v", state.Decisions)
	}
}

func TestParseCrowdSecStatusCapsHugeLists(t *testing.T) {
	var a, d strings.Builder
	a.WriteString("[")
	d.WriteString("[")
	for i := 0; i < 3000; i++ {
		if i > 0 {
			a.WriteString(",")
			d.WriteString(",")
		}
		fmt.Fprintf(&a, `{"id": %d, "scenario": "crowdsecurity/ssh-bf", "created_at": "2026-12-20T10:00:00Z", "source": {"ip": "192.0.2.%d"}}`, i+1, i%250)
		fmt.Fprintf(&d, `{"id": %d, "decisions": [{"id": %d, "duration": "1h", "origin": "crowdsec", "scope": "Ip", "type": "ban", "value": "198.51.100.%d"}, {"id": %d, "duration": "1h", "origin": "crowdsec", "scope": "Ip", "type": "ban", "value": "203.0.113.%d"}]}`, i+1, 2*i+1, i%250, 2*i+2, i%250)
	}
	a.WriteString("]")
	d.WriteString("]")
	state, err := parseCrowdSecStatus(statusOutput(cscliVersionFixture, a.String(), d.String()), crowdsecNow)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Alerts) != crowdsecMaxAlerts || crowdsecMaxAlerts != 50 || len(state.Decisions) != crowdsecMaxDecisions || crowdsecMaxDecisions != 100 {
		t.Fatalf("topes: %d alertas, %d decisiones", len(state.Alerts), len(state.Decisions))
	}
}

/* --- capacidad --- */

func TestCrowdSecCapabilityDetection(t *testing.T) {
	m := newTestManager(t, true)
	withBinaries(m, "sudo")
	if m.hasCrowdSec() {
		t.Fatal("sin cscli ni /etc/crowdsec no hay CrowdSec")
	}
	withBinaries(m, "sudo", "cscli")
	if !m.hasCrowdSec() {
		t.Fatal("cscli en el PATH cuenta como instalado")
	}
	withBinaries(m, "sudo")
	dir := filepath.Join(t.TempDir(), "crowdsec")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	m.crowdsecDir = dir
	if !m.hasCrowdSec() {
		t.Fatal("el directorio de configuración cuenta como instalado")
	}
}

/* --- acciones --- */

func TestCrowdSecActionsRejectUnexpectedArguments(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo", "cscli")
	col := newMsgCollector()
	m.attach(col.send)
	cases := []struct{ id, action, args string }{
		{"r-1", "crowdsec.install", `{"key":"` + testEnrollKey + `"}`},
		{"r-2", "crowdsec.refresh", `{"paths":["/tmp"]}`},
		{"r-3", "crowdsec.enroll", ""},
		{"r-4", "crowdsec.enroll", `{"key":"-` + testEnrollKey + `"}`},
		{"r-5", "crowdsec.enroll", `{"key":"corta"}`},
		{"r-6", "crowdsec.enroll", `{"key":"cl5r8zvzs;reboot000000000"}`},
		{"r-7", "crowdsec.enroll", `{"key":"` + testEnrollKey + `","pid":3}`},
		{"r-8", "crowdsec.enroll", `{"key":"` + strings.Repeat("a", 65) + `"}`},
	}
	for _, c := range cases {
		m.handle(action(c.id, c.action, c.args))
		res := col.waitFor(t, isResult(c.id))
		if res["status"] != "rejected" {
			t.Fatalf("%s %s: %+v", c.action, c.args, res)
		}
		if strings.Contains(fmt.Sprint(res["summary"]), "cl5r8zvzs") {
			t.Fatalf("el motivo no debe repetir la clave: %+v", res)
		}
	}
	m.wait()
	if len(runner.called()) != 0 {
		t.Fatalf("nada debía ejecutarse: %+v", runner.called())
	}
}

func TestCrowdSecInstallCallsHelperReannouncesAndEmitsState(t *testing.T) {
	m := newTestManager(t, true)
	installed := false
	runner := &fakeRunner{reply: func(_ string, args []string) cmdResult {
		switch strings.Join(args[2:], " ") {
		case "install-crowdsec":
			installed = true
			return cmdResult{Stdout: []byte("CrowdSec instalado (bouncer nftables)\n")}
		case "crowdsec-status":
			return cmdResult{Stdout: statusOutput(cscliVersionFixture, cscliAlertsFixture, cscliDecisionsFixture)}
		}
		return cmdResult{Code: 64}
	}}
	m.run = runner.run
	withBinaries(m, "sudo", "apt-get")
	m.lookPath = func(name string) (string, error) {
		if name == "sudo" || name == "apt-get" || (name == "cscli" && installed) {
			return "/usr/bin/" + name, nil
		}
		return "", os.ErrNotExist
	}
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("i-1", "crowdsec.install", "null"))
	res := col.waitFor(t, isResult("i-1"))
	m.wait()
	if res["status"] != "ok" || !strings.Contains(fmt.Sprint(res["summary"]), "CrowdSec") {
		t.Fatalf("resultado: %+v", res)
	}
	calls := runner.called()
	if len(calls) != 2 || strings.Join(calls[0].Args, " ") != "-n "+m.helperPath+" install-crowdsec" || strings.Join(calls[1].Args, " ") != "-n "+m.helperPath+" crowdsec-status" {
		t.Fatalf("llamadas: %+v", calls)
	}
	caps := col.waitFor(t, func(msg map[string]any) bool { return msg["type"] == "capabilities" })
	if data, _ := caps["data"].(map[string]any); data["crowdsec"] != true {
		t.Fatalf("capacidades: %+v", caps)
	}
	state := col.waitFor(t, isState("crowdsec"))
	data, _ := state["data"].(map[string]any)
	if data["installed"] != true || len(data["alerts"].([]any)) != 2 || len(data["decisions"].([]any)) != 2 || data["measuredAt"] == nil {
		t.Fatalf("estado: %+v", state)
	}
}

func TestCrowdSecInstallFailureDoesNotReannounce(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Code: 70, Stderr: []byte("agents-city-helper: la clave del repositorio de CrowdSec no coincide con la huella fijada\n")}
	}}
	m.run = runner.run
	withBinaries(m, "sudo", "apt-get")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("i-2", "crowdsec.install", ""))
	res := col.waitFor(t, isResult("i-2"))
	m.wait()
	if res["status"] != "failed" || !strings.Contains(fmt.Sprint(res["summary"]), "huella") {
		t.Fatalf("resultado: %+v", res)
	}
	for _, msg := range col.snapshot() {
		if msg["type"] == "capabilities" || (msg["type"] == "state" && msg["kind"] == "crowdsec") {
			t.Fatalf("un fallo no debe reanunciar ni emitir estado: %+v", msg)
		}
	}
}

func TestCrowdSecRefreshEmitsStateWithoutConfirmation(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Stdout: statusOutput(cscliVersionFixture, cscliAlertsFixture, cscliDecisionsFixture)}
	}}
	m.run = runner.run
	withBinaries(m, "sudo", "cscli")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("s-1", "crowdsec.refresh", ""))
	res := col.waitFor(t, isResult("s-1"))
	m.wait()
	if res["status"] != "ok" || fmt.Sprint(res["summary"]) != "CrowdSec: 2 alertas, 2 decisiones activas" {
		t.Fatalf("resultado: %+v", res)
	}
	if calls := runner.called(); len(calls) != 1 || strings.Join(calls[0].Args, " ") != "-n "+m.helperPath+" crowdsec-status" {
		t.Fatalf("llamadas: %+v", calls)
	}
	state := col.waitFor(t, isState("crowdsec"))
	if data, _ := state["data"].(map[string]any); data["version"] != "v1.6.4-debian-pragmatic-amd64-f209766e" {
		t.Fatalf("estado: %+v", state)
	}
}

func TestCrowdSecRefreshWithoutCrowdSecReportsNotInstalled(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("s-2", "crowdsec.refresh", ""))
	res := col.waitFor(t, isResult("s-2"))
	m.wait()
	if res["status"] != "failed" || !strings.Contains(fmt.Sprint(res["summary"]), "no está instalado") || len(runner.called()) != 0 {
		t.Fatalf("resultado: %+v llamadas=%+v", res, runner.called())
	}
	state := col.waitFor(t, isState("crowdsec"))
	data, _ := state["data"].(map[string]any)
	if data["installed"] != false || data["version"] != nil || len(data["alerts"].([]any)) != 0 || len(data["decisions"].([]any)) != 0 {
		t.Fatalf("estado: %+v", state)
	}
}

func TestCrowdSecRefreshMalformedOutputFailsWithoutState(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(string, []string) cmdResult { return cmdResult{Stdout: []byte("basura\n")} }}
	m.run = runner.run
	withBinaries(m, "sudo", "cscli")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("s-3", "crowdsec.refresh", ""))
	res := col.waitFor(t, isResult("s-3"))
	m.wait()
	if res["status"] != "failed" {
		t.Fatalf("resultado: %+v", res)
	}
	for _, msg := range col.snapshot() {
		if msg["type"] == "state" {
			t.Fatalf("no se inventa un estado: %+v", msg)
		}
	}
}

// inputRunner registra lo que el connector escribe en la entrada estándar del helper.
type inputRunner struct {
	mu     sync.Mutex
	inputs []string
	args   [][]string
	reply  cmdResult
}

func (r *inputRunner) run(_ context.Context, input []byte, name string, args ...string) cmdResult {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.inputs = append(r.inputs, string(input))
	r.args = append(r.args, append([]string{filepath.Base(name)}, args...))
	return r.reply
}

func TestCrowdSecEnrollPassesKeyOnStdinOnly(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	in := &inputRunner{reply: cmdResult{Stdout: []byte("Watcher successfully enrolled. Visit https://app.crowdsec.net to accept it.\n")}}
	m.runInput = in.run
	withBinaries(m, "sudo", "cscli")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("e-1", "crowdsec.enroll", `{"key":"`+testEnrollKey+`"}`))
	res := col.waitFor(t, isResult("e-1"))
	m.wait()
	if res["status"] != "ok" || !strings.Contains(fmt.Sprint(res["summary"]), "Console") {
		t.Fatalf("resultado: %+v", res)
	}
	if len(in.args) != 1 || strings.Join(in.args[0], " ") != "sudo -n "+m.helperPath+" crowdsec-enroll" {
		t.Fatalf("argumentos: %+v", in.args)
	}
	if in.inputs[0] != testEnrollKey+"\n" {
		t.Fatalf("la clave va por stdin: %q", in.inputs[0])
	}
	if len(runner.called()) != 0 {
		t.Fatalf("la inscripción no usa el ejecutor sin stdin: %+v", runner.called())
	}
	for _, msg := range col.snapshot() {
		if strings.Contains(fmt.Sprint(msg), testEnrollKey) {
			t.Fatalf("la clave no debe salir del connector: %+v", msg)
		}
	}
}

func TestCrowdSecEnrollScrubsKeyFromFailure(t *testing.T) {
	m := newTestManager(t, true)
	m.run = (&fakeRunner{}).run
	in := &inputRunner{reply: cmdResult{Code: 1, Stderr: []byte("level=fatal msg=\"could not enroll instance: key " + testEnrollKey + " is invalid\"\n")}}
	m.runInput = in.run
	withBinaries(m, "sudo", "cscli")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("e-2", "crowdsec.enroll", `{"key":"`+testEnrollKey+`"}`))
	res := col.waitFor(t, isResult("e-2"))
	m.wait()
	summary := fmt.Sprint(res["summary"])
	if res["status"] != "failed" || strings.Contains(summary, testEnrollKey) || !strings.Contains(summary, "is invalid") {
		t.Fatalf("resultado: %+v", res)
	}
}

func TestCrowdSecEnrollWithoutCrowdSecFails(t *testing.T) {
	m := newTestManager(t, true)
	in := &inputRunner{}
	m.runInput = in.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("e-3", "crowdsec.enroll", `{"key":"`+testEnrollKey+`"}`))
	res := col.waitFor(t, isResult("e-3"))
	m.wait()
	if res["status"] != "failed" || len(in.args) != 0 {
		t.Fatalf("resultado: %+v llamadas=%+v", res, in.args)
	}
}

func TestSupportedActionsIncludeCrowdSec(t *testing.T) {
	got := strings.Join(SupportedActions(), ",")
	for _, a := range []string{"crowdsec.install", "crowdsec.refresh", "crowdsec.enroll"} {
		if !strings.Contains(got, a) {
			t.Fatalf("falta %s en %s", a, got)
		}
	}
}
