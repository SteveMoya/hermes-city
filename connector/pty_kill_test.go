package main

// A4 (T10): cerrar la PTY (o su inactividad/duración máxima) mata la SESIÓN entera: también
// los trabajos con nohup y los que ignoran SIGHUP, que viven en otros grupos de procesos de
// la misma sesión (control de trabajos del shell).

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// processAliveNow: existe y no es zombi.
func processAliveNow(pid int) bool {
	data, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return false
	}
	stat := string(data)
	fields := strings.Fields(stat[strings.LastIndexByte(stat, ')')+1:])
	return len(fields) > 0 && fields[0] != "Z"
}

// isolatedShell: /bin/sh sin los rc del usuario (HOME temporal), para que nada consuma lo tecleado.
func isolatedShell(t *testing.T) string {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("ENV", "")
	return "/bin/sh"
}

func TestPTYCloseKillsWholeSession(t *testing.T) {
	shell := isolatedShell(t)
	rec := &recorder{}
	m := NewPTYManager(true, rec.send)
	m.shell = shell
	if err := m.Open("kill", 120, 30); err != nil {
		t.Fatal(err)
	}
	// Control de trabajos explícito (como un shell interactivo real): cada trabajo en su grupo.
	_ = m.Write("kill", []byte("set -m\r"))
	_ = m.Write("kill", []byte("nohup sleep 300 >/dev/null 2>&1 & echo \"BG=$!\"\r"))
	_ = m.Write("kill", []byte("sh -c 'trap \"\" HUP; echo FG=$$; exec sleep 301'\r"))
	pidOf := func(name string) int {
		match := regexp.MustCompile(name + `=(\d+)`).FindStringSubmatch(rec.output.String())
		if match == nil {
			return 0
		}
		pid, _ := strconv.Atoi(match[1])
		return pid
	}
	rec.waitFor(t, func() bool { return pidOf("BG") > 0 && pidOf("FG") > 0 }, "pids de los trabajos")
	rec.mu.Lock()
	bg, fg := pidOf("BG"), pidOf("FG")
	rec.mu.Unlock()
	// Los procesos los arrancó esta prueba: si sobreviven, se limpian al final.
	t.Cleanup(func() {
		for _, pid := range []int{bg, fg} {
			if processAliveNow(pid) {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
	})
	if !processAliveNow(bg) || !processAliveNow(fg) {
		t.Fatalf("los trabajos deberían estar vivos antes de cerrar (bg=%d fg=%d)", bg, fg)
	}

	m.Close("kill", "sesión cerrada")
	rec.waitFor(t, func() bool { return len(rec.exits) == 1 }, "pty.exit")
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) && (processAliveNow(bg) || processAliveNow(fg)) {
		time.Sleep(50 * time.Millisecond)
	}
	if processAliveNow(bg) || processAliveNow(fg) {
		t.Fatalf("la sesión sobrevivió al cierre: nohup vivo=%v, foreground que ignora SIGHUP vivo=%v", processAliveNow(bg), processAliveNow(fg))
	}
}

func TestPTYCloseAllWaitsForSessionKill(t *testing.T) {
	shell := isolatedShell(t)
	rec := &recorder{}
	m := NewPTYManager(true, rec.send)
	m.shell = shell
	if err := m.Open("all", 80, 24); err != nil {
		t.Fatal(err)
	}
	_ = m.Write("all", []byte("set -m\r"))
	_ = m.Write("all", []byte("sh -c 'trap \"\" HUP; echo FG=$$; exec sleep 302'\r"))
	var fg int
	rec.waitFor(t, func() bool {
		match := regexp.MustCompile(`FG=(\d+)`).FindStringSubmatch(rec.output.String())
		if match != nil {
			fg, _ = strconv.Atoi(match[1])
		}
		return fg > 0
	}, "pid del trabajo")
	t.Cleanup(func() {
		if processAliveNow(fg) {
			_ = syscall.Kill(fg, syscall.SIGKILL)
		}
	})
	// Al perder la conexión el proceso del connector puede salir justo después: CloseAll debe
	// volver solo cuando la sesión está muerta (o tras un límite).
	m.CloseAll("connector desconectado")
	time.Sleep(100 * time.Millisecond)
	if processAliveNow(fg) {
		t.Fatalf("CloseAll volvió con un trabajo de la sesión vivo (pid %d)", fg)
	}
}
