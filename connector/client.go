package main

// Sesión WebSocket con el Worker: hello, heartbeat cada 15 s (métricas + Hermes), sondeo de
// Hermes cada 4 s (envío solo al cambiar), comandos de solo lectura y PTY. Reconexión con
// backoff exponencial; un 401 en el handshake detiene el proceso (connector revocado).

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"runtime"
	"sync"
	"time"

	"github.com/coder/websocket"
)

var errRevoked = errors.New("connector revocado")

const (
	heartbeatInterval = 30 * time.Second
	// El snapshot de Hermes ya viaja en `agents` cada vez que cambia: el latido solo lo repite en el primero
	// de la sesión y como resincronización cada heartbeatHermesResync latidos (≈5 min), para ahorrar tráfico.
	heartbeatHermesResync = 10
	// Ping/pong del WebSocket: detecta un socket "medio abierto" (la conexión TCP sigue pero el
	// otro lado ya no contesta) para reconectar en vez de quedarse mudo con el servidor offline.
	pingInterval   = 20 * time.Second
	pingTimeout    = 10 * time.Second
	hermesInterval = 4 * time.Second
	maxBackoff     = 60 * time.Second
	writeTimeout   = 10 * time.Second
	// closeRevoked es el código con el que el Worker corta un connector revocado.
	closeRevoked websocket.StatusCode = 4001
)

type connector struct {
	cfg     Config
	opts    runOptions
	log     *slog.Logger
	metrics *MetricsSampler
	hermes  *HermesReader
	actions *ActionManager
	perms   *permissionStore
	tasks   *taskManager

	// intervalos configurables solo para pruebas
	heartbeatEvery time.Duration
	hermesEvery    time.Duration
	pingEvery      time.Duration
	pingTimeout    time.Duration
}

func newConnector(cfg Config, opts runOptions, logger *slog.Logger) *connector {
	actions := newActionManager(opts.allowActions, logger)
	perms := newPermissionStore(cfg, opts)
	actions.permissions = perms
	actions.setFileAccess(opts.allowFiles, opts.allowFilesWrite)
	return &connector{
		cfg:            cfg,
		opts:           opts,
		log:            logger,
		metrics:        NewMetricsSampler(),
		hermes:         NewHermesReader(opts.hermesHome),
		actions:        actions,
		perms:          perms,
		tasks:          newTaskManager(opts.hermesHome, opts.allowTasks, logger),
		heartbeatEvery: heartbeatInterval,
		hermesEvery:    hermesInterval,
		pingEvery:      pingInterval,
		pingTimeout:    pingTimeout,
	}
}

// Close detiene el seguimiento de tareas y libera los manejadores de SQLite del lector de Hermes.
func (c *connector) Close() {
	c.tasks.close()
	c.hermes.Close()
}

