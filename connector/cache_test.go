package main

// Pruebas de cache.clean: la lista cerrada de gestores, la orden fija de cada uno, la medición
// antes/después y que un fallo del gestor no se reporte como éxito.

import (
	"strings"
	"testing"
)

// cacheReply simula `du` con la secuencia de tamaños dada (MiB) y deja pasar el resto.
func cacheReply(sizes ...string) func(string, []string) cmdResult {
	duCalls := 0
	return func(name string, _ []string) cmdResult {
		if name != "du" {
			return cmdResult{}
		}
		idx := duCalls
		duCalls++
		if idx >= len(sizes) {
			idx = len(sizes) - 1
		}
		return cmdResult{Stdout: []byte(sizes[idx] + "\t/cache\n")}
	}
}

func TestCacheCleanAptMeasuresFreedSpace(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: cacheReply("1200", "300")}
	m.run = runner.run
	withBinaries(m, "apt-get", "du")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-1", "cache.clean", "null"))
	res := col.waitFor(t, isResult("k-1"))
	m.wait()
	if res["status"] != "ok" {
		t.Fatalf("resultado: %+v", res)
	}
	summary, _ := res["summary"].(string)
	if !strings.Contains(summary, "900 MiB") || !strings.Contains(summary, "1200 → 300") {
		t.Fatalf("el resumen debe llevar lo medido: %q", summary)
	}
	calls := runner.called()
	if len(calls) != 3 {
		t.Fatalf("llamadas: %+v", calls)
	}
	if calls[0].Name != "du" || calls[1].Name != "apt-get" || strings.Join(calls[1].Args, " ") != "clean" {
		t.Fatalf("orden esperada du → apt-get clean → du: %+v", calls)
	}
	if calls[2].Name != "du" {
		t.Fatalf("la medición posterior falta: %+v", calls)
	}
}

func TestCacheCleanPacmanUsesPaccacheKeepingTwoVersions(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: cacheReply("27787", "100")}
	m.run = runner.run
	withBinaries(m, "pacman", "paccache", "du")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-2", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-2"))
	m.wait()
	if res["status"] != "ok" {
		t.Fatalf("resultado: %+v", res)
	}
	var clean recordedCall
	for _, c := range runner.called() {
		if c.Name == "paccache" {
			clean = c
		}
	}
	if clean.Name != "paccache" || strings.Join(clean.Args, " ") != "-r -k 2" {
		t.Fatalf("pacman debe limpiarse con paccache -r -k 2: %+v", runner.called())
	}
}

func TestCacheCleanPacmanWithoutPaccacheFails(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "pacman", "du")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-3", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-3"))
	m.wait()
	if res["status"] != "failed" || !strings.Contains(res["summary"].(string), "paccache") {
		t.Fatalf("resultado: %+v", res)
	}
	if len(runner.called()) != 0 {
		t.Fatalf("no debe intentar limpiar sin el binario: %+v", runner.called())
	}
}

func TestCacheCleanWithoutPackageManagerFails(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m)
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-4", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-4"))
	m.wait()
	if res["status"] != "failed" || !strings.Contains(res["summary"].(string), "gestor de paquetes") {
		t.Fatalf("resultado: %+v", res)
	}
	if len(runner.called()) != 0 {
		t.Fatalf("no debe ejecutar nada sin gestor: %+v", runner.called())
	}
}

func TestCacheCleanPropagatesCommandFailure(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: func(name string, _ []string) cmdResult {
		if name == "du" {
			return cmdResult{Stdout: []byte("500\t/cache\n")}
		}
		return cmdResult{Code: 1, Stderr: []byte("E: no se pudo limpiar\n")}
	}}
	m.run = runner.run
	withBinaries(m, "apt-get", "du")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-5", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-5"))
	m.wait()
	summary, _ := res["summary"].(string)
	if res["status"] != "failed" || !strings.Contains(summary, "código 1") {
		t.Fatalf("un fallo del gestor no puede salir ok: %+v", res)
	}
}

func TestCacheCleanReportsOkWithoutInventingSpaceWhenUnmeasured(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{reply: cacheReply("500", "500")}
	m.run = runner.run
	// Sin `du` en el sistema: la limpieza puede constar, pero el número no se inventa.
	withBinaries(m, "apt-get")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-6", "cache.clean", ""))
	res := col.waitFor(t, isResult("k-6"))
	m.wait()
	summary, _ := res["summary"].(string)
	if res["status"] != "ok" || !strings.Contains(summary, "no se pudo medir") {
		t.Fatalf("resultado: %+v", res)
	}
	if strings.Contains(summary, "MiB liberada") {
		t.Fatalf("no debe afirmar una cantidad sin medir: %q", summary)
	}
}

func TestCacheCleanRejectsArguments(t *testing.T) {
	m := newTestManager(t, true)
	runner := &fakeRunner{}
	m.run = runner.run
	withBinaries(m, "apt-get", "du")
	col := newMsgCollector()
	m.attach(col.send)

	m.handle(action("k-7", "cache.clean", `{"paths":["/tmp"]}`))
	res := col.waitFor(t, isResult("k-7"))
	m.wait()
	if res["status"] != "rejected" || len(runner.called()) != 0 {
		t.Fatalf("resultado: %+v llamadas=%+v", res, runner.called())
	}
}
