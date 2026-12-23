package main

// Uso de GPU (connector v0.11.0). Dos fuentes reales, nunca una estimación:
//   - NVIDIA: `nvidia-smi --query-gpu=…` sin shell y con plazo duro (gpuProbeTimeout);
//   - AMD/Intel: /sys/class/drm/cardN/device/gpu_busy_percent (y la VRAM de amdgpu si existe).
// Sin GPU (o sin lectura legible) el campo `gpu` del heartbeat se omite.

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	maxGPUs         = 8
	maxGPUNameLen   = 64
	gpuProbeTimeout = 2 * time.Second
)

var nvidiaQueryArgs = []string{"--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"}

// GPUInfo viaja en metrics.gpu. util en % [0, 100]; la memoria, en bytes y solo si se pudo leer.
type GPUInfo struct {
	Name          string  `json:"name"`
	Util          float64 `json:"util"`
	MemUsedBytes  *uint64 `json:"memUsedBytes,omitempty"`
	MemTotalBytes *uint64 `json:"memTotalBytes,omitempty"`
}

type gpuReader struct {
	mu       sync.Mutex
	sysRoot  string
	timeout  time.Duration
	lookPath func(string) (string, error)
	run      func(ctx context.Context, name string, args ...string) ([]byte, error)
	// Resultado cacheado de buscar nvidia-smi: no se vuelve a sondear el PATH en cada latido.
	probed     bool
	nvidiaPath string
}

func newGPUReader() *gpuReader {
	return &gpuReader{
		sysRoot:  "/sys",
		timeout:  gpuProbeTimeout,
		lookPath: exec.LookPath,
		run: func(ctx context.Context, name string, args ...string) ([]byte, error) {
			// Sin shell: argumentos fijos. CommandContext mata el proceso al vencer el plazo.
			return exec.CommandContext(ctx, name, args...).Output()
		},
	}
}

// Read devuelve las GPU visibles o nil. Nunca falla: un error de lectura deja el campo fuera.
func (g *gpuReader) Read() []GPUInfo {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.probed {
		g.probed = true
		if path, err := g.lookPath("nvidia-smi"); err == nil {
			g.nvidiaPath = path
		}
	}
	if g.nvidiaPath != "" && g.run != nil {
		ctx, cancel := context.WithTimeout(context.Background(), g.timeout)
		out, err := g.run(ctx, g.nvidiaPath, nvidiaQueryArgs...)
		timedOut := ctx.Err() != nil
		cancel()
		if err == nil && !timedOut {
			if gpus, perr := parseNvidiaSMI(string(out)); perr == nil && len(gpus) > 0 {
				return gpus
			}
		}
	}
	return readSysfsGPUs(g.sysRoot)
}

// parseNvidiaSMI lee `name, util, mem.used, mem.total` (MiB, sin unidades). Una fila ilegible se
// descarta; una memoria «[N/A]» deja la GPU sin memoria.
func parseNvidiaSMI(out string) ([]GPUInfo, error) {
	var gpus []GPUInfo
	for _, line := range strings.Split(out, "\n") {
		if len(gpus) >= maxGPUs {
			break
		}
		fields := strings.Split(line, ",")
		if len(fields) != 4 {
			continue
		}
		name := cleanGPUName(fields[0])
		util, ok := parsePercent(fields[1])
		if name == "" || !ok {
			continue
		}
		info := GPUInfo{Name: name, Util: util}
		used, okUsed := parseMiB(fields[2])
		total, okTotal := parseMiB(fields[3])
		if okUsed && okTotal && used <= total {
			info.MemUsedBytes, info.MemTotalBytes = &used, &total
		}
		gpus = append(gpus, info)
	}
	return gpus, nil
}

var drmCard = regexp.MustCompile(`^card\d+$`)

// readSysfsGPUs recorre /sys/class/drm/cardN (no los conectores cardN-DP-1) con gpu_busy_percent.
func readSysfsGPUs(sysRoot string) []GPUInfo {
	entries, err := os.ReadDir(filepath.Join(sysRoot, "class", "drm"))
	if err != nil {
		return nil
	}
	var gpus []GPUInfo
	for _, entry := range entries {
		if len(gpus) >= maxGPUs {
			break
		}
		card := entry.Name()
		if !drmCard.MatchString(card) {
			continue
		}
		device := filepath.Join(sysRoot, "class", "drm", card, "device")
		util, ok := parsePercent(readTrim(filepath.Join(device, "gpu_busy_percent")))
		if !ok {
			continue
		}
		info := GPUInfo{Name: vendorName(readTrim(filepath.Join(device, "vendor"))) + " (" + card + ")", Util: util}
		used, okUsed := parseUint(readTrim(filepath.Join(device, "mem_info_vram_used")))
		total, okTotal := parseUint(readTrim(filepath.Join(device, "mem_info_vram_total")))
		if okUsed && okTotal && total > 0 && used <= total {
			info.MemUsedBytes, info.MemTotalBytes = &used, &total
		}
		gpus = append(gpus, info)
	}
	return gpus
}

func vendorName(id string) string {
	switch strings.ToLower(id) {
	case "0x1002":
		return "AMD GPU"
	case "0x8086":
		return "Intel GPU"
	case "0x10de":
		return "NVIDIA GPU"
	default:
		return "GPU"
	}
}

func readTrim(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func parsePercent(s string) (float64, bool) {
	v, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
	if err != nil || v < 0 || v > 100 {
		return 0, false
	}
	return pct(v), true
}

func parseUint(s string) (uint64, bool) {
	v, err := strconv.ParseUint(strings.TrimSpace(s), 10, 64)
	return v, err == nil
}

func parseMiB(s string) (uint64, bool) {
	v, ok := parseUint(s)
	if !ok || v > 1<<40 { // > 1 EiB en MiB: lectura absurda
		return 0, false
	}
	return v * 1024 * 1024, true
}

// cleanGPUName quita caracteres de control y acota la longitud (el Worker vuelve a validar).
func cleanGPUName(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
	s = strings.TrimSpace(s)
	if len(s) > maxGPUNameLen {
		cut := maxGPUNameLen
		for cut > 0 && !utf8RuneStart(s[cut]) {
			cut--
		}
		s = strings.TrimSpace(s[:cut])
	}
	return s
}

func utf8RuneStart(b byte) bool { return b&0xC0 != 0x80 }
