// Protocolo en vivo de agents.city (docs/IMPLEMENTATION.md §5).
// Compartido por el Worker (worker/) y el frontend (src/): un único sitio para los mensajes.
import type {
  AgentState,
  BuildingMetrics,
  MonitoredMetrics,
  BuildingSkin,
  ConnectorInfo,
  FloorKind,
  ServerState,
  SpriteRef,
  World,
} from "./types";

export const ALERT_SEVERITIES = ["info", "warning", "critical"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/** Reglas de alerta de la Fase 2 (IMPLEMENTATION §3, Fase 2, punto 6). */
export const ALERT_RULES = ["disk_high", "ram_high", "agent_error", "heartbeat_missing"] as const;
export type AlertRule = (typeof ALERT_RULES)[number];

export interface Alert {
  id: string;
  buildingId: string | null;
  agentId: string | null;
  rule: AlertRule;
  severity: AlertSeverity;
  message: string;
  createdAt: string; // ISO 8601
  resolvedAt: string | null;
}

/** Mundo tal como lo sirve GET /api/world y el mensaje snapshot: incluye alertas abiertas. */
export interface WorldSnapshot extends World {
  alerts: Alert[];
  /** El servidor sirve una copia local porque la base de datos no responde (p. ej. cupo diario agotado). */
  storageLimited?: boolean;
}

// --- Mensajes del servidor (WebSocket /ws/world) ---

export interface SnapshotMessage {
  type: "snapshot";
  world: WorldSnapshot;
}

export interface AgentStateMessage {
  type: "agent.state";
  agentId: string;
  state: AgentState;
  task: string | null;
  at: string; // ISO 8601
}

export interface MetricsMessage {
  type: "metrics";
  buildingId: string;
  /** measuredAt es obligatorio: ninguna métrica sin hora (regla de oro del PRD). gpu/net solo al administrador. */
  metrics: MonitoredMetrics;
  at: string;
}

/** Cambio de estado de un servidor (derivado de métricas/heartbeat o editado por REST). */
export interface BuildingStateMessage {
  type: "building.state";
  buildingId: string;
  state: ServerState;
  at: string;
}

export interface AlertCreatedMessage {
  type: "alert.created";
  alert: Alert;
}

export interface AlertResolvedMessage {
  type: "alert.resolved";
  alertId: string;
}

/** El mundo cambió de estructura (CRUD por REST): el cliente vuelve a pedir snapshot. */
export interface WorldChangedMessage {
  type: "world.changed";
  at: string;
}

/** Cambio de estado del connector de un edificio (alta, heartbeat, caída, revocación). */
export interface ConnectorStatusMessage {
  type: "connector.status";
  buildingId: string;
  connector: ConnectorInfo | null;
  at: string;
}

export interface PongMessage {
  type: "pong";
  at: string;
}

export type ServerMessage =
  | SnapshotMessage
  | AgentStateMessage
  | MetricsMessage
  | BuildingStateMessage
  | AlertCreatedMessage
  | AlertResolvedMessage
  | WorldChangedMessage
  | ConnectorStatusMessage
  | PongMessage;

// --- Mensajes del cliente: solo ping. El resto de acciones van por REST. ---

export interface PingMessage {
  type: "ping";
}

export type ClientMessage = PingMessage;

// --- Ingesta (POST /api/ingest/*): la usarán el connector (Fase 3) y el lector de Hermes ---

export interface AgentStateEvent {
  agentId: string;
  state: AgentState;
  task?: string | null;
  tokensToday?: number;
  at?: string; // por defecto: hora de recepción
}

export interface MetricsEvent {
  buildingId: string;
  metrics: BuildingMetrics; // measuredAt obligatorio
}

// --- Connectors (Fase 3, docs/IMPLEMENTATION.md §7) — REST con sesión de Access ---

/** POST /api/connectors/token { buildingId } → token de un solo uso, válido 10 min. */
export interface ConnectorTokenRequest {
  buildingId: string;
}
export interface ConnectorTokenResponse {
  token: string; // se muestra una sola vez; en D1 solo queda su hash
  expiresAt: string;
  /** Comando listo para copiar en el servidor: el instalador (servicio systemd), sin secretos aparte del token de un uso. */
  installCommand: string;
}

/** PATCH /api/buildings/:id/terminal { enabled } → habilita/deshabilita la terminal PTY completa. */
export interface TerminalToggleRequest {
  enabled: boolean;
}

/** GET /api/audit?buildingId=…&limit=… → registro de auditoría (más reciente primero). */
export interface AuditEntry {
  id: string;
  buildingId: string;
  sessionId: string | null;
  actor: string; // email de Access, o "dev" en local
  kind:
    | "terminal.open"
    | "terminal.close"
    | "command"
    | "connector.register"
    | "connector.revoke"
    | "terminal.toggle"
    // Sesiones de administrador (building_id "_auth") y borrado de servidores (Fase 4).
    | "auth.login"
    | "auth.fail"
    | "auth.logout"
    | "auth.lockout"
    | "building.delete"
    // Fase 5: acciones de administración y ajustes por servidor.
    | "action.request"
    | "action.result"
    | "settings.update"
    | "permission.update"
    // Fase 10: gestión y rechazo de claves de agente.
    | "key.create"
    | "key.revoke"
    | "key.pty.grant"
    | "key.pty.revoke"
    | "key.reject"
    // Parte A: tareas a agentes (el detalle nunca lleva instrucciones ni resultados).
    | "task.create"
    | "task.cancel"
    | "task.result";
  mode: TerminalMode | null;
  /** Comando o línea enviada (descifrado al servirse; en D1 se guarda cifrado con AES-GCM). */
  detail: string | null;
  createdAt: string;
}

// --- Terminal web (WebSocket /ws/terminal?buildingId=…, con sesión de Access) ---

/**
 * readonly: solo comandos de la allowlist, ejecutados sin PTY (por defecto).
 * pty: terminal completa; exige terminalEnabled en el edificio y confirmación explícita por sesión.
 */
export const TERMINAL_MODES = ["readonly", "pty"] as const;
export type TerminalMode = (typeof TERMINAL_MODES)[number];

/** Comandos permitidos en modo solo lectura (el connector y el Worker los validan los dos). */
export const READONLY_COMMANDS = [
  "uptime",
  "df -h",
  "free -m",
  "uname -a",
  "ps aux --sort=-%cpu | head -n 15",
  "docker ps",
  "docker stats --no-stream",
  "systemctl --failed",
  "journalctl -n 50 --no-pager",
  "hermes status",
] as const;
export type ReadonlyCommand = (typeof READONLY_COMMANDS)[number];

export type TerminalClientMessage =
  | { type: "term.open"; mode: TerminalMode; cols: number; rows: number; confirm?: boolean }
  | { type: "term.exec"; command: string } // solo modo readonly
  | { type: "term.input"; b64: string } // solo modo pty
  | { type: "term.resize"; cols: number; rows: number }
  | { type: "term.close" };

export type TerminalServerMessage =
  | { type: "term.ready"; sessionId: string; mode: TerminalMode; allowlist: readonly string[]; idleTimeoutSec: number }
  | { type: "term.output"; b64: string }
  | { type: "term.exit"; code: number | null; reason: string }
  | { type: "term.error"; message: string };

// --- Fase 4: vista pública y sesión de administrador (docs/IMPLEMENTATION.md §5 y §8) ---
//
// La proyección pública se construye en el SERVIDOR con lista blanca: solo existen los campos de
// abajo, así que nada sensible puede salir por descuido (nombres, hosts, métricas, tareas, alertas,
// ids reales, modelos, tokens). Los ids son opacos (derivados con HMAC): no revelan los reales.

/** Estado visible por el público: sin distinguir salud ni errores. */
export const PUBLIC_AGENT_STATES = ["working", "idle", "offline"] as const;
export type PublicAgentState = (typeof PUBLIC_AGENT_STATES)[number];

export interface PublicAgent {
  id: string; // opaco
  sprite: SpriteRef;
  state: PublicAgentState; // thinking → working; error → idle
}

export interface PublicFloor {
  id: string; // opaco
  kind: FloorKind;
  position: number;
  capacity: number;
  agents: PublicAgent[];
}

export interface PublicBuilding {
  id: string; // opaco
  /** Etiqueta genérica ("Servidor 1"…), nunca el nombre ni el host reales. */
  label: string;
  skin: Pick<BuildingSkin, "facadeColor" | "accentColor" | "timeOfDay" | "style">;
  /** true = el servidor está en línea (cualquier salud); false = sin conexión. */
  online: boolean;
  floors: PublicFloor[];
}

export interface PublicWorld {
  buildings: PublicBuilding[];
}

/** Único mensaje de /ws/public (además del pong): cada cambio visible reenvía el mundo público entero. */
export interface PublicSnapshotMessage {
  type: "public.snapshot";
  world: PublicWorld;
}

export type PublicServerMessage = PublicSnapshotMessage | PongMessage;

/** Cabecera obligatoria en las peticiones que modifican datos (junto a SameSite=Strict y la comprobación de Origin). */
export const CLIENT_HEADER = "X-AC-Client";
export const CLIENT_HEADER_VALUE = "web";

export interface LoginRequest {
  username: string;
  password: string;
}

/** GET /api/auth/me (pública) y respuesta de POST /api/auth/login. */
export interface AuthState {
  authenticated: boolean;
  /** Solo si authenticated. */
  username?: string;
  /** Caducidad de la sesión (ISO 8601), solo si authenticated. */
  expiresAt?: string;
}

/** Roles de un socket/petición: lo fija el Worker, nunca el cliente. */
export type Role = "public" | "admin";

/** Fuente de datos del frontend: el mismo componente sirve para el demo y para la API. */
export type WorldSourceKind = "demo" | "api";
export type ConnectionStatus = "demo" | "connecting" | "live" | "reconnecting" | "error";
