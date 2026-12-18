package main

// Lector de Antigravity (S2: "agrega que pueda ver si tiene ... Antigravity"). Todo es SOLO
// LECTURA y solo se comprueba que las cosas existan:
//   - PATH del connector (defaultLookPath) → binarios `agy` (CLI) y `antigravity` (IDE).
//   - os.Stat de sus directorios de datos: ~/.gemini/antigravity-cli (CLI) y ~/.antigravity
//     (IDE). Solo si existen; nunca se lista ni se abre nada dentro.
//   - /proc/<pid>/comm y /proc/<pid>/cmdline → proceso vivo con comm "agy" o "antigravity".
//
// Nunca se abren sus bases de datos (conversation_summaries.db…), conversaciones, ajustes,
// registros ni credenciales: el resultado 7 de A0 vio su índice vacío y poco fiable, así que
// solo hay una ficha `antigravity:app`, "working" si hay un proceso vivo y si no "idle", sin
// tarea (el panel muestra «En ejecución, sin detalle»).

import (
	"context"
	"os"
	"path/filepath"
	"time"
)

var antigravityBinaries = []string{"agy", "antigravity"}

// AntigravityReader no guarda estado: cada sondeo vuelve a mirar binario, datos y procesos.
type AntigravityReader struct {
	dataDirs []string
	procRoot string
	lookPath func(string) (string, error)
	now      func() time.Time
}

func newAntigravityReader(dataDirs []string, procRoot string, lookPath func(string) (string, error), now func() time.Time) *AntigravityReader {
	return &AntigravityReader{dataDirs: dataDirs, procRoot: procRoot, lookPath: lookPath, now: now}
}

// antigravityDataDirs: directorios de datos de la CLI y del IDE en el HOME del servicio.
func antigravityDataDirs() []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	return []string{filepath.Join(home, ".gemini", "antigravity-cli"), filepath.Join(home, ".antigravity")}
}

func (r *AntigravityReader) Close() {}

func (r *AntigravityReader) installed() bool {
	for _, name := range antigravityBinaries {
		if _, err := r.lookPath(name); err == nil {
			return true
		}
	}
	for _, dir := range r.dataDirs {
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			return true
		}
	}
	return false
}

func isAntigravityProcess(comm string, argv []string) bool {
	if comm == "agy" || comm == "antigravity" {
		return true
	}
	if len(argv) > 0 {
		base := filepath.Base(argv[0])
		return base == "agy" || base == "antigravity"
	}
	return false
}

// Agents devuelve como mucho la ficha `antigravity:app`.
func (r *AntigravityReader) Agents(context.Context) []HermesAgent {
	if !r.installed() {
		return nil
	}
	app := HermesAgent{Key: "antigravity:app", Kind: "app", Runtime: "antigravity", Name: "Antigravity", State: "idle", LastSeenAt: isoTime(time.Time{})}
	if len(processStarts(r.procRoot, isAntigravityProcess)) > 0 {
		// El proceso vivo se observa ahora mismo: esa es su última actividad conocida.
		app.State, app.LastSeenAt = "working", isoTime(r.now())
	}
	return []HermesAgent{app}
}
