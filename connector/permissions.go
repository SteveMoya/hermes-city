package main

// Permisos del connector en modo gestionado: los fija el panel de administración con `permissions.set`,
// se guardan en connector.json y se aplican sin reiniciar.
//
// El modo lo decide `run --managed`, que escribe el instalador en la unidad de systemd (de root). Sin
// ese flag los permisos son los de la línea de comandos y `permissions.set` se rechaza siempre: ni el
// Worker ni el usuario del connector pueden pasar un servidor de --locked a gestionado.

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
)

const maxFileRoots = 32

// Permissions replica ConnectorPermissions del contrato. FileRoots = ["/"] es el sistema completo.
type Permissions struct {
	AllowActions bool
	AllowPty     bool
	FileRoots    []string
	FilesWrite   bool
	AllowTasks   bool
}

// permissionFields son los campos que `hello` y `capabilities` añaden a los de siempre.
type permissionFields struct {
	Managed    bool     `json:"managed"`
	FileRoots  []string `json:"fileRoots"`
	FilesWrite bool     `json:"filesWrite"`
	AllowTasks bool     `json:"allowTasks"`
}

// normalizePermissions valida la combinación y deja las rutas limpias y sin duplicados.
func normalizePermissions(p Permissions) (Permissions, error) {
	if len(p.FileRoots) > maxFileRoots {
		return Permissions{}, fmt.Errorf("se admiten como mucho %d carpetas", maxFileRoots)
	}
	if len(p.FileRoots) != 1 || p.FileRoots[0] != "/" {
		for _, root := range p.FileRoots {
			if strings.Contains(root, ",") {
				return Permissions{}, fmt.Errorf("una carpeta no puede llevar comas: %q", root)
			}
		}
		roots, err := parseAllowFiles(strings.Join(p.FileRoots, ","))
		if err != nil {
			return Permissions{}, fmt.Errorf("carpetas no válidas: %w", err)
		}
		p.FileRoots = roots
	}
	if len(p.FileRoots) > 0 && !p.AllowActions {
		return Permissions{}, errors.New("el almacenamiento exige las acciones de administración")
	}
	if p.FilesWrite && len(p.FileRoots) == 0 {
		return Permissions{}, errors.New("escribir exige al menos una carpeta")
	}
	return p, nil
}

