package main

// Tráfico de red (connector v0.11.0): bytes/s por interfaz a partir de la diferencia de
// /proc/net/dev entre dos latidos. El primer latido no tiene tasa (se omite el campo); una
// interfaz nueva o con el contador reiniciado tampoco: nunca una tasa negativa ni inventada.

import (
	"errors"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const maxNetIfaces = 16

// NetIface viaja en metrics.net.
type NetIface struct {
	Iface         string  `json:"iface"`
	RxBytesPerSec float64 `json:"rxBytesPerSec"`
	TxBytesPerSec float64 `json:"txBytesPerSec"`
}

type ifaceCounters struct{ rx, tx uint64 }

type netSampler struct {
	procRoot string
	prev     map[string]ifaceCounters
	prevAt   time.Time
}

// sample guarda la lectura y devuelve las tasas respecto a la anterior (nil si no hay base).
func (n *netSampler) sample(now time.Time) []NetIface {
	data, err := os.ReadFile(filepath.Join(n.procRoot, "net", "dev"))
	if err != nil {
		return nil
	}
	cur, err := parseNetDev(string(data))
	if err != nil {
		return nil
	}
	prev, prevAt := n.prev, n.prevAt
	n.prev, n.prevAt = cur, now
	if prev == nil {
		return nil
	}
	rates := netRates(prev, cur, now.Sub(prevAt).Seconds())
	if len(rates) == 0 {
		return nil
	}
	return rates
}

// parseNetDev lee rx/tx bytes por interfaz (sin lo). Formato: "iface: rx_bytes … (8 campos) tx_bytes …".
func parseNetDev(content string) (map[string]ifaceCounters, error) {
	out := map[string]ifaceCounters{}
	for _, line := range strings.Split(content, "\n") {
		name, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		name = strings.TrimSpace(name)
		fields := strings.Fields(rest)
		if name == "" || name == "lo" || strings.ContainsAny(name, " |") || len(fields) < 9 {
			continue
		}
		rx, err1 := strconv.ParseUint(fields[0], 10, 64)
		tx, err2 := strconv.ParseUint(fields[8], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		out[name] = ifaceCounters{rx: rx, tx: tx}
	}
	if len(out) == 0 {
		return nil, errors.New("/proc/net/dev sin interfaces")
	}
	return out, nil
}

// netRates: como mucho maxNetIfaces, las de más tráfico primero (empate: por nombre).
func netRates(prev, cur map[string]ifaceCounters, seconds float64) []NetIface {
	if seconds <= 0 || math.IsNaN(seconds) {
		return nil
	}
	rates := make([]NetIface, 0, len(cur))
	for name, c := range cur {
		p, ok := prev[name]
		if !ok || c.rx < p.rx || c.tx < p.tx {
			continue // interfaz nueva o contador reiniciado: sin base fiable
		}
		rates = append(rates, NetIface{
			Iface:         name,
			RxBytesPerSec: math.Round(float64(c.rx-p.rx) / seconds),
			TxBytesPerSec: math.Round(float64(c.tx-p.tx) / seconds),
		})
	}
	sort.Slice(rates, func(i, j int) bool {
		ti, tj := rates[i].RxBytesPerSec+rates[i].TxBytesPerSec, rates[j].RxBytesPerSec+rates[j].TxBytesPerSec
		if ti != tj {
			return ti > tj
		}
		return rates[i].Iface < rates[j].Iface
	})
	if len(rates) > maxNetIfaces {
		rates = rates[:maxNetIfaces]
	}
	return rates
}
