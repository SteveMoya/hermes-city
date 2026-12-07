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
	if res.Err != nil {
		return "failed", helperFailure("clamscan falló", res)
	}
	infected, scanned, ok := parseClamscan(string(res.Stdout))
	// Código 2 = «no pude leer algo». Si aun así hay resumen con ficheros escaneados, el escaneo sirvió:
	// se informa con el aviso en vez de tirar el resultado (es lo que pasa al recorrer /home sin root).
	partial := res.Code == 2 && ok && scanned > 0
	if res.Code != 0 && res.Code != 1 && !partial {
		return "failed", "clamscan falló: " + clamscanDiagnosis(res) + clamscanHint(clamscanDiagnosis(res))
	}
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
	if partial {
		return "ok", fmt.Sprintf("Escaneo completado con avisos: %d archivos, %d infectados (%s)", scanned, total, truncateRunes(clamscanDiagnosis(res), 160))
	}
	return "ok", fmt.Sprintf("Escaneo completado: %d archivos, %d infectados", scanned, total)
}

// clamscanDiagnosis busca la PRIMERA línea que explica el fallo. La última de la salida es el «End Date»
// del resumen, que no dice nada útil: eso es lo que se mostraba antes con el código 2.
func clamscanDiagnosis(res cmdResult) string {
	// Dos pasadas: primero las líneas que señalan la causa de fondo (base de firmas), porque un
	// «Can't open file or directory» genérico va antes y no dice dónde está el problema.
	for _, out := range [][]byte{res.Stderr, res.Stdout} {
		for _, line := range strings.Split(string(out), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			lower := strings.ToLower(line)
			for _, marker := range []string{"database", "failed to load", "freshclam", "/var/lib/clamav"} {
				if strings.Contains(lower, marker) {
					return truncateRunes(line, 300)
				}
			}
		}
	}
	interesting := []string{"ERROR:", "Can't open", "Permission denied", "No such file", "WARNING:"}
	for _, out := range [][]byte{res.Stderr, res.Stdout} {
		for _, line := range strings.Split(string(out), "\n") {
			line = strings.TrimSpace(line)
			if line == "" || strings.HasPrefix(line, "-----------") {
				continue
			}
			for _, marker := range interesting {
				if strings.Contains(line, marker) {
					return truncateRunes(line, 300)
				}
			}
		}
	}
	for _, out := range [][]byte{res.Stderr, res.Stdout} {
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		if line := strings.TrimSpace(lines[len(lines)-1]); line != "" {
			return truncateRunes(line, 300)
		}
	}
	return "sin salida"
}

// clamscanHint añade el arreglo cuando el fallo apunta a la base de firmas (lo más habitual en una
// instalación recién hecha: pacman/dnf instalan clamscan pero freshclam no ha corrido todavía).
func clamscanHint(diagnosis string) string {
	lower := strings.ToLower(diagnosis)
	for _, marker := range []string{"database", "failed to load", "freshclam", "/var/lib/clamav"} {
		if strings.Contains(lower, marker) {
			return ". La base de firmas no es legible por el usuario del servicio: ejecuta `sudo freshclam` y reintenta"
		}
	}
	return ""
}