// decodePermissions exige los cinco campos: un permiso ausente es un error, no un «false» supuesto.
func decodePermissions(raw json.RawMessage) (Permissions, error) {
	var in struct {
		AllowActions *bool     `json:"allowActions"`
		AllowPty     *bool     `json:"allowPty"`
		FileRoots    *[]string `json:"fileRoots"`
		FilesWrite   *bool     `json:"filesWrite"`
		AllowTasks   *bool     `json:"allowTasks"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		return Permissions{}, errors.New("permisos no válidos")
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return Permissions{}, errors.New("permisos no válidos")
	}
	if in.AllowActions == nil || in.AllowPty == nil || in.FileRoots == nil || in.FilesWrite == nil || in.AllowTasks == nil {
		return Permissions{}, errors.New("permisos incompletos")
	}
	return normalizePermissions(Permissions{AllowActions: *in.AllowActions, AllowPty: *in.AllowPty, FileRoots: *in.FileRoots, FilesWrite: *in.FilesWrite, AllowTasks: *in.AllowTasks})
}

// withPermissions devuelve la configuración con esos permisos; el resto (URL, secreto…) no cambia.
func (c Config) withPermissions(p Permissions, managed bool) Config {
	c.Managed, c.AllowActions, c.AllowPty, c.AllowFilesWrite, c.AllowTasks = managed, p.AllowActions, p.AllowPty, p.FilesWrite, p.AllowTasks
	c.AllowFilesAll = len(p.FileRoots) == 1 && p.FileRoots[0] == "/"
	c.AllowFiles = nil
	if !c.AllowFilesAll {
		c.AllowFiles = p.FileRoots
	}
	return c
}

// managedOptions lee los permisos guardados. Si no los fijó el modo gestionado, o no son coherentes,
// arranca con todo apagado: nunca se activa algo que el panel no haya confirmado.
func managedOptions(cfg Config, opts runOptions, path string, logger *slog.Logger) runOptions {
	opts.managed, opts.configPath = true, path
	if !cfg.Managed {
		return opts
	}
	stored := Permissions{AllowActions: cfg.AllowActions, AllowPty: cfg.AllowPty, FileRoots: cfg.AllowFiles, FilesWrite: cfg.AllowFilesWrite, AllowTasks: cfg.AllowTasks}
	if cfg.AllowFilesAll {
		stored.FileRoots = append([]string{"/"}, cfg.AllowFiles...)
	}
	p, err := normalizePermissions(stored)
	if err != nil {
		logger.Warn("permisos guardados no válidos; se arranca con todo apagado", "error", err)
		return opts
	}
	opts.allowActions, opts.allowPty, opts.allowFiles, opts.allowFilesWrite, opts.allowTasks = p.AllowActions, p.AllowPty, p.FileRoots, p.FilesWrite, p.AllowTasks
	return opts
}

// permissionStore guarda los permisos vigentes durante la vida del proceso (sobrevive a reconexiones).
type permissionStore struct {
	managed bool
	path    string

	mu      sync.Mutex
	cfg     Config
	current Permissions
}

func newPermissionStore(cfg Config, opts runOptions) *permissionStore {
	return &permissionStore{managed: opts.managed, path: opts.configPath, cfg: cfg,
		current: Permissions{AllowActions: opts.allowActions, AllowPty: opts.allowPty, FileRoots: opts.allowFiles, FilesWrite: opts.allowFilesWrite, AllowTasks: opts.allowTasks}}
}

// announce devuelve lo que se publica en `hello` y `capabilities`.
func (s *permissionStore) announce() (allowPty bool, fields permissionFields) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.current.AllowPty, permissionFields{Managed: s.managed, FileRoots: append([]string{}, s.current.FileRoots...), FilesWrite: s.current.FilesWrite, AllowTasks: s.current.AllowTasks}
}

// save persiste ANTES de aplicar: lo que el panel ve confirmado sobrevive a un reinicio.
func (s *permissionStore) save(p Permissions) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.cfg.withPermissions(p, true)
	if err := saveConfig(s.path, next); err != nil {
		return err
	}
	s.cfg, s.current = next, p
	return nil
}

// setPermissions atiende `permissions.set`. Corre en el bucle de lectura, así que dos cambios nunca se
// cruzan y ninguna acción posterior se evalúa con los permisos viejos.
func (s *wsSession) setPermissions(msg inboundMessage) {
	if !validSessionID(msg.ActionID) {
		s.log.Warn("permissions.set sin actionId válido; se ignora")
		return
	}
	if !s.perms.managed {
		s.actions.emitResult(msg.ActionID, "rejected", "Permisos bloqueados por el host: este servidor se instaló con --locked")
		return
	}
	p, err := decodePermissions(msg.Permissions)
	if err != nil {
		s.actions.emitResult(msg.ActionID, "rejected", err.Error())
		return
	}
	// Una carpeta que en realidad es un enlace a / no se abre (setFileAccess la descarta): se dice, en
	// vez de confirmar algo que no va a funcionar.
	for _, root := range p.FileRoots {
		if resolved, err := filepath.EvalSymlinks(root); err == nil && root != "/" && resolved == "/" {
			s.actions.emitResult(msg.ActionID, "rejected", "La carpeta "+root+" es un enlace a todo el sistema: elige «todo el sistema» si es lo que quieres")
			return
		}
	}
	if err := s.perms.save(p); err != nil {
		s.log.Error("no se pudieron guardar los permisos", "error", err)
		s.actions.emitResult(msg.ActionID, "failed", "No se pudo guardar la configuración del connector: no se ha cambiado ningún permiso")
		return
	}
	s.actions.setAllowed(p.AllowActions)
	s.actions.setFileAccess(p.FileRoots, p.FilesWrite)
	s.ptys.setAllowed(p.AllowPty)
	s.tasks.setAllowed(p.AllowTasks)
	s.log.Info("permisos cambiados desde el panel", "allowActions", p.AllowActions, "allowPty", p.AllowPty, "carpetas", len(p.FileRoots), "escritura", p.FilesWrite, "allowTasks", p.AllowTasks)
	s.actions.emitCapabilities()
	s.actions.emitResult(msg.ActionID, "ok", "Permisos aplicados")
}

// --- comando permissions ---

var permissionFlagNames = []string{"allow-actions", "allow-pty", "allow-files", "allow-files-all", "allow-files-write"}

func permissionFlagsSet(fs *flag.FlagSet) bool {
	for _, name := range permissionFlagNames {
		if flagWasSet(fs, name) {
			return true
		}
	}
	return false
}

// cmdPermissions fija los permisos guardados; lo usa el instalador. Los que se pasan son el estado
// COMPLETO (lo que falta queda apagado; el permiso «Tareas» no tiene flag y queda apagado). Excepciones:
// un servidor que ya era gestionado y se reinstala sin flags conserva lo que se fijó desde el panel, y
// --keep conserva las carpetas y el permiso «Tareas» guardados.
func cmdPermissions(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("permissions", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configFlag := fs.String("config", "", "archivo de configuración (por defecto ~/.config/agents-city/connector.json)")
	managed := fs.Bool("managed", false, "los permisos se cambian desde el panel; los flags son el estado inicial")
	locked := fs.Bool("locked", false, "los permisos solo se cambian reinstalando")
	allowActions := fs.Bool("allow-actions", false, "habilita las acciones de administración")
	allowPty := fs.Bool("allow-pty", false, "habilita la terminal completa")
	allowFiles := fs.String("allow-files", "", "directorios absolutos del almacenamiento, separados por comas")
	allowFilesAll := fs.Bool("allow-files-all", false, "abre el almacenamiento en TODO el sistema de ficheros")
	allowFilesWrite := fs.Bool("allow-files-write", false, "permite escribir en el almacenamiento")
	keep := fs.Bool("keep", false, "con --managed: conserva las carpetas y el permiso «Tareas» guardados; --allow-actions y --allow-pty dicen el resto")
	allowRoot := fs.Bool("allow-root", false, "permite ejecutar como root (desaconsejado)")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if refuseRoot(*allowRoot, stderr) {
		return exitUsage
	}
	if *managed == *locked {
		fmt.Fprintln(stderr, "elige uno: --managed o --locked")
		return exitUsage
	}
	if *keep && (*locked || flagWasSet(fs, "allow-files") || flagWasSet(fs, "allow-files-all") || flagWasSet(fs, "allow-files-write")) {
		fmt.Fprintln(stderr, "--keep solo se combina con --managed, --allow-actions y --allow-pty")
		return exitUsage
	}
	roots, err := parseAllowFiles(*allowFiles)
	if err == nil && *allowFilesAll {
		if len(roots) > 0 {
			err = errors.New("--allow-files-all y --allow-files=<dir1,dir2> no se combinan: elige uno")
		}
		roots = []string{"/"}
	}
	var p Permissions
	if err == nil {
		p, err = normalizePermissions(Permissions{AllowActions: *allowActions, AllowPty: *allowPty, FileRoots: roots, FilesWrite: *allowFilesWrite})
	}
	if err != nil {
		fmt.Fprintln(stderr, err)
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
	if *keep {
		// Pasar a gestionado sin perder nada: las acciones y la terminal las decide la unidad anterior, y las
		// carpetas ya estaban aquí. Sin acciones no había carpetas abiertas, así que no se heredan.
		if p.AllowActions {
			p.FileRoots, p.FilesWrite = cfg.AllowFiles, cfg.AllowFilesWrite
			if cfg.AllowFilesAll {
				p.FileRoots = []string{"/"}
			}
			p.FilesWrite = p.FilesWrite && len(p.FileRoots) > 0
		}
		// «Tareas» solo se activa desde el panel (modo gestionado): se conserva tal cual estaba.
		p.AllowTasks = cfg.AllowTasks
		if p, err = normalizePermissions(p); err != nil {
			fmt.Fprintln(stderr, err)
			return exitError
		}
	}
	if !*keep && *managed && cfg.Managed && !permissionFlagsSet(fs) {
		fmt.Fprintln(stdout, "Permisos conservados: los que se fijaron desde el panel.")
		return exitOK
	}
	if *locked {
		p.AllowPty = false // con --locked manda el flag de la unidad; guardarlo solo confundiría
	}
	if err := saveConfig(path, cfg.withPermissions(p, *managed)); err != nil {
		fmt.Fprintf(stderr, "no se pudo guardar la configuración: %v\n", err)
		return exitError
	}
	fmt.Fprintln(stdout, "Permisos guardados.")
	return exitOK
}
