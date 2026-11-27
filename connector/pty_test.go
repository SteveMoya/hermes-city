package main

import (
	"encoding/base64"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

// recorder guarda los mensajes que el PTYManager enviaría al Worker.
type recorder struct {
	mu     sync.Mutex
	output strings.Builder
	exits  []exitMessage
}

func (r *recorder) send(v any) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	switch m := v.(type) {
	case dataMessage:
		data, _ := base64.StdEncoding.DecodeString(m.B64)
		r.output.Write(data)
	case exitMessage:
		r.exits = append(r.exits, m)
	}
	return nil
}

func (r *recorder) waitFor(t *testing.T, cond func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		ok := cond()
		r.mu.Unlock()
		if ok {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	t.Fatalf("timeout esperando %s; salida=%q exits=%+v", what, r.output.String(), r.exits)
}

func TestPTYDisabledByDefault(t *testing.T) {
	m := NewPTYManager(false, (&recorder{}).send)
	if err := m.Open("s1", 80, 24); !errors.Is(err, errPTYDisabled) {
		t.Fatalf("sin --allow-pty la PTY debe rechazarse: %v", err)
	}
}

func TestPTYRunsShellAndCloses(t *testing.T) {
	rec := &recorder{}
	m := NewPTYManager(true, rec.send)
	m.shell = "/bin/sh"
	if err := m.Open("s1", 100, 30); err != nil {
		t.Fatal(err)
	}
	// El resultado (42) solo existe si el shell lo calculó: no es el eco de lo tecleado.
	if err := m.Write("s1", []byte("echo agents-city-$((40+2))\r")); err != nil {
		t.Fatal(err)
	}
	rec.waitFor(t, func() bool { return strings.Contains(rec.output.String(), "agents-city-42") }, "salida del shell")
	if err := m.Resize("s1", 120, 40); err != nil {
		t.Fatal(err)
	}
	m.Close("s1", "sesión cerrada")
	rec.waitFor(t, func() bool { return len(rec.exits) == 1 }, "pty.exit")
	if rec.exits[0].Reason != "sesión cerrada" || rec.exits[0].SessionID != "s1" {
		t.Fatalf("pty.exit inesperado: %+v", rec.exits[0])
	}
	if err := m.Write("s1", []byte("x")); err == nil {
		t.Fatal("escribir en una sesión cerrada debe fallar")
	}
}

func TestPTYIdleTimeoutKillsSession(t *testing.T) {
	rec := &recorder{}
	m := NewPTYManager(true, rec.send)
	m.shell, m.idle, m.tick = "/bin/sh", 200*time.Millisecond, 50*time.Millisecond
	if err := m.Open("idle", 80, 24); err != nil {
		t.Fatal(err)
	}
	rec.waitFor(t, func() bool { return len(rec.exits) == 1 }, "cierre por inactividad")
	if !strings.Contains(rec.exits[0].Reason, "inactividad") {
		t.Fatalf("motivo: %q", rec.exits[0].Reason)
	}
}

func TestPTYShellExitReportsCode(t *testing.T) {
	rec := &recorder{}
	m := NewPTYManager(true, rec.send)
	m.shell = "/bin/sh"
	if err := m.Open("exit", 80, 24); err != nil {
		t.Fatal(err)
	}
	_ = m.Write("exit", []byte("exit 7\r"))
	rec.waitFor(t, func() bool { return len(rec.exits) == 1 }, "salida del shell")
	if rec.exits[0].Code == nil || *rec.exits[0].Code != 7 {
		t.Fatalf("código: %+v", rec.exits[0])
	}
}
