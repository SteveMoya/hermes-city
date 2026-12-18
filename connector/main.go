package main

// CLI del connector:
//
//	agents-city-connector register --url https://… --token <un solo uso> [--config ruta]
//	agents-city-connector run [--config ruta] [--hermes-home ruta] [--allow-pty] [--allow-actions]   (por defecto)
//	agents-city-connector run --managed [--config ruta]      los permisos los fija el panel
//	agents-city-connector permissions (--managed | --locked) [--allow-…]   estado inicial (instalador)
//	agents-city-connector version
//
// Nunca corre como root salvo --allow-root (mínimo privilegio, IMPLEMENTATION §7).
// --allow-pty es FALSE por defecto: aunque el Worker habilite la terminal completa, este
// servidor la rechaza si no se arrancó con la bandera (defensa en profundidad).
// --allow-actions (Fase 5) sigue el mismo patrón: sin él, toda acción de administración
// (actualizar, reiniciar, escanear, señalar procesos) se rechaza con action.result «rejected».
// El permiso «Tareas» (task.create) no tiene flag: solo lo activa el panel con run --managed.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// version se puede fijar al compilar: -ldflags "-X main.version=…".
var version = "0.4.1"

const (
	exitOK      = 0
	exitError   = 1
	exitUsage   = 2
	exitRevoked = 3
)

// revokedMessage es el texto que ve el operador cuando el Worker rechaza las credenciales.
const revokedMessage = "connector revocado: el Worker rechazó las credenciales (HTTP 401). Genera un token nuevo en agents.city y vuelve a registrarlo."

var errTokenRejected = errors.New("token rechazado")

func main() {
	os.Exit(runCLI(os.Args[1:], os.Stdout, os.Stderr))
}

func runCLI(args []string, stdout, stderr io.Writer) int {
	command := "run"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		command, args = args[0], args[1:]
	}
	switch command {
	case "register":
		return cmdRegister(args, stdout, stderr)
	case "run":
		return cmdRun(args, stderr)
	case "permissions":
		return cmdPermissions(args, stdout, stderr)
	case "version":
		fmt.Fprintln(stdout, version)
		return exitOK
	case "help":
		usage(stdout)
		return exitOK
	default:
		fmt.Fprintf(stderr, "comando desconocido: %s\n", command)
		usage(stderr)
		return exitUsage
	}
}

func usage(w io.Writer) {
	fmt.Fprint(w, `agents-city-connector — conecta este servidor con agents.city

  register --url https://… (--token <token> | --token-stdin) [--config ruta] [--allow-actions]
           [--allow-files=<dir1,dir2> | --allow-files-all] [--allow-files-write]
                                                             registra con un token de un solo uso
  run [--config ruta] [--hermes-home ruta] [--allow-pty] [--allow-actions]
      [--allow-files=<dir1,dir2> | --allow-files-all] [--allow-files-write]
                                                             conecta y envía métricas y agentes
  run --managed [--config ruta] [--hermes-home ruta]         igual, con los permisos que fije el panel
  permissions (--managed | --locked) [--config ruta] [--allow-actions] [--allow-pty]
      [--allow-files=<dir1,dir2> | --allow-files-all] [--allow-files-write] [--keep]
                                                             fija los permisos guardados (instalador);
                                                             --keep conserva las carpetas ya guardadas
  version                                                    muestra la versión

Opciones comunes: --allow-root (desaconsejado). La terminal completa exige --allow-pty.
--allow-actions habilita las acciones de administración que pida el Worker (procesos, actualizaciones,
escaneo ClamAV e instalarlo, reinicio). Lo que exige root pasa por el helper agents-city-helper (sudo -n).
--allow-files=<dir1,dir2> abre el almacenamiento SOLO en esos directorios absolutos (exige
--allow-actions) y --allow-files-write permite escribir dentro de ellos.
--allow-files-all abre el sistema de ficheros COMPLETO. Es un flag aparte para que se lea en el
comando: leer todo funciona, escribir sigue limitado por el usuario del connector (sin root no se
escribe en /etc ni en /usr, y el panel lo dice con el error real del sistema).
--managed deja esos permisos en manos del panel de administración: todo empieza apagado, se activa
desde agents.city y no se combina con los --allow-* de run. Sin --managed mandan los flags.
El permiso «Tareas» (enviar tareas a los perfiles de Hermes) no tiene flag: solo se activa desde el
panel en modo gestionado; con --locked está siempre apagado. permissions --keep lo conserva.
`)
}

