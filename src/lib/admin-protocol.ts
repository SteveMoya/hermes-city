// Contrato de la Fase 5 (administración de servidores, notificaciones). Es la ÚNICA fuente de
// verdad compartida entre el connector (Go, que replica estas formas), el Worker y la interfaz.
// Solo tipos y constantes: sin lógica ni dependencias. «Nada de métricas inventadas»: todo estado
// lleva `measuredAt` (ISO 8601 UTC).

/* ------------------------------------------------------------------ */
/* Acciones (lista cerrada: nada de shell libre)                       */
/* ------------------------------------------------------------------ */

export const SERVER_ACTIONS = ["updates.check", "updates.apply", "av.scan", "reboot", "proc.list", "proc.signal", "connector.update"] as const;
export type ServerAction = (typeof SERVER_ACTIONS)[number];

/** Acciones que exigen confirmar escribiendo el nombre del servidor (campo `confirm` del POST). */
export const CONFIRMED_ACTIONS: readonly ServerAction[] = ["updates.apply", "reboot", "proc.signal", "connector.update"];

export const PROCESS_SIGNALS = ["TERM", "KILL", "HUP"] as const;
export type ProcessSignal = (typeof PROCESS_SIGNALS)[number];

export interface ActionArgs {
  /** proc.signal: PID destino (entero > 1). */
  pid?: number;
  /** proc.signal: señal permitida. */
  signal?: ProcessSignal;
  /** av.scan: subconjunto de las rutas permitidas por el connector (opcional; por defecto todas). */
  paths?: string[];
}

export type PackageManager = "apt" | "dnf" | "pacman";

/* ------------------------------------------------------------------ */
/* Estado medido (lo reporta el connector)                              */
/* ------------------------------------------------------------------ */

export interface PendingUpdate {
  name: string;
  from: string | null;
  to: string;
}

export interface UpdatesState {
  manager: PackageManager;
  pending: PendingUpdate[];
  count: number;
  /** null si el gestor no distingue actualizaciones de seguridad. */
  securityCount: number | null;
  rebootRequired: boolean;
  measuredAt: string;
}

export interface InfectedFile {
  path: string;
  signature: string;
}

export interface ScanResult {
  startedAt: string;
  finishedAt: string;
  scannedFiles: number;
  infected: InfectedFile[];
  paths: string[];
}

export interface SecurityState {
  engine: "clamav";
  /** false si `clamscan` no está instalado: se dice, no se inventa un resultado. */
  available: boolean;
  lastScan: ScanResult | null;
  measuredAt: string;
}

export interface ProcessInfo {
  pid: number;
  name: string;
  user: string;
  /** % de CPU desde la muestra anterior; null en la primera muestra. */
  cpuPercent: number | null;
  memBytes: number;
  /** Línea de comandos truncada (≤ 200) y con secretos redactados por el connector. */
  cmd: string;
}

export interface ProcessesState {
  /** Ordenados por uso de CPU y memoria, como mucho 100. */
  processes: ProcessInfo[];
  measuredAt: string;
}

export type StateKind = "updates" | "security" | "processes";
export type StateOf<K extends StateKind> = K extends "updates" ? UpdatesState : K extends "security" ? SecurityState : ProcessesState;

/* ------------------------------------------------------------------ */
/* Acciones registradas y ajustes                                       */
/* ------------------------------------------------------------------ */

export const ACTION_STATUSES = ["pending", "running", "ok", "failed", "timeout", "rejected"] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

export interface ActionRecord {
  id: string;
  buildingId: string;
  action: ServerAction;
  args: ActionArgs | null;
  status: ActionStatus;
  requestedAt: string;
  finishedAt: string | null;
  /** Resumen legible (≤ 300 caracteres, sin secretos). */
  summary: string | null;
}

