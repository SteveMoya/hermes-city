package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// --- parsers puros ---

func TestParseAptSimulate(t *testing.T) {
	out := `NOTE: This is only a simulation!
Inst libssl3 [3.0.11-1~deb12u1] (3.0.11-1~deb12u2 Debian-Security:12/stable-security [amd64])
Inst base-files [12.4+deb12u1] (12.4+deb12u2 Debian:12.2/stable [amd64]) []
Inst newpkg (1.0 Debian:12/stable [amd64])
Conf libssl3 (3.0.11-1~deb12u2 Debian-Security:12/stable-security [amd64])
Remv oldpkg [1.0]
`
	pending, security := parseAptSimulate(out)
	if len(pending) != 3 || security != 1 {
		t.Fatalf("pending=%+v security=%d", pending, security)
	}
	if pending[0].Name != "libssl3" || pending[0].From == nil || *pending[0].From != "3.0.11-1~deb12u1" || pending[0].To != "3.0.11-1~deb12u2" {
		t.Fatalf("primer paquete: %+v", pending[0])
	}
	if pending[2].Name != "newpkg" || pending[2].From != nil || pending[2].To != "1.0" {
		t.Fatalf("paquete nuevo sin versión previa: %+v", pending[2])
	}
}

func TestParseDnfCheckUpdate(t *testing.T) {
	out := `
kernel.x86_64                 6.5.6-300.fc39              updates
openssl-libs.x86_64           1:3.1.1-4.fc39              updates

Obsoleting Packages
foo.x86_64   1.0   updates
`
	pending := parseDnfCheckUpdate(out)
	if len(pending) != 2 || pending[0].Name != "kernel" || pending[0].To != "6.5.6-300.fc39" || pending[0].From != nil {
		t.Fatalf("pending=%+v", pending)
	}
}

func TestParsePacmanUpdates(t *testing.T) {
	pending := parsePacmanUpdates("linux 6.5.1.arch1-1 -> 6.5.2.arch1-1\nbasura sin flecha\nzlib 1.3-1 -> 1.3.1-1\n")
	if len(pending) != 2 || pending[0].Name != "linux" || pending[0].From == nil || *pending[0].From != "6.5.1.arch1-1" || pending[1].To != "1.3.1-1" {
		t.Fatalf("pending=%+v", pending)
	}
}

func TestParseClamscan(t *testing.T) {
	out := `/tmp/eicar.com: Win.Test.EICAR_HDB-1 FOUND
/tmp/x y/z: Heuristics.Foo FOUND

----------- SCAN SUMMARY -----------
Known viruses: 8700000
Scanned directories: 3
Scanned files: 42
Infected files: 2
`
	infected, scanned, ok := parseClamscan(out)
	if !ok || scanned != 42 || len(infected) != 2 || infected[0].Path != "/tmp/eicar.com" || infected[0].Signature != "Win.Test.EICAR_HDB-1" || infected[1].Path != "/tmp/x y/z" {
		t.Fatalf("infected=%+v scanned=%d ok=%v", infected, scanned, ok)
	}
	if _, _, ok := parseClamscan("sin resumen"); ok {
		t.Fatal("sin resumen no debe darse por bueno")
	}
}

// --- validación ---