// refuseRoot devuelve true (y explica) si corre como root sin --allow-root.
func refuseRoot(allowRoot bool, stderr io.Writer) bool {
	if os.Geteuid() == 0 && !allowRoot {
		fmt.Fprintln(stderr, "el connector no debe ejecutarse como root: usa un usuario sin privilegios (o --allow-root bajo tu responsabilidad)")
		return true
	}
	return false
}

// --- register ---

type fingerprint struct {
	Hostname string `json:"hostname"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	Version  string `json:"version"`
}

type registerResponse struct {
	ConnectorID string `json:"connectorId"`
	Secret      string `json:"secret"`
	BuildingID  string `json:"buildingId"`
}

func currentFingerprint() fingerprint {
	host, err := os.Hostname()
	if err != nil {
		host = "desconocido"
	}
	return fingerprint{Hostname: host, OS: osName(), Arch: runtime.GOARCH, Version: version}
}

// osName devuelve PRETTY_NAME de /etc/os-release si existe (p. ej. "CachyOS"), si no GOOS.
func osName() string {
	data, err := os.ReadFile("/etc/os-release")
	if err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if value, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
				value = strings.Trim(strings.TrimSpace(value), `"'`)
				if value != "" {
					return truncateRunes(value, 64)
				}
			}
		}
	}
	return runtime.GOOS
}

// registerStdin es de dónde se lee el token con --token-stdin (las pruebas lo sustituyen).
var registerStdin io.Reader = os.Stdin

func cmdRegister(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("register", flag.ContinueOnError)
	fs.SetOutput(stderr)
	baseURL := fs.String("url", "", "URL base de agents.city (https://…)")
	token := fs.String("token", "", "token de un solo uso generado en la UI")
	tokenStdin := fs.Bool("token-stdin", false, "lee el token de la entrada estándar (no queda en la lista de procesos)")
	configFlag := fs.String("config", "", "archivo de configuración (por defecto ~/.config/agents-city/connector.json)")
	allowRoot := fs.Bool("allow-root", false, "permite ejecutar como root (desaconsejado)")
	allowActions := fs.Bool("allow-actions", false, "habilita las acciones de administración (se guarda en la configuración)")
	allowFilesFlag := fs.String("allow-files", "", "directorios absolutos del almacenamiento, separados por comas (se guarda en la configuración)")
	allowFilesWrite := fs.Bool("allow-files-write", false, "permite escribir dentro de --allow-files (se guarda en la configuración)")
	allowFilesAll := fs.Bool("allow-files-all", false, "abre el almacenamiento en TODO el sistema de ficheros (se guarda en la configuración)")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if refuseRoot(*allowRoot, stderr) {
		return exitUsage
	}
	allowFiles, err := parseAllowFiles(*allowFilesFlag)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitUsage
	}
	if *allowFilesAll && len(allowFiles) > 0 {
		fmt.Fprintln(stderr, "--allow-files-all y --allow-files=<dir1,dir2> no se combinan: elige uno")
		return exitUsage
	}
	if (len(allowFiles) > 0 || *allowFilesAll) && !*allowActions {
		fmt.Fprintln(stderr, "--allow-files/--allow-files-all exigen --allow-actions: el almacenamiento es una acción de administración")
		return exitUsage
	}
	if *allowFilesWrite && len(allowFiles) == 0 && !*allowFilesAll {
		fmt.Fprintln(stderr, "--allow-files-write exige --allow-files=<dir1,dir2> o --allow-files-all")
		return exitUsage
	}
	base, err := normalizeBaseURL(*baseURL)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitUsage
	}
	if *tokenStdin {
		if strings.TrimSpace(*token) != "" {
			fmt.Fprintln(stderr, "usa --token o --token-stdin, no los dos")
			return exitUsage
		}
		line, _ := bufio.NewReader(io.LimitReader(registerStdin, 4096)).ReadString('\n')
		*token = strings.TrimSpace(line)
	}
	if strings.TrimSpace(*token) == "" {
		fmt.Fprintln(stderr, "falta --token (genéralo en agents.city: Inspector → servidor → connector)")
		return exitUsage
	}
	path, err := resolveConfigPath(*configFlag)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitError
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	res, err := registerConnector(ctx, newHTTPClient(30*time.Second), base, strings.TrimSpace(*token), currentFingerprint())
	if err != nil {
		if errors.Is(err, errTokenRejected) {
			fmt.Fprintf(stderr, "registro rechazado: %v. Genera un token nuevo (caducan a los 10 min y solo sirven una vez).\n", err)
		} else {
			fmt.Fprintf(stderr, "registro fallido: %v\n", err)
		}
		return exitError
	}
	cfg := Config{URL: base, ConnectorID: res.ConnectorID, Secret: res.Secret, BuildingID: res.BuildingID, AllowActions: *allowActions, AllowFiles: allowFiles, AllowFilesWrite: *allowFilesWrite && (len(allowFiles) > 0 || *allowFilesAll), AllowFilesAll: *allowFilesAll}
	if err := saveConfig(path, cfg); err != nil {
		fmt.Fprintf(stderr, "no se pudo guardar la configuración: %v\n", err)
		return exitError
	}
	fmt.Fprintf(stdout, "Connector %s registrado para el servidor %s.\nConfiguración guardada en %s (permisos 0600).\nArranca con: agents-city-connector run --config %s\n",
		res.ConnectorID, res.BuildingID, path, path)
	return exitOK
}

