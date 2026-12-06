package main

// Pruebas de clamav.install: el helper root recibe el subcomando cerrado y, tras el éxito, el
// connector reanuncia sus capacidades (mensaje `capabilities`) para habilitar av.scan.

import (
	"strings"
	"testing"
)

func TestClamavInstallCallsHelperAndReannouncesCapabilities(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo", "clamscan", "apt-get")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("c-1", "clamav.install", "null"))
	res := col.waitFor(t, isResult("c-1"))
	m.wait()
	if res["status"] != "ok" {
		t.Fatalf("resultado: %+v", res)
	}
	calls := runner.called()
	if len(calls) != 1 || calls[0].Name != "sudo" || strings.Join(calls[0].Args, " ") != "-n "+m.helperPath+" install-clamav" {
		t.Fatalf("llamadas al helper: %+v", calls)
	}
	caps := col.waitFor(t, func(msg map[string]any) bool { return msg["type"] == "capabilities" })
	data, _ := caps["data"].(map[string]any)
	if data["allowActions"] != true || data["clamav"] != true || data["packageManager"] != "apt" {
		t.Fatalf("capacidades: %+v", caps)
	}
}

func TestClamavInstallPropagatesHelperFailure(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(name string, _ []string) cmdResult {
		return cmdResult{Code: 2, Stderr: []byte("E: no se pudo instalar\n")}
	}}
	m.run = runner.run
	withBinaries(m, "sudo", "apt-get")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("c-2", "clamav.install", ""))
	res := col.waitFor(t, isResult("c-2"))
	m.wait()
	summary, _ := res["summary"].(string)
	if res["status"] != "failed" || !strings.Contains(summary, "código 2") || !strings.Contains(summary, "no se pudo instalar") {
		t.Fatalf("resultado: %+v", res)
	}
	for _, msg := range col.snapshot() {
		if msg["type"] == "capabilities" {
			t.Fatal("un fallo no debe reanunciar capacidades")
		}
	}
}

func TestClamavInstallWithoutHelperFails(t *testing.T) {
	m := newTestManager(t, true)
	m.helperPath = m.helperPath + "-no-existe"
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("c-3", "clamav.install", ""))
	res := col.waitFor(t, isResult("c-3"))
	m.wait()
	if res["status"] != "failed" || !strings.Contains(res["summary"].(string), "helper") || len(runner.called()) != 0 {
		t.Fatalf("resultado: %+v llamadas=%+v", res, runner.called())
	}
}

func TestClamavInstallRejectsArguments(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo", "apt-get")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("c-4", "clamav.install", `{"paths":["/tmp"]}`))
	res := col.waitFor(t, isResult("c-4"))
	m.wait()
	if res["status"] != "rejected" || len(runner.called()) != 0 {
		t.Fatalf("resultado: %+v llamadas=%+v", res, runner.called())
	}
}
