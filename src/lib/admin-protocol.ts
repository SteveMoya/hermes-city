// Contrato de la Fase 5 (administración de servidores, notificaciones). Es la ÚNICA fuente de
// verdad compartida entre el connector (Go, que replica estas formas), el Worker y la interfaz.
// Solo tipos y constantes: sin lógica ni dependencias. «Nada de métricas inventadas»: todo estado
// lleva `measuredAt` (ISO 8601 UTC).

/* ------------------------------------------------------------------ */
/* Acciones (lista cerrada: nada de shell libre)                       */
/* ------------------------------------------------------------------ */

export const SERVER_ACTIONS = ["updates.check", "updates.apply", "av.scan", "reboot", "proc.list", "proc.signal", "connector.update", "clamav.install", "cache.clean", "shutdown", "crowdsec.install", "crowdsec.refresh", "crowdsec.enroll"] as const;
export type ServerAction = (typeof SERVER_ACTIONS)[number];

/** Acciones que exigen confirmar escribiendo el nombre del servidor (campo `confirm` del POST). */
export const CONFIRMED_ACTIONS: readonly ServerAction[] = ["updates.apply", "reboot", "proc.signal", "connector.update", "clamav.install", "cache.clean", "shutdown", "crowdsec.install", "crowdsec.enroll"];

/**
 * Acciones INTERNAS del canal de almacenamiento. Viajan por el socket como `action`, pero no se
 * registran en D1 ni se auditan (salvo `storage.write`, que el Worker audita antes de despachar);
 * su resultado vuelve en el mismo mensaje `action.result` con `data`.
 */
export const STORAGE_ACTIONS = ["storage.audit", "storage.list", "storage.read", "storage.text", "storage.write", "storage.remove"] as const;
export type StorageAction = (typeof STORAGE_ACTIONS)[number];

/** Lo que el Worker puede mandar al connector: acciones de la lista cerrada o del canal de almacenamiento. */
export type WireAction = ServerAction | StorageAction;

export const PROCESS_SIGNALS = ["TERM", "KILL", "HUP"] as const;
export type ProcessSignal = (typeof PROCESS_SIGNALS)[number];

export interface ActionArgs {
  /** proc.signal: PID destino (entero > 1). */
  pid?: number;
  /** proc.signal: señal permitida. */
  signal?: ProcessSignal;
  /** av.scan: subconjunto de las rutas permitidas por el connector (opcional; por defecto todas). */
  paths?: string[];
  /**
   * crowdsec.enroll: clave de inscripción de la CrowdSec Console. Es un SECRETO: viaja al connector,
   * pero el Worker solo guarda y audita su forma redactada («…» + los 4 últimos caracteres).
   */
  key?: string;
}

/**
 * Formato admitido para la clave de inscripción de la CrowdSec Console. La documentación oficial no
 * publica uno (https://docs.crowdsec.net/docs/cscli/cscli_console_enroll, «YOUR-ENROLL-KEY»): esto es
 * una lista blanca conservadora que cubre las claves que entrega la Console (letras minúsculas y dígitos)
 * sin dejar pasar nada que `cscli` pueda leer como opción (empieza por letra o dígito) ni caracteres de
 * shell. El connector (Go) y el helper (sh) aplican la MISMA regla.
 */
export const CROWDSEC_ENROLL_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{9,63}$/;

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

/** Alerta de CrowdSec (`cscli alerts list -o json`), ya acotada y saneada por el connector. */
export interface CrowdSecAlert {
  id: number;
  scenario: string;
  /** IP o rango de origen (o el valor de la alerta si su ámbito no es una IP). */
  sourceIp: string;
  /** Código de país ISO (si CrowdSec lo resolvió). */
  sourceCountry: string | null;
  createdAt: string;
  eventsCount: number | null;
}

/** Decisión activa de CrowdSec (`cscli decisions list -o json`): IP o rango bloqueado y por qué. */
export interface CrowdSecDecision {
  id: number;
  /** IP o rango (según `scope`). */
  value: string;
  /** p. ej. `ban` o `captcha`. */
  type: string;
  /** p. ej. `Ip` o `Range`. */
  scope: string;
  /** Tiempo restante tal como lo da cscli (p. ej. `3h59m12s`). */
  duration: string;
  /** p. ej. `crowdsec`, `cscli` o `CAPI`. */
  origin: string;
  scenario: string | null;
}

