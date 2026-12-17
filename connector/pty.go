package main

// Terminal PTY completa (RF-32, IMPLEMENTATION §7). Solo existe si:
//  1. el Worker la habilita para el servidor y el usuario la confirma por sesión, y
//  2. este connector se arrancó con --allow-pty (por defecto NO: defensa en profundidad).
//
// Cada sesión es un shell en su propia SESIÓN de procesos (setsid): al cerrar, por inactividad
// (10 min sin entrada), al llegar a 60 min o al terminar el shell se mata la sesión ENTERA
// (T10, aviso A4): todos los procesos cuyo id de sesión (campo 6 de /proc/<pid>/stat) es el pid
// del shell, en cualquier grupo de procesos —trabajos con nohup y los que ignoran SIGHUP
// incluidos—: SIGHUP primero y SIGKILL a lo que quede tras un margen.
// Límite conocido: un proceso que hace setsid() (p. ej. `setsid cmd &`, daemons) o que cambia
// de usuario (sudo) sale de la sesión o no se puede señalar desde aquí.

import (
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/creack/pty"
)

const (
	ptyIdleTimeout = 10 * time.Minute
	ptyMaxDuration = 60 * time.Minute
	maxPTYSessions = 4
	ptyReadBuffer  = 16 * 1024
	// ptyKillGrace: margen entre SIGHUP y SIGKILL al cerrar una sesión.
	ptyKillGrace = 1500 * time.Millisecond
	// closeAllWait: lo máximo que CloseAll espera a que las sesiones estén muertas.
	closeAllWait = 4 * time.Second
)

var errPTYDisabled = errors.New("terminal completa deshabilitada en este servidor: arranca el connector con --allow-pty")

type ptySession struct {
	id        string
	cmd       *exec.Cmd
	file      *os.File
	lastInput atomic.Int64 // unix nano
	reason    atomic.Value // string: motivo de cierre
	closeOnce sync.Once
	killOnce  sync.Once
	done      chan struct{} // el shell terminó y se envió pty.exit
	killed    chan struct{} // la sesión entera está muerta (o se agotaron los intentos)
}

// PTYManager mantiene las sesiones PTY de una conexión.
type PTYManager struct {
	mu       sync.Mutex
	allowed  bool
	send     func(any) error
	sessions map[string]*ptySession
	shell    string
	idle     time.Duration
	maxLife  time.Duration
	tick     time.Duration
	procRoot string
}

func NewPTYManager(allowed bool, send func(any) error) *PTYManager {
	return &PTYManager{
		allowed:  allowed,
		send:     send,
		sessions: map[string]*ptySession{},
		shell:    defaultShell(),
		idle:     ptyIdleTimeout,
		maxLife:  ptyMaxDuration,
		tick:     15 * time.Second,
		procRoot: "/proc",
	}
}

func defaultShell() string {
	if sh := os.Getenv("SHELL"); strings.HasPrefix(sh, "/") {
		if _, err := os.Stat(sh); err == nil {
			return sh
		}
	}
	for _, candidate := range []string{"/bin/bash", "/bin/sh"} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "/bin/sh"
}

// Open arranca un shell interactivo con el tamaño pedido.
func (m *PTYManager) Open(id string, cols, rows int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.allowed {
		return errPTYDisabled
	}
	if _, exists := m.sessions[id]; exists {
		return errors.New("la sesión ya tiene una terminal abierta")
	}
	if len(m.sessions) >= maxPTYSessions {
		return errors.New("demasiadas terminales abiertas en este servidor")
	}
	cmd := exec.Command(m.shell)
	cmd.Env = append(filteredEnv(), "TERM=xterm-256color", "AGENTS_CITY_SESSION="+id)
	if home, err := os.UserHomeDir(); err == nil {
		cmd.Dir = home
	}
	// StartWithSize aplica setsid + controlling tty: el shell lidera su propio grupo.
	file, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err != nil {
		return errors.New("no se pudo abrir la terminal: " + truncateRunes(err.Error(), 120))
	}
	s := &ptySession{id: id, cmd: cmd, file: file, done: make(chan struct{}), killed: make(chan struct{})}
	s.lastInput.Store(time.Now().UnixNano())
	m.sessions[id] = s
	go m.pump(s)
	go m.watch(s, time.Now())
	return nil
}

// pump reenvía la salida del PTY y, al terminar, emite pty.exit con el código y el motivo.
func (m *PTYManager) pump(s *ptySession) {
	buf := make([]byte, ptyReadBuffer)
	for {
		n, err := s.file.Read(buf)
		if n > 0 {
			_ = m.send(dataMessage{Type: "pty.data", SessionID: s.id, B64: base64.StdEncoding.EncodeToString(buf[:n])})
		}
		if err != nil {
			break // EIO al salir el shell, o el archivo cerrado por Close
		}
	}
	_ = s.cmd.Wait() // el código sale de ProcessState; -1 = terminado por señal → null
	m.finish(s)
	var code *int
	if s.cmd.ProcessState != nil {
		if c := s.cmd.ProcessState.ExitCode(); c >= 0 {
			code = &c
		}
	}
	reason, _ := s.reason.Load().(string)
	if reason == "" {
		reason = "el shell terminó"
	}
	_ = m.send(exitMessage{Type: "pty.exit", SessionID: s.id, Code: code, Reason: reason})
	close(s.done)
	// El shell ya no está: lo que quede de su sesión (nohup, trabajos en segundo plano) muere.
	go m.terminate(s)
}

