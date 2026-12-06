package main

// connector.update: la acción del panel que evita reinstalar a mano en cada servidor. Todo el
// trabajo privilegiado ocurre en el helper (`self-update`); aquí se comprueba que se le llama con
// los argumentos correctos y que su resultado se traduce a un estado honesto.

import (
	"strings"
	"testing"
)

func TestConnectorUpdateGoesThroughHelper(t *testing.T) {
	m := newTestManager(t, true)
	withBinaries(m, "sudo")
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Stdout: []byte("connector actualizado a v0.5.0; el servicio se reinicia en 5 s\n")}
	}}
	m.run = runner.run
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("u-1", "connector.update", ""))
	res := col.waitFor(t, isResult("u-1"))
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	if !strings.Contains(res["summary"].(string), "v0.5.0") {
		t.Fatalf("el resumen debe decir la versión instalada: %+v", res)
	}
	calls := runner.called()
	if len(calls) != 1 || calls[0].Name != "sudo" {
		t.Fatalf("llamadas: %+v", calls)
	}
	want := "-n " + m.helperPath + " self-update latest"
	if got := strings.Join(calls[0].Args, " "); got != want {
		t.Fatalf("sudo con argumentos inesperados: %q (se espera %q)", got, want)
	}
}

func TestConnectorUpdateReportsHelperFailure(t *testing.T) {
	m := newTestManager(t, true)
	withBinaries(m, "sudo")
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Code: 70, Stderr: []byte("agents-city-helper: la firma de SHA256SUMS no es válida: no se instala nada\n")}
	}}
	m.run = runner.run
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("u-2", "connector.update", ""))
	res := col.waitFor(t, isResult("u-2"))
	if res["status"] != "failed" {
		t.Fatalf("%+v", res)
	}
	if !strings.Contains(res["summary"].(string), "firma") {
		t.Fatalf("el motivo real debe llegar al panel: %+v", res)
	}
}

func TestConnectorUpdateNeedsHelperInstalled(t *testing.T) {
	m := newTestManager(t, true)
	m.helperPath = m.helperPath + ".no-existe"
	withBinaries(m, "sudo")
	runner := &fakeRunner{}
	m.run = runner.run
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("u-3", "connector.update", ""))
	res := col.waitFor(t, isResult("u-3"))
	if res["status"] != "failed" || !strings.Contains(res["summary"].(string), "helper") {
		t.Fatalf("%+v", res)
	}
	if len(runner.called()) != 0 {
		t.Fatalf("sin helper no se ejecuta nada: %+v", runner.called())
	}
}

// La acción no admite argumentos: cualquier `args` se rechaza sin tocar el helper.
func TestConnectorUpdateRejectsArguments(t *testing.T) {
	m := newTestManager(t, true)
	withBinaries(m, "sudo")
	runner := &fakeRunner{}
	m.run = runner.run
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("u-4", "connector.update", `{"pid":1}`))
	res := col.waitFor(t, isResult("u-4"))
	if res["status"] != "rejected" {
		t.Fatalf("%+v", res)
	}
	if len(runner.called()) != 0 {
		t.Fatalf("una petición inválida no debe ejecutar nada: %+v", runner.called())
	}
}
