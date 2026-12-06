package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestSaveAndLoadConfigWith0600(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "connector.json")
	cfg := Config{URL: "https://agents.example.com", ConnectorID: "c1", Secret: "s3cr3t-value", BuildingID: "hermes-local"}
	if err := saveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("permisos %o, esperado 600", info.Mode().Perm())
	}
	if dirInfo, _ := os.Stat(filepath.Dir(path)); dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("permisos del directorio %o, esperado 700", dirInfo.Mode().Perm())
	}
	got, err := loadConfig(path)
	// DeepEqual: Config ya no es comparable con != (lleva la lista AllowFiles).
	if err != nil || !reflect.DeepEqual(got, cfg) {
		t.Fatalf("roundtrip: %+v %v", got, err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadConfig(path); err == nil || !strings.Contains(err.Error(), "permisos") {
		t.Fatalf("debe rechazar un archivo legible por otros: %v", err)
	}
}

func TestNormalizeBaseURL(t *testing.T) {
	good := map[string]string{
		"https://agents.example.com/": "https://agents.example.com",
		"https://x.workers.dev":       "https://x.workers.dev",
		"http://localhost:8787":       "http://localhost:8787",
		"http://127.0.0.1:8787/":      "http://127.0.0.1:8787",
		"https://example.com/agents/": "https://example.com/agents",
	}
	for in, want := range good {
		if got, err := normalizeBaseURL(in); err != nil || got != want {
			t.Errorf("%q → %q %v, esperado %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "ftp://x", "http://evil.example.com", "https://user:pw@example.com", "https://x.com/?a=1", "agents.example.com"} {
		if _, err := normalizeBaseURL(bad); err == nil {
			t.Errorf("%q debería rechazarse", bad)
		}
	}
	if websocketURL("https://x.com") != "wss://x.com/ws/connector" || websocketURL("http://localhost:8787") != "ws://localhost:8787/ws/connector" {
		t.Fatal("websocketURL")
	}
}

func TestRegisterAllowActionsIsPersistedAndRunReadsIt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "connector.json")
	cfg := Config{URL: "https://agents.example.com", ConnectorID: "c1", Secret: "s3cr3t-value", AllowActions: true}
	if err := saveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	got, err := loadConfig(path)
	if err != nil || !got.AllowActions {
		t.Fatalf("allowActions debe persistir: %+v %v", got, err)
	}
	data, _ := os.ReadFile(path)
	if strings.Contains(string(data), "allowActions") != true {
		t.Fatal("el JSON debe llevar allowActions")
	}
	// Sin la opción no se escribe nada extra (configuraciones antiguas siguen igual).
	cfg.AllowActions = false
	if err := saveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	data, _ = os.ReadFile(path)
	if strings.Contains(string(data), "allowActions") {
		t.Fatal("sin --allow-actions no se guarda el campo")
	}
}