func TestValidateActionArgs(t *testing.T) {
	m := newTestManager(t, true)
	self := os.Getpid()
	cases := []struct {
		name, action, args string
		ok                 bool
	}{
		{"acción desconocida", "rm.all", `null`, false},
		{"vacía", "", `null`, false},
		{"proc.list sin args", "proc.list", `null`, true},
		{"proc.list con args raros", "proc.list", `{"pid":3}`, false},
		{"signal ok", "proc.signal", `{"pid":4242,"signal":"TERM"}`, true},
		{"signal KILL", "proc.signal", `{"pid":4242,"signal":"KILL"}`, true},
		{"signal HUP", "proc.signal", `{"pid":4242,"signal":"HUP"}`, true},
		{"pid 1", "proc.signal", `{"pid":1,"signal":"TERM"}`, false},
		{"pid 0", "proc.signal", `{"pid":0,"signal":"TERM"}`, false},
		{"pid negativo", "proc.signal", `{"pid":-5,"signal":"TERM"}`, false},
		{"pid decimal", "proc.signal", `{"pid":12.5,"signal":"TERM"}`, false},
		{"pid cadena", "proc.signal", `{"pid":"12; rm","signal":"TERM"}`, false},
		{"pid ausente", "proc.signal", `{"signal":"TERM"}`, false},
		{"pid propio", "proc.signal", `{"pid":` + strconv.Itoa(self) + `,"signal":"TERM"}`, false},
		{"señal STOP", "proc.signal", `{"pid":4242,"signal":"STOP"}`, false},
		{"señal minúscula", "proc.signal", `{"pid":4242,"signal":"term"}`, false},
		{"señal ausente", "proc.signal", `{"pid":4242}`, false},
		{"signal con paths", "proc.signal", `{"pid":4242,"signal":"TERM","paths":["/tmp"]}`, false},
		{"updates.check con args", "updates.check", `{"pid":4242}`, false},
		{"reboot sin args", "reboot", `{}`, true},
		{"shutdown sin args", "shutdown", `{}`, true},
		{"shutdown con args", "shutdown", `{"pid":4242}`, false},
		{"av.scan por defecto", "av.scan", `null`, true},
		{"av.scan /tmp/x", "av.scan", `{"paths":["/tmp/x/"]}`, true},
		{"av.scan /etc", "av.scan", `{"paths":["/etc"]}`, false},
		{"av.scan con ..", "av.scan", `{"paths":["/tmp/../etc"]}`, false},
		{"av.scan prefijo falso", "av.scan", `{"paths":["/tmpx"]}`, false},
		{"av.scan relativa", "av.scan", `{"paths":["tmp"]}`, false},
		{"av.scan opción", "av.scan", `{"paths":["--database=/etc/shadow"]}`, false},
		{"av.scan con NUL", "av.scan", `{"paths":["/tmp/a\u0000b"]}`, false},
		{"av.scan vacía", "av.scan", `{"paths":[]}`, true},
	}
	for _, tc := range cases {
		_, reason := m.validate(tc.action, json.RawMessage(tc.args))
		if (reason == "") != tc.ok {
			t.Errorf("%s: ok=%v motivo=%q", tc.name, tc.ok, reason)
		}
	}
}

func TestValidatePathsAreNormalized(t *testing.T) {
	m := newTestManager(t, true)
	req, reason := m.validate("av.scan", json.RawMessage(`{"paths":["/tmp//a/./b/","/tmp/a/b"]}`))
	if reason != "" || len(req.Paths) != 1 || req.Paths[0] != "/tmp/a/b" {
		t.Fatalf("req=%+v motivo=%q", req, reason)
	}
}

// --- proc.list sobre un /proc de pega ---

func writeFakeProc(t *testing.T, root string, pid int, comm string, ticks int, rssPages int, uid int, cmdline string) {
	t.Helper()
	dir := filepath.Join(root, strconv.Itoa(pid))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Campos tras ")": estado, ppid, pgrp, session, tty, tpgid, flags, minflt, cminflt, majflt, cmajflt,
	// utime, stime, cutime, cstime, prio, nice, threads, itrealvalue, starttime, vsize, rss.
	stat := strconv.Itoa(pid) + " (" + comm + ") S 1 1 1 0 -1 0 0 0 0 0 " + strconv.Itoa(ticks) + " 0 0 0 20 0 1 0 100 1000000 " + strconv.Itoa(rssPages) + " 0\n"
	mustWrite(t, filepath.Join(dir, "stat"), stat)
	mustWrite(t, filepath.Join(dir, "status"), "Name:\t"+comm+"\nUid:\t"+strconv.Itoa(uid)+"\t"+strconv.Itoa(uid)+"\t0\t0\n")
	mustWrite(t, filepath.Join(dir, "cmdline"), cmdline)
}

func mustWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestListProcessesFixture(t *testing.T) {
	root := t.TempDir()
	writeFakeProc(t, root, 10, "busy", 1000, 50, 1000, "busy\x00--password=hunter2\x00--key=sk-abcdefghijklmnopqrstuvwxyz")
	writeFakeProc(t, root, 11, "idle", 5, 400, 1000, "idle\x00--flag")
	writeFakeProc(t, root, 12, "kthread", 0, 0, 0, "")
	if err := os.MkdirAll(filepath.Join(root, "self"), 0o755); err != nil { // no numérico: se ignora
		t.Fatal(err)
	}
	users := func(uid string) string { return "user" + uid }
	t0 := time.Unix(1_700_000_000, 0)
	first, samples := listProcesses(root, nil, t0, users)
	if len(first) != 3 {
		t.Fatalf("procesos: %+v", first)
	}
	for _, p := range first {
		if p.CPUPercent != nil {
			t.Fatalf("la primera muestra debe llevar cpuPercent null: %+v", p)
		}
	}
	// Sin CPU conocida se ordena por memoria: idle (400 págs) primero.
	if first[0].Name != "idle" || first[0].MemBytes != uint64(400*os.Getpagesize()) || first[0].User != "user1000" {
		t.Fatalf("orden/memoria/usuario: %+v", first[0])
	}
	for _, p := range first {
		if strings.Contains(p.Cmd, "hunter2") || strings.Contains(p.Cmd, "sk-abcdefghijkl") {
			t.Fatalf("la línea de comandos debe ir redactada: %q", p.Cmd)
		}
		if p.Name == "kthread" && p.Cmd != "[kthread]" {
			t.Fatalf("hilo del kernel: %q", p.Cmd)
		}
	}
	// Segunda muestra, 10 s después: busy consumió 200 ticks = 2 s = 20 %.
	writeFakeProc(t, root, 10, "busy", 1200, 50, 1000, "busy")
	second, _ := listProcesses(root, samples, t0.Add(10*time.Second), users)
	if second[0].Name != "busy" || second[0].CPUPercent == nil || *second[0].CPUPercent < 19.9 || *second[0].CPUPercent > 20.1 {
		t.Fatalf("cpu entre muestras: %+v", second[0])
	}
}

