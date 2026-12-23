package main

// Métricas REALES del sistema (RF-31, regla de oro del PRD): /proc/stat, /proc/meminfo,
// /proc/loadavg, /proc/uptime y statfs("/"). Nada se estima: si una lectura falla, el heartbeat
// viaja sin métricas y el Worker muestra "sin telemetría". Desde v0.11.0, `gpu` (gpu.go) y `net`
// (netstat.go) son opcionales: si no se pueden leer se omiten sin tumbar el resto.

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Metrics viaja en el heartbeat. measuredAt es obligatorio (ISO 8601 UTC).
type Metrics struct {
	CPU        float64 `json:"cpu"`
	RAM        float64 `json:"ram"`
	Disk       float64 `json:"disk"`
	Load       float64 `json:"load"`
	UptimeSec  float64 `json:"uptimeSec"`
	MeasuredAt string  `json:"measuredAt"`
	// Opcionales (v0.11.0): un Worker anterior los ignora; sin GPU o sin segunda lectura de red, se omiten.
	GPU []GPUInfo  `json:"gpu,omitempty"`
	Net []NetIface `json:"net,omitempty"`
}

// MetricsSampler guarda la lectura anterior de CPU: el % es el uso medio entre heartbeats.
type MetricsSampler struct {
	mu        sync.Mutex
	procRoot  string
	diskPath  string
	now       func() time.Time
	prev      *cpuTimes
	warmupGap time.Duration
	gpu       *gpuReader
	net       *netSampler
}

func NewMetricsSampler() *MetricsSampler {
	return &MetricsSampler{
		procRoot:  "/proc",
		diskPath:  "/",
		now:       time.Now,
		warmupGap: 250 * time.Millisecond,
		gpu:       newGPUReader(),
		net:       &netSampler{procRoot: "/proc"},
	}
}

// Sample lee todas las métricas. La primera llamada toma dos lecturas de CPU separadas 250 ms.
func (s *MetricsSampler) Sample() (Metrics, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, err := s.readCPU()
	if err != nil {
		return Metrics{}, err
	}
	if s.prev == nil {
		time.Sleep(s.warmupGap)
		first := cur
		s.prev = &first
		if cur, err = s.readCPU(); err != nil {
			return Metrics{}, err
		}
	}
	cpu, ok := cpuPercent(*s.prev, cur)
	s.prev = &cur
	if !ok {
		return Metrics{}, errors.New("contadores de CPU sin avance")
	}
	ram, err := readMemPercent(s.procRoot)
	if err != nil {
		return Metrics{}, err
	}
	disk, err := diskPercent(s.diskPath)
	if err != nil {
		return Metrics{}, err
	}
	load, err := readFirstFloat(filepath.Join(s.procRoot, "loadavg"))
	if err != nil {
		return Metrics{}, err
	}
	uptime, err := readFirstFloat(filepath.Join(s.procRoot, "uptime"))
	if err != nil {
		return Metrics{}, err
	}
	now := s.now()
	m := Metrics{
		CPU:        cpu,
		RAM:        ram,
		Disk:       disk,
		Load:       math.Round(load*100) / 100,
		UptimeSec:  math.Round(uptime),
		MeasuredAt: now.UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	if s.gpu != nil {
		m.GPU = s.gpu.Read()
	}
	if s.net != nil {
		m.Net = s.net.sample(now)
	}
	return m, nil
}

func (s *MetricsSampler) readCPU() (cpuTimes, error) {
	data, err := os.ReadFile(filepath.Join(s.procRoot, "stat"))
	if err != nil {
		return cpuTimes{}, err
	}
	return parseCPUTimes(string(data))
}

type cpuTimes struct {
	idle, total uint64
}

// parseCPUTimes lee la línea agregada "cpu" de /proc/stat:
// user nice system idle iowait irq softirq steal (guest ya va incluido en user).
func parseCPUTimes(stat string) (cpuTimes, error) {
	for _, line := range strings.Split(stat, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || fields[0] != "cpu" {
			continue
		}
		values := make([]uint64, 0, 8)
		for _, f := range fields[1:min(len(fields), 9)] {
			v, err := strconv.ParseUint(f, 10, 64)
			if err != nil {
				return cpuTimes{}, fmt.Errorf("/proc/stat ilegible: %w", err)
			}
			values = append(values, v)
		}
		var total uint64
		for _, v := range values {
			total += v
		}
		idle := values[3]
		if len(values) > 4 {
			idle += values[4] // iowait cuenta como inactivo
		}
		return cpuTimes{idle: idle, total: total}, nil
	}
	return cpuTimes{}, errors.New("/proc/stat sin línea cpu")
}

// cpuPercent = uso entre dos lecturas. false si los contadores no avanzaron.
func cpuPercent(prev, cur cpuTimes) (float64, bool) {
	if cur.total <= prev.total {
		return 0, false
	}
	dt := cur.total - prev.total
	var di uint64
	if cur.idle > prev.idle {
		di = cur.idle - prev.idle
	}
	if di > dt {
		di = dt
	}
	return pct(float64(dt-di) / float64(dt) * 100), true
}

func readMemPercent(procRoot string) (float64, error) {
	data, err := os.ReadFile(filepath.Join(procRoot, "meminfo"))
	if err != nil {
		return 0, err
	}
	return parseMemPercent(string(data))
}

// parseMemPercent = (MemTotal − MemAvailable) / MemTotal. Sin MemAvailable (kernels < 3.14):
// MemFree + Buffers + Cached.
func parseMemPercent(meminfo string) (float64, error) {
	values := map[string]uint64{}
	for _, line := range strings.Split(meminfo, "\n") {
		key, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			continue
		}
		if v, err := strconv.ParseUint(fields[0], 10, 64); err == nil {
			values[key] = v
		}
	}
	total := values["MemTotal"]
	if total == 0 {
		return 0, errors.New("/proc/meminfo sin MemTotal")
	}
	available, ok := values["MemAvailable"]
	if !ok {
		available = values["MemFree"] + values["Buffers"] + values["Cached"]
	}
	if available > total {
		available = total
	}
	return pct(float64(total-available) / float64(total) * 100), nil
}

// diskPercent sigue la semántica de df: usado / (usado + disponible para usuarios).
func diskPercent(path string) (float64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, fmt.Errorf("statfs %s: %w", path, err)
	}
	bsize := uint64(st.Bsize)
	used := (st.Blocks - st.Bfree) * bsize
	avail := st.Bavail * bsize
	if used+avail == 0 {
		return 0, errors.New("statfs sin bloques")
	}
	return pct(float64(used) / float64(used+avail) * 100), nil
}

func readFirstFloat(path string) (float64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	return parseFirstFloat(string(data))
}

// parseFirstFloat lee el primer número de /proc/loadavg o /proc/uptime.
func parseFirstFloat(content string) (float64, error) {
	fields := strings.Fields(content)
	if len(fields) == 0 {
		return 0, errors.New("archivo vacío")
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || math.IsNaN(v) || v < 0 {
		return 0, fmt.Errorf("valor ilegible: %q", fields[0])
	}
	return v, nil
}

// pct redondea a un decimal y acota a [0, 100].
func pct(v float64) float64 {
	v = math.Round(v*10) / 10
	return math.Max(0, math.Min(100, v))
}
