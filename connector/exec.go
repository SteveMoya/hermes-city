package main

// Modo solo lectura (RF-33): solo se ejecutan comandos EXACTAMENTE iguales a una entrada de
// ReadonlyCommands, con `sh -c` sobre la cadena fija de la lista (nunca texto del usuario),
// 10 s de límite, salida ≤ 64 KB en trozos base64 y después el código de salida.

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

// ReadonlyCommands es una copia EXACTA de READONLY_COMMANDS (src/lib/protocol.ts).
// exec_test.go parsea protocol.ts y falla si difieren; tests/unit/terminal-allowlist.test.ts
// comprueba lo mismo desde TypeScript.
var ReadonlyCommands = []string{
	"uptime",
	"df -h",
	"free -m",
	"uname -a",
	"ps aux --sort=-%cpu | head -n 15",
	"docker ps",
	"docker stats --no-stream",
	"systemctl --failed",
	"journalctl -n 50 --no-pager",
	"hermes status",
}

const (
	execTimeout        = 10 * time.Second
	execMaxOutput      = 64 * 1024
	execChunkSize      = 8 * 1024
	maxConcurrentExecs = 4
)

// IsAllowedCommand: comparación exacta, sin normalizar espacios ni mayúsculas.
func IsAllowedCommand(command string) bool {
	for _, allowed := range ReadonlyCommands {
		if command == allowed {
			return true
		}
	}
	return false
}

// ExecResult resume cómo terminó un comando.
type ExecResult struct {
	Code   *int
	Reason string
}

// runReadonly ejecuta un comando de la allowlist y emite su salida por trozos.
func runReadonly(ctx context.Context, command string, emit func([]byte)) ExecResult {
	if !IsAllowedCommand(command) {
		return ExecResult{Reason: "comando no permitido en modo solo lectura"}
	}
	return runCommand(ctx, command, execTimeout, emit)
}

// runCommand NO comprueba la allowlist: solo lo llama runReadonly (y las pruebas de límites).
func runCommand(ctx context.Context, command string, timeout time.Duration, emit func([]byte)) ExecResult {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", command)
	// Grupo de procesos propio: al vencer el tiempo se mata todo el pipeline (ps | head).
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 2 * time.Second
	cmd.Env = execEnv()
	if home, err := os.UserHomeDir(); err == nil {
		cmd.Dir = home
	}
	// La salida sale de esta máquina: se redacta por líneas completas antes de emitirla.
	redactor := &lineRedactor{emit: emit}
	out := &cappedWriter{limit: execMaxOutput, emit: redactor.write, onLimit: cancel}
	cmd.Stdout = out
	cmd.Stderr = out
	err := cmd.Run()
	redactor.flush()
	// Contrato con el Worker (worker/src/world-do.ts, keyReadonlyExec): sin código, un motivo que empieza
	// por «salida truncada» marca la respuesta como recortada y uno por «tiempo agotado» responde 504.
	// No cambies esos prefijos sin cambiar también el Worker.
	switch {
	case out.truncated:
		return ExecResult{Reason: "salida truncada a 64 KB"}
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return ExecResult{Reason: "tiempo agotado (10 s)"}
	case errors.Is(ctx.Err(), context.Canceled):
		return ExecResult{Reason: "cancelado"}
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code := exitErr.ExitCode()
		return ExecResult{Code: &code, Reason: "comando finalizado"}
	}
	if err != nil {
		return ExecResult{Reason: "no se pudo ejecutar: " + truncateRunes(err.Error(), 120)}
	}
	zero := 0
	return ExecResult{Code: &zero, Reason: "comando finalizado"}
}

