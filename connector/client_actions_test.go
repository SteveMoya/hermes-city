package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// runSession arranca una sesión real del connector contra un Worker falso. `script` recibe cada
// mensaje del connector por `in` y puede escribir por `out`.
func runSession(t *testing.T, opts runOptions, setup func(*connector), script func(t *testing.T, in <-chan map[string]any, out func(any))) {
	t.Helper()
	home, _ := fixtureHome(t, true)
	opts.hermesHome = home
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		defer close(done)
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		in := make(chan map[string]any, 256)
		go func() {
			for {
				_, data, err := conn.Read(ctx)
				if err != nil {
					close(in)
					return
				}
				var m map[string]any
				if json.Unmarshal(data, &m) == nil {
					in <- m
				}
			}
		}()
		out := func(v any) {
			data, _ := json.Marshal(v)
			_ = conn.Write(ctx, websocket.MessageText, data)
		}
		script(t, in, out)
		_ = conn.Close(websocket.StatusNormalClosure, "fin")
	}))
	defer srv.Close()
	c := newConnector(Config{URL: srv.URL, ConnectorID: "c-1", Secret: "secret-abc"}, opts, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer c.Close()
	if setup != nil {
		setup(c)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	_ = c.session(ctx)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("el Worker falso no terminó")
	}
}

func nextMatching(t *testing.T, in <-chan map[string]any, match func(map[string]any) bool) map[string]any {
	t.Helper()
	deadline := time.After(15 * time.Second)
	for {
		select {
		case m, ok := <-in:
			if !ok {
				t.Fatal("el connector cerró la conexión antes de tiempo")
			}
			if match(m) {
				return m
			}
		case <-deadline:
			t.Fatal("no llegó el mensaje esperado")
		}
	}
}

func TestHelloReportsActionCapabilities(t *testing.T) {
	for _, allow := range []bool{false, true} {
		runSession(t, runOptions{allowActions: allow}, func(c *connector) {
			withBinaries(c.actions, "pacman", "clamscan")
		}, func(t *testing.T, in <-chan map[string]any, _ func(any)) {
			hello := nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "hello" })
			if hello["allowActions"] != allow || hello["packageManager"] != "pacman" || hello["clamav"] != true {
				t.Fatalf("hello: %+v", hello)
			}
		})
	}
	runSession(t, runOptions{}, func(c *connector) { withBinaries(c.actions) }, func(t *testing.T, in <-chan map[string]any, _ func(any)) {
		hello := nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "hello" })
		pm, present := hello["packageManager"]
		if !present || pm != nil || hello["clamav"] != false || hello["allowActions"] != false {
			t.Fatalf("sin gestor ni ClamAV el hello lo dice (packageManager null): %+v", hello)
		}
	})
}

func TestActionOverWebSocketRejectedWithoutAllowActions(t *testing.T) {
	runSession(t, runOptions{allowActions: false}, nil, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		out(map[string]any{"type": "action", "actionId": "a-1", "action": "proc.list", "args": nil})
		res := nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "action.result" })
		if res["actionId"] != "a-1" || res["status"] != "rejected" || res["summary"] != "Acciones deshabilitadas en este servidor" {
			t.Fatalf("%+v", res)
		}
	})
}

func TestProcListOverWebSocket(t *testing.T) {
	runSession(t, runOptions{allowActions: true}, nil, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		out(map[string]any{"type": "action", "actionId": "a-2", "action": "proc.list", "args": nil})
		state := nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "state" && m["kind"] == "processes" })
		data := state["data"].(map[string]any)
		if procs, _ := data["processes"].([]any); len(procs) == 0 {
			t.Fatalf("sin procesos reales: %+v", data)
		}
		res := nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "action.result" })
		if res["actionId"] != "a-2" || res["status"] != "ok" {
			t.Fatalf("%+v", res)
		}
	})
}

func TestHostileActionOverWebSocketKeepsSessionAlive(t *testing.T) {
	runSession(t, runOptions{allowActions: true}, func(c *connector) {
		runner := &fakeRunner{}
		c.actions.run = runner.run
	}, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		out(map[string]any{"type": "action", "actionId": "h-1", "action": "proc.signal", "args": map[string]any{"pid": "1; reboot", "signal": "KILL"}})
		out(map[string]any{"type": "action", "actionId": "h-2", "action": "$(reboot)", "args": nil})
		out(map[string]any{"type": "action", "actionId": "bad id!", "action": "proc.list"})
		out(map[string]any{"type": "action", "action": "proc.list"})
		for _, id := range []string{"h-1", "h-2"} {
			res := nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "action.result" && m["actionId"] == id })
			if res["status"] != "rejected" {
				t.Fatalf("%s: %+v", id, res)
			}
		}
		// Un exec sigue funcionando después de los rechazos.
		out(map[string]any{"type": "exec", "sessionId": "s-1", "command": "uptime"})
		nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "exec.exit" && m["sessionId"] == "s-1" })
	})
}

func TestSettingsMessageStartsSchedulerState(t *testing.T) {
	var captured *connector
	runSession(t, runOptions{allowActions: true}, func(c *connector) { captured = c }, func(t *testing.T, in <-chan map[string]any, out func(any)) {
		out(map[string]any{"type": "settings", "autoUpdate": true, "autoUpdateHour": 3})
		out(map[string]any{"type": "settings", "autoUpdate": true, "autoUpdateHour": 99}) // inválida: se ignora
		out(map[string]any{"type": "exec", "sessionId": "s-9", "command": "uptime"})
		nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "exec.exit" && m["sessionId"] == "s-9" })
	})
	if s := captured.actions.settingsSnapshot(); !s.AutoUpdate || s.Hour != 3 {
		t.Fatalf("%+v", s)
	}
}

func TestVersionAndHelpMentionActions(t *testing.T) {
	if version != "0.4.1" {
		t.Fatalf("version = %s", version)
	}
	var b strings.Builder
	usage(&b)
	if !strings.Contains(b.String(), "--allow-actions") {
		t.Fatal("la ayuda debe documentar --allow-actions")
	}
}

func TestHelloReportsCrowdSecCapability(t *testing.T) {
	for _, present := range []bool{false, true} {
		runSession(t, runOptions{allowActions: true}, func(c *connector) {
			c.actions.crowdsecDir = "" // hermético: no depende del /etc/crowdsec de quien prueba
			if present {
				withBinaries(c.actions, "apt-get", "cscli")
			} else {
				withBinaries(c.actions, "apt-get")
			}
		}, func(t *testing.T, in <-chan map[string]any, _ func(any)) {
			hello := nextMatching(t, in, func(m map[string]any) bool { return m["type"] == "hello" })
			if hello["crowdsec"] != present {
				t.Fatalf("crowdsec=%v: %+v", present, hello)
			}
		})
	}
}