func TestListProcessesCapsAt100AndTruncatesCmd(t *testing.T) {
	root := t.TempDir()
	for pid := 100; pid < 250; pid++ {
		writeFakeProc(t, root, pid, "p", pid, 1, 1000, strings.Repeat("x", 500))
	}
	list, _ := listProcesses(root, nil, time.Now(), func(string) string { return "u" })
	if len(list) != 100 {
		t.Fatalf("debe haber como mucho 100, hay %d", len(list))
	}
	if n := len([]rune(list[0].Cmd)); n > 200 {
		t.Fatalf("cmd > 200: %d", n)
	}
}

func TestListProcessesRealProc(t *testing.T) {
	list, _ := listProcesses("/proc", nil, time.Now(), lookupUserName)
	found := false
	for _, p := range list {
		if p.PID == os.Getpid() {
			found = true
		}
	}
	// El proceso de prueba podría quedar fuera del top 100 en una máquina muy cargada.
	if len(list) == 0 || len(list) > 100 {
		t.Fatalf("lista real: %d procesos", len(list))
	}
	_ = found
}

// --- manager con runner falso ---

type recordedCall struct {
	Name string
	Args []string
}

type fakeRunner struct {
	mu    sync.Mutex
	calls []recordedCall
	reply func(name string, args []string) cmdResult
}

func (f *fakeRunner) run(_ context.Context, name string, args ...string) cmdResult {
	f.mu.Lock()
	f.calls = append(f.calls, recordedCall{filepath.Base(name), append([]string(nil), args...)})
	reply := f.reply
	f.mu.Unlock()
	if reply == nil {
		return cmdResult{}
	}
	return reply(filepath.Base(name), args)
}

func (f *fakeRunner) called() []recordedCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]recordedCall(nil), f.calls...)
}

type msgCollector struct {
	mu   sync.Mutex
	msgs []map[string]any
	ch   chan struct{}
}

func newMsgCollector() *msgCollector { return &msgCollector{ch: make(chan struct{}, 256)} }

func (c *msgCollector) send(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		return err
	}
	c.mu.Lock()
	c.msgs = append(c.msgs, m)
	c.mu.Unlock()
	c.ch <- struct{}{}
	return nil
}

// waitFor espera un mensaje que cumpla el predicado (los ya recibidos cuentan).
func (c *msgCollector) waitFor(t *testing.T, match func(map[string]any) bool) map[string]any {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		c.mu.Lock()
		for _, m := range c.msgs {
			if match(m) {
				c.mu.Unlock()
				return m
			}
		}
		c.mu.Unlock()
		select {
		case <-c.ch:
		case <-deadline:
			t.Fatalf("no llegó el mensaje esperado; recibidos: %v", c.snapshot())
			return nil
		}
	}
}

func (c *msgCollector) snapshot() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any(nil), c.msgs...)
}

func isResult(id string) func(map[string]any) bool {
	return func(m map[string]any) bool { return m["type"] == "action.result" && m["actionId"] == id }
}

func isState(kind string) func(map[string]any) bool {
	return func(m map[string]any) bool { return m["type"] == "state" && m["kind"] == kind }
}

func newTestManager(t *testing.T, allow bool) *ActionManager {
	t.Helper()
	m := newActionManager(allow, slog.New(slog.NewTextHandler(io.Discard, nil)))
	helper := filepath.Join(t.TempDir(), "agents-city-helper")
	mustWrite(t, helper, "#!/bin/sh\n")
	m.helperPath = helper
	m.rebootFlagPath = filepath.Join(t.TempDir(), "no-reboot-required")
	// Hermético: el /etc/crowdsec de la máquina que corre las pruebas no cuenta.
	m.crowdsecDir = filepath.Join(t.TempDir(), "sin-crowdsec")
	return m
}

// withPackageManager hace que lookPath solo encuentre los binarios dados.
func withBinaries(m *ActionManager, names ...string) {
	set := map[string]bool{}
	for _, n := range names {
		set[n] = true
	}
	m.lookPath = func(name string) (string, error) {
		if set[name] {
			return "/usr/bin/" + name, nil
		}
		return "", errors.New("no encontrado")
	}
}