/** Como mucho 50 alertas y 100 decisiones (las más recientes que devuelve cscli). */
export const CROWDSEC_MAX_ALERTS = 50;
export const CROWDSEC_MAX_DECISIONS = 100;

export interface CrowdSecState {
  /** false si `cscli` no está: se dice, no se inventan alertas. */
  installed: boolean;
  version: string | null;
  alerts: CrowdSecAlert[];
  decisions: CrowdSecDecision[];
  measuredAt: string;
}

export type StateKind = "updates" | "security" | "processes" | "crowdsec";
export type StateOf<K extends StateKind> = K extends "updates" ? UpdatesState : K extends "security" ? SecurityState : K extends "crowdsec" ? CrowdSecState : ProcessesState;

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

/* ------------------------------------------------------------------ */
/* Almacenamiento (canal síncrono del connector, sin D1)                */
/* ------------------------------------------------------------------ */
// El connector solo opera dentro de los directorios declarados con `--allow-files=<dirs>`; escribir
// exige además `--allow-files-write`. La comprobación de rutas vive en el connector (rutas resueltas
// y prefijo real), no aquí: el Worker y la interfaz son intermediarios.

/** Límite de la descarga que devuelve `storage.read` (base64). */
export const STORAGE_MAX_READ_BYTES = 4 * 1024 * 1024;
/** Límite del editor rápido: por encima de esto no es un fichero de configuración. */
export const STORAGE_MAX_TEXT_BYTES = 256 * 1024;

export const STORAGE_OPS = ["audit", "list", "read", "text", "write", "remove"] as const;
export type StorageOp = (typeof STORAGE_OPS)[number];

export interface StorageUsage {
  /** Punto de montaje medido (normalmente `/`). */
  mount: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  measuredAt: string;
}

export interface StorageDirSize {
  path: string;
  bytes: number;
}

export interface StorageEntry {
  name: string;
  /** Ruta absoluta ya resuelta (el conector comprueba que sigue dentro de sus raíces). */
  path: string;
  dir: boolean;
  /** null en directorios. */
  sizeBytes: number | null;
  /** ISO 8601 UTC, o null si no se pudo leer. */
  modifiedAt: string | null;
}

export interface StorageAudit {
  usage: StorageUsage;
  /** Mayores directorios (≤ 10), de mayor a menor. */
  topDirs: StorageDirSize[];
  /** Mayores ficheros (≤ 20), de mayor a menor. */
  biggestFiles: StorageEntry[];
  /** Raíces declaradas al instalar; vacío si el connector no se inició con --allow-files. */
  roots: string[];
  measuredAt: string;
}

export interface StorageListing {
  path: string;
  /** null en la raíz declarada. */
  parent: string | null;
  entries: StorageEntry[];
  measuredAt: string;
}

export interface StorageDownload {
  path: string;
  /** Contenido en base64 (≤ STORAGE_MAX_READ_BYTES). */
  base64: string;
  sizeBytes: number;
}

export interface StorageText {
  path: string;
  text: string;
  sizeBytes: number;
  modifiedAt: string | null;
  /** true si el fichero no parece texto: no se devuelve contenido y el editor no se ofrece. */
  binary: boolean;
}

export interface StorageRemoved {
  /** Rutas borradas (las mismas que se pidieron, ya limpias y dentro de las raíces). */
  removed: string[];
  removedAt: string;
}

export interface StorageWritten {
  path: string;
  bytesWritten: number;
  /** Copia previa `.bak` (el editor la deja; subir un fichero nuevo no genera copia). */
  backupPath: string | null;
  writtenAt: string;
}

export type StorageRequest =
  | { op: "audit" }
  | { op: "list"; path: string }
  | { op: "read"; path: string }
  | { op: "text"; path: string }
  | { op: "write"; path: string; base64: string; backup?: boolean; confirm?: string }
  /** Borrado definitivo: ficheros y carpetas (una carpeta se lleva su contenido). */
  | { op: "remove"; paths: string[]; confirm?: string };

