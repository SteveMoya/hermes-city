package main

import (
	"bytes"
	"context"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// La allowlist de Go debe ser idéntica (mismo orden) a READONLY_COMMANDS de src/lib/protocol.ts.
func TestReadonlyCommandsMatchProtocolTS(t *testing.T) {
	data, err := os.ReadFile("../src/lib/protocol.ts")
	if err != nil {
		t.Fatalf("no se pudo leer src/lib/protocol.ts: %v", err)
	}
	block := regexp.MustCompile(`(?s)export const READONLY_COMMANDS = \[(.*?)\] as const;`).FindSubmatch(data)
	if block == nil {
		t.Fatal("READONLY_COMMANDS no encontrado en protocol.ts")
	}
	var fromTS []string
	for _, m := range regexp.MustCompile(`"((?:[^"\\]|\\.)*)"`).FindAllSubmatch(block[1], -1) {
		value, err := strconv.Unquote(`"` + string(m[1]) + `"`)
		if err != nil {
			t.Fatal(err)
		}
		fromTS = append(fromTS, value)
	}
	if !slices.Equal(fromTS, ReadonlyCommands) {
		t.Fatalf("allowlist desincronizada:\n protocol.ts: %q\n exec.go:     %q", fromTS, ReadonlyCommands)
	}
}

func TestIsAllowedCommandIsExact(t *testing.T) {
	for _, ok := range ReadonlyCommands {
		if !IsAllowedCommand(ok) {
			t.Errorf("%q debería estar permitido", ok)
		}
	}
	for _, bad := range []string{"uptime ", " uptime", "UPTIME", "uptime; id", "uptime && rm -rf ~", "df -h | sh", "df  -h", "", "id", "uptime\n"} {
		if IsAllowedCommand(bad) {
			t.Errorf("%q NO debería estar permitido", bad)
		}
	}
}

type collector struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (c *collector) emit(b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.buf.Write(b)
}

func (c *collector) String() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buf.String()
}

func TestRunReadonlyUptime(t *testing.T) {
	var out collector
	res := runReadonly(context.Background(), "uptime", out.emit)
	if res.Code == nil || *res.Code != 0 || !strings.Contains(out.String(), "load average") {
		t.Fatalf("uptime: code=%v reason=%q out=%q", res.Code, res.Reason, out.String())
	}
}

func TestRunReadonlyRejectsOtherCommands(t *testing.T) {
	var out collector
	res := runReadonly(context.Background(), "id", out.emit)
	if res.Code != nil || !strings.Contains(res.Reason, "no permitido") || out.String() != "" {
		t.Fatalf("un comando fuera de la allowlist se ejecutó: %+v %q", res, out.String())
	}
}

func TestRunCommandTimeoutKillsPipeline(t *testing.T) {
	var out collector
	started := time.Now()
	res := runCommand(context.Background(), "sleep 30 | cat", 300*time.Millisecond, out.emit)
	if res.Code != nil || !strings.HasPrefix(res.Reason, "tiempo agotado") {
		t.Fatalf("timeout: %+v", res)
	}
	if time.Since(started) > 5*time.Second {
		t.Fatalf("el grupo de procesos no murió a tiempo (%s)", time.Since(started))
	}
}

func TestRunCommandCapsOutput(t *testing.T) {
	var out collector
	res := runCommand(context.Background(), "yes agents-city", 5*time.Second, out.emit)
	if res.Code != nil || !strings.HasPrefix(res.Reason, "salida truncada") || len(out.String()) != execMaxOutput {
		t.Fatalf("salida no acotada: reason=%q len=%d", res.Reason, len(out.String()))
	}
}

// El servicio no es una sesión de login: lo que no esté en su entorno no existe para los comandos que
// lanza. `SHELL` y los `XDG_*` son los que hacen que `hermes` encuentre la configuración del usuario en
// vez de arrancar con otra vacía.
func TestExecEnvForwardsUserConfig(t *testing.T) {
	t.Setenv("SHELL", "/usr/bin/zsh")
	t.Setenv("XDG_CONFIG_HOME", "/home/usuario/.config")
	t.Setenv("XDG_STATE_HOME", "/home/usuario/.local/state")
	// Un XDG vacío significa «no definido»: no se exporta como cadena vacía.
	t.Setenv("XDG_DATA_HOME", "")
	t.Setenv("XDG_CACHE_HOME", "")

	joined := "\n" + strings.Join(execEnv(), "\n") + "\n"
	for _, want := range []string{"\nSHELL=/usr/bin/zsh\n", "\nXDG_CONFIG_HOME=/home/usuario/.config\n", "\nXDG_STATE_HOME=/home/usuario/.local/state\n"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("execEnv no reenvía %q:\n%s", strings.TrimSpace(want), joined)
		}
	}
	for _, absent := range []string{"\nXDG_DATA_HOME=\n", "\nXDG_CACHE_HOME=\n"} {
		if strings.Contains(joined, absent) {
			t.Fatalf("execEnv exporta %q vacío:\n%s", strings.TrimSpace(absent), joined)
		}
	}
}

func TestCappedWriterChunks(t *testing.T) {
	var chunks [][]byte
	limited := false
	w := &cappedWriter{limit: 20000, emit: func(b []byte) { chunks = append(chunks, b) }, onLimit: func() { limited = true }}
	n, err := w.Write(bytes.Repeat([]byte("x"), 25000))
	if err != nil || n != 25000 {
		t.Fatalf("Write debe aceptar todo: n=%d err=%v", n, err)
	}
	total := 0
	for _, c := range chunks {
		if len(c) > execChunkSize {
			t.Fatalf("trozo de %d bytes > %d", len(c), execChunkSize)
		}
		total += len(c)
	}
	if total != 20000 || !w.truncated || !limited {
		t.Fatalf("total=%d truncated=%v limited=%v", total, w.truncated, limited)
	}
}

// La salida de un comando sale de la máquina: las credenciales conocidas se redactan antes de enviarla.
func TestRunCommandRedactsSecrets(t *testing.T) {
	var out collector
	secret := "sk-abcdefghijklmnopqrstuvwxyz123456"
	cmd := "printf 'clave " + secret + " y --password=hunter2 fin\\nsin salto sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ654321'"
	res := runCommand(context.Background(), cmd, 5*time.Second, out.emit)
	got := out.String()
	if res.Code == nil || *res.Code != 0 {
		t.Fatalf("el comando debía terminar bien: %+v", res)
	}
	for _, leaked := range []string{secret, "hunter2", "ABCDEFGHIJKLMNOPQRSTUVWXYZ654321"} {
		if strings.Contains(got, leaked) {
			t.Fatalf("la salida filtra %q: %q", leaked, got)
		}
	}
	if !strings.Contains(got, "fin\n") || strings.Count(got, redactedMark) < 3 {
		t.Fatalf("salida inesperada: %q", got)
	}
}
