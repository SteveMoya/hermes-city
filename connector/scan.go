package main

// av.scan con ClamAV. Si `clamscan` no está instalado se dice (available:false); nunca se
// simula un resultado limpio.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

const maxInfectedReported = 100

// Formas de src/lib/admin-protocol.ts.
type InfectedFile struct {
	Path      string `json:"path"`
	Signature string `json:"signature"`
}

type ScanResult struct {
	StartedAt    string         `json:"startedAt"`
	FinishedAt   string         `json:"finishedAt"`
	ScannedFiles int            `json:"scannedFiles"`
	Infected     []InfectedFile `json:"infected"`
	Paths        []string       `json:"paths"`
}

type SecurityState struct {
	Engine     string      `json:"engine"`
	Available  bool        `json:"available"`
	LastScan   *ScanResult `json:"lastScan"`
	MeasuredAt string      `json:"measuredAt"`
}

var scannedFilesPattern = regexp.MustCompile(`(?m)^Scanned files:\s*(\d+)\s*$`)

// parseClamscan lee la salida de `clamscan -r --infected`: líneas «ruta: Firma FOUND» y el
// resumen «Scanned files: N». ok=false si falta el resumen (no se inventa el recuento).
func parseClamscan(out string) (infected []InfectedFile, scanned int, ok bool) {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimRight(line, "\r")
		body, found := strings.CutSuffix(line, " FOUND")
		if !found {
			continue
		}
		idx := strings.LastIndex(body, ": ")
		if idx <= 0 {
			continue
		}
		infected = append(infected, InfectedFile{Path: truncateRunes(body[:idx], 500), Signature: truncateRunes(body[idx+2:], 200)})
	}
	if m := scannedFilesPattern.FindStringSubmatch(out); m != nil {
		n, err := strconv.Atoi(m[1])
		return infected, n, err == nil
	}
	return infected, 0, false
}

func (m *ActionManager) securityState(available bool) SecurityState {
	m.mu.Lock()
	last := m.lastScan
	m.mu.Unlock()
	return SecurityState{Engine: "clamav", Available: available, LastScan: last, MeasuredAt: m.measuredAt()}
}

func (m *ActionManager) actAVScan(requested []string) (string, string) {
	bin, err := m.lookPath("clamscan")
	if err != nil {
		m.emitState("security", m.securityState(false))
		return "failed", "ClamAV no instalado"
	}
	candidates := requested
	if len(candidates) == 0 {
		candidates = m.roots
	}
	var paths []string
	for _, p := range candidates {
		if _, err := os.Stat(p); err == nil {
			paths = append(paths, p)
		}
	}
	if len(paths) == 0 {
		return "failed", "Ninguna de las rutas a escanear existe"
	}
	started := m.now()
	ctx, cancel := context.WithTimeout(m.root(), avScanTimeout)
	defer cancel()
	// Sin --no-summary: el resumen es la única fuente real del número de archivos escaneados.
	res := m.run(ctx, bin, append([]string{"-r", "--infected"}, paths...)...)
	if errors.Is(res.Err, context.DeadlineExceeded) {
		return "failed", "El escaneo superó el tiempo máximo"
	}
	if res.Err != nil || (res.Code != 0 && res.Code != 1) {
		return "failed", helperFailure("clamscan falló", res)
	}
	infected, scanned, ok := parseClamscan(string(res.Stdout))
	if !ok {
		return "failed", "clamscan no devolvió el resumen del escaneo"
	}
	if infected == nil {
		infected = []InfectedFile{}
	}
	total := len(infected)
	if total > maxInfectedReported {
		infected = infected[:maxInfectedReported]
	}
	scan := &ScanResult{
		StartedAt:    started.UTC().Format("2006-01-02T15:04:05.000Z"),
		FinishedAt:   m.measuredAt(),
		ScannedFiles: scanned,
		Infected:     infected,
		Paths:        paths,
	}
	m.mu.Lock()
	m.lastScan = scan
	m.mu.Unlock()
	m.emitState("security", m.securityState(true))
	return "ok", fmt.Sprintf("Escaneo completado: %d archivos, %d infectados", scanned, total)
}
