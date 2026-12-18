package main

// Configuración local del connector: URL del Worker, id y secreto del connector.
// Se guarda con permisos 0600 (directorio 0700) y se niega a leerla si otros usuarios pueden.

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// Config se persiste como JSON. El secreto nunca se imprime ni se registra en logs.
type Config struct {
	URL         string `json:"url"`
	ConnectorID string `json:"connectorId"`
	Secret      string `json:"secret"`
	BuildingID  string `json:"buildingId,omitempty"`
	// AllowActions se fija con `register --allow-actions`; `run --allow-actions` también lo activa.
	AllowActions bool `json:"allowActions,omitempty"`
	// AllowFiles son los directorios absolutos del almacenamiento (`register --allow-files=<dirs>`);
	// escribir dentro de ellos exige además AllowFilesWrite (`--allow-files-write`).
	AllowFiles      []string `json:"allowFiles,omitempty"`
	AllowFilesWrite bool     `json:"allowFilesWrite,omitempty"`
	// AllowFilesAll abre el sistema de ficheros completo (`--allow-files-all`). Es un flag aparte a
	// propósito: un `--allow-files=/` pegado por descuido no debe abrir el servidor entero, y así el
	// comando dice lo que hace al leerlo.
	AllowFilesAll bool `json:"allowFilesAll,omitempty"`
	// AllowPty solo se lee y se escribe en modo gestionado: con --locked manda el flag de la unidad.
	AllowPty bool `json:"allowPty,omitempty"`
	// Managed recuerda que estos permisos los fijó el modo gestionado. NO concede nada: quien decide el
	// modo es el flag --managed de la unidad de systemd, que es de root.
	Managed bool `json:"managed,omitempty"`
	// AllowTasks (permiso «Tareas») solo existe en modo gestionado: lo activa el panel, nunca un flag.
	AllowTasks bool `json:"allowTasks,omitempty"`
}

// parseAllowFiles valida la lista de --allow-files (rutas absolutas separadas por comas): nada de
// relativas, «..» ni «/». Devuelve la lista limpia y sin duplicados.
func parseAllowFiles(raw string) ([]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	seen := map[string]bool{}
	var out []string
	for _, item := range strings.Split(raw, ",") {
		dir := strings.TrimSpace(item)
		if dir == "" {
			return nil, errors.New("--allow-files tiene un directorio vacío: separa las rutas con comas, sin huecos")
		}
		if len(dir) > 4096 || strings.ContainsRune(dir, 0) || !filepath.IsAbs(dir) {
			return nil, fmt.Errorf("--allow-files exige rutas absolutas: %q", dir)
		}
		for _, el := range strings.Split(dir, "/") {
			if el == ".." {
				return nil, fmt.Errorf("--allow-files no admite «..»: %q", dir)
			}
		}
		clean := filepath.Clean(dir)
		if clean == "/" {
			return nil, errors.New("--allow-files no acepta «/»: declara los directorios concretos")
		}
		if !seen[clean] {
			seen[clean] = true
			out = append(out, clean)
		}
	}
	return out, nil
}

// defaultConfigPath → ~/.config/agents-city/connector.json (o $XDG_CONFIG_HOME).
func defaultConfigPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("no se encontró el directorio de configuración: %w", err)
	}
	return filepath.Join(dir, "agents-city", "connector.json"), nil
}

func resolveConfigPath(flagValue string) (string, error) {
	if strings.TrimSpace(flagValue) != "" {
		return flagValue, nil
	}
	return defaultConfigPath()
}

// saveConfig escribe de forma atómica (temporal + rename) con permisos 0600.
func saveConfig(path string, cfg Config) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("no se pudo crear %s: %w", dir, err)
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".connector-*.json")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op tras el rename
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}

// loadConfig lee y valida la configuración; rechaza archivos legibles por otros usuarios.
func loadConfig(path string) (Config, error) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Config{}, fmt.Errorf("no hay configuración en %s: registra el connector primero (agents-city-connector register --url … --token …)", path)
		}
		return Config{}, err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return Config{}, fmt.Errorf("permisos demasiado abiertos en %s (%o): ejecuta chmod 600", path, info.Mode().Perm())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var cfg Config
	if err := json.Unmarshal(data, &cfg); err != nil {
		return Config{}, fmt.Errorf("configuración ilegible en %s: %w", path, err)
	}
	if cfg.URL == "" || cfg.ConnectorID == "" || cfg.Secret == "" {
		return Config{}, fmt.Errorf("configuración incompleta en %s: vuelve a registrar el connector", path)
	}
	if _, err := normalizeBaseURL(cfg.URL); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// normalizeBaseURL exige https (http solo para localhost en desarrollo), sin credenciales,
// query ni fragmento; quita la barra final.
func normalizeBaseURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("falta --url (p. ej. https://agents.example.com)")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("URL no válida: %w", err)
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Host == "" {
		return "", errors.New("la URL debe ser solo esquema://host[:puerto][/ruta]")
	}
	switch u.Scheme {
	case "https":
	case "http":
		host := u.Hostname()
		if host != "localhost" && host != "127.0.0.1" && host != "::1" {
			return "", errors.New("http solo se permite contra localhost; usa https")
		}
	default:
		return "", errors.New("la URL debe empezar por https://")
	}
	return strings.TrimRight(u.Scheme+"://"+u.Host+u.EscapedPath(), "/"), nil
}

// websocketURL convierte la URL base en la del socket del connector.
func websocketURL(base string) string {
	switch {
	case strings.HasPrefix(base, "https://"):
		return "wss://" + strings.TrimPrefix(base, "https://") + "/ws/connector"
	case strings.HasPrefix(base, "http://"):
		return "ws://" + strings.TrimPrefix(base, "http://") + "/ws/connector"
	default:
		return base + "/ws/connector"
	}
}