export type StorageResponse =
  | { op: "audit"; audit: StorageAudit }
  | { op: "list"; listing: StorageListing }
  | { op: "read"; file: StorageDownload }
  | { op: "text"; text: StorageText }
  | { op: "write"; written: StorageWritten }
  | { op: "remove"; removed: StorageRemoved };

export interface ServerSettings {
  /** Actualiza solo, con el connector, a la hora indicada. Desactivado por defecto. */
  autoUpdate: boolean;
  /** Hora local del servidor (0-23) a la que corre la actualización automática. */
  autoUpdateHour: number;
}

export const DEFAULT_SERVER_SETTINGS: ServerSettings = { autoUpdate: false, autoUpdateHour: 4 };

/** Lo que el connector puede hacer en su servidor. En modo gestionado lo fija el panel. */
export interface ConnectorPermissions {
  /** Acciones de administración (procesos, actualizaciones, antivirus, reinicio). */
  allowActions: boolean;
  /** Terminal completa. Para abrirla hace falta además `terminalEnabled` en el servidor. */
  allowPty: boolean;
  /** Tareas a los perfiles de Hermes (`hermes kanban`). No depende de las acciones. */
  allowTasks: boolean;
  /** Carpetas abiertas al almacenamiento; `["/"]` es todo el sistema. Exige `allowActions`. */
  fileRoots: string[];
  /** Escribir dentro de `fileRoots`. */
  filesWrite: boolean;
}

export interface ServerCapabilities extends ConnectorPermissions {
  /** true: los permisos se cambian desde el panel. false: los fija el host (`--locked` o connector antiguo). */
  managed: boolean;
  packageManager: PackageManager | null;
  clamav: boolean;
  /** CrowdSec instalado (`cscli` en el PATH o /etc/crowdsec). Un Worker anterior no lo envía. */
  crowdsec?: boolean;
}

/** Respuesta de GET /api/buildings/:id/admin. */
export interface ServerAdminBundle {
  buildingId: string;
  capabilities: ServerCapabilities;
  settings: ServerSettings;
  updates: UpdatesState | null;
  security: SecurityState | null;
  processes: ProcessesState | null;
  /** Último estado de CrowdSec medido. Un Worker anterior no lo envía. Solo administración: nunca llega a la vista pública. */
  crowdsec?: CrowdSecState | null;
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
  "permission.changed",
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
  /** Solo connector >= CROWDSEC_MIN_VERSION; si falta, vale false. */
  crowdsec?: boolean;
  /** Permisos gestionados. Un connector anterior no los envía: faltan, no valen `false`. */
  managed?: boolean;
  allowPty?: boolean;
  /** Solo connector >= TASKS_MIN_VERSION. */
  allowTasks?: boolean;
  fileRoots?: string[];
  filesWrite?: boolean;
}

/** connector → Worker */
export type ConnectorActionMessage =
  | { type: "state"; kind: "updates"; data: UpdatesState }
  | { type: "state"; kind: "security"; data: SecurityState }
  | { type: "state"; kind: "processes"; data: ProcessesState }
  | { type: "state"; kind: "crowdsec"; data: CrowdSecState }
  | {
      type: "action.result";
      actionId: string;
      status: "ok" | "failed" | "rejected";
      summary: string;
      /** Solo en el canal de almacenamiento: carga útil de `storage.list`/`read`/`text`/`audit`/`write`. */
      data?: StorageResponse;
    }
  | {
      /** El connector vuelve a anunciar sus capacidades (p. ej. tras instalar ClamAV) sin reconectar. */
      type: "capabilities";
      data: HelloActionsFields;
    };

/** Worker → connector */
export type WorkerActionMessage =
  | { type: "action"; actionId: string; action: WireAction; args: ActionArgs | StorageRequest | null }
  | { type: "settings"; autoUpdate: boolean; autoUpdateHour: number }
  /**
   * Solo en modo gestionado. El connector responde `capabilities` y `action.result` con el mismo id.
   * A un connector anterior a TASKS_MIN_VERSION se le envía sin `allowTasks`.
   */
  | { type: "permissions.set"; actionId: string; permissions: ConnectorPermissions | Omit<ConnectorPermissions, "allowTasks"> }
  /** Solo SIN modo gestionado (connector >= REINSTALL_MIN_VERSION). Responde `action.result` y se reinicia. */
  | { type: "connector.reinstall"; actionId: string };