// Run conecta y reconecta hasta que el contexto termina o el Worker revoca el connector.
func (c *connector) Run(ctx context.Context) error {
	c.actions.setRoot(ctx)
	backoff := time.Second
	for {
		started := time.Now()
		err := c.session(ctx)
		if errors.Is(err, errRevoked) {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		wait := backoff
		var closeErr websocket.CloseError
		if errors.As(err, &closeErr) && closeErr.Code == closeRevoked {
			// El Worker dice "revocado": se reintenta ya para confirmarlo con el 401.
			wait = 0
		} else if time.Since(started) > time.Minute {
			backoff, wait = time.Second, time.Second
		}
		if jitter := int64(wait / 4); jitter > 0 {
			wait += time.Duration(rand.Int64N(jitter))
		}
		c.log.Warn("conexión perdida; reintento", "en", wait.Round(time.Millisecond).String(), "error", errString(err))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// session mantiene una conexión hasta que se corta. Devuelve errRevoked ante un 401.
func (c *connector) session(parent context.Context) error {
	dialCtx, cancelDial := context.WithTimeout(parent, 20*time.Second)
	conn, resp, err := websocket.Dial(dialCtx, websocketURL(c.cfg.URL), &websocket.DialOptions{
		// Sin redirecciones (A1): el secreto Bearer nunca viaja a otro servidor.
		HTTPClient: newHTTPClient(0),
		HTTPHeader: http.Header{
			"Authorization": []string{"Bearer " + c.cfg.Secret},
			"User-Agent":    []string{"agents-city-connector/" + version},
		},
	})
	cancelDial()
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			return errRevoked
		}
		return err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(1 << 20)
	c.log.Info("conectado al Worker", "url", c.cfg.URL)

	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	s := &wsSession{ctx: ctx, conn: conn, log: c.log, actions: c.actions, perms: c.perms, tasks: c.tasks}
	s.execs = NewExecManager(s.send)
	// Los permisos vigentes, no los del arranque: pueden haber cambiado en una conexión anterior.
	allowPty, announced := c.perms.announce()
	s.ptys = NewPTYManager(allowPty, s.send)
	defer s.ptys.CloseAll("connector desconectado")
	defer s.execs.CancelAll()
	c.actions.attach(s.send)
	defer c.actions.detach()
	// Las tareas viven en el connector, no en la sesión: siguen entre reconexiones y solo cambia el envío.
	c.tasks.attach(s.send)
	defer c.tasks.detach()

	host, _ := os.Hostname()
	if err := s.send(helloMessage{Type: "hello", Version: version, Hostname: host, OS: osName(), Arch: runtime.GOARCH, AllowPty: allowPty, permissionFields: announced,
		AllowActions: c.actions.allowed(), PackageManager: c.actions.packageManager(), Clamav: c.actions.hasClamAV(), Crowdsec: c.actions.hasCrowdSec()}); err != nil {
		return err
	}
	// Primer heartbeat inmediato: la ciudad pasa a "online" con datos reales sin esperar 15 s.
	snapshot := c.hermes.Snapshot(ctx)
	s.setHermes(snapshot)
	if err := s.send(c.heartbeat(&snapshot)); err != nil {
		return err
	}

	var wg sync.WaitGroup
	wg.Add(4)
	go func() {
		defer wg.Done()
		c.pingLoop(s, cancel)
	}()
	go func() {
		defer wg.Done()
		c.heartbeatLoop(s, cancel)
	}()
	go func() {
		defer wg.Done()
		c.hermesLoop(s, cancel)
	}()
	go func() {
		defer wg.Done()
		c.actions.schedulerLoop(ctx)
	}()
	err = s.readLoop()
	cancel()
	wg.Wait()
	return err
}

func (c *connector) heartbeat(snapshot *HermesSnapshot) heartbeatMessage {
	msg := heartbeatMessage{Type: "heartbeat", Hermes: snapshot}
	if m, err := c.metrics.Sample(); err == nil {
		msg.Metrics = &m
	} else {
		// Sin métricas no se inventa nada: el Worker mostrará "sin telemetría".
		c.log.Warn("no se pudieron leer las métricas", "error", err)
	}
	return msg
}

// pingLoop envía un ping del WebSocket cada pingEvery. Si no llega el pong en pingTimeout, la
// conexión está muerta: se cancela la sesión (cierra el socket y el bucle de lectura) y Run
// reconecta con su espera progresiva.
func (c *connector) pingLoop(s *wsSession, cancel context.CancelFunc) {
	ticker := time.NewTicker(c.pingEvery)
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			pingCtx, stop := context.WithTimeout(s.ctx, c.pingTimeout)
			err := s.conn.Ping(pingCtx)
			stop()
			if err != nil {
				if s.ctx.Err() == nil {
					c.log.Warn("sin respuesta al ping; reconectando", "error", err)
				}
				cancel()
				return
			}
		}
	}
}

func (c *connector) heartbeatLoop(s *wsSession, cancel context.CancelFunc) {
	ticker := time.NewTicker(c.heartbeatEvery)
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			if err := s.send(c.heartbeat(s.heartbeatSnapshot())); err != nil {
				c.log.Warn("heartbeat fallido", "error", err)
				cancel()
				return
			}
		}
	}
}

func (c *connector) hermesLoop(s *wsSession, cancel context.CancelFunc) {
	ticker := time.NewTicker(c.hermesEvery)
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			snapshot := c.hermes.Snapshot(s.ctx)
			if !s.setHermes(snapshot) {
				continue // sin cambios: no se envía nada
			}
			if err := s.send(agentsMessage{Type: "agents", Hermes: snapshot}); err != nil {
				c.log.Warn("envío de agentes fallido", "error", err)
				cancel()
				return
			}
		}
	}
}

