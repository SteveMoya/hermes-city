package main

// Pruebas de cache.clean: va por el helper root con el subcomando CERRADO `clean-cache` (borrar bajo
// /var/cache exige root y el connector corre sin privilegios), reporta lo medido por el helper y un
// fallo no se presenta como éxito.

import (
	"strings"
	"testing"
)

func TestCacheCleanCallsHelperAndReportsMeasuredSpace(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Stdout: []byte("manager=apt cache=/var/cache/apt/archives before=1200 after=300 freed=900\n")}
	}}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-1", "cache.clean", "null"))
	res := col.waitFor(t, isResult("k-1"))
	m.wait()
	if res["status"] != "ok" {
		t.Fatalf("resultado: %+v", res)
	}
	summary, _ := res["summary"].(string)
	if !strings.Contains(summary, "900 MiB") || !strings.Contains(summary, "apt") {
		t.Fatalf("el resumen debe llevar lo que midió el helper: %q", summary)
	}
	calls := runner.called()
	if len(calls) != 1 || calls[0].Name != "sudo" {
		t.Fatalf("debe ir por el helper y solo una vez: %+v", calls)
	}
	if strings.Join(calls[0].Args, " ") != "-n "+m.helperPath+" clean-cache" {
		t.Fatalf("el subcomando debe ser clean-cache, sin argumentos: %+v", calls[0])
	}
}

func TestCacheCleanPropagatesHelperFailure(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Code: 1, Stderr: []byte("E: no se pudo limpiar\n")}
	}}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-2", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-2"))
	m.wait()
	summary, _ := res["summary"].(string)
	if res["status"] != "failed" || !strings.Contains(summary, "código 1") {
		t.Fatalf("un fallo del helper no puede salir ok: %+v", res)
	}
}

func TestCacheCleanWithoutHelperFails(t *testing.T) {
	m := newTestManager(t, true)
	m.helperPath = m.helperPath + "-no-existe"
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-3", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-3"))
	m.wait()
	if res["status"] != "failed" || !strings.Contains(res["summary"].(string), "helper") {
		t.Fatalf("resultado: %+v", res)
	}
	if len(runner.called()) != 0 {
		t.Fatalf("sin helper no debe ejecutar nada: %+v", runner.called())
	}
}

func TestCacheCleanReportsOkWithoutInventingSpaceWhenUnmeasured(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		// El helper borró pero no pudo medir: freed viene vacío.
		return cmdResult{Stdout: []byte("manager=pacman cache=/var/cache/pacman/pkg before= after= freed=\n")}
	}}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-4", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-4"))
	m.wait()
	summary, _ := res["summary"].(string)
	if res["status"] != "ok" || !strings.Contains(summary, "no se pudo medir") {
		t.Fatalf("resultado: %+v", res)
	}
	if strings.Contains(summary, "MiB") {
		t.Fatalf("no debe afirmar una cantidad sin medir: %q", summary)
	}
}

func TestCacheCleanWithoutHelperDetailSaysSo(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(string, []string) cmdResult {
		return cmdResult{Stdout: []byte("salida inesperada\n")}
	}}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-5", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-5"))
	m.wait()
	if res["status"] != "ok" || !strings.Contains(res["summary"].(string), "no reportó el detalle") {
		t.Fatalf("resultado: %+v", res)
	}
}

func TestCacheCleanRejectsArguments(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "sudo")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-6", "cache.clean", `{"paths":["/tmp"]}`))
	res := col.waitFor(t, isResult("k-6"))
	m.wait()
	if res["status"] != "rejected" || len(runner.called()) != 0 {
		t.Fatalf("resultado: %+v llamadas=%+v", res, runner.called())
	}
}

// Un sudoers anterior a clean-cache no lista el subcomando: `sudo -n` falla pidiendo contraseña y el
// panel debe decir qué hacer en vez de mostrar el error crudo de sudo.
func TestCacheCleanSudoRuleMissingExplainsReinstall(t *testing.T) {
	for _, stderr := range []string{
		"sudo: a password is required\n",
		"sudo: interactive authentication is required\n",
	} {
		m := newTestManager(t, true)
		runner := &fakeRunner{reply: func(string, []string) cmdResult {
			return cmdResult{Code: 1, Stderr: []byte(stderr)}
		}}
		m.run = runner.run
		withBinaries(m, "sudo")
		col := newMsgCollector()
		m.attach(col.send)

		m.handle(action("k-7", "cache.clean", ""))
		res := col.waitFor(t, isResult("k-7"))
		m.wait()
		summary, _ := res["summary"].(string)
		if res["status"] != "failed" || !strings.Contains(summary, "reinstala el connector") {
			t.Fatalf("%q: debe indicar reinstalar el connector: %+v", stderr, res)
		}
		if strings.Contains(summary, "password") || strings.Contains(summary, "authentication") {
			t.Fatalf("%q: no debe volcar el error crudo de sudo: %q", stderr, summary)
		}
	}
}