func action(id, name string, args string) inboundMessage {
	msg := inboundMessage{Type: "action", ActionID: id, Action: name}
	if args != "" {
		msg.Args = json.RawMessage(args)
	}
	return msg
}

func TestRejectsEverythingWithoutAllowActions(t *testing.T) {
	m := newTestManager(t, false)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "apt-get", "sudo", "clamscan")
	col := newMsgCollector()
	m.attach(col.send)
	for _, name := range SupportedActions() {
		m.handle(action("a-"+strings.ReplaceAll(name, ".", "-"), name, `{"pid":4242,"signal":"TERM"}`))
	}
	for _, name := range SupportedActions() {
		res := col.waitFor(t, isResult("a-"+strings.ReplaceAll(name, ".", "-")))
		if res["status"] != "rejected" || res["summary"] != "Acciones deshabilitadas en este servidor" {
			t.Fatalf("%s: %+v", name, res)
		}
	}
	if len(runner.called()) != 0 {
		t.Fatalf("no debe ejecutarse nada: %+v", runner.called())
	}
}

func TestUnknownActionIsRejectedAndSessionSurvives(t *testing.T) {
	m := newTestManager(t, true)
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("x-1", "rm.all", `{"cmd":"rm -rf /"}`))
	res := col.waitFor(t, isResult("x-1"))
	if res["status"] != "rejected" {
		t.Fatalf("%+v", res)
	}
	// Tras el rechazo la siguiente acción válida funciona.
	m.handle(action("x-2", "proc.list", ""))
	if got := col.waitFor(t, isResult("x-2")); got["status"] != "ok" {
		t.Fatalf("%+v", got)
	}
}

func TestProcListReportsRealProcesses(t *testing.T) {
	m := newTestManager(t, true)
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("p-1", "proc.list", ""))
	state := col.waitFor(t, isState("processes"))
	data, _ := state["data"].(map[string]any)
	procs, _ := data["processes"].([]any)
	if len(procs) == 0 || len(procs) > 100 || data["measuredAt"] == nil {
		t.Fatalf("estado de procesos: %d procesos, measuredAt=%v", len(procs), data["measuredAt"])
	}
	first, _ := procs[0].(map[string]any)
	if first["cpuPercent"] != nil {
		t.Fatalf("la primera muestra lleva cpuPercent null: %+v", first)
	}
	if res := col.waitFor(t, isResult("p-1")); res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	// Segunda muestra: ahora hay CPU medida para algún proceso.
	m.handle(action("p-2", "proc.list", ""))
	col.waitFor(t, isResult("p-2"))
	states := 0
	for _, msg := range col.snapshot() {
		if isState("processes")(msg) {
			states++
		}
	}
	if states != 2 {
		t.Fatalf("estados de procesos: %d", states)
	}
}

func TestHostileArgsAreRejectedWithoutRunningAnything(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "apt-get", "sudo", "clamscan")
	col := newMsgCollector()
	m.attach(col.send)
	hostile := []struct{ name, args string }{
		{"proc.signal", `{"pid":1,"signal":"KILL"}`},
		{"proc.signal", `{"pid":"1; rm -rf /","signal":"TERM"}`},
		{"proc.signal", `{"pid":4242,"signal":"TERM; reboot"}`},
		{"av.scan", `{"paths":["/etc/shadow"]}`},
		{"av.scan", `{"paths":["/tmp/../root"]}`},
		{"updates.check", `{"extra":"$(reboot)"}`},
	}
	for i, h := range hostile {
		id := "h-" + strconv.Itoa(i)
		m.handle(action(id, h.name, h.args))
		if res := col.waitFor(t, isResult(id)); res["status"] != "rejected" {
			t.Fatalf("%s %s: %+v", h.name, h.args, res)
		}
	}
	if len(runner.called()) != 0 {
		t.Fatalf("argumentos hostiles ejecutaron algo: %+v", runner.called())
	}
}

func TestSecondActionWhileBusyIsRejected(t *testing.T) {
	m := newTestManager(t, true)
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	runner := &fakeRunner{reply: func(name string, _ []string) cmdResult {
		if name == "apt-get" {
			started <- struct{}{}
			<-release
		}
		return cmdResult{}
	}}
	m.run = runner.run
	withBinaries(m, "apt-get")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("b-1", "updates.check", ""))
	<-started
	m.handle(action("b-2", "proc.list", ""))
	res := col.waitFor(t, isResult("b-2"))
	if res["status"] != "rejected" || res["summary"] != "Hay otra acción en curso" {
		t.Fatalf("%+v", res)
	}
	close(release)
	if first := col.waitFor(t, isResult("b-1")); first["status"] != "ok" {
		t.Fatalf("%+v", first)
	}
	// Liberada la ocupación, otra acción vuelve a funcionar.
	m.handle(action("b-3", "proc.list", ""))
	if res := col.waitFor(t, isResult("b-3")); res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
}

