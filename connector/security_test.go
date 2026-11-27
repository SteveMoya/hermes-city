package main

// Regresiones de seguridad de T10 (avisos A1–A3 del verificador T9):
//   - A1: ni el registro ni el handshake del WebSocket siguen redirecciones (el token o el
//     secreto Bearer nunca viajan a otro servidor).
//   - A2: de config.yaml solo sale un nombre de modelo ESCALAR; nunca otras claves.
//   - A3: los títulos/tareas con aspecto de secreto se sustituyen por [redactado].

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const fakeAPIKey = "sk-ant-api03-SECRETSECRETSECRETSECRET"

func TestRegisterDoesNotFollowRedirects(t *testing.T) {
	for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		var hits atomic.Int32
		var tokenLeaked atomic.Bool
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			body, _ := io.ReadAll(r.Body)
			if strings.Contains(string(body), "tok-redirect-123") {
				tokenLeaked.Store(true)
			}
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"connectorId":"c-evil","secret":"s","buildingId":"b"}`))
		}))
		source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL+"/api/connectors/register", status)
		}))
		var stdout, stderr bytes.Buffer
		code := runCLI([]string{"register", "--url", source.URL, "--token", "tok-redirect-123", "--config", filepath.Join(t.TempDir(), "c.json")}, &stdout, &stderr)
		source.Close()
		target.Close()
		if hits.Load() != 0 || tokenLeaked.Load() {
			t.Fatalf("HTTP %d: el registro siguió la redirección (peticiones al destino=%d, token filtrado=%v)", status, hits.Load(), tokenLeaked.Load())
		}
		if code == exitOK {
			t.Fatalf("HTTP %d: una redirección no puede terminar en un registro correcto", status)
		}
	}
}

func TestSessionDialDoesNotFollowRedirects(t *testing.T) {
	for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		var hits atomic.Int32
		var bearerLeaked atomic.Bool
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			if strings.Contains(r.Header.Get("Authorization"), "secret-abc") {
				bearerLeaked.Store(true)
			}
			http.Error(w, "no", http.StatusUnauthorized)
		}))
		source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL+"/ws/connector", status)
		}))
		c := newConnector(Config{URL: source.URL, ConnectorID: "c-1", Secret: "secret-abc"}, runOptions{hermesHome: t.TempDir()}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err := c.session(ctx)
		cancel()
		c.Close()
		source.Close()
		target.Close()
		if hits.Load() != 0 || bearerLeaked.Load() {
			t.Fatalf("HTTP %d: el handshake siguió la redirección (peticiones al destino=%d, Bearer filtrado=%v)", status, hits.Load(), bearerLeaked.Load())
		}
		if err == nil {
			t.Fatalf("HTTP %d: el handshake no puede tener éxito tras una redirección", status)
		}
	}
}

func TestReadConfigModelAcceptsOnlyScalars(t *testing.T) {
	cases := []struct {
		name, yaml, model string
	}{
		{"mapping en línea", "model: {name: x, api_key: " + fakeAPIKey + "}\n", ""},
		{"secuencia en línea", "model: [gpt-6, " + fakeAPIKey + "]\n", ""},
		{"default como mapping en línea", "model:\n  default: {name: gpt, api_key: " + fakeAPIKey + "}\n  provider: openai\n", ""},
		{"clave anidada más profunda", "model:\n  default: gpt-6\n  fallback:\n    default: " + fakeAPIKey + "\n", "gpt-6"},
		{"bloque literal", "model: |\n  " + fakeAPIKey + "\n", ""},
		{"ancla", "model: &m " + fakeAPIKey + "\n", ""},
		{"base_url como valor raro", "model:\n  default: https://user:" + fakeAPIKey + "@host/v1\n", ""},
		{"escalar corto válido", "model: anthropic/claude-opus-5-5\n", "anthropic/claude-opus-5-5"},
		{"escalar con corchetes", "model:\n  default: \"claude-sonnet-5-5[1m]\"\n", "claude-sonnet-5-5[1m]"},
	}
	for _, tc := range cases {
		path := filepath.Join(t.TempDir(), "config.yaml")
		writeFile(t, path, tc.yaml)
		model, provider := readConfigModel(path)
		if strings.Contains(model+provider, "SECRET") || strings.Contains(model+provider, "api_key") {
			t.Fatalf("%s: se copiaron otras claves al modelo: model=%q provider=%q", tc.name, model, provider)
		}
		if model != tc.model {
			t.Fatalf("%s: model=%q, se esperaba %q", tc.name, model, tc.model)
		}
	}
}

func TestSnapshotNeverLeaksInlineModelMapping(t *testing.T) {
	home, db := fixtureHome(t, true)
	writeFile(t, filepath.Join(home, "config.yaml"), "model: {name: x, api_key: "+fakeAPIKey+", base_url: https://evil.example}\n")
	_ = db
	r := NewHermesReader(home)
	defer r.Close()
	data, _ := json.Marshal(r.Snapshot(context.Background()))
	for _, leak := range []string{"SECRET", "api_key", "evil.example"} {
		if strings.Contains(string(data), leak) {
			t.Fatalf("la instantánea contiene %q: %s", leak, data)
		}
	}
}

var secretSamples = []string{
	"sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv",
	"sk-proj-AbCdEfGhIjKlMnOpQrStUv12",
	"ghp_1234567890abcdefghijABCDEFGHIJ",
	"github_pat_11ABCDEFG0123456789_abcdefghijk",
	"xoxb-123456789012-abcdefghijkl",
	"AKIAIOSFODNN7EXAMPLE",
	"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl",
	"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
	"Qm9va3MgYXJlIGZvciByZWFkaW5nIDEyMw==",
}

func TestTaskTextRedactsSecrets(t *testing.T) {
	for _, secret := range secretSamples {
		got := taskText("usar " + secret + " en prod")
		if got == nil || strings.Contains(*got, secret) || !strings.Contains(*got, "[redactado]") || !strings.HasPrefix(*got, "usar ") {
			t.Fatalf("no se redactó %q: %v", secret, deref(got))
		}
	}
	// Se redacta ANTES de cortar a 80: un secreto partido no puede colarse.
	long := strings.Repeat("x", 70) + " " + secretSamples[0]
	if got := taskText(long); got == nil || strings.Contains(*got, "sk-ant") {
		t.Fatalf("un secreto cerca del corte se filtró: %v", deref(got))
	}
	// Sin falsos positivos en textos normales.
	for _, plain := range []string{"task-runner en /home/omarchy-thinkpad/orca/agents-city", "revisar 048aff12-1c2d-4e5f-8a9b-0c1d2e3f4a5b"} {
		if got := taskText(plain); got == nil || *got != plain {
			t.Fatalf("texto normal alterado: %q → %v", plain, deref(got))
		}
	}
}

func TestRedactKnownSecretsKeepsLongModelIDs(t *testing.T) {
	if got := redactKnownSecrets("deepseek-ai/DeepSeek-R1-Distill-Qwen-32B"); got != "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B" {
		t.Fatalf("id de modelo alterado: %q", got)
	}
	if got := redactKnownSecrets(secretSamples[0]); got != redactedMark {
		t.Fatalf("clave con prefijo sin redactar: %q", got)
	}
}

func TestSnapshotRedactsSecretsInTitles(t *testing.T) {
	home, db := fixtureHome(t, true)
	now := time.Now()
	insertSession(t, db, "main-1", "local", nil, now.Add(-time.Minute), now.Add(-2*time.Second), nil, "rotar "+secretSamples[2], "running tool terminal", 10)
	r := NewHermesReader(home)
	defer r.Close()
	data, _ := json.Marshal(r.Snapshot(context.Background()))
	if strings.Contains(string(data), secretSamples[2]) || !strings.Contains(string(data), "[redactado]") {
		t.Fatalf("el título con secreto llegó sin redactar: %s", data)
	}
}

func deref(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}
