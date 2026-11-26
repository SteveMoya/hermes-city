package main

// Terminal PTY completa (RF-32, IMPLEMENTATION §7). Solo existe si:
//  1. el Worker la habilita para el servidor y el usuario la confirma por sesión, y
//  2. este connector se arrancó con --allow-pty (por defecto NO: defensa en profundidad).
//
// Cada sesión es un shell en su propia sesión/grupo de procesos (setsid): al cerrar, por
// inactividad (10 min sin entrada) o al llegar a 60 min se mata el grupo completo.

import (
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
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
)

var errPTYDisabled = errors.New("terminal completa deshabilitada en este servidor: arranca el connector con --allow-pty")

type ptySession struct {
	id        string
	cmd       *exec.Cmd
	file      *os.File
	lastInput atomic.Int64 // unix nano
	reason    atomic.Value // string: motivo de cierre
	closeOnce sync.Once
	done      chan struct{}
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
	if !m.allowed {
		return errPTYDisabled
	}
	m.mu.Lock()
	defer m.mu.Unlock()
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
	s := &ptySession{id: id, cmd: cmd, file: file, done: make(chan struct{})}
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

// Close mata el grupo de procesos (SIGHUP y, si no basta, SIGKILL) y cierra el PTY.
func (m *PTYManager) Close(id, reason string) {
	s := m.get(id)
	if s == nil {
		return
	}
	s.closeOnce.Do(func() {
		s.reason.Store(reason)
		killGroup(s.cmd, syscall.SIGHUP)
		go func() {
			select {
			case <-s.done:
			case <-time.After(1500 * time.Millisecond):
				killGroup(s.cmd, syscall.SIGKILL)
			}
		}()
		_ = s.file.Close()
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

// CloseAll se usa al perder la conexión con el Worker.
func (m *PTYManager) CloseAll(reason string) {
	m.mu.Lock()
	ids := make([]string, 0, len(m.sessions))
	for id := range m.sessions {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.Close(id, reason)
	}
}

func killGroup(cmd *exec.Cmd, sig syscall.Signal) {
	if cmd.Process == nil {
		return
	}
	// pid negativo = todo el grupo (el shell es líder de sesión tras setsid).
	_ = syscall.Kill(-cmd.Process.Pid, sig)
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