// wsSession agrupa el estado de una conexión concreta.
type wsSession struct {
	ctx   context.Context
	conn  *websocket.Conn
	log   *slog.Logger
	execs *ExecManager
	ptys  *PTYManager

	actions *ActionManager
	perms   *permissionStore
	tasks   *taskManager

	mu         sync.Mutex
	hermesLast HermesSnapshot
	hermesJSON []byte
	beats      int
}

// setHermes guarda la instantánea y devuelve true si cambió respecto a la anterior.
func (s *wsSession) setHermes(snapshot HermesSnapshot) bool {
	data, err := json.Marshal(snapshot)
	if err != nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := !bytes.Equal(data, s.hermesJSON)
	s.hermesLast, s.hermesJSON = snapshot, data
	return changed
}

// heartbeatSnapshot devuelve el snapshot a incluir en este latido, o nil si no toca (ver heartbeatHermesResync).
func (s *wsSession) heartbeatSnapshot() *HermesSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := s.beats
	s.beats++
	if n%heartbeatHermesResync != 0 {
		return nil
	}
	snapshot := s.hermesLast
	return &snapshot
}

func (s *wsSession) hermesSnapshot() HermesSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hermesLast
}

// send escribe un mensaje JSON. coder/websocket permite Write concurrente.
func (s *wsSession) send(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(s.ctx, writeTimeout)
	defer cancel()
	return s.conn.Write(ctx, websocket.MessageText, data)
}

func (s *wsSession) readLoop() error {
	for {
		kind, data, err := s.conn.Read(s.ctx)
		if err != nil {
			return err
		}
		if kind != websocket.MessageText {
			continue
		}
		var msg inboundMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			s.log.Warn("mensaje del Worker ilegible; se ignora")
			continue
		}
		s.dispatch(msg)
	}
}

func (s *wsSession) dispatch(msg inboundMessage) {
	// Fase 5: las acciones y los ajustes no llevan sessionId; el manager valida todo.
	switch msg.Type {
	case "action":
		s.actions.handle(msg)
		return
	case "permissions.set":
		s.setPermissions(msg)
		return
	case "connector.reinstall":
		s.reinstall(msg)
		return
	case "task.create":
		s.tasks.handleCreate(msg)
		return
	case "task.cancel":
		s.tasks.handleCancel(msg)
		return
	case "settings":
		if msg.AutoUpdate == nil || msg.AutoUpdateHour == nil {
			s.log.Warn("settings incompleto; se ignora")
			return
		}
		s.actions.applySettings(*msg.AutoUpdate, *msg.AutoUpdateHour)
		return
	}
	if msg.Type != "" && msg.Type != "ping" && !validSessionID(msg.SessionID) {
		s.log.Warn("mensaje sin sessionId válido; se ignora", "type", msg.Type)
		return
	}
	switch msg.Type {
	case "exec":
		// La allowlist se comprueba otra vez aquí (el Worker ya lo hizo): defensa en profundidad.
		s.log.Info("exec", "session", msg.SessionID, "command", truncateRunes(msg.Command, 80), "allowed", IsAllowedCommand(msg.Command))
		s.execs.Start(s.ctx, msg.SessionID, msg.Command)
	case "pty.open":
		s.log.Info("pty.open", "session", msg.SessionID)
		if err := s.ptys.Open(msg.SessionID, clampSize(msg.Cols, 80), clampSize(msg.Rows, 24)); err != nil {
			_ = s.send(errorMessage{Type: "error", SessionID: msg.SessionID, Message: err.Error()})
			return
		}
		_ = s.send(sessionMessage{Type: "pty.opened", SessionID: msg.SessionID})
	case "pty.data":
		data, err := base64.StdEncoding.DecodeString(msg.B64)
		if err != nil {
			return
		}
		if err := s.ptys.Write(msg.SessionID, data); err != nil {
			_ = s.send(errorMessage{Type: "error", SessionID: msg.SessionID, Message: err.Error()})
		}
	case "pty.resize":
		_ = s.ptys.Resize(msg.SessionID, clampSize(msg.Cols, 80), clampSize(msg.Rows, 24))
	case "session.close":
		s.execs.CancelSession(msg.SessionID)
		s.ptys.Close(msg.SessionID, "sesión cerrada")
	}
}