func TestUpdatesCheckApt(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(name string, args []string) cmdResult {
		return cmdResult{Stdout: []byte("Inst libssl3 [1.0] (1.1 Debian-Security:12/stable-security [amd64])\nInst curl [7.0] (7.1 Debian:12/stable [amd64])\n")}
	}}
	m.run = runner.run
	withBinaries(m, "apt-get")
	mustWrite(t, m.rebootFlagPath, "*** System restart required ***\n")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("u-1", "updates.check", ""))
	state := col.waitFor(t, isState("updates"))
	data := state["data"].(map[string]any)
	if data["manager"] != "apt" || data["count"] != float64(2) || data["securityCount"] != float64(1) || data["rebootRequired"] != true || data["measuredAt"] == nil {
		t.Fatalf("%+v", data)
	}
	res := col.waitFor(t, isResult("u-1"))
	if res["status"] != "ok" || !strings.Contains(res["summary"].(string), "2") {
		t.Fatalf("%+v", res)
	}
	calls := runner.called()
	if len(calls) != 1 || calls[0].Name != "apt-get" || strings.Join(calls[0].Args, " ") != "-s dist-upgrade" {
		t.Fatalf("llamadas: %+v", calls)
	}
}

func TestUpdatesCheckDnfExitCodes(t *testing.T) {
	for _, tc := range []struct {
		code   int
		out    string
		status string
		count  float64
	}{
		{100, "kernel.x86_64 6.5 updates\n", "ok", 1},
		{0, "", "ok", 0},
		{1, "", "failed", -1},
	} {
		m := newTestManager(t, true)
		runner := &fakeRunner{reply: func(name string, args []string) cmdResult {
			for _, a := range args {
				if a == "--security" {
					return cmdResult{Code: 0}
				}
			}
			return cmdResult{Code: tc.code, Stdout: []byte(tc.out)}
		}}
		m.run = runner.run
		withBinaries(m, "dnf")
		col := newMsgCollector()
		m.attach(col.send)
		m.handle(action("d-1", "updates.check", ""))
		res := col.waitFor(t, isResult("d-1"))
		if res["status"] != tc.status {
			t.Fatalf("código %d: %+v", tc.code, res)
		}
		if tc.count >= 0 {
			data := col.waitFor(t, isState("updates"))["data"].(map[string]any)
			if data["count"] != tc.count || data["manager"] != "dnf" {
				t.Fatalf("código %d: %+v", tc.code, data)
			}
		}
	}
}

func TestUpdatesCheckWithoutPackageManagerSaysSo(t *testing.T) {
	m := newTestManager(t, true)
	withBinaries(m) // nada instalado
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("n-1", "updates.check", ""))
	res := col.waitFor(t, isResult("n-1"))
	if res["status"] != "failed" || !strings.Contains(res["summary"].(string), "gestor de paquetes") {
		t.Fatalf("%+v", res)
	}
	for _, msg := range col.snapshot() {
		if isState("updates")(msg) {
			t.Fatal("no se debe inventar un estado de actualizaciones")
		}
	}
}

func TestUpdatesApplyUsesHelperAndRechecks(t *testing.T) {
	m := newTestManager(t, true)
	pendingAfter := false
	runner := &fakeRunner{reply: func(name string, args []string) cmdResult {
		if name == "sudo" {
			pendingAfter = true // el helper "aplicó" todo
			return cmdResult{}
		}
		if pendingAfter {
			return cmdResult{}
		}
		return cmdResult{Stdout: []byte("Inst curl [7.0] (7.1 Debian:12/stable [amd64])\n")}
	}}
	m.run = runner.run
	withBinaries(m, "apt-get", "sudo")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("g-1", "updates.apply", ""))
	res := col.waitFor(t, isResult("g-1"))
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	state := col.waitFor(t, isState("updates"))["data"].(map[string]any)
	if state["count"] != float64(0) {
		t.Fatalf("tras aplicar se repite el chequeo: %+v", state)
	}
	var sawSudo bool
	for _, c := range runner.called() {
		if c.Name == "sudo" {
			sawSudo = true
			if strings.Join(c.Args, " ") != "-n "+m.helperPath+" updates-apply" {
				t.Fatalf("sudo con argumentos inesperados: %+v", c.Args)
			}
		}
	}
	if !sawSudo {
		t.Fatal("updates.apply debe pasar por el helper")
	}
}