// execEnv: entorno mínimo y sin paginadores ni colores (salida limpia para xterm).
func execEnv() []string {
	env := []string{
		"PATH=" + envOr("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"),
		"LANG=C.UTF-8",
		"TERM=dumb",
		"PAGER=cat",
		"SYSTEMD_PAGER=",
		"SYSTEMD_COLORS=0",
		"COLUMNS=160",
	}
	// El servicio no es una sesión de login: lo que no esté en este entorno no existe para el comando.
	// `SHELL` y los XDG son lo que hace que `hermes` (y cualquier herramienta del usuario) lea SU
	// configuración en vez de arrancar con otra vacía. Un valor vacío significa «no definido»: no se
	// exporta como cadena vacía, que en varios XDG se interpreta como una ruta al directorio actual.
	for _, key := range []string{
		"HOME", "USER", "LOGNAME", "SHELL", "HERMES_HOME",
		"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
		"XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
	} {
		if v, ok := os.LookupEnv(key); ok && v != "" {
			env = append(env, key+"="+v)
		}
	}
	return env
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// cappedWriter reenvía la salida en trozos ≤ 8 KB hasta el límite; después descarta y cancela.
type cappedWriter struct {
	mu        sync.Mutex
	limit     int
	written   int
	truncated bool
	emit      func([]byte)
	onLimit   func()
}

func (w *cappedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := len(p)
	if w.truncated {
		return n, nil
	}
	room := w.limit - w.written
	if len(p) > room {
		p = p[:room]
		w.truncated = true
	}
	for len(p) > 0 {
		size := min(len(p), execChunkSize)
		chunk := make([]byte, size)
		copy(chunk, p[:size])
		w.emit(chunk)
		w.written += size
		p = p[size:]
	}
	if w.truncated && w.onLimit != nil {
		w.onLimit()
	}
	return n, nil
}

// ExecManager limita la concurrencia y permite cancelar por sesión.
type ExecManager struct {
	mu     sync.Mutex
	send   func(any) error
	seq    int
	active map[string]map[int]context.CancelFunc
}

func NewExecManager(send func(any) error) *ExecManager {
	return &ExecManager{send: send, active: map[string]map[int]context.CancelFunc{}}
}

func (m *ExecManager) count() int {
	total := 0
	for _, runs := range m.active {
		total += len(runs)
	}
	return total
}

// Start lanza el comando en segundo plano; la salida y el final llegan como mensajes.
func (m *ExecManager) Start(parent context.Context, sessionID, command string) {
	m.mu.Lock()
	if m.count() >= maxConcurrentExecs {
		m.mu.Unlock()
		_ = m.send(exitMessage{Type: "exec.exit", SessionID: sessionID, Reason: "demasiados comandos en curso; espera a que terminen"})
		return
	}
	ctx, cancel := context.WithCancel(parent)
	m.seq++
	id := m.seq
	if m.active[sessionID] == nil {
		m.active[sessionID] = map[int]context.CancelFunc{}
	}
	m.active[sessionID][id] = cancel
	m.mu.Unlock()

	go func() {
		defer func() {
			cancel()
			m.mu.Lock()
			delete(m.active[sessionID], id)
			if len(m.active[sessionID]) == 0 {
				delete(m.active, sessionID)
			}
			m.mu.Unlock()
		}()
		result := runReadonly(ctx, command, func(chunk []byte) {
			_ = m.send(dataMessage{Type: "exec.output", SessionID: sessionID, B64: base64.StdEncoding.EncodeToString(chunk)})
		})
		_ = m.send(exitMessage{Type: "exec.exit", SessionID: sessionID, Code: result.Code, Reason: result.Reason})
	}()
}

func (m *ExecManager) CancelSession(sessionID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, cancel := range m.active[sessionID] {
		cancel()
	}
}

func (m *ExecManager) CancelAll() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, runs := range m.active {
		for _, cancel := range runs {
			cancel()
		}
	}
}

// lineRedactor agrupa la salida en líneas completas y redacta credenciales (flags tipo --password=…
// y secretos con formato conocido) antes de emitirla; una credencial partida entre dos trozos no se
// reconocería. Una línea sin salto que supere maxRedactLine se emite tal cual redactada (acotado).
type lineRedactor struct {
	emit func([]byte)
	buf  []byte
}

const maxRedactLine = 8 * 1024

func (r *lineRedactor) write(p []byte) {
	r.buf = append(r.buf, p...)
	for {
		i := bytes.IndexByte(r.buf, '\n')
		if i < 0 {
			break
		}
		r.emitRedacted(r.buf[:i+1])
		r.buf = r.buf[i+1:]
	}
	if len(r.buf) >= maxRedactLine {
		r.emitRedacted(r.buf)
		r.buf = nil
	}
}

func (r *lineRedactor) flush() {
	if len(r.buf) > 0 {
		r.emitRedacted(r.buf)
		r.buf = nil
	}
}

func (r *lineRedactor) emitRedacted(line []byte) {
	text := secretFlagPattern.ReplaceAllString(string(line), "${1}"+redactedMark)
	r.emit([]byte(redactSecrets(text)))
}
