package main

// Lector de Claude Code (S2: el connector detecta Claude Code). Todo es SOLO LECTURA y solo se
// comprueba que las cosas existan:
//   - PATH del connector (defaultLookPath) → binario `claude`.
//   - os.Stat de ~/.claude. Solo si existe; nunca se lista ni se abre nada dentro: guarda
//     credenciales (.credentials.json), conversaciones y ajustes.
//   - /proc/<pid>/comm y /proc/<pid>/cmdline → proceso vivo llamado `claude` (comm, argv[0] o
//     `node|bun …/claude`).
//
// Solo hay una ficha `claude:app`, "working" si hay un proceso vivo y si no "idle", sin tarea
// ni modelo (el panel muestra «En ejecución, sin detalle»).

import (
	"context"
	"os"
	"path/filepath"
	"time"
)

// ClaudeReader no guarda estado: cada sondeo vuelve a mirar binario, directorio y procesos.
type ClaudeReader struct {
	configDirs []string
	procRoot   string
	lookPath   func(string) (string, error)
	now        func() time.Time
}

func newClaudeReader(configDirs []string, procRoot string, lookPath func(string) (string, error), now func() time.Time) *ClaudeReader {
	return &ClaudeReader{configDirs: configDirs, procRoot: procRoot, lookPath: lookPath, now: now}
}

// claudeConfigDirs: ~/.claude en el HOME del servicio.
func claudeConfigDirs() []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	return []string{filepath.Join(home, ".claude")}
}

func (r *ClaudeReader) Close() {}

func isClaudeProcess(comm string, argv []string) bool {
	return isNamedProcess("claude", comm, argv)
}

// Agents devuelve como mucho la ficha `claude:app`.
func (r *ClaudeReader) Agents(context.Context) []HermesAgent {
	if !appInstalled(r.lookPath, "claude", r.configDirs) {
		return nil
	}
	app := HermesAgent{Key: "claude:app", Kind: "app", Runtime: "claude", Name: "Claude Code", State: "idle", LastSeenAt: isoTime(time.Time{})}
	if len(processStarts(r.procRoot, isClaudeProcess)) > 0 {
		// El proceso vivo se observa ahora mismo: esa es su última actividad conocida.
		app.State, app.LastSeenAt = "working", isoTime(r.now())
	}
	return []HermesAgent{app}
}

// appInstalled: el binario está en el PATH o existe alguno de los directorios. Solo os.Stat
// del directorio en sí: nunca se abre, lista ni lee nada dentro (lo comparte codex.go).
func appInstalled(lookPath func(string) (string, error), binary string, dirs []string) bool {
	if _, err := lookPath(binary); err == nil {
		return true
	}
	for _, dir := range dirs {
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			return true
		}
	}
	return false
}

// isNamedProcess: comm igual a `name`, argv[0] con ese nombre base o un `node|bun …/name`
// (instalación por npm). No basta con que el nombre aparezca en cualquier argumento.
func isNamedProcess(name, comm string, argv []string) bool {
	if comm == name {
		return true
	}
	if len(argv) == 0 {
		return false
	}
	first := filepath.Base(argv[0])
	if first == name {
		return true
	}
	return (first == "node" || first == "bun") && len(argv) > 1 && filepath.Base(argv[1]) == name
}