func TestUpdatesApplyFailsWhenHelperMissing(t *testing.T) {
	m := newTestManager(t, true)
	m.helperPath = filepath.Join(t.TempDir(), "no-existe")
	withBinaries(m, "apt-get", "sudo")
	runner := &fakeRunner{}
	m.run = runner.run
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("g-2", "updates.apply", ""))
	res := col.waitFor(t, isResult("g-2"))
	if res["status"] != "failed" || !strings.Contains(res["summary"].(string), "helper") || len(runner.called()) != 0 {
		t.Fatalf("%+v llamadas=%+v", res, runner.called())
	}
}

func TestAVScanWithoutClamavReportsUnavailable(t *testing.T) {
	m := newTestManager(t, true)
	withBinaries(m, "apt-get")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("s-1", "av.scan", ""))
	res := col.waitFor(t, isResult("s-1"))
	if res["status"] != "failed" || res["summary"] != "ClamAV no instalado" {
		t.Fatalf("%+v", res)
	}
	data := col.waitFor(t, isState("security"))["data"].(map[string]any)
	if data["available"] != false || data["engine"] != "clamav" || data["measuredAt"] == nil {
		t.Fatalf("%+v", data)
	}
}

func TestAVScanParsesFoundAndSummary(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(name string, args []string) cmdResult {
		return cmdResult{Code: 1, Stdout: []byte("/tmp/eicar.com: Win.Test.EICAR_HDB-1 FOUND\n\n----------- SCAN SUMMARY -----------\nScanned files: 7\nInfected files: 1\n")}
	}}
	m.run = runner.run
	withBinaries(m, "clamscan")
	m.roots = []string{t.TempDir()}
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("s-2", "av.scan", ""))
	res := col.waitFor(t, isResult("s-2"))
	if res["status"] != "ok" || !strings.Contains(res["summary"].(string), "1") {
		t.Fatalf("%+v", res)
	}
	data := col.waitFor(t, isState("security"))["data"].(map[string]any)
	last := data["lastScan"].(map[string]any)
	infected := last["infected"].([]any)
	if data["available"] != true || last["scannedFiles"] != float64(7) || len(infected) != 1 || last["startedAt"] == nil || last["finishedAt"] == nil {
		t.Fatalf("%+v", data)
	}
	call := runner.called()[0]
	if call.Name != "clamscan" || call.Args[0] != "-r" || call.Args[1] != "--infected" {
		t.Fatalf("clamscan con argumentos inesperados: %+v", call)
	}
	// Código 2 de clamscan = error: no se inventa un escaneo limpio.
	runner.reply = func(string, []string) cmdResult { return cmdResult{Code: 2, Stderr: []byte("ERROR: boom")} }
	m.handle(action("s-3", "av.scan", ""))
	if res := col.waitFor(t, isResult("s-3")); res["status"] != "failed" {
		t.Fatalf("%+v", res)
	}
}

func TestRebootAnswersBeforeRunningHelper(t *testing.T) {
	m := newTestManager(t, true)
	col := newMsgCollector()
	var sentBeforeRun bool
	runner := &fakeRunner{reply: func(name string, args []string) cmdResult {
		for _, msg := range col.snapshot() {
			if isResult("r-1")(msg) && msg["status"] == "ok" && msg["summary"] == "Reiniciando" {
				sentBeforeRun = true
			}
		}
		return cmdResult{}
	}}
	m.run = runner.run
	withBinaries(m, "sudo")
	m.attach(col.send)
	m.handle(action("r-1", "reboot", ""))
	col.waitFor(t, isResult("r-1"))
	m.wait()
	calls := runner.called()
	if len(calls) != 1 || calls[0].Name != "sudo" || strings.Join(calls[0].Args, " ") != "-n "+m.helperPath+" reboot" {
		t.Fatalf("llamadas: %+v", calls)
	}
	if !sentBeforeRun {
		t.Fatal("«Reiniciando» debe enviarse ANTES de ejecutar el helper")
	}
}

func TestShutdownAnswersBeforeRunningHelper(t *testing.T) {
	m := newTestManager(t, true)
	col := newMsgCollector()
	var sentBeforeRun bool
	runner := &fakeRunner{reply: func(name string, args []string) cmdResult {
		for _, msg := range col.snapshot() {
			if isResult("p-1")(msg) && msg["status"] == "ok" && msg["summary"] == "Apagando" {
				sentBeforeRun = true
			}
		}
		return cmdResult{}
	}}
	m.run = runner.run
	withBinaries(m, "sudo")
	m.attach(col.send)
	m.handle(action("p-1", "shutdown", ""))
	col.waitFor(t, isResult("p-1"))
	m.wait()
	calls := runner.called()
	if len(calls) != 1 || calls[0].Name != "sudo" || strings.Join(calls[0].Args, " ") != "-n "+m.helperPath+" shutdown" {
		t.Fatalf("llamadas: %+v", calls)
	}
	if !sentBeforeRun {
		t.Fatal("«Apagando» debe enviarse ANTES de ejecutar el helper")
	}
}