// watch aplica los límites de inactividad y de duración máxima.
func (m *PTYManager) watch(s *ptySession, started time.Time) {
	ticker := time.NewTicker(m.tick)
	defer ticker.Stop()
	for {
		select {
		case <-s.done:
			return
		case now := <-ticker.C:
			if now.Sub(started) >= m.maxLife {
				m.Close(s.id, "duración máxima (60 min)")
				return
			}
			if now.Sub(time.Unix(0, s.lastInput.Load())) >= m.idle {
				m.Close(s.id, "inactividad (10 min)")
				return
			}
		}
	}
}

func (m *PTYManager) get(id string) *ptySession {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sessions[id]
}

func (m *PTYManager) Write(id string, data []byte) error {
	s := m.get(id)
	if s == nil {
		return errors.New("no hay terminal abierta para esta sesión")
	}
	s.lastInput.Store(time.Now().UnixNano())
	_, err := s.file.Write(data)
	return err
}

func (m *PTYManager) Resize(id string, cols, rows int) error {
	s := m.get(id)
	if s == nil {
		return errors.New("no hay terminal abierta para esta sesión")
	}
	return pty.Setsize(s.file, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
}

// Close cierra la sesión: SIGHUP a TODA la sesión del shell, cierre del PTY y, tras el margen
// (o en cuanto el shell termina), SIGKILL a lo que quede.
func (m *PTYManager) Close(id, reason string) {
	s := m.get(id)
	if s == nil {
		return
	}
	s.closeOnce.Do(func() {
		s.reason.Store(reason)
		go m.terminate(s)
		_ = s.file.Close()
	})
}

// terminate mata la sesión entera una sola vez y cierra s.killed al acabar.
func (m *PTYManager) terminate(s *ptySession) {
	s.killOnce.Do(func() {
		defer close(s.killed)
		if s.cmd.Process == nil {
			return
		}
		sid := s.cmd.Process.Pid // tras setsid, el id de sesión es el pid del shell
		signalSession(m.procRoot, sid, syscall.SIGHUP)
		select {
		case <-s.done:
		case <-time.After(ptyKillGrace):
		}
		killSession(m.procRoot, sid)
	})
}

func (m *PTYManager) finish(s *ptySession) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sessions[s.id] == s {
		delete(m.sessions, s.id)
	}
	_ = s.file.Close()
}

// setAllowed cambia el permiso en caliente. Primero se cierra la puerta (bajo mu, el mismo cerrojo de
// Open) y después se cortan las sesiones abiertas: ninguna puede colarse entre medias. No espera a que
// mueran: lo llama el bucle de lectura, que no debe pararse.
func (m *PTYManager) setAllowed(allowed bool) {
	m.mu.Lock()
	m.allowed = allowed
	var open []string
	if !allowed {
		for id := range m.sessions {
			open = append(open, id)
		}
	}
	m.mu.Unlock()
	for _, id := range open {
		m.Close(id, "terminal completa deshabilitada")
	}
}

// CloseAll se usa al perder la conexión con el Worker. Espera (como mucho closeAllWait) a que
// las sesiones estén muertas: el proceso del connector puede salir justo después (revocado) y
// los SIGKILL pendientes no se perderían.
func (m *PTYManager) CloseAll(reason string) {
	m.mu.Lock()
	sessions := make([]*ptySession, 0, len(m.sessions))
	for _, s := range m.sessions {
		sessions = append(sessions, s)
	}
	m.mu.Unlock()
	for _, s := range sessions {
		m.Close(s.id, reason)
	}
	deadline := time.After(closeAllWait)
	for _, s := range sessions {
		select {
		case <-s.killed:
		case <-deadline:
			return
		}
	}
}

// sessionMembers devuelve los procesos vivos (no zombis) cuyo id de sesión es sid, leyendo el
// campo 6 de /proc/<pid>/stat (tras el ")" del nombre: estado, ppid, pgrp, sesión…).
func sessionMembers(procRoot string, sid int) []int {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil
	}
	var pids []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		data, err := os.ReadFile(filepath.Join(procRoot, e.Name(), "stat"))
		if err != nil {
			continue // terminó mientras se recorría /proc
		}
		stat := string(data)
		closing := strings.LastIndexByte(stat, ')')
		if closing < 0 {
			continue
		}
		fields := strings.Fields(stat[closing+1:])
		if len(fields) < 4 || fields[0] == "Z" {
			continue
		}
		if session, err := strconv.Atoi(fields[3]); err == nil && session == sid {
			pids = append(pids, pid)
		}
	}
	return pids
}

// signalSession envía sig a cada proceso de la sesión (el shell y cualquier grupo). Solo a los
// procesos encontrados: nunca kill(-sid) a ciegas, que con la sesión ya vacía podría alcanzar a
// un grupo ajeno que reutilizase ese id.
func signalSession(procRoot string, sid int, sig syscall.Signal) {
	for _, pid := range sessionMembers(procRoot, sid) {
		_ = syscall.Kill(pid, sig)
	}
}

// killSession manda SIGKILL a la sesión hasta vaciarla (lo que se bifurque mientras tanto cae en
// la siguiente pasada). Se detiene en cuanto una pasada no encuentra a nadie: a partir de ahí el
// id de sesión podría reutilizarse y no se toca nada más.
func killSession(procRoot string, sid int) {
	for range 40 {
		members := sessionMembers(procRoot, sid)
		if len(members) == 0 {
			return
		}
		for _, pid := range members {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// filteredEnv quita variables del propio connector que el shell no necesita.
func filteredEnv() []string {
	out := make([]string, 0, len(os.Environ()))
	for _, kv := range os.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(key, "AGENTS_CITY_") || key == "TERM" {
			continue
		}
		out = append(out, kv)
	}
	return out
}