export interface ServerSettings {
  /** Actualiza solo, con el connector, a la hora indicada. Desactivado por defecto. */
  autoUpdate: boolean;
  /** Hora local del servidor (0-23) a la que corre la actualización automática. */
  autoUpdateHour: number;
}

export const DEFAULT_SERVER_SETTINGS: ServerSettings = { autoUpdate: false, autoUpdateHour: 4 };

export interface ServerCapabilities {
  /** El connector se registró con `--allow-actions`. */
  allowActions: boolean;
  packageManager: PackageManager | null;
  clamav: boolean;
}

/** Respuesta de GET /api/buildings/:id/admin. */
export interface ServerAdminBundle {
  buildingId: string;
  capabilities: ServerCapabilities;
  settings: ServerSettings;
  updates: UpdatesState | null;
  security: SecurityState | null;
  processes: ProcessesState | null;
  /** Las 20 últimas, de la más reciente a la más antigua. */
  actions: ActionRecord[];
}

/* ------------------------------------------------------------------ */
/* Notificaciones (campanita)                                           */
/* ------------------------------------------------------------------ */

export const NOTIFICATION_KINDS = [
  "updates.available",
  "updates.applied",
  "security.infected",
  "security.scan_failed",
  "server.offline",
  "server.online",
  "server.reboot_required",
  "action.failed",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export type NotificationSeverity = "info" | "warn" | "critical";

export interface AppNotification {
  id: string;
  buildingId: string;
  buildingName: string;
  kind: NotificationKind;
  severity: NotificationSeverity;
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
}

/** Respuesta de GET /api/notifications. */
export interface NotificationList {
  notifications: AppNotification[];
  unreadCount: number;
}

/* ------------------------------------------------------------------ */
/* Cable connector ↔ Worker (JSON por /ws/connector)                    */
/* ------------------------------------------------------------------ */

/** Campos NUEVOS del mensaje `hello` del connector. */
export interface HelloActionsFields {
  allowActions: boolean;
  packageManager: PackageManager | null;
  clamav: boolean;
}

/** connector → Worker */
export type ConnectorActionMessage =
  | { type: "state"; kind: "updates"; data: UpdatesState }
  | { type: "state"; kind: "security"; data: SecurityState }
  | { type: "state"; kind: "processes"; data: ProcessesState }
  | { type: "action.result"; actionId: string; status: "ok" | "failed" | "rejected"; summary: string };

/** Worker → connector */
export type WorkerActionMessage =
  | { type: "action"; actionId: string; action: ServerAction; args: ActionArgs | null }
  | { type: "settings"; autoUpdate: boolean; autoUpdateHour: number };

/* ------------------------------------------------------------------ */
/* REST de administración (solo administrador, con X-AC-Client y Origin) */
/* ------------------------------------------------------------------ */
//
//   GET  /api/buildings/:id/admin              → ServerAdminBundle
//   POST /api/buildings/:id/actions            {action, args?, confirm?} → 202 { action: ActionRecord }
//        409 connector sin conexión o sin allowActions; 422 argumentos inválidos o `confirm` distinto
//        del nombre del edificio en las acciones de CONFIRMED_ACTIONS; 429 ya hay una acción en curso.
//   GET  /api/buildings/:id/actions/:actionId  → ActionRecord
//   PUT  /api/buildings/:id/settings           ServerSettings → ServerSettings
//   GET  /api/notifications?unread=1&limit=50  → NotificationList
//   POST /api/notifications/read               {ids?: string[], all?: boolean} → NotificationList
//
// Todas se auditan como el resto de mutaciones; nada de esto llega a la vista pública.

/** Una acción sin respuesta pasado este plazo se marca `timeout`. */
export const ACTION_TIMEOUT_MS: Record<ServerAction, number> = {
  "updates.check": 120_000,
  "updates.apply": 1_800_000,
  "av.scan": 1_800_000,
  reboot: 30_000,
  "proc.list": 15_000,
  "proc.signal": 15_000,
  "connector.update": 300_000,
};