func TestShutdownHelperFailureSendsFailedWithSameID(t *testing.T) {
	m := newTestManager(t, true)
	col := newMsgCollector()
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Code: 1, Stderr: []byte("Failed to power off system")}
	}}
	m.run = runner.run
	withBinaries(m, "sudo")
	m.attach(col.send)
	m.handle(action("p-2", "shutdown", ""))
	m.wait()
	var statuses []any
	for _, msg := range col.snapshot() {
		if isResult("p-2")(msg) {
			statuses = append(statuses, msg["status"])
		}
	}
	if len(statuses) != 2 || statuses[0] != "ok" || statuses[1] != "failed" {
		t.Fatalf("se esperaba ok y después failed: %+v", statuses)
	}
}

func TestShutdownWithoutHelperFailsWithoutRunning(t *testing.T) {
	m := newTestManager(t, true)
	m.helperPath = filepath.Join(t.TempDir(), "no-existe")
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("p-3", "shutdown", ""))
	if res := col.waitFor(t, isResult("p-3")); res["status"] != "failed" {
		t.Fatalf("%+v", res)
	}
	m.wait()
	if len(runner.called()) != 0 {
		t.Fatalf("no debe ejecutarse nada: %+v", runner.called())
	}
}

func TestProcSignalOwnProcessUsesKill(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Skipf("sleep no disponible: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("k-1", "proc.signal", `{"pid":`+strconv.Itoa(cmd.Process.Pid)+`,"signal":"TERM"}`))
	if res := col.waitFor(t, isResult("k-1")); res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("el proceso no murió con SIGTERM")
	}
	if len(runner.called()) != 0 {
		t.Fatalf("un proceso propio no necesita helper: %+v", runner.called())
	}
}

func TestProcSignalForeignProcessGoesThroughHelper(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo")
	m.isOwnProcess = func(int) (bool, error) { return false, nil }
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("k-2", "proc.signal", `{"pid":4242,"signal":"HUP"}`))
	if res := col.waitFor(t, isResult("k-2")); res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	calls := runner.called()
	if len(calls) != 1 || calls[0].Name != "sudo" || strings.Join(calls[0].Args, " ") != "-n "+m.helperPath+" kill 4242 HUP" {
		t.Fatalf("llamadas: %+v", calls)
	}
}

func TestSummaryIsRedactedAndTruncated(t *testing.T) {
	out := summarize("fallo con sk-" + strings.Repeat("a", 30) + "\n" + strings.Repeat("é", 400))
	if strings.Contains(out, "sk-aaaa") || len([]rune(out)) > 300 || strings.Contains(out, "\n") {
		t.Fatalf("%q", out)
	}
}

// --- planificador ---

func TestSchedulerAutoUpdateOncePerDay(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(name string, args []string) cmdResult { return cmdResult{} }}
	m.run = runner.run
	withBinaries(m, "apt-get", "sudo")
	col := newMsgCollector()
	m.attach(col.send)
	day := time.Date(2026, 11, 27, 4, 10, 0, 0, time.Local)
	m.applySettings(true, 4)
	m.nextCheck = day.Add(100 * 24 * time.Hour) // sin chequeo periódico de por medio
	m.tick(day)
	res := col.waitFor(t, isResult("auto-2026-11-27"))
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	col.waitFor(t, isState("updates"))
	m.wait()
	before := len(runner.called())
	m.tick(day.Add(20 * time.Minute)) // mismo día: no repite
	m.wait()
	if len(runner.called()) != before {
		t.Fatalf("el auto-update corrió dos veces el mismo día: %+v", runner.called())
	}
	m.tick(day.Add(24 * time.Hour)) // día siguiente, misma hora
	col.waitFor(t, isResult("auto-2026-11-28"))
	m.wait()
}

func TestSchedulerRespectsHourAndAllowActionsAndSetting(t *testing.T) {
	for name, setup := range map[string]func(*ActionManager) time.Time{
		"otra hora": func(m *ActionManager) time.Time {
			m.applySettings(true, 4)
			return time.Date(2026, 11, 27, 9, 0, 0, 0, time.Local)
		},
		"desactivado": func(m *ActionManager) time.Time {
			m.applySettings(false, 4)
			return time.Date(2026, 11, 27, 4, 0, 0, 0, time.Local)
		},
		"sin allow-actions": func(m *ActionManager) time.Time {
			m.allow = false
			m.applySettings(true, 4)
			return time.Date(2026, 11, 27, 4, 0, 0, 0, time.Local)
		},
	} {
		m := newTestManager(t, true)
		runner := &fakeRunner{}
		m.run = runner.run
		withBinaries(m, "apt-get", "sudo")
		col := newMsgCollector()
		m.attach(col.send)
		now := setup(m)
		m.nextCheck = now.Add(48 * time.Hour) // sin chequeo periódico
		m.tick(now)
		m.wait()
		if len(runner.called()) != 0 || len(col.snapshot()) != 0 {
			t.Fatalf("%s: no debía ejecutarse nada: %+v", name, runner.called())
		}
	}
}

