package main

// Lector de Codex (OpenAI Codex CLI, S2). Todo es SOLO LECTURA y solo se comprueba que las
// cosas existan:
//   - PATH del connector (defaultLookPath) → binario `codex`.
//   - os.Stat de $CODEX_HOME o, si no está definido, ~/.codex. Solo si existe; nunca se lista
//     ni se abre nada dentro: guarda credenciales (auth.json), sesiones y ajustes.
//   - /proc/<pid>/comm y /proc/<pid>/cmdline → proceso vivo llamado `codex` (comm, argv[0] o
//     `node|bun …/codex`).
//
// Solo hay una ficha `codex:app`, "working" si hay un proceso vivo y si no "idle", sin tarea
// ni modelo.

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// CodexReader no guarda estado: cada sondeo vuelve a mirar binario, directorio y procesos.
type CodexReader struct {
	configDirs []string
	procRoot   string
	lookPath   func(string) (string, error)
	now        func() time.Time
}

func newCodexReader(configDirs []string, procRoot string, lookPath func(string) (string, error), now func() time.Time) *CodexReader {
	return &CodexReader{configDirs: configDirs, procRoot: procRoot, lookPath: lookPath, now: now}
}

// codexConfigDirs: $CODEX_HOME si está definido; si no, ~/.codex en el HOME del servicio.
func codexConfigDirs() []string {
	if custom := strings.TrimSpace(os.Getenv("CODEX_HOME")); custom != "" {
		return []string{custom}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	return []string{filepath.Join(home, ".codex")}
}

func (r *CodexReader) Close() {}

func isCodexProcess(comm string, argv []string) bool {
	return isNamedProcess("codex", comm, argv)
}

// Agents devuelve como mucho la ficha `codex:app`.
func (r *CodexReader) Agents(context.Context) []HermesAgent {
	if !appInstalled(r.lookPath, "codex", r.configDirs) {
		return nil
	}
	app := HermesAgent{Key: "codex:app", Kind: "app", Runtime: "codex", Name: "Codex", State: "idle", LastSeenAt: isoTime(time.Time{})}
	if len(processStarts(r.procRoot, isCodexProcess)) > 0 {
		// El proceso vivo se observa ahora mismo: esa es su última actividad conocida.
		app.State, app.LastSeenAt = "working", isoTime(r.now())
	}
	return []HermesAgent{app}
}
