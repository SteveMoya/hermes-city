package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

const statFixture = `cpu  4705 356 584 3699 23 0 9 0 0 0
cpu0 1393280 32966 572056 13343292 6130 0 17875 0 23933 0
intr 114930548 113199788 3 0 5 263 0 4 [...]
`

func TestParseCPUTimesAndPercent(t *testing.T) {
	a, err := parseCPUTimes(statFixture)
	if err != nil {
		t.Fatal(err)
	}
	if a.total != 4705+356+584+3699+23+0+9+0 || a.idle != 3699+23 {
		t.Fatalf("contadores: %+v", a)
	}
	b := cpuTimes{idle: a.idle + 75, total: a.total + 100}
	if p, ok := cpuPercent(a, b); !ok || p != 25 {
		t.Fatalf("cpu = %v %v, esperado 25", p, ok)
	}
	if _, ok := cpuPercent(b, b); ok {
		t.Fatal("sin avance de contadores no hay medida")
	}
	if _, err := parseCPUTimes("intr 1 2 3\n"); err == nil {
		t.Fatal("sin línea cpu debe fallar")
	}
}

func TestParseMemPercent(t *testing.T) {
	p, err := parseMemPercent("MemTotal:       16000000 kB\nMemFree:         1000000 kB\nMemAvailable:    4000000 kB\n")
	if err != nil || p != 75 {
		t.Fatalf("ram = %v %v", p, err)
	}
	// Kernel antiguo sin MemAvailable.
	p, err = parseMemPercent("MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 100 kB\nCached: 300 kB\n")
	if err != nil || p != 50 {
		t.Fatalf("ram sin MemAvailable = %v %v", p, err)
	}
	if _, err := parseMemPercent("Foo: 1 kB\n"); err == nil {
		t.Fatal("sin MemTotal debe fallar")
	}
}

func TestParseFirstFloat(t *testing.T) {
	if v, err := parseFirstFloat("0.86 0.71 0.66 2/1234 5678\n"); err != nil || v != 0.86 {
		t.Fatalf("loadavg: %v %v", v, err)
	}
	if v, err := parseFirstFloat("350735.47 2735410.53\n"); err != nil || v != 350735.47 {
		t.Fatalf("uptime: %v %v", v, err)
	}
	if _, err := parseFirstFloat("x"); err == nil {
		t.Fatal("basura debe fallar")
	}
}

// Lectura real de esta máquina: valores en rango y measuredAt parseable.
func TestSampleRealMachine(t *testing.T) {
	m, err := NewMetricsSampler().Sample()
	if err != nil {
		t.Fatal(err)
	}
	for name, v := range map[string]float64{"cpu": m.CPU, "ram": m.RAM, "disk": m.Disk} {
		if v < 0 || v > 100 {
			t.Errorf("%s fuera de rango: %v", name, v)
		}
	}
	if m.Load < 0 || m.UptimeSec <= 0 || m.RAM == 0 || m.Disk == 0 {
		t.Errorf("métricas sospechosas: %+v", m)
	}
	at, err := time.Parse(time.RFC3339Nano, m.MeasuredAt)
	if err != nil || time.Since(at) > time.Minute {
		t.Fatalf("measuredAt inválido: %q %v", m.MeasuredAt, err)
	}
}

func TestHeartbeatJSONIncludesOrOmitsGPUAndNet(t *testing.T) {
	base := Metrics{CPU: 1, RAM: 2, Disk: 3, Load: 0.1, UptimeSec: 10, MeasuredAt: "2026-12-23T10:00:00.000Z"}
	plain, err := json.Marshal(heartbeatMessage{Type: "heartbeat", Metrics: &base})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(plain), "gpu") || strings.Contains(string(plain), "net") {
		t.Fatalf("sin GPU ni red los campos se omiten: %s", plain)
	}
	used, total := uint64(1), uint64(2)
	full := base
	full.GPU = []GPUInfo{{Name: "Tesla T4", Util: 40, MemUsedBytes: &used, MemTotalBytes: &total}}
	full.Net = []NetIface{{Iface: "eth0", RxBytesPerSec: 100, TxBytesPerSec: 50}}
	data, err := json.Marshal(heartbeatMessage{Type: "heartbeat", Metrics: &full})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"gpu":[{"name":"Tesla T4","util":40,"memUsedBytes":1,"memTotalBytes":2}]`, `"net":[{"iface":"eth0","rxBytesPerSec":100,"txBytesPerSec":50}]`} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("falta %s en %s", want, data)
		}
	}
}

// Sample incluye la red a partir del segundo latido y la GPU si el lector la encuentra.
func TestSampleAttachesGPUAndNet(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root+"/stat", statFixture)
	writeFile(t, root+"/meminfo", "MemTotal: 1000 kB\nMemAvailable: 500 kB\n")
	writeFile(t, root+"/loadavg", "0.5 0.4 0.3 1/2 3\n")
	writeFile(t, root+"/uptime", "100.0 50.0\n")
	writeFile(t, root+"/net/dev", netDevA)
	sysRoot := t.TempDir()
	writeFile(t, sysRoot+"/class/drm/card0/device/gpu_busy_percent", "12\n")
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	s := NewMetricsSampler()
	s.procRoot = root
	s.now = func() time.Time { return now }
	s.warmupGap = 0
	s.net = &netSampler{procRoot: root}
	s.gpu = &gpuReader{sysRoot: sysRoot, timeout: time.Second, lookPath: func(string) (string, error) { return "", os.ErrNotExist }}

	// La primera lectura de CPU no avanza con un fichero fijo: se reescribe entre lecturas.
	s.prev = &cpuTimes{idle: 0, total: 1}
	first, err := s.Sample()
	if err != nil {
		t.Fatal(err)
	}
	if first.Net != nil || len(first.GPU) != 1 || first.GPU[0].Util != 12 {
		t.Fatalf("primer latido: net=%+v gpu=%+v", first.Net, first.GPU)
	}
	writeFile(t, root+"/stat", "cpu  9705 356 584 3699 23 0 9 0 0 0\n")
	writeFile(t, root+"/net/dev", netDevB)
	now = now.Add(30 * time.Second)
	second, err := s.Sample()
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Net) != 1 || second.Net[0].Iface != "eth0" {
		t.Fatalf("segundo latido: %+v", second.Net)
	}
}