func TestSchedulerPeriodicCheckEverySixHours(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "apt-get")
	col := newMsgCollector()
	m.attach(col.send)
	now := time.Date(2026, 11, 27, 12, 0, 0, 0, time.Local)
	m.nextCheck = now
	m.tick(now)
	col.waitFor(t, isState("updates"))
	m.wait()
	n := len(runner.called())
	m.tick(now.Add(time.Hour)) // aún no toca
	m.wait()
	if len(runner.called()) != n {
		t.Fatal("el chequeo periódico no debe repetirse antes de 6 h")
	}
	m.tick(now.Add(6*time.Hour + time.Minute))
	m.wait()
	if len(runner.called()) != 2*n {
		t.Fatalf("a las 6 h debe repetirse: %d vs %d", len(runner.called()), n)
	}
}

func TestApplySettingsRejectsBadHour(t *testing.T) {
	m := newTestManager(t, true)
	m.applySettings(true, 24)
	m.applySettings(true, -1)
	if s := m.settingsSnapshot(); s.AutoUpdate {
		t.Fatalf("hora inválida no debe aplicarse: %+v", s)
	}
	m.applySettings(true, 23)
	if s := m.settingsSnapshot(); !s.AutoUpdate || s.Hour != 23 {
		t.Fatalf("%+v", s)
	}
}

func TestDetectPackageManagerOrder(t *testing.T) {
	m := newTestManager(t, true)
	withBinaries(m, "pacman", "dnf")
	if pm := m.packageManager(); pm == nil || *pm != "dnf" {
		t.Fatalf("%v", pm)
	}
	withBinaries(m, "apt-get", "dnf")
	if pm := m.packageManager(); pm == nil || *pm != "apt" {
		t.Fatalf("%v", pm)
	}
	withBinaries(m)
	if pm := m.packageManager(); pm != nil {
		t.Fatalf("sin gestor debe ser nil: %v", *pm)
	}
	withBinaries(m, "pacman")
	if pm := m.packageManager(); pm == nil || *pm != "pacman" {
		t.Fatalf("%v", pm)
	}
}

func TestAVScanPartialWhenClamscanCannotReadSomething(t *testing.T) {
	m := newTestManager(t, true)
	// Código 2 real de clamscan al recorrer /home sin root: avisos de permiso, pero sí escaneó.
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Code: 2, Stdout: []byte("WARNING: Permission denied: /srv/privado/carpeta\n/var/tmp/eicar: Win.Test.EICAR_HDB-1 FOUND\n----------- SCAN SUMMARY -----------\nScanned files: 42\nInfected files: 1\nEnd Date: 2026-12-06 20:40:33\n")}
	}}
	m.run = runner.run
	withBinaries(m, "clamscan")
	m.roots = []string{t.TempDir()}
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("s-4", "av.scan", ""))
	res := col.waitFor(t, isResult("s-4"))
	summary := res["summary"].(string)
	if res["status"] != "ok" || !strings.Contains(summary, "42") || !strings.Contains(summary, "avisos") {
		t.Fatalf("%+v", res)
	}
	// El aviso dice la causa, no el «End Date» del resumen.
	if !strings.Contains(summary, "Permission denied") || strings.Contains(summary, "End Date") {
		t.Fatalf("el aviso no explica nada: %s", summary)
	}
	m.wait()
}

func TestAVScanExplainsMissingSignatureDatabase(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Code: 2, Stderr: []byte("ERROR: Can't open file or directory\nERROR: Failed to load database: /var/lib/clamav/main.cvd: Permission denied\n")}
	}}
	m.run = runner.run
	withBinaries(m, "clamscan")
	m.roots = []string{t.TempDir()}
	col := newMsgCollector()
	m.attach(col.send)
	m.handle(action("s-5", "av.scan", ""))
	res := col.waitFor(t, isResult("s-5"))
	summary := res["summary"].(string)
	if res["status"] != "failed" {
		t.Fatalf("%+v", res)
	}
	if !strings.Contains(summary, "Failed to load database") || !strings.Contains(summary, "freshclam") {
		t.Fatalf("sin causa ni arreglo: %s", summary)
	}
	m.wait()
}
