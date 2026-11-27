package main

// proc.list: lee /proc directamente (sin privilegios, sin ejecutar nada). El % de CPU se calcula
// entre dos muestras consecutivas; en la primera es null (nada de inventar). Las líneas de
// comandos se redactan ANTES de cortarlas a 200 caracteres.

import (
	"os"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxProcesses   = 100
	maxCmdRunes    = 200
	clockTicksPerS = 100 // USER_HZ de Linux
)

// ProcessInfo y ProcessesState replican src/lib/admin-protocol.ts.
type ProcessInfo struct {
	PID        int      `json:"pid"`
	Name       string   `json:"name"`
	User       string   `json:"user"`
	CPUPercent *float64 `json:"cpuPercent"`
	MemBytes   uint64   `json:"memBytes"`
	Cmd        string   `json:"cmd"`
}

type ProcessesState struct {
	Processes  []ProcessInfo `json:"processes"`
	MeasuredAt string        `json:"measuredAt"`
}

// procSamples guarda los ticks de CPU de la muestra anterior.
type procSamples struct {
	at    time.Time
	ticks map[int]uint64
}

var (
	userCacheMu sync.Mutex
	userCache   = map[string]string{}
)

// lookupUserName traduce un uid a nombre (con caché); si no existe devuelve el uid.
func lookupUserName(uid string) string {
	userCacheMu.Lock()
	defer userCacheMu.Unlock()
	if name, ok := userCache[uid]; ok {
		return name
	}
	name := uid
	if u, err := user.LookupId(uid); err == nil && u.Username != "" {
		name = u.Username
	}
	userCache[uid] = name
	return name
}

// listProcesses recorre `root` (normalmente /proc). prev puede ser nil (primera muestra).
func listProcesses(root string, prev *procSamples, now time.Time, users func(uid string) string) ([]ProcessInfo, *procSamples) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, &procSamples{at: now, ticks: map[int]uint64{}}
	}
	next := &procSamples{at: now, ticks: make(map[int]uint64, len(entries))}
	elapsed := 0.0
	if prev != nil {
		elapsed = now.Sub(prev.at).Seconds()
	}
	pageSize := uint64(os.Getpagesize())
	list := make([]ProcessInfo, 0, len(entries))
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		dir := filepath.Join(root, e.Name())
		stat, err := os.ReadFile(filepath.Join(dir, "stat"))
		if err != nil {
			continue // el proceso terminó mientras se leía
		}
		name, ticks, rssPages, ok := parseProcStat(string(stat))
		if !ok {
			continue
		}
		next.ticks[pid] = ticks
		info := ProcessInfo{PID: pid, Name: name, User: uidOf(dir, users), MemBytes: rssPages * pageSize, Cmd: commandLine(dir, name)}
		if prev != nil && elapsed > 0 {
			if before, seen := prev.ticks[pid]; seen && ticks >= before {
				cpu := float64(ticks-before) / clockTicksPerS / elapsed * 100
				cpu = float64(int(cpu*100+0.5)) / 100
				info.CPUPercent = &cpu
			}
		}
		list = append(list, info)
	}
	sort.SliceStable(list, func(i, j int) bool {
		ci, cj := cpuOrZero(list[i]), cpuOrZero(list[j])
		if ci != cj {
			return ci > cj
		}
		if list[i].MemBytes != list[j].MemBytes {
			return list[i].MemBytes > list[j].MemBytes
		}
		return list[i].PID < list[j].PID
	})
	if len(list) > maxProcesses {
		list = list[:maxProcesses]
	}
	return list, next
}

func cpuOrZero(p ProcessInfo) float64 {
	if p.CPUPercent == nil {
		return 0
	}
	return *p.CPUPercent
}

// parseProcStat extrae comm, utime+stime y rss (páginas) de /proc/<pid>/stat. El nombre puede
// contener espacios y paréntesis: se corta por el ÚLTIMO ")".
func parseProcStat(stat string) (name string, ticks, rssPages uint64, ok bool) {
	open, closeIdx := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if open < 0 || closeIdx < open {
		return "", 0, 0, false
	}
	name = stat[open+1 : closeIdx]
	fields := strings.Fields(stat[closeIdx+1:])
	// fields[0] = estado (campo 3); utime=14 → [11], stime=15 → [12], rss=24 → [21].
	if len(fields) < 22 {
		return "", 0, 0, false
	}
	utime, err1 := strconv.ParseUint(fields[11], 10, 64)
	stime, err2 := strconv.ParseUint(fields[12], 10, 64)
	rss, err3 := strconv.ParseUint(fields[21], 10, 64)
	if err1 != nil || err2 != nil || err3 != nil {
		return "", 0, 0, false
	}
	return name, utime + stime, rss, true
}

func uidOf(dir string, users func(string) string) string {
	data, err := os.ReadFile(filepath.Join(dir, "status"))
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		if rest, found := strings.CutPrefix(line, "Uid:"); found {
			if f := strings.Fields(rest); len(f) > 0 {
				return users(f[0])
			}
		}
	}
	return ""
}

// commandLine lee la línea de comandos, la redacta y la corta; un hilo del kernel (sin
// cmdline) se muestra como [nombre].
func commandLine(dir, name string) string {
	data, err := os.ReadFile(filepath.Join(dir, "cmdline"))
	if err != nil || len(data) == 0 {
		return "[" + name + "]"
	}
	text := strings.TrimSpace(strings.ReplaceAll(strings.TrimRight(string(data), "\x00"), "\x00", " "))
	text = secretFlagPattern.ReplaceAllString(text, "${1}"+redactedMark)
	return truncateRunes(redactSecrets(text), maxCmdRunes)
}

func (m *ActionManager) actProcList() (string, string) {
	m.mu.Lock()
	prev := m.procPrev
	m.mu.Unlock()
	now := m.now()
	list, samples := listProcesses(m.procRoot, prev, now, m.users)
	m.mu.Lock()
	m.procPrev = samples
	m.mu.Unlock()
	m.emitState("processes", ProcessesState{Processes: list, MeasuredAt: m.measuredAt()})
	return "ok", strconv.Itoa(len(list)) + " procesos listados"
}