// newHTTPClient: cliente para TODA petición con credenciales (token de un solo uso, secreto
// Bearer). NUNCA sigue redirecciones (T10, aviso A1): un 307/308 reenviaría el cuerpo con el
// token —o la cabecera Authorization— a otro servidor. timeout 0 = sin límite propio (el
// handshake del WebSocket lo exige así y usa el contexto).
func newHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// registerConnector hace POST /api/connectors/register. 401/410 → errTokenRejected.
func registerConnector(ctx context.Context, client *http.Client, base, token string, fp fingerprint) (registerResponse, error) {
	body, err := json.Marshal(map[string]any{"token": token, "fingerprint": fp})
	if err != nil {
		return registerResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/api/connectors/register", bytes.NewReader(body))
	if err != nil {
		return registerResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "agents-city-connector/"+version)
	resp, err := client.Do(req)
	if err != nil {
		return registerResponse{}, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return registerResponse{}, fmt.Errorf("HTTP %d: el servidor redirige y el connector no sigue redirecciones; usa la URL final en --url", resp.StatusCode)
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusGone {
		return registerResponse{}, fmt.Errorf("%w (HTTP %d: %s)", errTokenRejected, resp.StatusCode, apiError(data))
	}
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		return registerResponse{}, fmt.Errorf("HTTP %d: %s", resp.StatusCode, apiError(data))
	}
	var out registerResponse
	if err := json.Unmarshal(data, &out); err != nil || out.ConnectorID == "" || out.Secret == "" {
		return registerResponse{}, errors.New("respuesta de registro inválida")
	}
	return out, nil
}

// apiError extrae {"error": "..."} del cuerpo, sin volcar respuestas arbitrarias.
func apiError(data []byte) string {
	var body struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(data, &body) == nil && body.Error != "" {
		return truncateRunes(body.Error, 200)
	}
	return "sin detalle"
}

// --- run ---

type runOptions struct {
	hermesHome      string
	allowPty        bool
	allowActions    bool
	allowFiles      []string
	allowFilesWrite bool
	allowTasks      bool
	// managed: los permisos los fija el panel (permissions.go) y se guardan en configPath.
	managed    bool
	configPath string
}

func resolveHermesHome(flagValue string) string {
	if strings.TrimSpace(flagValue) != "" {
		return flagValue
	}
	if env := strings.TrimSpace(os.Getenv("HERMES_HOME")); env != "" {
		return env
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".hermes"
	}
	return filepath.Join(home, ".hermes")
}

func cmdRun(args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configFlag := fs.String("config", "", "archivo de configuración (por defecto ~/.config/agents-city/connector.json)")
	hermesHome := fs.String("hermes-home", "", "HERMES_HOME a leer (solo lectura; por defecto $HERMES_HOME o ~/.hermes)")
	allowPty := fs.Bool("allow-pty", false, "permite la terminal PTY completa si el Worker la habilita (por defecto no)")
	allowActions := fs.Bool("allow-actions", false, "habilita las acciones de administración (actualizar, reiniciar, escanear, señalar procesos)")
	allowFilesFlag := fs.String("allow-files", "", "directorios absolutos del almacenamiento, separados por comas (por defecto, los registrados)")
	allowFilesWrite := fs.Bool("allow-files-write", false, "permite escribir dentro de --allow-files (por defecto, lo registrado)")
	allowFilesAll := fs.Bool("allow-files-all", false, "abre el almacenamiento en TODO el sistema de ficheros (por defecto, lo registrado)")
	managed := fs.Bool("managed", false, "los permisos los fija el panel de administración (no se combina con --allow-*)")
	allowRoot := fs.Bool("allow-root", false, "permite ejecutar como root (desaconsejado)")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if refuseRoot(*allowRoot, stderr) {
		return exitUsage
	}
	if *managed && permissionFlagsSet(fs) {
		fmt.Fprintln(stderr, "--managed no se combina con --allow-*: los permisos se fijan desde el panel (o con el comando permissions)")
		return exitUsage
	}
	path, err := resolveConfigPath(*configFlag)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitError
	}
	cfg, err := loadConfig(path)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitError
	}
	logger := slog.New(slog.NewTextHandler(stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	opts := runOptions{hermesHome: resolveHermesHome(*hermesHome)}
	if *managed {
		opts = managedOptions(cfg, opts, path, logger)
	} else {
		opts.allowPty = *allowPty
		opts.allowActions = resolveAllowActions(flagWasSet(fs, "allow-actions"), *allowActions, cfg.AllowActions)
		opts.allowFiles, opts.allowFilesWrite, err = resolveFileAccess(fs, *allowFilesFlag, *allowFilesWrite, *allowFilesAll, opts.allowActions, cfg)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return exitUsage
		}
	}
	c := newConnector(cfg, opts, logger)
	defer c.Close()
	logger.Info("connector arrancando", "version", version, "connector", cfg.ConnectorID, "hermesHome", c.opts.hermesHome, "managed", opts.managed, "allowPty", opts.allowPty, "allowActions", c.opts.allowActions, "allowFiles", len(c.opts.allowFiles), "allowFilesWrite", c.opts.allowFilesWrite, "allowTasks", c.opts.allowTasks)
	err = c.Run(ctx)
	switch {
	case errors.Is(err, errRevoked):
		fmt.Fprintln(stderr, revokedMessage)
		return exitRevoked
	case ctx.Err() != nil:
		logger.Info("connector detenido")
		return exitOK
	default:
		fmt.Fprintf(stderr, "connector detenido por error: %v\n", err)
		return exitError
	}
}

