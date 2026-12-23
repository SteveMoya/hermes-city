package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

const netDevA = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 5000000    1000    0    0    0     0          0         0  5000000    1000    0    0    0     0       0          0
  eth0: 1000000    2000    0    0    0     0          0         0   400000    3000    0    0    0     0       0          0
 wlan0:     100       1    0    0    0     0          0         0      100       1    0    0    0     0       0          0
`

const netDevB = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9000000    1000    0    0    0     0          0         0  9000000    1000    0    0    0     0       0          0
  eth0:31000000    2000    0    0    0     0          0         0  1300000    3000    0    0    0     0       0          0
 wlan0:      50       1    0    0    0     0          0         0      100       1    0    0    0     0       0          0
docker0:    500       1    0    0    0     0          0         0      500       1    0    0    0     0       0          0
`

func TestParseNetDev(t *testing.T) {
	c, err := parseNetDev(netDevA)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := c["lo"]; ok {
		t.Fatal("lo no se cuenta")
	}
	if c["eth0"].rx != 1000000 || c["eth0"].tx != 400000 || len(c) != 2 {
		t.Fatalf("contadores: %+v", c)
	}
	// Sin espacio tras «:» (contador largo pegado al nombre).
	if b, _ := parseNetDev(netDevB); b["eth0"].rx != 31000000 {
		t.Fatalf("contador pegado: %+v", b)
	}
	if _, err := parseNetDev("basura"); err == nil {
		t.Fatal("sin interfaces debe fallar")
	}
}

func TestNetSamplerDeltas(t *testing.T) {
	root := t.TempDir()
	dev := filepath.Join(root, "net", "dev")
	if err := os.MkdirAll(filepath.Dir(dev), 0o755); err != nil {
		t.Fatal(err)
	}
	t0 := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	s := &netSampler{procRoot: root}

	// Primer latido: sin lectura anterior no hay tasa (el campo se omite).
	if err := os.WriteFile(dev, []byte(netDevA), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := s.sample(t0); got != nil {
		t.Fatalf("primer latido sin tasa: %+v", got)
	}

	// 30 s después: eth0 recibió 30 MB (1 MB/s) y envió 0,9 MB (30 kB/s).
	if err := os.WriteFile(dev, []byte(netDevB), 0o644); err != nil {
		t.Fatal(err)
	}
	got := s.sample(t0.Add(30 * time.Second))
	if len(got) != 1 {
		// wlan0 se reinició (contador menor) y docker0 es nueva: ninguna de las dos tiene tasa.
		t.Fatalf("tasas: %+v", got)
	}
	if got[0].Iface != "eth0" || got[0].RxBytesPerSec != 1_000_000 || got[0].TxBytesPerSec != 30_000 {
		t.Fatalf("eth0: %+v", got[0])
	}

	// Reloj que no avanza: sin tasa, nunca una división por cero.
	if got := s.sample(t0.Add(30 * time.Second)); got != nil {
		t.Fatalf("sin tiempo transcurrido: %+v", got)
	}
}

func TestNetRatesCounterReset(t *testing.T) {
	prev := map[string]ifaceCounters{"eth0": {rx: 5_000_000, tx: 5_000_000}}
	cur := map[string]ifaceCounters{"eth0": {rx: 10, tx: 6_000_000}}
	if got := netRates(prev, cur, 10); len(got) != 0 {
		t.Fatalf("un reinicio del contador no da tasa negativa ni enorme: %+v", got)
	}
}

func TestNetRatesCap(t *testing.T) {
	prev := map[string]ifaceCounters{}
	cur := map[string]ifaceCounters{}
	for i := range 30 {
		name := "veth" + string(rune('a'+i%26)) + string(rune('a'+i/26))
		prev[name] = ifaceCounters{}
		cur[name] = ifaceCounters{rx: uint64(i) * 100, tx: 0}
	}
	got := netRates(prev, cur, 1)
	if len(got) != maxNetIfaces {
		t.Fatalf("tope de interfaces: %d", len(got))
	}
	// Las de más tráfico primero.
	if got[0].RxBytesPerSec != 2900 {
		t.Fatalf("orden: %+v", got[0])
	}
}
