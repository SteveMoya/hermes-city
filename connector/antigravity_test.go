package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func antigravityAgents(t *testing.T, r *AntigravityReader) []HermesAgent {
	t.Helper()
	t.Cleanup(r.Close)
	return r.Agents(context.Background())
}

func TestAntigravityInstalledAndRunningIsWorking(t *testing.T) {
	proc := fakeProcRoot(t, fakeProcess{pid: 900, comm: "agy", cmdline: []string{"/home/demo/.local/bin/agy"}, start: ocBase.Add(-time.Hour)})
	agents := antigravityAgents(t, newAntigravityReader(nil, proc, withBinary("agy"), fixedNow(ocBase)))
	if len(agents) != 1 {
		t.Fatalf("solo la ficha de la app: %+v", agents)
	}
	a := agents[0]
	if a.Key != "antigravity:app" || a.Kind != "app" || a.Runtime != "antigravity" || a.State != "working" || a.Task != nil || a.Name != "Antigravity" {
		t.Fatalf("Antigravity en marcha: %+v", a)
	}
}

func TestAntigravityIDEProcessIsWorking(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), ".gemini", "antigravity-cli")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	proc := fakeProcRoot(t, fakeProcess{pid: 901, comm: "antigravity", cmdline: []string{"/opt/Antigravity/antigravity"}, start: ocBase.Add(-time.Hour)})
	agents := antigravityAgents(t, newAntigravityReader([]string{dataDir}, proc, noBinary, fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].State != "working" {
		t.Fatalf("el IDE en marcha cuenta como trabajando: %+v", agents)
	}
}

func TestAntigravityInstalledNotRunningIsIdle(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), ".gemini", "antigravity-cli")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	proc := fakeProcRoot(t, fakeProcess{pid: 10, comm: "bash", cmdline: []string{"bash"}, start: ocBase.Add(-time.Hour)})
	agents := antigravityAgents(t, newAntigravityReader([]string{dataDir}, proc, noBinary, fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].Key != "antigravity:app" || agents[0].State != "idle" || agents[0].Task != nil {
		t.Fatalf("instalado sin proceso: en espera: %+v", agents)
	}
}

func TestAntigravityAbsentReportsNothing(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "nope")
	proc := fakeProcRoot(t)
	agents := antigravityAgents(t, newAntigravityReader([]string{missing}, proc, noBinary, fixedNow(ocBase)))
	if len(agents) != 0 {
		t.Fatalf("sin Antigravity no se reporta nada: %+v", agents)
	}
}
