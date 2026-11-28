package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestRegisterSavesConfigWithoutPrintingSecret(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/connectors/register" || r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" {
			http.Error(w, "ruta", http.StatusNotFound)
			return
		}
		var body struct {
			Token       string      `json:"token"`
			Fingerprint fingerprint `json:"fingerprint"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.Token != "tok-123" || body.Fingerprint.Hostname == "" || body.Fingerprint.Arch == "" {
			http.Error(w, `{"error":"cuerpo"}`, http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"connectorId":"c-1","secret":"super-secret-value","buildingId":"hermes-local"}`))
	}))
	defer srv.Close()
	path := filepath.Join(t.TempDir(), "connector.json")
	var stdout, stderr bytes.Buffer
	code := runCLI([]string{"register", "--url", srv.URL, "--token", "tok-123", "--config", path}, &stdout, &stderr)
	if code != exitOK {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	if strings.Contains(stdout.String()+stderr.String(), "super-secret-value") {
		t.Fatal("el secreto no debe imprimirse")
	}
	cfg, err := loadConfig(path)
	if err != nil || cfg.Secret != "super-secret-value" || cfg.ConnectorID != "c-1" {
		t.Fatalf("config: %+v %v", cfg, err)
	}
}

func TestRegisterRejectedToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusGone)
		_, _ = w.Write([]byte(`{"error":"Token ya usado"}`))
	}))
	defer srv.Close()
	var stdout, stderr bytes.Buffer
	code := runCLI([]string{"register", "--url", srv.URL, "--token", "tok", "--config", filepath.Join(t.TempDir(), "c.json")}, &stdout, &stderr)
	if code != exitError || !strings.Contains(stderr.String(), "registro rechazado") || !strings.Contains(stderr.String(), "Token ya usado") {
		t.Fatalf("exit %d stderr=%q", code, stderr.String())
	}
}

func writeTestConfig(t *testing.T, url string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "connector.json")
	if err := saveConfig(path, Config{URL: url, ConnectorID: "c-1", Secret: "secret-abc", BuildingID: "b"}); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestRunExitsWithRevokedMessageOn401(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer secret-abc" {
			t.Errorf("Authorization inesperada")
		}
		http.Error(w, `{"error":"Connector revocado"}`, http.StatusUnauthorized)
	}))
	defer srv.Close()
	var stdout, stderr bytes.Buffer
	code := runCLI([]string{"run", "--config", writeTestConfig(t, srv.URL), "--hermes-home", t.TempDir()}, &stdout, &stderr)
	if code != exitRevoked || !strings.Contains(stderr.String(), "connector revocado") {
		t.Fatalf("exit %d stderr=%q", code, stderr.String())
	}
}

// Servidor WebSocket falso que hace de Worker: comprueba hello + heartbeat, pide comandos y
// al final cierra con 4001; la reconexión recibe 401 y Run devuelve errRevoked.
func TestSessionProtocolEndToEnd(t *testing.T) {
	home, db := fixtureHome(t, true)
	now := time.Now()
	insertSession(t, db, "main", "local", nil, now.Add(-time.Minute), now.Add(-2*time.Second), nil, "Probar el connector", "receiving stream response", 42)

	var revoked atomic.Bool
	results := make(chan error, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if revoked.Load() {
			http.Error(w, "revocado", http.StatusUnauthorized)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			results <- err
			return
		}
		defer conn.CloseNow()
		results <- fakeWorker(r.Context(), conn)
		revoked.Store(true)
		_ = conn.Close(closeRevoked, "revocado")
	}))
	defer srv.Close()

	cfg := Config{URL: srv.URL, ConnectorID: "c-1", Secret: "secret-abc"}
	c := newConnector(cfg, runOptions{hermesHome: home, allowPty: false}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	err := c.Run(ctx)
	if workerErr := <-results; workerErr != nil {
		t.Fatalf("worker falso: %v", workerErr)
	}
	if !errors.Is(err, errRevoked) {
		t.Fatalf("Run debe terminar con errRevoked tras el 401, devolvió %v", err)
	}
}