// truncateRunes corta a n runas añadiendo "…" (que cuenta dentro del límite).
func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	if n <= 1 {
		return string(r[:n])
	}
	return string(r[:n-1]) + "…"
}

// flagWasSet indica si el flag se pasó explícitamente en la línea de comandos (aunque sea con su valor por defecto).
func flagWasSet(fs *flag.FlagSet, name string) bool {
	set := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == name {
			set = true
		}
	})
	return set
}

// resolveAllowActions decide si las acciones de administración están habilitadas. Un flag explícito manda
// (también --allow-actions=false, que permite a una reinstalación REVOCAR el permiso guardado en
// connector.json); sin flag manda la configuración registrada.
func resolveAllowActions(flagSet, flagValue, stored bool) bool {
	if flagSet {
		return flagValue
	}
	return stored
}

// resolveFileAccess combina los flags de almacenamiento con la configuración registrada. Un flag
// explícito manda (también --allow-files= para revocarlo); sin flag, manda connector.json. Sin
// --allow-actions el almacenamiento queda apagado aunque la configuración lo declarase: así una
// reinstalación sin acciones no deja un servicio que no arranca.
func resolveFileAccess(fs *flag.FlagSet, flagFiles string, flagWrite, flagAll, allowActions bool, cfg Config) ([]string, bool, error) {
	// `--allow-files-all` significa raíz `/`: el sistema completo.
	all := cfg.AllowFilesAll
	if flagWasSet(fs, "allow-files-all") {
		all = flagAll
	}
	files := cfg.AllowFiles
	if flagWasSet(fs, "allow-files") {
		parsed, err := parseAllowFiles(flagFiles)
		if err != nil {
			return nil, false, err
		}
		files = parsed
	} else if len(cfg.AllowFiles) > 0 {
		parsed, err := parseAllowFiles(strings.Join(cfg.AllowFiles, ","))
		if err != nil {
			return nil, false, fmt.Errorf("la configuración guardada no es válida: %w", err)
		}
		files = parsed
	}
	if all && len(files) > 0 {
		return nil, false, errors.New("--allow-files-all y --allow-files=<dir1,dir2> no se combinan: elige uno")
	}
	if all {
		files = []string{"/"}
	}
	write := cfg.AllowFilesWrite
	if flagWasSet(fs, "allow-files-write") {
		write = flagWrite
	}
	if write && len(files) == 0 {
		return nil, false, errors.New("--allow-files-write exige --allow-files=<dir1,dir2> o --allow-files-all")
	}
	if !allowActions {
		if flagWasSet(fs, "allow-files") || flagWasSet(fs, "allow-files-all") || flagWasSet(fs, "allow-files-write") {
			return nil, false, errors.New("el almacenamiento exige --allow-actions")
		}
		return nil, false, nil
	}
	return files, write, nil
}
