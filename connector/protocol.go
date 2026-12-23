// Connector de agents.city (IMPLEMENTATION §7, PRD §12): binario Go que corre en cada servidor,
// abre una WebSocket SALIENTE hacia el Worker y envía métricas reales y el estado vivo de Hermes.
// En Cloudflare no viven claves privadas: solo el hash del secreto de este connector.
//
// PROTOCOLO (documento compartido con worker/src/connector-protocol.ts; si cambias un mensaje
// aquí, cámbialo allí también):
//
// REGISTRO (HTTP, una vez):
//
//	POST /api/connectors/register
//	  → {"token":"<un solo uso>","fingerprint":{"hostname","os","arch","version"}}
//	  ← 201 {"connectorId","secret","buildingId"}   (en D1 solo queda el SHA-256 del secreto)
//	  ← 401 token desconocido · 410 token ya usado o caducado · 400 cuerpo inválido
//
// CONEXIÓN: GET /ws/connector (WebSocket) con "Authorization: Bearer <secret>".
// 401 en el handshake = connector revocado o desconocido → el proceso se detiene (no reintenta).
// Cierre 4001 = revocado: se reconecta al instante para confirmarlo con el 401.
//
// Connector → Worker (JSON de texto):
//
//	{"type":"hello","version","hostname","os","arch","allowPty":bool}
//	{"type":"heartbeat","metrics":Metrics|null,"hermes":HermesSnapshot}   cada 30 s
//	{"type":"agents","hermes":HermesSnapshot}                             al cambiar (sondeo cada 4 s)
//	{"type":"exec.output","sessionId","b64"}                              trozos de salida (base64)
//	{"type":"exec.exit","sessionId","code":int|null,"reason"}
//	{"type":"pty.opened","sessionId"}
//	{"type":"pty.data","sessionId","b64"}
//	{"type":"pty.exit","sessionId","code":int|null,"reason"}
//	{"type":"error","sessionId"?,"message"}
//	{"type":"task.update","taskId","status","kanbanId"?,"result"?,"error"?,"at"}
//	  status ∈ queued|running|attention|done|cancelled|failed; `at` RFC 3339 UTC. Solo al cambiar
//	  estado, resultado o kanbanId, salvo que un `task.create` (también reenviado) siempre contesta
//	  con el estado actual. `result` va redactado y acotado (src/lib/tasks-protocol.ts, tasks.go).
//
// Worker → Connector:
//
//	{"type":"exec","sessionId","command"}         command EXACTAMENTE en ReadonlyCommands
//	{"type":"pty.open","sessionId","cols","rows"} solo si el Worker lo permite Y --allow-pty
//	{"type":"pty.data","sessionId","b64"}
//	{"type":"pty.resize","sessionId","cols","rows"}
//	{"type":"session.close","sessionId"}          corta exec y PTY de esa sesión
//	{"type":"permissions.set","actionId","permissions":{"allowActions","allowPty","fileRoots","filesWrite","allowTasks"}}
//	  solo con --managed; los cinco campos son obligatorios; responde `capabilities` y después
//	  `action.result` con el mismo actionId. `hello` y `capabilities` anuncian también `allowTasks`.
//	{"type":"task.create","taskId","profile","title","body"}
//	  exige allowTasks (solo modo gestionado); ejecuta `hermes kanban create` sin shell, con las
//	  instrucciones por stdin y el taskId como clave de idempotencia (reenviar no duplica)
//	{"type":"task.cancel","taskId"}               `hermes kanban archive`; vale con allowTasks apagado
//	{"type":"connector.reinstall","actionId"}     sin --managed: pasa el servidor a gestionado (reinstall.go)
//
// Metrics: {"cpu","ram","disk" (%),"load" (1 min),"uptimeSec","measuredAt" (ISO 8601 UTC)} y, desde
// v0.11.0 y solo si se pudieron medir, "gpu":[{"name","util" (%),"memUsedBytes"?,"memTotalBytes"?}]
// (≤ 8) y "net":[{"iface","rxBytesPerSec","txBytesPerSec"}] (≤ 16, sin lo; falta en el primer latido).
// HermesSnapshot: {"available","gatewayRunning","codeVersion"|null,"agents":[HermesAgent]} con
// HermesAgent: {"key","kind":"profile|subagent","name","profile","state","model","task"|null,
// "tool"|null,"tokensToday","lastSeenAt"}. Nunca lleva cuerpos de mensaje, argumentos de
// herramientas, contenido de archivos ni secretos.
package main

import (
	"encoding/json"
	"regexp"
)

// Mensajes que envía el connector.

type helloMessage struct {
	Type     string `json:"type"`
	Version  string `json:"version"`
	Hostname string `json:"hostname"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	AllowPty bool   `json:"allowPty"`
	// Fase 5 (admin-protocol.ts · HelloActionsFields): capacidades de administración.
	AllowActions   bool    `json:"allowActions"`
	PackageManager *string `json:"packageManager"`
	Clamav         bool    `json:"clamav"`
	Crowdsec       bool    `json:"crowdsec"`
	permissionFields
}

type heartbeatMessage struct {
	Type    string          `json:"type"`
	Metrics *Metrics        `json:"metrics"`
	Hermes  *HermesSnapshot `json:"hermes,omitempty"`
}

type agentsMessage struct {
	Type   string         `json:"type"`
	Hermes HermesSnapshot `json:"hermes"`
}

type dataMessage struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId"`
	B64       string `json:"b64"`
}

type exitMessage struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId"`
	Code      *int   `json:"code"`
	Reason    string `json:"reason"`
}

type sessionMessage struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId"`
}

type errorMessage struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId,omitempty"`
	Message   string `json:"message"`
}

// inboundMessage agrupa los campos de cualquier mensaje del Worker; el tipo decide cuáles valen.
type inboundMessage struct {
	Type      string `json:"type"`
	SessionID string `json:"sessionId"`
	Command   string `json:"command"`
	Cols      int    `json:"cols"`
	Rows      int    `json:"rows"`
	B64       string `json:"b64"`
	// Fase 5: `action` ({actionId, action, args}) y `settings` ({autoUpdate, autoUpdateHour}).
	ActionID       string          `json:"actionId"`
	Action         string          `json:"action"`
	Args           json.RawMessage `json:"args"`
	AutoUpdate     *bool           `json:"autoUpdate"`
	AutoUpdateHour *int            `json:"autoUpdateHour"`
	// `permissions.set` ({actionId, permissions}): solo en modo gestionado (permissions.go).
	Permissions json.RawMessage `json:"permissions"`
	// `task.create` ({taskId, profile, title, body}) y `task.cancel` ({taskId}): tasks.go.
	TaskID  string `json:"taskId"`
	Profile string `json:"profile"`
	Title   string `json:"title"`
	Body    string `json:"body"`
}

var sessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

// validSessionID evita que un id raro llegue a logs o mapas.
func validSessionID(id string) bool {
	return sessionIDPattern.MatchString(id)
}

// clampSize acota columnas/filas de terminal a valores razonables.
func clampSize(v, fallback int) int {
	if v <= 0 {
		return fallback
	}
	if v > 500 {
		return 500
	}
	return v
}