// Un socket "medio abierto" (el Worker dejó de contestar pero la conexión TCP sigue en pie) debe
// detectarse con ping/pong y provocar la reconexión; antes la sesión se quedaba colgada sin enviar
// nada útil (la ciudad mostraba el servidor offline aunque el connector creyese estar conectado).
func TestSessionDetectsDeadSocketWithPing(t *testing.T) {
	home, _ := fixtureHome(t, true)
	hold := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		// No se lee nada: la biblioteca solo contesta a los ping mientras se lee.
		select {
		case <-hold:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(hold)

	cfg := Config{URL: srv.URL, ConnectorID: "c-1", Secret: "secret-abc"}
	c := newConnector(cfg, runOptions{hermesHome: home, allowPty: false}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer c.Close()
	c.pingEvery = 100 * time.Millisecond
	c.pingTimeout = 200 * time.Millisecond

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	started := time.Now()
	err := c.session(ctx)
	if err == nil {
		t.Fatal("la sesión debe terminar con error al no contestar el ping")
	}
	if ctx.Err() != nil {
		t.Fatalf("la sesión se quedó colgada hasta agotar el contexto (%v): no detectó el socket muerto", time.Since(started))
	}
	if time.Since(started) > 3*time.Second {
		t.Fatalf("tardó demasiado en detectar el socket muerto: %v", time.Since(started))
	}
}

// Con un Worker sano el ping no corta la sesión.
func TestSessionKeepsAliveWithPing(t *testing.T) {
	home, _ := fixtureHome(t, true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		for {
			if _, _, err := conn.Read(r.Context()); err != nil {
				return
			}
		}
	}))
	defer srv.Close()

	cfg := Config{URL: srv.URL, ConnectorID: "c-1", Secret: "secret-abc"}
	c := newConnector(cfg, runOptions{hermesHome: home, allowPty: false}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer c.Close()
	c.pingEvery = 50 * time.Millisecond
	c.pingTimeout = 500 * time.Millisecond

	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if err := c.session(ctx); ctx.Err() == nil {
		t.Fatalf("la sesión no debía cortarse con un Worker que contesta (error: %v)", err)
	}
}

func fakeWorker(ctx context.Context, conn *websocket.Conn) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	read := func() (map[string]any, error) {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return nil, err
		}
		var m map[string]any
		return m, json.Unmarshal(data, &m)
	}
	write := func(v any) error {
		data, _ := json.Marshal(v)
		return conn.Write(ctx, websocket.MessageText, data)
	}
	hello, err := read()
	if err != nil || hello["type"] != "hello" || hello["allowPty"] != false {
		return errors.New("se esperaba hello con allowPty=false")
	}
	hb, err := read()
	if err != nil || hb["type"] != "heartbeat" {
		return errors.New("se esperaba heartbeat inmediato")
	}
	metrics, _ := hb["metrics"].(map[string]any)
	if metrics == nil || metrics["measuredAt"] == nil {
		return errors.New("heartbeat sin métricas con measuredAt")
	}
	hermes, _ := hb["hermes"].(map[string]any)
	agents, _ := hermes["agents"].([]any)
	if len(agents) != 1 || agents[0].(map[string]any)["state"] != "thinking" {
		return errors.New("heartbeat sin el agente de Hermes en thinking")
	}

	// Comando permitido: salida + código 0.
	if err := write(map[string]any{"type": "exec", "sessionId": "s-1", "command": "uptime"}); err != nil {
		return err
	}
	var output strings.Builder
	for {
		m, err := read()
		if err != nil {
			return err
		}
		if m["sessionId"] != "s-1" {
			continue // heartbeats o agents intercalados
		}
		if m["type"] == "exec.output" {
			data, _ := base64.StdEncoding.DecodeString(m["b64"].(string))
			output.Write(data)
			continue
		}
		if m["type"] == "exec.exit" {
			if code, _ := m["code"].(float64); code != 0 || !strings.Contains(output.String(), "load average") {
				return errors.New("uptime sin salida o con código ≠ 0")
			}
			break
		}
	}
	// Comando fuera de la allowlist: ni una línea de salida.
	if err := write(map[string]any{"type": "exec", "sessionId": "s-2", "command": "cat /etc/passwd"}); err != nil {
		return err
	}
	for {
		m, err := read()
		if err != nil {
			return err
		}
		if m["sessionId"] != "s-2" {
			continue
		}
		if m["type"] != "exec.exit" || m["code"] != nil || !strings.Contains(m["reason"].(string), "no permitido") {
			return errors.New("un comando no permitido produjo salida o código")
		}
		break
	}
	// PTY sin --allow-pty: error explícito.
	if err := write(map[string]any{"type": "pty.open", "sessionId": "s-3", "cols": 80, "rows": 24}); err != nil {
		return err
	}
	for {
		m, err := read()
		if err != nil {
			return err
		}
		if m["sessionId"] != "s-3" {
			continue
		}
		if m["type"] != "error" || !strings.Contains(m["message"].(string), "--allow-pty") {
			return errors.New("pty.open debía rechazarse sin --allow-pty")
		}
		return nil
	}
}

