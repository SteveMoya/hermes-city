package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func codexAgents(t *testing.T, r *CodexReader) []HermesAgent {
	t.Helper()
	t.Cleanup(r.Close)
	return r.Agents(context.Background())
}

// codexConfigDir crea un ~/.codex falso en un HOME temporal.
func codexConfigDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), ".codex")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestCodexAbsentReportsNothing(t *testing.T) {
	missing := filepath.Join(t.TempDir(), ".codex")
	agents := codexAgents(t, newCodexReader([]string{missing}, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 0 {
		t.Fatalf("sin Codex no se reporta nada: %+v", agents)
	}
}

func TestCodexBinaryOnlyIsIdle(t *testing.T) {
	proc := fakeProcRoot(t, fakeProcess{pid: 10, comm: "bash", cmdline: []string{"bash"}, start: ocBase.Add(-time.Hour)})
	agents := codexAgents(t, newCodexReader(nil, proc, withBinary("codex"), fixedNow(ocBase)))
	if len(agents) != 1 {
		t.Fatalf("solo la ficha de la app: %+v", agents)
	}
	a := agents[0]
	if a.Key != "codex:app" || a.Kind != "app" || a.Runtime != "codex" || a.Name != "Codex" || a.State != "idle" || a.Task != nil || a.Model != "" || a.TokensToday != 0 {
		t.Fatalf("binario sin proceso: en espera: %+v", a)
	}
}

func TestCodexConfigDirOnlyIsIdle(t *testing.T) {
	agents := codexAgents(t, newCodexReader([]string{codexConfigDir(t)}, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].Key != "codex:app" || agents[0].State != "idle" {
		t.Fatalf("solo ~/.codex: en espera: %+v", agents)
	}
}

func TestCodexConfigPathThatIsAFileDoesNotCount(t *testing.T) {
	file := filepath.Join(t.TempDir(), ".codex")
	writeFile(t, file, "x")
	agents := codexAgents(t, newCodexReader([]string{file}, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 0 {
		t.Fatalf("un fichero ~/.codex no es una instalación: %+v", agents)
	}
}

func TestCodexRunningProcessIsWorking(t *testing.T) {
	cases := map[string]fakeProcess{
		"comm":         {pid: 900, comm: "codex", cmdline: []string{"codex"}},
		"argv0":        {pid: 901, comm: "MainThread", cmdline: []string{"/srv/demo/.local/bin/codex", "resume"}},
		"node wrapper": {pid: 902, comm: "node", cmdline: []string{"/usr/bin/node", "/usr/local/bin/codex"}},
	}
	for name, p := range cases {
		t.Run(name, func(t *testing.T) {
			p.start = ocBase.Add(-time.Hour)
			agents := codexAgents(t, newCodexReader(nil, fakeProcRoot(t, p), withBinary("codex"), fixedNow(ocBase)))
			if len(agents) != 1 || agents[0].State != "working" || agents[0].LastSeenAt != isoTime(ocBase) || agents[0].Task != nil {
				t.Fatalf("Codex en marcha: %+v", agents)
			}
		})
	}
}

func TestCodexUnrelatedProcessesDoNotMatch(t *testing.T) {
	proc := fakeProcRoot(t,
		fakeProcess{pid: 20, comm: "codex-helper", cmdline: []string{"/opt/tools/codex-helper"}, start: ocBase},
		fakeProcess{pid: 21, comm: "vim", cmdline: []string{"vim", "/srv/demo/codex"}, start: ocBase},
		fakeProcess{pid: 22, comm: "python3", cmdline: []string{"python3", "codex.py"}, start: ocBase},
		fakeProcess{pid: 23, comm: "node", cmdline: []string{"node", "server.js", "codex"}, start: ocBase},
	)
	agents := codexAgents(t, newCodexReader(nil, proc, withBinary("codex"), fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].State != "idle" {
		t.Fatalf("procesos ajenos no cuentan como Codex: %+v", agents)
	}
}

// Caso de ataque/privacidad: ~/.codex guarda credenciales y conversaciones. La detección solo
// hace stat del directorio: funciona aunque no se pueda leer ni recorrer, y nada de lo que hay
// dentro (ni nombres ni contenido) sale en la ficha.
func TestCodexNeverReadsInsideConfigDir(t *testing.T) {
	const marker = "SECRET-codex-canary"
	dir := codexConfigDir(t)
	writeFile(t, filepath.Join(dir, "auth.json"), `{"OPENAI_API_KEY":"`+marker+`"}`)
	writeFile(t, filepath.Join(dir, "sessions", "2026", "rollout.jsonl"), marker+"\n")
	if err := os.Chmod(dir, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	agents := codexAgents(t, newCodexReader([]string{dir}, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].State != "idle" {
		t.Fatalf("~/.codex sin permisos sigue contando como instalado: %+v", agents)
	}
	raw, err := json.Marshal(agents)
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{marker, "auth.json", "rollout.jsonl", "sessions"} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("la ficha filtra %q: %s", leak, raw)
		}
	}
}

func TestCodexConfigDirsUsesHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	dirs := codexConfigDirs()
	if len(dirs) != 1 || dirs[0] != filepath.Join(home, ".codex") {
		t.Fatalf("directorio de Codex: %v", dirs)
	}
}

func TestCodexConfigDirsHonorsCodexHome(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	custom := filepath.Join(t.TempDir(), "codex-home")
	t.Setenv("CODEX_HOME", custom)
	dirs := codexConfigDirs()
	if len(dirs) != 1 || dirs[0] != custom {
		t.Fatalf("$CODEX_HOME sustituye a ~/.codex: %v", dirs)
	}
}
