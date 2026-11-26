// Protocolo en vivo de agents.city (docs/IMPLEMENTATION.md §5).
// Compartido por el Worker (worker/) y el frontend (src/): un único sitio para los mensajes.
import type { AgentState, BuildingMetrics, ServerState, World } from "./types";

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
  /** measuredAt es obligatorio: ninguna métrica sin hora (regla de oro del PRD). */
  metrics: BuildingMetrics;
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

/** Fuente de datos del frontend: el mismo componente sirve para el demo y para la API. */
export type WorldSourceKind = "demo" | "api";
export type ConnectionStatus = "demo" | "connecting" | "live" | "reconnecting" | "error";