func TestMain(m *testing.M) {
	// Las pruebas no deben depender del HERMES_HOME del desarrollador.
	_ = os.Unsetenv("HERMES_HOME")
	os.Exit(m.Run())
}

// El token de registro puede leerse de stdin (--token-stdin) para que no aparezca en `ps`.
func TestRegisterTokenFromStdin(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Token string `json:"token"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.Token != "tok-stdin" {
			http.Error(w, `{"error":"token"}`, http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"connectorId":"c-1","secret":"s3cret","buildingId":"b"}`))
	}))
	defer srv.Close()
	path := filepath.Join(t.TempDir(), "connector.json")
	registerStdin = strings.NewReader("tok-stdin\n")
	defer func() { registerStdin = os.Stdin }()
	var stdout, stderr bytes.Buffer
	if code := runCLI([]string{"register", "--url", srv.URL, "--token-stdin", "--config", path}, &stdout, &stderr); code != exitOK {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	if cfg, err := loadConfig(path); err != nil || cfg.Secret != "s3cret" {
		t.Fatalf("config: %+v %v", cfg, err)
	}
}

func TestRegisterTokenStdinRejectsEmptyAndBothSources(t *testing.T) {
	for name, tc := range map[string]struct {
		in   string
		args []string
	}{
		"stdin vacío":   {"\n", []string{"register", "--url", "https://x.example", "--token-stdin"}},
		"token y stdin": {"tok\n", []string{"register", "--url", "https://x.example", "--token", "a", "--token-stdin"}},
	} {
		registerStdin = strings.NewReader(tc.in)
		var stdout, stderr bytes.Buffer
		if code := runCLI(tc.args, &stdout, &stderr); code != exitUsage {
			t.Fatalf("%s: se esperaba exitUsage, salió %d (%s)", name, code, stderr.String())
		}
	}
	registerStdin = os.Stdin
}

// Un latido normal no repite el snapshot de Hermes (ya viaja en `agents` al cambiar): solo el primero
// de la sesión y un resync cada heartbeatHermesResync latidos.
func TestHeartbeatCarriesHermesOnlyOnResync(t *testing.T) {
	s := &wsSession{hermesLast: HermesSnapshot{Available: true}}
	for i := 0; i < 2*heartbeatHermesResync+1; i++ {
		got := s.heartbeatSnapshot()
		want := i%heartbeatHermesResync == 0
		if (got != nil) != want {
			t.Fatalf("latido %d: snapshot presente=%v, esperado %v", i, got != nil, want)
		}
	}
}