/* ------------------------------------------------------------------ */
/* REST de administración (solo administrador, con X-AC-Client y Origin) */
/* ------------------------------------------------------------------ */
//
//   GET  /api/buildings/:id/admin              → ServerAdminBundle
//   POST /api/buildings/:id/actions            {action, args?, confirm?} → 202 { action: ActionRecord }
//        409 connector sin conexión o sin allowActions; 422 argumentos inválidos o `confirm` distinto
//        del nombre del edificio en las acciones de CONFIRMED_ACTIONS; 429 ya hay una acción en curso.
//   GET  /api/buildings/:id/actions/:actionId  → ActionRecord
//   PUT  /api/buildings/:id/permissions        PermissionsUpdateRequest → { capabilities: ServerCapabilities }
//        Solo una persona (nunca una clave de agente). Si abre algo exige `confirm` (422) y `password`
//        (403, o 429 tras demasiados intentos); 409 sin conexión o con los permisos fijados por el host.
//   POST /api/buildings/:id/reinstall          ReinstallRequest → ReinstallResponse
//        Pasa a gestionado un servidor instalado con una versión anterior. Solo una persona, siempre con
//        `confirm` (422) y `password` (403/429); 409 sin conexión, ya gestionado o con las acciones apagadas.
//   POST /api/buildings/:id/storage            StorageRequest → StorageResponse
//        (auditoría de espacio, explorador, descarga, editor y subida; el connector acota las rutas)
//   PUT  /api/buildings/:id/settings           ServerSettings → ServerSettings
//   GET  /api/notifications?unread=1&limit=50  → NotificationList
//   POST /api/notifications/read               {ids?: string[], all?: boolean} → NotificationList
//   POST /api/notifications/clear-read         {} → NotificationList (borra las leídas)
//
// Las acciones y los ajustes se auditan; marcar leídas y borrar las leídas no (son avisos del propio panel).
// Nada de esto llega a la vista pública.

/** Una acción sin respuesta pasado este plazo se marca `timeout`. */
export const ACTION_TIMEOUT_MS: Record<ServerAction, number> = {
  "updates.check": 120_000,
  "updates.apply": 1_800_000,
  "av.scan": 1_800_000,
  reboot: 30_000,
  "proc.list": 15_000,
  "proc.signal": 15_000,
  "connector.update": 300_000,
  "clamav.install": 900_000,
  "cache.clean": 120_000,
  // Como reboot: el connector responde ok ANTES de apagar, así que la respuesta llega en segundos.
  shutdown: 30_000,
  // Añade el repositorio firmado, instala el motor y el bouncer: como clamav.install.
  "crowdsec.install": 900_000,
  "crowdsec.refresh": 60_000,
  "crowdsec.enroll": 60_000,
};

/** Primera versión del connector (y de su helper) que sabe reinstalarse desde el panel. */
export const REINSTALL_MIN_VERSION = "v0.9.0";

/** Primera versión del connector (y de su helper) que sabe apagar el servidor (`shutdown`). */
export const SHUTDOWN_MIN_VERSION = "v0.11.0";

/** Primera versión del connector (y de su helper) que sabe instalar y leer CrowdSec (`crowdsec.*`). */
export const CROWDSEC_MIN_VERSION = "v0.11.0";

/** Cuerpo de POST /api/buildings/:id/reinstall. */
export interface ReinstallRequest {
  confirm: string;
  password?: string;
}

/** `update-required`: antes hay que pedir `connector.update` y esperar a que vuelva con la versión nueva. */
export interface ReinstallResponse {
  status: "restarting" | "update-required";
}

/** Cuerpo de PUT /api/buildings/:id/permissions. `confirm` y `password` solo cuentan si se abre algo. */
export interface PermissionsUpdateRequest {
  permissions: ConnectorPermissions;
  confirm?: string;
  password?: string;
}
