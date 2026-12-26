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

func claudeAgents(t *testing.T, r *ClaudeReader) []HermesAgent {
	t.Helper()
	t.Cleanup(r.Close)
	return r.Agents(context.Background())
}

// claudeConfigDir crea un ~/.claude falso en un HOME temporal.
func claudeConfigDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), ".claude")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestClaudeAbsentReportsNothing(t *testing.T) {
	missing := filepath.Join(t.TempDir(), ".claude")
	agents := claudeAgents(t, newClaudeReader([]string{missing}, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 0 {
		t.Fatalf("sin Claude Code no se reporta nada: %+v", agents)
	}
}

func TestClaudeBinaryOnlyIsIdle(t *testing.T) {
	proc := fakeProcRoot(t, fakeProcess{pid: 10, comm: "bash", cmdline: []string{"bash"}, start: ocBase.Add(-time.Hour)})
	agents := claudeAgents(t, newClaudeReader(nil, proc, withBinary("claude"), fixedNow(ocBase)))
	if len(agents) != 1 {
		t.Fatalf("solo la ficha de la app: %+v", agents)
	}
	a := agents[0]
	if a.Key != "claude:app" || a.Kind != "app" || a.Runtime != "claude" || a.Name != "Claude Code" || a.State != "idle" || a.Task != nil || a.Model != "" || a.TokensToday != 0 {
		t.Fatalf("binario sin proceso: en espera: %+v", a)
	}
}

func TestClaudeConfigDirOnlyIsIdle(t *testing.T) {
	agents := claudeAgents(t, newClaudeReader([]string{claudeConfigDir(t)}, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].Key != "claude:app" || agents[0].State != "idle" {
		t.Fatalf("solo ~/.claude: en espera: %+v", agents)
	}
}

func TestClaudeConfigPathThatIsAFileDoesNotCount(t *testing.T) {
	file := filepath.Join(t.TempDir(), ".claude")
	writeFile(t, file, "x")
	agents := claudeAgents(t, newClaudeReader([]string{file}, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 0 {
		t.Fatalf("un fichero ~/.claude no es una instalación: %+v", agents)
	}
}

func TestClaudeRunningProcessIsWorking(t *testing.T) {
	cases := map[string]fakeProcess{
		"comm":         {pid: 900, comm: "claude", cmdline: []string{"claude"}},
		"argv0":        {pid: 901, comm: "MainThread", cmdline: []string{"/srv/demo/.local/bin/claude", "--resume"}},
		"node wrapper": {pid: 902, comm: "node", cmdline: []string{"/usr/bin/node", "/usr/local/bin/claude"}},
	}
	for name, p := range cases {
		t.Run(name, func(t *testing.T) {
			p.start = ocBase.Add(-time.Hour)
			agents := claudeAgents(t, newClaudeReader(nil, fakeProcRoot(t, p), withBinary("claude"), fixedNow(ocBase)))
			if len(agents) != 1 || agents[0].State != "working" || agents[0].LastSeenAt != isoTime(ocBase) || agents[0].Task != nil {
				t.Fatalf("Claude Code en marcha: %+v", agents)
			}
		})
	}
}

func TestClaudeUnrelatedProcessesDoNotMatch(t *testing.T) {
	proc := fakeProcRoot(t,
		fakeProcess{pid: 20, comm: "claude-desktop", cmdline: []string{"/opt/claude-desktop/claude-desktop"}, start: ocBase},
		fakeProcess{pid: 21, comm: "vim", cmdline: []string{"vim", "/srv/demo/claude"}, start: ocBase},
		fakeProcess{pid: 22, comm: "python3", cmdline: []string{"python3", "claude.py"}, start: ocBase},
		fakeProcess{pid: 23, comm: "node", cmdline: []string{"node", "server.js", "claude"}, start: ocBase},
	)
	agents := claudeAgents(t, newClaudeReader(nil, proc, withBinary("claude"), fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].State != "idle" {
		t.Fatalf("procesos ajenos no cuentan como Claude Code: %+v", agents)
	}
}

// Caso de ataque/privacidad: ~/.claude guarda credenciales y conversaciones. La detección solo
// hace stat del directorio: funciona aunque no se pueda leer ni recorrer, y nada de lo que hay
// dentro (ni nombres ni contenido) sale en la ficha.
func TestClaudeNeverReadsInsideConfigDir(t *testing.T) {
	const marker = "SECRET-claude-canary"
	dir := claudeConfigDir(t)
	writeFile(t, filepath.Join(dir, ".credentials.json"), `{"token":"`+marker+`"}`)
	writeFile(t, filepath.Join(dir, "projects", "demo", "session.jsonl"), marker+"\n")
	if err := os.Chmod(dir, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	agents := claudeAgents(t, newClaudeReader([]string{dir}, fakeProcRoot(t), noBinary, fixedNow(ocBase)))
	if len(agents) != 1 || agents[0].State != "idle" {
		t.Fatalf("~/.claude sin permisos sigue contando como instalado: %+v", agents)
	}
	raw, err := json.Marshal(agents)
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{marker, ".credentials.json", "session.jsonl", "projects"} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("la ficha filtra %q: %s", leak, raw)
		}
	}
}

func TestClaudeConfigDirsUsesHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	dirs := claudeConfigDirs()
	if len(dirs) != 1 || dirs[0] != filepath.Join(home, ".claude") {
		t.Fatalf("directorio de Claude Code: %v", dirs)
	}
}
