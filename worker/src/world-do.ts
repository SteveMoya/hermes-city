// Durable Object WorldRoom (IMPLEMENTATION §5): un objeto por mundo (idFromName(worldId)).
// - Estado en vivo en memoria (cargado de D1 en el primer uso).
// - WebSocket con la API de hibernación: snapshot al conectar, difusión de cambios, pong al ping.
// - La ingesta se difunde AL INSTANTE (requisito < 2 s) y se persiste en D1 por lotes (~10 s):
//   cada evento se guarda antes en el SQLite propio del objeto (tabla `pending`), así un
//   desalojo o una hibernación no pierde datos; al recargar se reaplica sobre lo leído de D1.
// - alarm(): vacía el lote pendiente y, cada 30 s, evalúa las reglas de alerta.
// Fase 3 (IMPLEMENTATION §7): el mismo objeto guarda los sockets de los connectors (por
// servidor) y las sesiones de terminal, y hace de relé navegador ⇄ connector:
// - heartbeat → métricas por la ruta de ingesta de siempre (measuredAt obligatorio) y
//   last_heartbeat; sin heartbeat > 90 s (CONNECTOR_HEARTBEAT_TIMEOUT_MS) → connector offline (alarma) y sus agentes de Hermes
//   pasan a offline. La regla heartbeat_missing sigue mirando la edad de la última métrica.
// - agentes de Hermes → altas/bajas en D1 (piso "Hermes") y estados por la ruta de ingesta.
// - terminal: solo lectura por allowlist o PTY (habilitada + confirmada); cada apertura,
//   cierre, comando y CADA Enter de la PTY se audita (detalle cifrado con AES-GCM) ANTES de
//   enviarse; si la auditoría falla, la entrada no se reenvía (T10, B2).
// - El tipo de cada socket lo fija el Worker con X-AC-Route (ws-route.ts): este objeto nunca
//   lo deduce de la URL (T10, B1).
// Fase 5 (administración): el connector reporta capacidades (hello), estado medido (state) y el
//   resultado de las acciones (action.result); el Worker le envía action y settings. Todo se guarda
//   en D1 (admin-db.ts), genera notificaciones (admin-rules.ts) y NUNCA entra en el mundo, en
//   /api/public/world ni en /ws/public. Una acción sin respuesta pasado su plazo se marca `timeout`
//   en cada alarma (cada ≤ 30 s) y de forma perezosa al leerla por REST.
import { DurableObject } from "cloudflare:workers";
import {
  KEY_EXEC_MAX_CONCURRENT,
  KEY_EXEC_TIMEOUT_MS,
  KEY_PTY_MAX_SESSIONS_PER_KEY,
  KEY_PTY_OPEN_TIMEOUT_MS,
  KEY_PTY_READ_MAX_BYTES,
  KEY_PTY_READ_MAX_WAIT_MS,
  type KeyExecResponse,
  type KeyPtyCloseResponse,
  type KeyPtyOpenResponse,
  type KeyPtyReadResponse,
  type KeyPtyWriteResponse,
} from "../../src/lib/key-terminal-protocol";
import {
  READONLY_COMMANDS,
  type Alert,
  type PongMessage,
  type PublicServerMessage,
  type PublicWorld,
  type ServerMessage,
  type TerminalServerMessage,
  type WorldSnapshot,
} from "../../src/lib/protocol";
import type { Agent, Building, BuildingMetrics, ConnectorStatus, MonitoredMetrics, ServerState, World } from "../../src/lib/types";
import type {
  ServerAction,
  ActionArgs,
  ConnectorPermissions,
  HelloActionsFields,
  ProcessesState,
  ServerCapabilities,
  ServerSettings,
  StorageOp,
  StorageRequest,
  StorageResponse,
} from "../../src/lib/admin-protocol";
import { describePermissions, permissionsExpand, versionAtLeast } from "../../src/lib/permissions";
import { isTerminalTask, nextTaskStatus, TASKS_MIN_VERSION, type TaskUpdate, type WorkerTaskMessage } from "../../src/lib/tasks-protocol";
import { D1AdminRepository } from "./admin-db";
import { D1TaskRepository } from "./tasks-db";
import {
  APPLIED_DEDUPE_MS,
  failureNotification,
  OFFLINE_NOTIFICATION,
  ONLINE_NOTIFICATION,
  securityNotifications,
  shouldNotifyOffline,
  successNotification,
  updatesNotifications,
  type NotificationBody,
} from "./admin-rules";
import { sealAuditRecord, type AuditInput } from "./audit";
import { D1ConnectorRepository } from "./connector-db";
import { metricsEventBody, metricsExtras, parseConnectorMessage, type ConnectorInbound, type ConnectorOutbound, type HermesSnapshot } from "./connector-protocol";
import { base64ToBytes, importAuditKey } from "./crypto";
import { derivedSecret } from "./derived";
import { projectPublicWorld } from "./public-world";
import {
  D1WorldRepository,
  type AgentStateWrite,
  type BuildingStateWrite,
  type PendingBatch,
  type WorldRepository,
} from "./db";
import type { Env } from "./env";
import { isStructural, offlineUpdates, planHermesUpsert, type HermesStateUpdate } from "./hermes";
import {
  attachmentOf,
  closeQuietly,
  connectorBuildingTag,
  connectorTag,
  jsonResponse,
  publicIpTag,
  sendJson,
  sessionTag,
  TAG_PUBLIC,
  TAG_TERMINAL,
  TAG_WORLD,
  terminalAttachment,
  terminalBuildingTag,
  terminalSessionTag,
  WS_OPEN,
  type ConnectorAttachment,
  type PublicAttachment,
  type TerminalAttachment,
  type WorldAttachment,
} from "./room-sockets";
import { agentKeyStatus, keyActor } from "./agent-keys";
import { D1AgentKeyRepository } from "./agent-keys-db";
import { BoundedOutput, CursorBuffer } from "./key-terminal";
import { buildingStateChanges, evaluateRules } from "./rules";
import {
  auditThenForward,
  flushLine,
  isLineState,
  isReadonlyCommand,
  newLineState,
  type LineState,
  parseTerminalClientMessage,
  ptyOpenError,
  TERMINAL_IDLE_TIMEOUT_SEC,
  TERMINAL_MAX_SESSION_MS,
} from "./terminal";
import { parseMetricsEvent, type NormalizedAgentStateEvent } from "./validation";
import { connectorSocketsToClose, resolveSocketRoute, socketTags, type SocketRoute } from "./ws-route";

export const RULES_INTERVAL_MS = 30_000;
export const FLUSH_INTERVAL_MS = 10_000;
/** Sin heartbeat durante más de esto, el connector pasa a offline (el connector late cada 30 s). */
export const CONNECTOR_HEARTBEAT_TIMEOUT_MS = 90_000;
/**
 * Presupuesto del plan gratuito: lo que no cambia de verdad (latido del connector, lastSeen/tokens de un
 * agente) se guarda en memoria y solo se persiste en D1 como mucho una vez en este intervalo.
 */
export const PERSIST_REFRESH_MS = 5 * 60_000;
/**
 * Límite de frecuencia por connector (ventana fija). Un connector sano manda ~1 latido cada 30 s, los
 * cambios de agentes y resultados de acciones: muy por debajo. Lo que excede se descarta SIN tocar D1 y,
 * si insiste, se corta el socket (cada mensaje cuesta cuota del plan gratuito aunque se descarte pronto).
 */
export const CONNECTOR_RATE_WINDOW_MS = 10_000;
export const CONNECTOR_CONTROL_LIMIT = 30;
/** Datos de terminal (pty.data / exec.output): más holgado porque la salida llega fragmentada. */
export const CONNECTOR_DATA_LIMIT = 1_500;
/** Mensajes descartados dentro de una ventana a partir de los cuales se cierra el socket (4008). */
export const CONNECTOR_FLOOD_CLOSE = 90;
/** Espera máxima de una lista de procesos pedida al connector. */
export const PROCESS_LIST_TIMEOUT_MS = 5_000;
/** Plazo para que el connector guarde, aplique y confirme un cambio de permisos. */
export const PERMISSIONS_TIMEOUT_MS = 15_000;
/** Reinstalar: el helper valida y reescribe la configuración (25 s como mucho en el connector). */
export const REINSTALL_TIMEOUT_MS = 30_000;
/**
 * Fase 7: espera máxima por operación del canal de almacenamiento (síncrono, sin D1). Las consultas
 * de un directorio o de un fichero son rápidas; el recorrido de la auditoría y la escritura (con su
 * copia `.bak`) llevan más. Por encima de esto el HTTP responde 504 y no se persiste nada.
 */
export const STORAGE_TIMEOUT_MS: Record<StorageOp, number> = {
  list: 30_000,
  text: 30_000,
  read: 60_000,
  audit: 120_000,
  write: 120_000,
  remove: 30_000,
};
/** Filas de `pending` por batch de D1. */
const FLUSH_CHUNK = 100;
/** Mensajes del cliente más largos que esto se ignoran (solo se espera {"type":"ping"}). */
const MAX_CLIENT_MESSAGE = 256;

// --- Fase 4: sockets públicos ---
/** Topes duros de la vista pública (un visitante no puede saturar el objeto). */
export const PUBLIC_MAX_SOCKETS = 200;
export const PUBLIC_MAX_PER_IP = 10;
/** Un socket público sin actividad (ni ping) durante esto se cierra. */
export const PUBLIC_IDLE_MS = 5 * 60_000;
/** Como mucho un public.snapshot por segundo, y solo si la proyección cambió. */
export const PUBLIC_PUSH_INTERVAL_MS = 1_000;
/** El único mensaje válido del cliente público es {"type":"ping"}: cualquier otro, y más largo que esto, se ignora. */
const MAX_PUBLIC_MESSAGE = 64;
const PUBLIC_RETRY_AFTER = "30";
/** Códigos de cierre propios (4xxx). */
export const CLOSE_SESSION_EXPIRED = 4002;
export const CLOSE_PUBLIC_IDLE = 4003;
export const CLOSE_SESSION_ENDED = 4004;

export type RoomResult = { ok: true; at: string } | { ok: false; status: 404 | 503; error: string };

/**
 * Fase 7: respuesta del canal síncrono de almacenamiento. 404 servidor desconocido, 409 sin connector
 * en línea / sin --allow-actions / negativa del connector, 502 respuesta inválida, 504 sin respuesta.
 */
/** Resultado de un comando de solo lectura pedido por una clave de agente (key-terminal-route.ts). */
export type KeyExecResult = { ok: true; response: KeyExecResponse } | { ok: false; status: 404 | 409 | 422 | 429 | 502 | 504; error: string };

/** Comando de solo lectura de una clave en curso: acumula la salida hasta `exec.exit`, error o tiempo máximo. */
interface KeyExecWaiter {
  buildingId: string;
  output: BoundedOutput;
  settle(end: { kind: "exit"; code: number | null; reason: string } | { kind: "error"; message: string }): void;
}

/**
 * Motivos de `exec.exit` sin código que manda el connector (connector/exec.go, `runCommand`): el
 * texto ES el contrato, igual que en la terminal web. Recorte de salida → la respuesta lo marca con
 * `truncated`; tiempo agotado → 504; cualquier otro motivo sin código → 502. Nunca un 200 «completo».
 */
const CONNECTOR_TRUNCATED_PREFIX = "salida truncada";
const CONNECTOR_TIMEOUT_PREFIX = "tiempo agotado";

/** Resultado de una operación de terminal completa pedida por una clave de agente. */
export type KeyPtyResult<T> = { ok: true; response: T } | { ok: false; status: 403 | 404 | 409 | 502 | 504; error: string };

/**
 * Sesión PTY de una clave de agente. No hay socket de navegador: el estado vive en memoria y se
 * copia al almacenamiento del objeto, para que la alarma y las revocaciones puedan cerrarla aunque el
 * objeto se haya descargado de memoria entre medias. La salida acumulada solo vive en memoria.
 */
interface KeyPtySession {
  sessionId: string;
  buildingId: string;
  /** Clave que la abrió: la ÚNICA que puede escribirla, leerla o cerrarla. */
  keyId: string;
  actor: string;
  /** Caducidad de la clave (ms): al pasar, la alarma cierra la sesión. */
  keyExpiresAt: number;
  cols: number;
  rows: number;
  /** El host confirmó `pty.opened`. */
  ready: boolean;
  openedAt: number;
  lastActivityAt: number;
  /** Línea en curso para auditar por líneas (mismo estado que la terminal web). */
  line: LineState;
}

/** Sesión de clave ya cerrada: se recuerda un rato para que su dueña lea el final y el motivo. */
interface KeyPtyTombstone {
  buildingId: string;
  keyId: string;
  reason: string;
  code: number | null;
  output: CursorBuffer;
  closedAt: number;
}

const KEY_PTY_TOMBSTONE_MS = 10 * 60_000;
const KEY_PTY_TOMBSTONE_MAX = 32;
const KEY_PTY_NOT_FOUND = "No existe la sesión de terminal";

function isKeyPtySession(value: unknown): value is KeyPtySession {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["sessionId"] === "string" &&
    typeof v["buildingId"] === "string" &&
    typeof v["keyId"] === "string" &&
    typeof v["actor"] === "string" &&
    typeof v["keyExpiresAt"] === "number" &&
    typeof v["cols"] === "number" &&
    typeof v["rows"] === "number" &&
    typeof v["ready"] === "boolean" &&
    typeof v["openedAt"] === "number" &&
    typeof v["lastActivityAt"] === "number" &&
    isLineState(v["line"])
  );
}

/** Resultado de un cambio de permisos (permissions-route.ts): lo que confirmó el connector. */
export type PermissionsResult = { ok: true; capabilities: ServerCapabilities } | { ok: false; status: 404 | 409 | 429 | 502 | 504; error: string };
export type ReinstallResult = { ok: true } | { ok: false; status: 404 | 409 | 429 | 502 | 504; error: string };
export type StorageRequestResult = { ok: true; response: StorageResponse } | { ok: false; status: 404 | 409 | 502 | 504; error: string };

type PendingEntry = { kind: "agent"; data: AgentStateWrite } | { kind: "building_state"; data: BuildingStateWrite };

interface PendingRow extends Record<string, SqlStorageValue> {
  seq: number;
  kind: string;
  payload: string;
}

function findAgent(world: World, agentId: string): { agent: Agent; building: Building } | null {
  for (const building of world.buildings) {
    for (const floor of building.floors) {
      const agent = floor.agents.find((a) => a.id === agentId);
      if (agent) return { agent, building };
    }
  }
  return null;
}

function allAgents(world: World): Agent[] {
  return world.buildings.flatMap((b) => b.floors.flatMap((f) => f.agents));
}

/** Aplica una escritura pendiente al mundo en memoria (misma lógica que la ingesta). */
function applyEntry(world: World, entry: PendingEntry): void {
  if (entry.kind === "agent") {
    const found = findAgent(world, entry.data.agentId);
    if (!found) return;
    found.agent.state = entry.data.state;
    found.agent.task = entry.data.task;
    found.agent.lastSeenAt = entry.data.at;
    if (entry.data.tokensToday !== undefined) found.agent.tokensToday = entry.data.tokensToday;
  } else {
    const building = world.buildings.find((b) => b.id === entry.data.buildingId);
    if (building) building.state = entry.data.state;
  }
}

export class WorldRoom extends DurableObject<Env> {
  private readonly repo: WorldRepository;
  private world: World | null = null;
  private openAlerts: Alert[] = [];
  /** agentId → ISO desde el que está en error. */
  private errorSince: Record<string, string> = {};
  private loading: Promise<void> | null = null;
  private flushing: Promise<void> | null = null;
  private nextRulesAt = 0;
  private readonly connectors: D1ConnectorRepository;
  private readonly admin: D1AdminRepository;
  /** Servidores de los que ya se avisó «sin conexión» (evita una consulta a D1 por alarma). */
  private readonly offlineNotified = new Set<string>();
  /** Primera vez que esta sala vio caído a un servidor sin latido conocido (memoria). */
  private readonly offlineSeenAt = new Map<string, number>();
  /** Última instantánea de Hermes pendiente por servidor (se procesan en serie, la más nueva gana). */
  private readonly hermesLatest = new Map<string, HermesSnapshot>();
  private hermesDraining: Promise<void> | null = null;
  /** Cola por sesión de terminal: el orden de la entrada se respeta aunque haya awaits (auditoría). */
  private readonly terminalChains = new Map<string, Promise<void>>();
  /** Comandos de solo lectura de claves de agente en curso, por id de sesión (memoria). */
  private readonly keyExecs = new Map<string, KeyExecWaiter>();
  /** Sesiones PTY vivas de claves de agente, por id de sesión (memoria + tabla `key_pty_sessions`). */
  private readonly keyPtys = new Map<string, KeyPtySession>();
  private readonly keyPtyOutput = new Map<string, CursorBuffer>();
  private readonly keyPtyOpening = new Map<string, (result: { ok: true } | { ok: false; message: string }) => void>();
  private readonly keyPtyWaiters = new Map<string, Set<() => void>>();
  private readonly keyPtyClosed = new Map<string, KeyPtyTombstone>();
  /** `allowPty` del último hello de cada connector (memoria; si falta se lee de D1). */
  private readonly allowPtyMemo = new Map<string, boolean>();
  /** Proyección pública vigente (se invalida con cada cambio del mundo). */
  private publicMemo: { world: PublicWorld; json: string } | null = null;
  private publicSecret: Promise<string> | null = null;
  /** JSON de la última proyección enviada a los sockets públicos (solo se reenvía si cambia). */
  private publicLastJson: string | null = null;
  private publicLastPushAt = 0;
  private publicTimer: ReturnType<typeof setTimeout> | null = null;
  private publicPushSeq = 0;
  // --- Presupuesto del plan gratuito: estado EN MEMORIA que no se guarda en D1 ---
  /** Última medición por servidor (las métricas no se persisten: las da el servidor en cada latido). */
  private readonly metricsMemo = new Map<string, MonitoredMetrics>();
  /** Último latido por connector (memoria); a D1 solo se persiste cada PERSIST_REFRESH_MS. */
  private readonly heartbeatMemo = new Map<string, string>();
  private readonly connectorPersisted = new Map<string, { status: string; at: number }>();
  /** Última vez que se persistió el estado de cada agente (para no escribir lastSeen/tokens a cada latido). */
  private readonly agentPersistedAt = new Map<string, number>();
  private readonly processesMemo = new Map<string, ProcessesState>();
  private readonly processWaiters = new Map<string, Array<(state: ProcessesState) => void>>();
  /** Fase 7: peticiones síncronas de almacenamiento esperando su `action.result` (por id de acción). */
  private readonly storageWaiters = new Map<string, (message: Extract<ConnectorInbound, { type: "action.result" }>) => void>();
  /** ids de acciones efímeras (proc.list): su resultado no toca D1. */
  private readonly ephemeralActions = new Set<string>();
  /** Servidores con un cambio de permisos en curso. */
  private readonly permissionsBusy = new Set<string>();
  private readonly capsMemo = new Map<string, ServerCapabilities>();
  private readonly connectorRate = new Map<string, { start: number; control: number; data: number; dropped: number }>();
  /** D1 no respondió (p. ej. cupo diario agotado): se sirve la copia local del mundo. */
  private storageLimited = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.repo = new D1WorldRepository(env.DB);
    this.connectors = new D1ConnectorRepository(env.DB);
    this.admin = new D1AdminRepository(env.DB);
    void ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS pending (
           seq     INTEGER PRIMARY KEY AUTOINCREMENT,
           kind    TEXT NOT NULL,
           payload TEXT NOT NULL
         )`,
      );
      // Índice por kind: la limpieza de abajo corre en cada despertar y, sin él, recorre toda la cola
      // (cada fila recorrida cuenta en el cupo diario de filas leídas del plan gratuito).
      this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS pending_kind ON pending (kind)");
      // Copia local del último mundo cargado de D1: si D1 se agota, el objeto sigue sirviendo la vista.
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS world_cache (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, saved_at TEXT NOT NULL)`);
      // Sesiones PTY de claves de agente (entrega 3): sobreviven a que el objeto se descargue de memoria.
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS key_pty_sessions (session_id TEXT PRIMARY KEY, json TEXT NOT NULL)`);
      for (const row of this.ctx.storage.sql.exec<{ json: string } & Record<string, SqlStorageValue>>("SELECT json FROM key_pty_sessions").toArray()) {
        try {
          const session: unknown = JSON.parse(row.json);
          if (isKeyPtySession(session)) this.keyPtys.set(session.sessionId, session);
        } catch {
          // Fila ilegible: se ignora (el host cierra la PTY por inactividad).
        }
      }
      // Las métricas ya no se persisten: se descartan las que dejó la versión anterior.
      this.ctx.storage.sql.exec("DELETE FROM pending WHERE kind = 'metrics'");
    });
  }

  // --- Carga y estado ---

  private readPending(limit = Number.MAX_SAFE_INTEGER): Array<{ seq: number; entry: PendingEntry }> {
    const rows = this.ctx.storage.sql
      .exec<PendingRow>("SELECT seq, kind, payload FROM pending ORDER BY seq LIMIT ?", limit)
      .toArray();
    const out: Array<{ seq: number; entry: PendingEntry }> = [];
    for (const row of rows) {
      // El payload lo escribe solo este objeto; el kind decide la forma.
      const data: unknown = JSON.parse(row.payload);
      if (row.kind === "agent") out.push({ seq: row.seq, entry: { kind: "agent", data: data as AgentStateWrite } });
      else if (row.kind === "building_state") out.push({ seq: row.seq, entry: { kind: "building_state", data: data as BuildingStateWrite } });
    }
    return out;
  }

  private enqueue(entry: PendingEntry): void {
    this.ctx.storage.sql.exec("INSERT INTO pending (kind, payload) VALUES (?, ?)", entry.kind, JSON.stringify(entry.data));
  }

  /** Copia local (DO) del último mundo leído de D1, sin métricas ni estado en vivo. */
  private saveWorldCache(world: World, alerts: Alert[]): void {
    try {
      this.ctx.storage.sql.exec(
        "INSERT INTO world_cache (id, json, saved_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, saved_at = excluded.saved_at",
        JSON.stringify({ world, alerts }),
        new Date().toISOString(),
      );
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo guardar la copia local del mundo", error: String(error) }));
    }
  }

  private readWorldCache(): { world: World; alerts: Alert[] } | null {
    try {
      const rows = this.ctx.storage.sql.exec<{ json: string } & Record<string, SqlStorageValue>>("SELECT json FROM world_cache WHERE id = 1").toArray();
      const row = rows[0];
      return row ? (JSON.parse(row.json) as { world: World; alerts: Alert[] }) : null;
    } catch {
      return null;
    }
  }

  /** Reaplica sobre un mundo recién cargado lo que solo vive en memoria: métricas y último latido. */
  private restoreLive(world: World, nowIso: string): void {
    for (const building of world.buildings) {
      const metrics = this.metricsMemo.get(building.id);
      if (metrics) building.metrics = { ...metrics };
      const info = building.connector;
      if (!info || info.status !== "online") continue;
      // D1 guarda el latido como mucho cada PERSIST_REFRESH_MS: un connector «en línea» que sigue conectado
      // late dentro del plazo; sin latido en memoria se le da el margen completo en lugar de marcarlo caído.
      info.lastHeartbeatAt = this.heartbeatMemo.get(info.id) ?? nowIso;
    }
  }

  /**
   * Tras despertar, la memoria de «cuándo se persistió cada agente» está vacía y cada agente se volvería a
   * escribir con su siguiente latido de Hermes. Su `lastSeenAt` cargado de D1 es la última persistencia: se usa
   * como punto de partida (nunca en el futuro, por si el reloj del servidor va adelantado).
   */
  private seedAgentPersistedAt(world: World): void {
    const nowMs = Date.now();
    for (const agent of allAgents(world)) {
      if (this.agentPersistedAt.has(agent.id)) continue;
      const seen = Date.parse(agent.lastSeenAt);
      if (Number.isFinite(seen)) this.agentPersistedAt.set(agent.id, Math.min(seen, nowMs));
    }
  }

  /** Lee el mundo de D1 (o de la copia local si D1 falla), reaplica lo pendiente y reconstruye alertas y "error desde". */
  private async loadFromStore(): Promise<void> {
    const worldId = this.env.WORLD_ID;
    let world: World | null;
    let alerts: Alert[];
    try {
      [world, alerts] = await Promise.all([this.repo.getWorld(worldId), this.repo.getOpenAlerts(worldId)]);
      this.storageLimited = false;
      if (world) this.saveWorldCache(world, alerts);
    } catch (error) {
      const cached = this.readWorldCache();
      if (!cached) throw error;
      console.error(JSON.stringify({ level: "error", msg: "world-room: D1 no responde; se sirve la copia local del mundo", error: String(error) }));
      world = cached.world;
      alerts = cached.alerts;
      this.storageLimited = true;
    }
    if (!world) {
      this.world = null;
      this.openAlerts = [];
      return;
    }
    this.restoreLive(world, new Date().toISOString());
    this.seedAgentPersistedAt(world);
    const pending = this.readPending();
    for (const { entry } of pending) applyEntry(world, entry);

    const errorAgents = allAgents(world).filter((a) => a.state === "error");
    let known: Record<string, string> = {};
    if (errorAgents.length > 0) {
      try {
        known = await this.repo.getLastStateChange(errorAgents.map((a) => a.id));
      } catch {
        known = {};
      }
    }
    const errorSince: Record<string, string> = {};
    for (const agent of errorAgents) {
      // Prioridad: lo que ya sabíamos en memoria → último state_change en D1 → lastSeenAt.
      const since = this.errorSince[agent.id] ?? known[agent.id];
      if (since) errorSince[agent.id] = since;
    }
    // Cambios a error aún no persistidos (en `pending`).
    for (const { entry } of pending) {
      if (entry.kind !== "agent") continue;
      if (entry.data.state === "error" && entry.data.previousState !== "error") errorSince[entry.data.agentId] = entry.data.at;
    }
    this.world = world;
    this.openAlerts = alerts;
    this.errorSince = errorSince;
    this.publicMemo = null;
  }

  private async ensureLoaded(): Promise<World | null> {
    if (this.world) return this.world;
    if (!this.loading) {
      this.loading = (async () => {
        await this.loadFromStore();
        if (this.world) {
          await this.runRules(Date.now());
          if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + RULES_INTERVAL_MS);
        }
      })().finally(() => {
        this.loading = null;
      });
    }
    await this.loading;
    return this.world;
  }

  private snapshot(world: World): WorldSnapshot {
    return { ...world, alerts: [...this.openAlerts], ...(this.storageLimited ? { storageLimited: true } : {}) };
  }

  // --- Difusión ---

  private broadcast(message: ServerMessage): void {
    const data = JSON.stringify(message);
    // Solo navegadores de administrador de /ws/world: los connectors y las terminales tienen su propio
    // protocolo y los sockets públicos (TAG_PUBLIC) NUNCA reciben mensajes del protocolo de administrador.
    for (const ws of this.ctx.getWebSockets(TAG_WORLD)) {
      try {
        ws.send(data);
      } catch {
        // Socket cerrándose: el runtime lo retirará; no es un error de la sala.
      }
    }
    // Cualquier cambio del mundo puede alterar la vista pública: se re-proyecta (con tope de frecuencia).
    this.markPublicDirty();
  }

  // --- Vista pública (Fase 4) ---

  /** Proyección pública del mundo en memoria (lista blanca, ids opacos con un secreto derivado). */
  private async publicProjection(): Promise<{ world: PublicWorld; json: string } | null> {
    if (this.publicMemo) return this.publicMemo;
    const world = this.world;
    if (!world) return null;
    this.publicSecret ??= derivedSecret(this.env.SESSION_SECRET, "public-projection-v1");
    const projected = await projectPublicWorld(this.snapshot(world), await this.publicSecret);
    const memo = { world: projected, json: JSON.stringify(projected) };
    // Si el mundo cambió mientras se proyectaba, no se guarda una proyección vieja.
    if (this.world === world) this.publicMemo = memo;
    return memo;
  }

  /** RPC: GET /api/public/world. */
  async getPublicWorld(): Promise<PublicWorld | null> {
    await this.ensureLoaded();
    return (await this.publicProjection())?.world ?? null;
  }

  private markPublicDirty(): void {
    this.publicMemo = null;
    if (this.ctx.getWebSockets(TAG_PUBLIC).length === 0) return;
    const wait = this.publicLastPushAt + PUBLIC_PUSH_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      void this.pushPublic();
    } else if (this.publicTimer === null) {
      this.publicTimer = setTimeout(() => {
        this.publicTimer = null;
        void this.pushPublic();
      }, wait);
    }
  }

  /** Envía public.snapshot a los sockets públicos SOLO si la proyección serializada cambió. */
  private async pushPublic(): Promise<void> {
    const sockets = this.ctx.getWebSockets(TAG_PUBLIC);
    if (sockets.length === 0) return;
    this.publicLastPushAt = Date.now();
    const seq = ++this.publicPushSeq;
    try {
      const projection = await this.publicProjection();
      if (!projection || seq !== this.publicPushSeq || projection.json === this.publicLastJson) return;
      this.publicLastJson = projection.json;
      const data = `{"type":"public.snapshot","world":${projection.json}}`;
      for (const ws of this.ctx.getWebSockets(TAG_PUBLIC)) {
        try {
          ws.send(data);
        } catch {
          // Socket cerrándose.
        }
      }
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo difundir la vista pública", error: String(error) }));
    }
  }

  private async acceptPublic(route: Extract<SocketRoute, { kind: "public" }>): Promise<Response> {
    const sockets = this.ctx.getWebSockets(TAG_PUBLIC);
    if (sockets.length >= PUBLIC_MAX_SOCKETS) {
      return jsonResponse(503, { error: "Demasiados visitantes. Inténtalo en un momento." }, { "Retry-After": PUBLIC_RETRY_AFTER });
    }
    if (this.ctx.getWebSockets(publicIpTag(route.ipHash)).length >= PUBLIC_MAX_PER_IP) {
      return jsonResponse(429, { error: "Demasiadas conexiones desde tu red." }, { "Retry-After": PUBLIC_RETRY_AFTER });
    }
    const projection = await this.publicProjection();
    if (!projection) return jsonResponse(503, { error: "Mundo no disponible" });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, socketTags(route, ""));
    const attachment: PublicAttachment = { kind: "public", ipHash: route.ipHash, lastActivityAt: Date.now() };
    server.serializeAttachment(attachment);
    this.publicLastJson = projection.json;
    server.send(`{"type":"public.snapshot","world":${projection.json}}`);
    await this.ensureAlarmBy(Date.now() + PUBLIC_IDLE_MS + 1_000);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Mensajes de un socket público: solo {"type":"ping"} → pong; el resto se ignora. */
  private onPublicMessage(ws: WebSocket, att: PublicAttachment, message: string | ArrayBuffer): void {
    if (typeof message !== "string" || message.length > MAX_PUBLIC_MESSAGE) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || (parsed as { type?: unknown }).type !== "ping") return;
    att.lastActivityAt = Date.now();
    ws.serializeAttachment(att);
    const pong: PongMessage = { type: "pong", at: new Date().toISOString() };
    const reply: PublicServerMessage = pong;
    ws.send(JSON.stringify(reply));
  }

  // --- Sesiones de administrador (Fase 4) ---

  /** Logout: cierra YA los sockets de administrador (mundo y terminal) de ESA sesión de login. */
  async closeSessionSockets(sid: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets(sessionTag(sid))) {
      const att = attachmentOf(ws);
      if (att.kind === "terminal") {
        await this.closeTerminal(ws, att, "sesión cerrada", null, { notifyConnector: true, sendExit: true });
      } else {
        closeQuietly(ws, CLOSE_SESSION_ENDED, "sesión cerrada");
      }
    }
  }

  /** ¿La sesión de este socket de administrador ya caducó? (segundos Unix; sin exp = sin caducidad) */
  private sessionExpired(att: { exp?: number }, nowMs: number): boolean {
    return att.exp !== undefined && att.exp * 1000 <= nowMs;
  }

  /** Alarma: cierra sesiones caducadas y sockets públicos inactivos; devuelve el próximo plazo. */
  private async maintainSockets(now: number): Promise<number | null> {
    let next: number | null = null;
    const soon = (at: number): void => {
      if (next === null || at < next) next = at;
    };
    for (const ws of this.ctx.getWebSockets(TAG_WORLD)) {
      const att = attachmentOf(ws);
      if (att.kind !== "world" || att.exp === undefined) continue;
      if (this.sessionExpired(att, now)) closeQuietly(ws, CLOSE_SESSION_EXPIRED, "sesión caducada");
      else soon(att.exp * 1000);
    }
    for (const ws of this.ctx.getWebSockets(TAG_TERMINAL)) {
      const att = terminalAttachment(ws);
      if (!att || att.exp === undefined) continue;
      if (this.sessionExpired(att, now)) await this.closeTerminal(ws, att, "sesión caducada", null, { notifyConnector: true, sendExit: true });
      else soon(att.exp * 1000);
    }
    for (const ws of this.ctx.getWebSockets(TAG_PUBLIC)) {
      const att = attachmentOf(ws);
      if (att.kind !== "public") continue;
      if (now - att.lastActivityAt >= PUBLIC_IDLE_MS) closeQuietly(ws, CLOSE_PUBLIC_IDLE, "inactividad");
      else soon(att.lastActivityAt + PUBLIC_IDLE_MS + 1_000);
    }
    return next;
  }

  /** RPC: antes de borrar un edificio. Corta AL INSTANTE los sockets de sus connectors y sus terminales. */
  async buildingDeleting(buildingId: string, connectorIds: readonly string[]): Promise<void> {
    for (const id of connectorIds) this.closeConnectorSockets(id, 4001, "revocado");
    await this.closeBuildingTerminals(buildingId, "servidor eliminado", false);
  }

  // --- Reglas ---

  /** Evalúa reglas, actualiza alertas y estados de servidor, difunde y persiste alertas. */
  private async runRules(now: number): Promise<void> {
    const world = this.world;
    if (!world) return;
    this.nextRulesAt = now + RULES_INTERVAL_MS;
    const at = new Date(now).toISOString();
    const diff = evaluateRules(world, this.openAlerts, { now, errorSince: this.errorSince });
    const created: Alert[] = diff.create.map((a) => ({ ...a, id: crypto.randomUUID(), createdAt: at, resolvedAt: null }));
    const resolved = new Set(diff.resolve);
    this.openAlerts = [...this.openAlerts.filter((a) => !resolved.has(a.id)), ...created];

    for (const change of buildingStateChanges(world, this.openAlerts)) {
      const building = world.buildings.find((b) => b.id === change.buildingId);
      if (!building) continue;
      building.state = change.state;
      this.enqueue({ kind: "building_state", data: change });
      this.broadcast({ type: "building.state", buildingId: change.buildingId, state: change.state, at });
    }
    for (const alert of created) this.broadcast({ type: "alert.created", alert });
    for (const alertId of resolved) this.broadcast({ type: "alert.resolved", alertId });

    if (created.length > 0 || resolved.size > 0) {
      try {
        await this.repo.insertAlerts(created);
        await this.repo.resolveAlerts([...resolved], at);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudieron persistir alertas", error: String(error) }));
      }
    }
  }

  // --- Persistencia por lotes ---

  private async scheduleFlush(): Promise<void> {
    const target = Date.now() + FLUSH_INTERVAL_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > target) await this.ctx.storage.setAlarm(target);
  }

  /** Vuelca `pending` a D1 en batches; si D1 falla, lo pendiente se conserva para reintentar. */
  async flushPending(): Promise<void> {
    if (!this.flushing) {
      this.flushing = (async () => {
        for (;;) {
          const rows = this.readPending(FLUSH_CHUNK);
          const last = rows[rows.length - 1];
          if (!last) return;
          const batch: PendingBatch = { agentStates: [], buildingStates: [] };
          for (const { entry } of rows) {
            if (entry.kind === "agent") batch.agentStates.push(entry.data);
            else batch.buildingStates.push(entry.data);
          }
          await this.repo.writePending(batch, () => crypto.randomUUID());
          this.ctx.storage.sql.exec("DELETE FROM pending WHERE seq <= ?", last.seq);
        }
      })().finally(() => {
        this.flushing = null;
      });
    }
    await this.flushing;
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    let flushFailed = false;
    try {
      await this.flushPending();
    } catch (error) {
      flushFailed = true;
      console.error(JSON.stringify({ level: "error", msg: "world-room: fallo al persistir el lote en D1", error: String(error) }));
    }
    const world = await this.ensureLoaded();
    if (world && now >= this.nextRulesAt) await this.runRules(now);
    if (world) {
      try {
        await this.checkConnectorsAndTerminals(now);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "world-room: fallo al revisar connectors/terminales", error: String(error) }));
      }
    }
    if (world) {
      try {
        await this.maintainAdmin(now);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "world-room: fallo al mantener la administración", error: String(error) }));
      }
    }
    let socketDeadline: number | null = null;
    try {
      socketDeadline = await this.maintainSockets(now);
      await this.pushPublic();
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: fallo al mantener sockets", error: String(error) }));
    }
    const hasPending = flushFailed || this.readPending(1).length > 0;
    let next = hasPending ? Math.min(now + FLUSH_INTERVAL_MS, this.nextRulesAt) : this.nextRulesAt;
    const deadline = this.nextConnectorDeadline();
    if (deadline !== null) next = Math.min(next, deadline);
    if (socketDeadline !== null) next = Math.min(next, socketDeadline);
    await this.ctx.storage.setAlarm(Math.max(next, now + 1_000));
  }

  /** Adelanta la alarma si hace falta que suene antes de `at` (un DO solo tiene una). */
  private async ensureAlarmBy(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  // --- RPC: lectura ---

  async getSnapshot(): Promise<WorldSnapshot | null> {
    const world = await this.ensureLoaded();
    return world ? this.snapshot(world) : null;
  }

  // --- RPC: ingesta ---

  async ingestAgentState(event: NormalizedAgentStateEvent): Promise<RoomResult> {
    const world = await this.ensureLoaded();
    if (!world) return { ok: false, status: 503, error: "Mundo no cargado (¿migraciones aplicadas?)" };
    const found = findAgent(world, event.agentId);
    if (!found) return { ok: false, status: 404, error: `No existe el agente ${event.agentId}` };
    const { agent } = found;
    // Presupuesto: si solo cambian lastSeen/tokens (mismo estado y tarea) se actualiza la memoria y se
    // persiste como mucho una vez cada PERSIST_REFRESH_MS; los cambios reales se escriben y difunden siempre.
    const sameDiscrete = event.state === agent.state && (event.task === undefined || event.task === agent.task);
    const nowMs = Date.now();
    if (sameDiscrete && nowMs - (this.agentPersistedAt.get(agent.id) ?? 0) < PERSIST_REFRESH_MS && this.agentPersistedAt.has(agent.id)) {
      agent.lastSeenAt = event.at;
      if (event.tokensToday !== undefined) agent.tokensToday = event.tokensToday;
      return { ok: true, at: event.at };
    }
    this.agentPersistedAt.set(agent.id, nowMs);
    const write: AgentStateWrite = {
      agentId: agent.id,
      state: event.state,
      task: event.task === undefined ? agent.task : event.task,
      at: event.at,
      previousState: agent.state,
    };
    if (event.tokensToday !== undefined) write.tokensToday = event.tokensToday;

    // Primero lo durable (SQLite del objeto), después memoria y difusión.
    this.enqueue({ kind: "agent", data: write });
    applyEntry(world, { kind: "agent", data: write });
    if (write.state !== write.previousState) {
      if (write.state === "error") this.errorSince[agent.id] = write.at;
      else delete this.errorSince[agent.id];
    }
    this.broadcast({ type: "agent.state", agentId: agent.id, state: write.state, task: write.task, at: write.at });
    await this.runRules(Date.now());
    await this.scheduleFlush();
    return { ok: true, at: write.at };
  }

  /**
   * Las métricas NO se guardan en D1 (plan gratuito): el servidor las da en cada latido y aquí solo se
   * conserva la última de cada servidor, en memoria, con su `measuredAt`.
   */
  async ingestMetrics(buildingId: string, metrics: MonitoredMetrics): Promise<RoomResult> {
    const world = await this.ensureLoaded();
    if (!world) return { ok: false, status: 503, error: "Mundo no cargado (¿migraciones aplicadas?)" };
    const building = world.buildings.find((b) => b.id === buildingId);
    if (!building) return { ok: false, status: 404, error: `No existe el servidor ${buildingId}` };
    const at = new Date().toISOString();
    const previous = this.metricsMemo.get(buildingId);
    // Solo se difunde si pasa a ser la métrica vigente (una medición antigua, llegada fuera de orden, no la pisa).
    if (!previous || Date.parse(metrics.measuredAt) >= Date.parse(previous.measuredAt)) {
      this.metricsMemo.set(buildingId, { ...metrics });
      building.metrics = { ...metrics };
      this.broadcast({ type: "metrics", buildingId, metrics: building.metrics, at });
    }
    await this.runRules(Date.now());
    return { ok: true, at };
  }

  // --- RPC: mutaciones REST (el Worker escribe en D1 y luego avisa) ---

  /** Tras un CRUD: recarga de D1, difunde cambios de estado de agentes y world.changed. */
  async reloadFromStore(): Promise<void> {
    const previous = this.world;
    const before = new Map<string, { state: Agent["state"]; task: string | null }>();
    const buildingsBefore = new Map<string, ServerState>();
    if (previous) {
      for (const a of allAgents(previous)) before.set(a.id, { state: a.state, task: a.task });
      for (const b of previous.buildings) buildingsBefore.set(b.id, b.state);
    }
    // Espera una carga en curso para no pisarla.
    if (this.loading) await this.loading;
    await this.loadFromStore();
    const world = this.world;
    const now = Date.now();
    const at = new Date(now).toISOString();
    if (world) {
      for (const agent of allAgents(world)) {
        const old = before.get(agent.id);
        if (!old || (old.state === agent.state && old.task === agent.task)) continue;
        if (old.state !== agent.state) {
          if (agent.state === "error") this.errorSince[agent.id] = at;
          else delete this.errorSince[agent.id];
        }
        this.broadcast({ type: "agent.state", agentId: agent.id, state: agent.state, task: agent.task, at });
      }
      // Estado de servidor editado por REST (los que tienen telemetría lo recalculan las reglas).
      for (const building of world.buildings) {
        const old = buildingsBefore.get(building.id);
        if (old !== undefined && old !== building.state) {
          this.broadcast({ type: "building.state", buildingId: building.id, state: building.state, at });
        }
      }
      await this.runRules(now);
      await this.scheduleFlush();
    }
    this.broadcast({ type: "world.changed", at });
  }

  // --- RPC: connectors (las rutas REST escriben en D1 y después avisan aquí) ---

  /** Tras un alta: recarga (aparece el connector en estado pending) y difunde su estado. */
  async connectorRegistered(buildingId: string, revokedConnectorIds: readonly string[]): Promise<void> {
    for (const id of revokedConnectorIds) this.closeConnectorSockets(id, 4001, "revocado");
    await this.reloadFromStore();
    const building = this.world?.buildings.find((b) => b.id === buildingId);
    if (building) this.broadcastConnector(building);
  }

  /** Revocación inmediata: corta el socket (4001), cierra terminales y deja sus agentes offline. */
  async connectorRevoked(connectorId: string, buildingId: string): Promise<void> {
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === buildingId);
    // Primero la memoria: un cierre de socket que llegue mientras tanto ya ve "revoked".
    if (building?.connector?.id === connectorId) {
      building.connector.status = "revoked";
      building.connector.terminalEnabled = false;
    }
    this.closeConnectorSockets(connectorId, 4001, "revocado");
    await this.closeBuildingTerminals(buildingId, "connector revocado", false);
    await this.reloadFromStore();
    const fresh = this.world?.buildings.find((b) => b.id === buildingId);
    if (!fresh) return;
    this.broadcastConnector(fresh);
    if (fresh.connector?.status !== "online") await this.applyStateUpdates(offlineUpdates(fresh, new Date().toISOString()));
  }

  /** Cierra TODOS los sockets ligados a un connector, sean del tipo que sean (defensa en profundidad). */
  private closeConnectorSockets(connectorId: string, code: number, reason: string): void {
    for (const ws of connectorSocketsToClose(this.ctx, connectorId)) closeQuietly(ws, code, reason);
  }

  /** Cambio de la terminal completa: difunde y, si se deshabilita, corta las PTY abiertas. */
  async terminalToggled(buildingId: string, enabled: boolean): Promise<void> {
    await this.reloadFromStore();
    const building = this.world?.buildings.find((b) => b.id === buildingId);
    if (building) this.broadcastConnector(building);
    if (!enabled) await this.closeBuildingTerminals(buildingId, "terminal completa deshabilitada", true);
  }

  // --- WebSocket (hibernación) ---

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse(426, { error: "Se esperaba una conexión WebSocket" });
    }
    // El TIPO de socket lo decide el Worker tras enrutar y autenticar (X-AC-Route; borra las
    // X-AC-* del cliente). La URL cruda NO cuenta: /ws/%63onnector no puede abrir un socket de mundo.
    const resolved = resolveSocketRoute(request.headers);
    if (!resolved.ok) return jsonResponse(resolved.status, { error: resolved.error });
    const world = await this.ensureLoaded();
    if (!world) return jsonResponse(503, { error: "Mundo no cargado (¿migraciones aplicadas?)" });
    const route = resolved.route;
    if (route.kind === "connector") return this.acceptConnector(route);
    if (route.kind === "terminal") return this.acceptTerminal(route);
    if (route.kind === "public") return this.acceptPublic(route);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, socketTags(route, ""));
    const attachment: WorldAttachment = route.session ? { kind: "world", sid: route.session.sid, exp: route.session.exp } : { kind: "world" };
    server.serializeAttachment(attachment);
    if (route.session) await this.ensureAlarmBy(route.session.exp * 1000 + 500);
    const message: ServerMessage = { type: "snapshot", world: this.snapshot(world) };
    server.send(JSON.stringify(message));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = attachmentOf(ws);
    if (att.kind === "connector") return this.onConnectorMessage(ws, att, message);
    if (att.kind === "public") return this.onPublicMessage(ws, att, message);
    // Sesión de administrador caducada: el socket se cierra antes de procesar nada (sin esperar a la alarma).
    if ((att.kind === "world" || att.kind === "terminal") && this.sessionExpired(att, Date.now())) {
      if (att.kind === "terminal") await this.closeTerminal(ws, att, "sesión caducada", null, { notifyConnector: true, sendExit: true });
      else closeQuietly(ws, CLOSE_SESSION_EXPIRED, "sesión caducada");
      return;
    }
    if (att.kind === "terminal") return this.onTerminalMessage(ws, att.sessionId, message);
    if (att.kind === "invalid") {
      // Adjunto desconocido: nunca se trata como otro tipo de socket.
      closeQuietly(ws, 1008, "socket no válido");
      return;
    }
    // El navegador de /ws/world solo puede enviar {"type":"ping"}; cualquier otra cosa se ignora.
    if (typeof message !== "string" || message.length > MAX_CLIENT_MESSAGE) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (typeof parsed === "object" && parsed !== null && (parsed as { type?: unknown }).type === "ping") {
      const pong: ServerMessage = { type: "pong", at: new Date().toISOString() };
      ws.send(JSON.stringify(pong));
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // 1005/1006 no se pueden reenviar: se cierra con 1000.
    closeQuietly(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
    await this.onSocketGone(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.onSocketGone(ws);
  }

  private async onSocketGone(ws: WebSocket): Promise<void> {
    const att = attachmentOf(ws);
    try {
      if (att.kind === "connector") return await this.onConnectorClosed(ws, att);
      if (att.kind === "terminal") {
        if (att.mode !== null) await this.closeTerminal(ws, att, "conexión del navegador cerrada", null, { notifyConnector: true, sendExit: false });
        return;
      }
      if (att.kind === "invalid" || att.kind === "public") return;
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: fallo al cerrar un socket", error: String(error) }));
      return;
    }
    // Último cliente fuera: se vacía el lote ("batch cada 10 s o al cerrar sesión", §5).
    if (this.ctx.getWebSockets(TAG_WORLD).filter((s) => s !== ws).length === 0) {
      try {
        await this.flushPending();
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "world-room: fallo al persistir al cerrar", error: String(error) }));
      }
    }
  }

  // --- Connector ---

  private broadcastConnector(building: Building): void {
    this.broadcast({ type: "connector.status", buildingId: building.id, connector: building.connector ?? null, at: new Date().toISOString() });
  }

  private connectorSocket(buildingId: string): WebSocket | null {
    return this.ctx.getWebSockets(connectorBuildingTag(buildingId)).find((ws) => ws.readyState === WS_OPEN) ?? null;
  }

  private sendToConnector(ws: WebSocket, message: ConnectorOutbound): void {
    sendJson(ws, message);
  }

  private async acceptConnector(route: Extract<SocketRoute, { kind: "connector" }>): Promise<Response> {
    const { connectorId, buildingId } = route;
    let building = this.world?.buildings.find((b) => b.id === buildingId);
    if (building?.connector?.id !== connectorId) {
      // Alta reciente que esta instancia aún no vio.
      await this.reloadFromStore();
      building = this.world?.buildings.find((b) => b.id === buildingId);
    }
    if (!building) return jsonResponse(404, { error: `No existe el servidor ${buildingId}` });
    if (building.connector?.id !== connectorId || building.connector.status === "revoked") {
      return jsonResponse(401, { error: "Connector revocado" });
    }
    // Una sola conexión por connector: la nueva sustituye a la anterior.
    this.closeConnectorSockets(connectorId, 4000, "reemplazado");
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, socketTags(route, ""));
    const attachment: ConnectorAttachment = { kind: "connector", connectorId, buildingId };
    server.serializeAttachment(attachment);
    await this.setConnectorStatus(building, "online", new Date().toISOString());
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Actualiza estado y último heartbeat en memoria y en D1, y lo difunde. */
  private async setConnectorStatus(building: Building, status: Exclude<ConnectorStatus, "revoked">, heartbeatAt: string | null): Promise<void> {
    const info = building.connector;
    if (!info || info.status === "revoked") return;
    const wasOnline = info.status === "online";
    info.status = status;
    if (heartbeatAt) {
      info.lastHeartbeatAt = heartbeatAt;
      this.heartbeatMemo.set(info.id, heartbeatAt);
    }
    // Presupuesto: el latido vive en memoria; a D1 solo cuando cambia el estado o pasaron PERSIST_REFRESH_MS.
    const persisted = this.connectorPersisted.get(info.id);
    const nowMs = Date.now();
    if (!persisted || persisted.status !== status || heartbeatAt === null || nowMs - persisted.at >= PERSIST_REFRESH_MS) {
      try {
        await this.connectors.setStatus(info.id, status, heartbeatAt);
        this.connectorPersisted.set(info.id, { status, at: nowMs });
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo guardar el estado del connector", error: String(error) }));
      }
    }
    this.broadcastConnector(building);
    if (status === "online" && !wasOnline) await this.noteConnectorOnline(building.id);
    if (status === "online" && info.lastHeartbeatAt) {
      await this.ensureAlarmBy(Date.parse(info.lastHeartbeatAt) + CONNECTOR_HEARTBEAT_TIMEOUT_MS + 1_000);
    }
  }

  private nextConnectorDeadline(): number | null {
    let next: number | null = null;
    for (const building of this.world?.buildings ?? []) {
      const info = building.connector;
      if (info?.status !== "online" || !info.lastHeartbeatAt) continue;
      const deadline = Date.parse(info.lastHeartbeatAt) + CONNECTOR_HEARTBEAT_TIMEOUT_MS + 1_000;
      if (!Number.isNaN(deadline) && (next === null || deadline < next)) next = deadline;
    }
    return next;
  }

  /** Ventana fija por connector: false = descartar el mensaje (y cortar el socket si el exceso es grande). */
  private admitConnectorMessage(ws: WebSocket, connectorId: string, type: string, now: number): boolean {
    let slot = this.connectorRate.get(connectorId);
    if (!slot || now - slot.start >= CONNECTOR_RATE_WINDOW_MS) {
      slot = { start: now, control: 0, data: 0, dropped: 0 };
      this.connectorRate.set(connectorId, slot);
    }
    const isData = type === "pty.data" || type === "exec.output";
    if (isData ? ++slot.data <= CONNECTOR_DATA_LIMIT : ++slot.control <= CONNECTOR_CONTROL_LIMIT) return true;
    slot.dropped += 1;
    if (slot.dropped >= CONNECTOR_FLOOD_CLOSE) {
      this.connectorRate.delete(connectorId);
      closeQuietly(ws, 4008, "demasiado tráfico");
    }
    return false;
  }

  private async onConnectorMessage(ws: WebSocket, att: ConnectorAttachment, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string") return;
    const now = Date.now();
    const message = parseConnectorMessage(raw, now);
    if (!message) return;
    if (!this.admitConnectorMessage(ws, att.connectorId, message.type, now)) return;
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === att.buildingId);
    // Un connector que ya no es el vigente (revocado o sustituido) no puede hablar.
    if (!building || building.connector?.id !== att.connectorId || building.connector.status === "revoked") {
      closeQuietly(ws, 4001, "revocado");
      return;
    }
    const nowIso = new Date(now).toISOString();
    switch (message.type) {
      case "hello": {
        building.connector.version = message.version || building.connector.version;
        building.connector.hostname = message.hostname || building.connector.hostname;
        this.allowPtyMemo.set(att.connectorId, message.allowPty);
        try {
          await this.connectors.updateHello(att.connectorId, message);
        } catch (error) {
          console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo guardar el hello", error: String(error) }));
        }
        await this.setConnectorStatus(building, "online", nowIso);
        await this.onAdminHello(ws, att.connectorId, building.id, message, nowIso);
        await this.resendTasks(ws, building.id, building.connector.version);
        return;
      }
      case "state":
        await this.onAdminState(building.id, message, nowIso);
        return;
      case "capabilities":
        // Fase 7: el connector vuelve a anunciar sus capacidades (tras instalar ClamAV, p. ej.) sin
        // reconectar; mismo camino que el hello para que `av.scan` se habilite al instante.
        await this.onAdminHello(ws, att.connectorId, building.id, message.data, nowIso);
        return;
      case "action.result":
        await this.onActionResult(att, building.id, message, nowIso);
        return;
      case "heartbeat": {
        if (message.metrics) {
          // Misma validación que /api/ingest/metrics: measuredAt obligatorio y no futuro.
          const parsed = parseMetricsEvent(metricsEventBody(building.id, message.metrics), now);
          // gpu/net (v0.11.0) ya vienen validados por parseConnectorMessage; solo los ve el administrador.
          if (parsed.ok) await this.ingestMetrics(building.id, { ...parsed.value.metrics, ...metricsExtras(message.metrics) });
        }
        await this.setConnectorStatus(building, "online", nowIso);
        if (message.hermes) await this.queueHermes(building.id, message.hermes);
        return;
      }
      case "agents":
        await this.queueHermes(building.id, message.hermes);
        return;
      case "task.update":
        // El servidor sale del socket, nunca del mensaje: un connector solo toca las tareas de su servidor.
        await this.onTaskUpdate(att, message.update);
        return;
      default:
        await this.relayToTerminal(att, message);
    }
  }

  private async onConnectorClosed(ws: WebSocket, att: ConnectorAttachment): Promise<void> {
    const others = this.ctx.getWebSockets(connectorTag(att.connectorId)).filter((s) => s !== ws && s.readyState === WS_OPEN);
    if (others.length > 0) return; // ya hay una conexión nueva
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === att.buildingId);
    if (!building || building.connector?.id !== att.connectorId || building.connector.status === "revoked") return;
    await this.connectorWentOffline(building, "connector desconectado");
  }

  private async connectorWentOffline(building: Building, reason: string): Promise<void> {
    if (building.connector && building.connector.status !== "offline") await this.setConnectorStatus(building, "offline", null);
    await this.closeBuildingTerminals(building.id, reason, false);
    // Sin connector no sabemos qué hacen los agentes de Hermes: offline, nunca un estado inventado.
    await this.applyStateUpdates(offlineUpdates(building, new Date().toISOString()));
    // El estado del edificio depende del connector: reevaluar ya, sin esperar a la siguiente alarma.
    await this.runRules(Date.now());
  }

  /** Alarma: connectors sin heartbeat > 45 s y terminales inactivas o demasiado largas. */
  private async checkConnectorsAndTerminals(now: number): Promise<void> {
    for (const building of this.world?.buildings ?? []) {
      const info = building.connector;
      if (info?.status !== "online") continue;
      const last = info.lastHeartbeatAt ? Date.parse(info.lastHeartbeatAt) : Number.NaN;
      if (!Number.isNaN(last) && now - last <= CONNECTOR_HEARTBEAT_TIMEOUT_MS) continue;
      for (const ws of this.ctx.getWebSockets(connectorTag(info.id))) closeQuietly(ws, 4002, "sin heartbeat");
      await this.connectorWentOffline(building, "connector sin heartbeat");
    }
    for (const ws of this.ctx.getWebSockets(TAG_TERMINAL)) {
      const att = terminalAttachment(ws);
      if (!att) continue;
      if (now - att.lastActivityAt > TERMINAL_IDLE_TIMEOUT_SEC * 1000) {
        await this.closeTerminal(ws, att, "inactividad (10 min)", null, { notifyConnector: true, sendExit: true });
      } else if (now - att.openedAt > TERMINAL_MAX_SESSION_MS) {
        await this.closeTerminal(ws, att, "duración máxima (60 min)", null, { notifyConnector: true, sendExit: true });
      }
    }
    // Sesiones PTY de claves de agente: mismos límites, más la caducidad de la clave.
    for (const session of [...this.keyPtys.values()]) {
      if (now >= session.keyExpiresAt) await this.closeKeyPty(session, "clave caducada", null, true);
      else if (now - session.lastActivityAt > TERMINAL_IDLE_TIMEOUT_SEC * 1000) await this.closeKeyPty(session, "inactividad (10 min)", null, true);
      else if (now - session.openedAt > TERMINAL_MAX_SESSION_MS) await this.closeKeyPty(session, "duración máxima (60 min)", null, true);
    }
  }


  // --- Administración de servidores (Fase 5) ---

  /** Guarda notificaciones sin que un fallo de D1 rompa el flujo del connector. */
  private async notify(buildingId: string, notes: readonly NotificationBody[], at: string): Promise<void> {
    for (const note of notes) {
      try {
        await this.admin.insertNotification({ ...note, buildingId, at });
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo guardar una notificación", error: String(error) }));
      }
    }
  }

  /**
   * `hello` y `capabilities` (Fase 7): capacidades declaradas por el connector y envío inmediato de
   * los ajustes guardados. Los dos mensajes traen la misma forma (`HelloActionsFields`), así que el
   * connector puede anunciarse otra vez sin reconectar.
   */
  private async onAdminHello(ws: WebSocket, connectorId: string, buildingId: string, hello: HelloActionsFields, at: string): Promise<void> {
    try {
      const ptyBefore = this.allowPtyMemo.get(connectorId);
      // Un connector anterior no repite `allowPty` en `capabilities`: vale lo que dijo en su hello.
      const allowPty = hello.allowPty ?? ptyBefore ?? (await this.connectorAllowsPty(connectorId));
      const capabilities: ServerCapabilities = {
        managed: hello.managed === true,
        allowActions: hello.allowActions,
        allowPty,
        allowTasks: hello.allowTasks === true,
        fileRoots: hello.fileRoots ?? [],
        filesWrite: hello.filesWrite === true,
        packageManager: hello.packageManager,
        clamav: hello.clamav,
        crowdsec: hello.crowdsec === true,
      };
      if (allowPty !== ptyBefore) {
        this.allowPtyMemo.set(connectorId, allowPty);
        await this.connectors.setHelloAllowPty(connectorId, allowPty);
      }
      this.capsMemo.set(buildingId, capabilities);
      await this.admin.upsertCapabilities(buildingId, capabilities, at);
      ws.serializeAttachment({ kind: "connector", connectorId, buildingId, announced: true } satisfies ConnectorAttachment);
      const settings = await this.admin.getSettings(buildingId);
      this.sendToConnector(ws, { type: "settings", autoUpdate: settings.autoUpdate, autoUpdateHour: settings.autoUpdateHour });
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudieron guardar las capacidades del connector", error: String(error) }));
    }
  }

  /** `state`: guarda el último estado por tipo y genera las notificaciones que correspondan. */
  private async onAdminState(buildingId: string, message: Extract<ConnectorInbound, { type: "state" }>, at: string): Promise<void> {
    try {
      if (message.kind === "updates") {
        const prev = await this.admin.getState(buildingId, "updates");
        if (prev && Date.parse(prev.measuredAt) > Date.parse(message.data.measuredAt)) return; // llegó desordenado
        await this.admin.upsertState(buildingId, "updates", message.data, message.data.measuredAt);
        const recentlyApplied = await this.admin.hasRecentNotification(buildingId, "updates.applied", new Date(Date.parse(at) - APPLIED_DEDUPE_MS).toISOString());
        await this.notify(buildingId, updatesNotifications(prev, message.data, recentlyApplied), at);
      } else if (message.kind === "security") {
        const prev = await this.admin.getState(buildingId, "security");
        if (prev && Date.parse(prev.measuredAt) > Date.parse(message.data.measuredAt)) return;
        await this.admin.upsertState(buildingId, "security", message.data, message.data.measuredAt);
        await this.notify(buildingId, securityNotifications(prev, message.data), at);
      } else if (message.kind === "crowdsec") {
        // Alertas y decisiones de CrowdSec: solo se guarda el último estado (sin notificaciones propias).
        const prev = await this.admin.getState(buildingId, "crowdsec");
        if (prev && Date.parse(prev.measuredAt) > Date.parse(message.data.measuredAt)) return;
        await this.admin.upsertState(buildingId, "crowdsec", message.data, message.data.measuredAt);
      } else {
        // Procesos: solo en memoria (cambian a cada petición y no merecen una escritura en D1).
        const prev = this.processesMemo.get(buildingId);
        if (prev && Date.parse(prev.measuredAt) > Date.parse(message.data.measuredAt)) return;
        this.processesMemo.set(buildingId, message.data);
        const waiters = this.processWaiters.get(buildingId) ?? [];
        this.processWaiters.delete(buildingId);
        for (const resolve of waiters) resolve(message.data);
      }
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo guardar el estado del servidor", error: String(error) }));
    }
  }

  /** `action.result`: cierra la acción (solo si es de ESTE servidor y sigue viva), audita y notifica. */
  private async onActionResult(
    att: ConnectorAttachment,
    buildingId: string,
    message: Extract<ConnectorInbound, { type: "action.result" }>,
    at: string,
  ): Promise<void> {
    // Fase 7: el canal de almacenamiento es síncrono y efímero: la respuesta vuelve a la petición HTTP
    // que la espera y NO toca D1 (ni acción registrada ni auditoría).
    const storageWaiter = this.storageWaiters.get(message.actionId);
    if (storageWaiter) {
      this.storageWaiters.delete(message.actionId);
      storageWaiter(message);
      return;
    }
    if (this.ephemeralActions.delete(message.actionId)) return; // proc.list: efímera, sin D1
    try {
      const summary = message.summary === "" ? null : message.summary;
      const closed = await this.admin.finishAction(buildingId, message.actionId, message.status, summary, at);
      if (!closed) return; // desconocida, de otro servidor o ya cerrada (resultado repetido o tardío)
      try {
        await this.audit({
          buildingId,
          sessionId: null,
          actor: `connector:${att.connectorId}`,
          kind: "action.result",
          mode: null,
          detail: `accion=${closed.action} id=${closed.id} estado=${closed.status}${summary === null ? "" : ` resumen=${summary}`}`,
        });
      } catch (error) {
        // El resultado ya está guardado: perderlo por un fallo de auditoría sería peor.
        console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo auditar el resultado de la acción", error: String(error) }));
      }
      const failure = failureNotification(closed.action, closed.status, summary);
      if (failure) {
        await this.notify(buildingId, [failure], at);
        return;
      }
      const success = successNotification(closed.action, closed.status, summary);
      if (success && !(await this.admin.hasRecentNotification(buildingId, success.kind, new Date(Date.parse(at) - APPLIED_DEDUPE_MS).toISOString()))) {
        await this.notify(buildingId, [success], at);
      }
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo procesar el resultado de la acción", error: String(error) }));
    }
  }

  /** El connector vuelve: solo se avisa «en línea» si antes se había avisado «sin conexión» (histéresis). */
  private async noteConnectorOnline(buildingId: string): Promise<void> {
    try {
      if ((await this.admin.lastConnectivityNotice(buildingId)) === "server.offline") {
        await this.notify(buildingId, [ONLINE_NOTIFICATION], new Date().toISOString());
      }
      this.offlineNotified.delete(buildingId);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo avisar de la reconexión", error: String(error) }));
    }
  }

  /**
   * Alarma: cierra por timeout las acciones vencidas y avisa de servidores caídos ≥ 2 min.
   * «Caído» = connector offline O estado derivado offline (p. ej. telemetría vieja sin connector).
   * Sin latido conocido se cuenta desde la primera vez que esta sala lo ve caído.
   */
  private async maintainAdmin(now: number): Promise<void> {
    await this.admin.expireStale(this.env.WORLD_ID, now);
    for (const building of this.world?.buildings ?? []) {
      const info = building.connector;
      const down = info?.status === "offline" || (info?.status !== "online" && building.state === "offline");
      if (!down) {
        this.offlineSeenAt.delete(building.id);
        // Recuperado por otra vía distinta del connector (telemetría de nuevo): cierra el aviso abierto.
        if (this.offlineNotified.has(building.id) && info?.status !== "offline") await this.noteConnectorOnline(building.id);
        continue;
      }
      if (this.offlineNotified.has(building.id)) continue;
      if (!this.offlineSeenAt.has(building.id)) this.offlineSeenAt.set(building.id, now);
      const since = info?.lastHeartbeatAt ?? building.metrics?.measuredAt ?? new Date(this.offlineSeenAt.get(building.id) ?? now).toISOString();
      if (!shouldNotifyOffline(since, now, null)) continue;
      const last = await this.admin.lastConnectivityNotice(building.id);
      if (last === "server.offline") {
        this.offlineNotified.add(building.id);
        continue;
      }
      if (shouldNotifyOffline(since, now, last)) {
        await this.notify(building.id, [OFFLINE_NOTIFICATION], new Date(now).toISOString());
        this.offlineNotified.add(building.id);
      }
    }
  }

  /** RPC: entrega una acción ya registrada y auditada al connector. false = no se pudo (sin socket o sin --allow-actions). */
  async dispatchAction(buildingId: string, actionId: string, action: ServerAction, args: ActionArgs | null): Promise<boolean> {
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === buildingId);
    if (!building?.connector || building.connector.status !== "online") return false;
    const socket = this.connectorSocket(buildingId);
    if (!socket) return false;
    if (!(await this.admin.getCapabilities(buildingId)).allowActions) return false;
    this.sendToConnector(socket, { type: "action", actionId, action, args });
    await this.admin.markRunning(actionId);
    return true;
  }

  /** RPC: última lista de procesos del servidor (solo memoria). */
  async getProcesses(buildingId: string): Promise<ProcessesState | null> {
    return this.processesMemo.get(buildingId) ?? null;
  }

  /**
   * RPC: pide una lista de procesos al connector SIN tocar D1 (ni acción registrada ni auditoría: es solo
   * lectura). Espera la respuesta hasta PROCESS_LIST_TIMEOUT_MS.
   */
  async requestProcesses(buildingId: string): Promise<{ ok: true; state: ProcessesState } | { ok: false; status: 404 | 409 | 504; error: string }> {
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === buildingId);
    if (!building) return { ok: false, status: 404, error: `No existe el servidor ${buildingId}` };
    const socket = this.connectorSocket(buildingId);
    if (!building.connector || building.connector.status !== "online" || !socket) {
      return { ok: false, status: 409, error: "El connector de este servidor no está en línea." };
    }
    let capabilities = this.capsMemo.get(buildingId);
    if (!capabilities) {
      capabilities = await this.admin.getCapabilities(buildingId);
      this.capsMemo.set(buildingId, capabilities);
    }
    if (!capabilities.allowActions) {
      return { ok: false, status: 409, error: "Las acciones de administración están desactivadas en este servidor: actívalas en la pestaña «Permisos»." };
    }
    const waiters = this.processWaiters.get(buildingId) ?? [];
    const answer = new Promise<ProcessesState>((resolve) => waiters.push(resolve));
    const alreadyAsked = this.processWaiters.has(buildingId);
    this.processWaiters.set(buildingId, waiters);
    if (!alreadyAsked) {
      const actionId = crypto.randomUUID();
      this.ephemeralActions.add(actionId);
      if (this.ephemeralActions.size > 50) this.ephemeralActions.delete(this.ephemeralActions.values().next().value as string);
      this.sendToConnector(socket, { type: "action", actionId, action: "proc.list", args: null });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PROCESS_LIST_TIMEOUT_MS);
    });
    const state = await Promise.race([answer, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (state === null) {
      this.processWaiters.delete(buildingId);
      return { ok: false, status: 504, error: "El connector no respondió a tiempo con la lista de procesos." };
    }
    return { ok: true, state };
  }

  /**
   * RPC (Fase 7): pide una operación del canal de almacenamiento al connector y espera su `data`.
   * Mismo patrón que `requestProcesses`: sin D1, sin acción registrada y sin auditoría (la escritura
   * ya la auditó la ruta, antes de llamar aquí). 404 servidor desconocido; 409 sin connector en línea
   * o sin `--allow-actions`; 502 si el connector responde mal o se niega; 504 si no responde a tiempo.
   */
  async requestStorage(buildingId: string, request: StorageRequest): Promise<StorageRequestResult> {
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === buildingId);
    if (!building) return { ok: false, status: 404, error: `No existe el servidor ${buildingId}` };
    const socket = this.connectorSocket(buildingId);
    if (!building.connector || building.connector.status !== "online" || !socket) {
      return { ok: false, status: 409, error: "El connector de este servidor no está en línea." };
    }
    let capabilities = this.capsMemo.get(buildingId);
    if (!capabilities) {
      capabilities = await this.admin.getCapabilities(buildingId);
      this.capsMemo.set(buildingId, capabilities);
    }
    if (!capabilities.allowActions) {
      return { ok: false, status: 409, error: "Las acciones de administración están desactivadas en este servidor: actívalas en la pestaña «Permisos»." };
    }
    const actionId = crypto.randomUUID();
    const answer = new Promise<Extract<ConnectorInbound, { type: "action.result" }>>((resolve) => {
      this.storageWaiters.set(actionId, resolve);
    });
    try {
      // `args` viaja con la forma del contrato (`StorageRequest`): el connector ya sabe qué op es.
      this.sendToConnector(socket, { type: "action", actionId, action: `storage.${request.op}`, args: request });
    } catch {
      // Socket que se cerró entre la comprobación y el envío: la petición se queda sin respuesta.
      this.storageWaiters.delete(actionId);
      return { ok: false, status: 409, error: "El connector de este servidor no está disponible para recibir la operación." };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), STORAGE_TIMEOUT_MS[request.op]);
    });
    const message = await Promise.race([answer, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    this.storageWaiters.delete(actionId);
    if (message === null) {
      return { ok: false, status: 504, error: `El connector no respondió a tiempo a la operación de almacenamiento (${request.op}).` };
    }
    if (message.status !== "ok" || message.data === undefined) {
      const detail = message.summary !== "" ? message.summary : "La operación de almacenamiento no se completó.";
      // `rejected` es una negativa del connector (ruta fuera de sus raíces, escritura no permitida…).
      return { ok: false, status: message.status === "rejected" ? 409 : 502, error: detail };
    }
    if (message.data.op !== request.op) return { ok: false, status: 502, error: "El connector respondió a otra operación de almacenamiento." };
    return { ok: true, response: message.data };
  }

  /**
   * RPC: cambia los permisos del connector y espera a que los confirme (ya autorizado y auditado por la
   * ruta). Lo que se guarda y se devuelve es lo confirmado. `terminal_enabled` acompaña al permiso de
   * terminal: se cierra ANTES de enviar y se abre solo DESPUÉS de la confirmación.
   *
   * `openingVerified` dice si la ruta comprobó nombre y contraseña. Aquí se vuelve a mirar si el cambio
   * abre algo, contra lo que vale AHORA: la ruta decidió con una lectura de D1 que pudo quedar vieja
   * (reinstalación u otro cambio en medio), y con esa carrera bastaría una cookie robada.
   */
  async applyPermissions(buildingId: string, permissions: ConnectorPermissions, openingVerified: boolean): Promise<PermissionsResult> {
    // Un cambio a la vez por servidor: dos cruzados podrían dejar la terminal abierta contra el último.
    if (this.permissionsBusy.has(buildingId)) return { ok: false, status: 429, error: "Ya hay un cambio de permisos en curso en este servidor." };
    this.permissionsBusy.add(buildingId);
    try {
      return await this.applyPermissionsLocked(buildingId, permissions, openingVerified);
    } finally {
      this.permissionsBusy.delete(buildingId);
    }
  }

  /** Envía un mensaje con un id nuevo y espera su `action.result`; null si no llega a tiempo. */
  private async askConnector(socket: WebSocket, build: (actionId: string) => ConnectorOutbound, timeoutMs: number): Promise<Extract<ConnectorInbound, { type: "action.result" }> | null> {
    const actionId = crypto.randomUUID();
    const answer = new Promise<Extract<ConnectorInbound, { type: "action.result" }>>((resolve) => {
      this.storageWaiters.set(actionId, resolve);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.sendToConnector(socket, build(actionId));
      return await Promise.race([
        answer,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.storageWaiters.delete(actionId);
    }
  }

  /**
   * RPC: pasa el servidor a permisos gestionados (ya autorizado y auditado por la ruta, que exige siempre la
   * contraseña). El connector responde y se reinicia: el modo nuevo lo declara su próximo `hello`.
   */
  async reinstallConnector(buildingId: string): Promise<ReinstallResult> {
    if (this.permissionsBusy.has(buildingId)) return { ok: false, status: 429, error: "Ya hay un cambio de permisos en curso en este servidor." };
    this.permissionsBusy.add(buildingId);
    try {
      const world = await this.ensureLoaded();
      const building = world?.buildings.find((b) => b.id === buildingId);
      if (!building) return { ok: false, status: 404, error: `No existe el servidor ${buildingId}` };
      const socket = this.connectorSocket(buildingId);
      if (!socket || building.connector?.status !== "online") return { ok: false, status: 409, error: "El connector de este servidor no está en línea." };
      const message = await this.askConnector(socket, (actionId) => ({ type: "connector.reinstall", actionId }), REINSTALL_TIMEOUT_MS);
      if (message === null) return { ok: false, status: 504, error: "El connector no respondió a tiempo. Recarga en un minuto para ver si el cambio llegó a hacerse." };
      if (message.status !== "ok") {
        return { ok: false, status: message.status === "rejected" ? 409 : 502, error: message.summary || "El servidor no se pudo reinstalar." };
      }
      await this.notify(
        buildingId,
        [{ kind: "permission.changed", severity: "warn", title: "Servidor reinstalado desde el panel", body: "Sus permisos pasan a cambiarse en la pestaña «Permisos». Conserva los que tenía." }],
        new Date().toISOString(),
      );
      return { ok: true };
    } finally {
      this.permissionsBusy.delete(buildingId);
    }
  }

  private async applyPermissionsLocked(buildingId: string, permissions: ConnectorPermissions, openingVerified: boolean): Promise<PermissionsResult> {
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === buildingId);
    if (!building) return { ok: false, status: 404, error: `No existe el servidor ${buildingId}` };
    const socket = this.connectorSocket(buildingId);
    const connectorId = building.connector?.id;
    if (!socket || connectorId === undefined || building.connector?.status !== "online") {
      return { ok: false, status: 409, error: "El connector de este servidor no está en línea." };
    }
    const attached = attachmentOf(socket);
    if (attached.kind !== "connector" || attached.announced !== true) {
      return { ok: false, status: 409, error: "El connector acaba de conectarse y aún no ha declarado sus permisos. Inténtalo en unos segundos." };
    }
    const before = this.capsMemo.get(buildingId) ?? (await this.admin.getCapabilities(buildingId));
    if (!before.managed) return { ok: false, status: 409, error: "Los permisos de este servidor los fija el host." };
    // La terminal exige dos llaves, igual que en `effectivePermissions`.
    const current: ConnectorPermissions = { allowActions: before.allowActions, allowPty: before.allowPty && building.connector.terminalEnabled, allowTasks: before.allowTasks, fileRoots: before.fileRoots, filesWrite: before.filesWrite };
    // Un connector anterior no conoce «Tareas»: no se puede activar y el campo no viaja (lo rechazaría entero).
    const knowsTasks = versionAtLeast(building.connector.version, TASKS_MIN_VERSION);
    if (permissions.allowTasks && !knowsTasks) {
      return { ok: false, status: 409, error: `Para activar las tareas, actualiza el connector a ${TASKS_MIN_VERSION} o posterior.` };
    }
    if (!openingVerified && permissionsExpand(current, permissions)) {
      return { ok: false, status: 409, error: "Los permisos cambiaron mientras tanto. Recarga la página y vuelve a intentarlo." };
    }
    // Repetir lo que ya hay no ocupa el turno; apagarlo todo se envía siempre, por si el dato fuese viejo.
    const same = before.allowPty === permissions.allowPty && !permissionsExpand(current, permissions) && !permissionsExpand(permissions, current);
    if (same && (permissions.allowActions || permissions.allowPty || permissions.allowTasks)) return { ok: true, capabilities: before };

    if (!permissions.allowPty) await this.setTerminal(buildingId, false);
    const { allowTasks: _tasks, ...legacy } = permissions;
    const wire = knowsTasks ? permissions : legacy;
    const message = await this.askConnector(socket, (actionId) => ({ type: "permissions.set", actionId, permissions: wire }), PERMISSIONS_TIMEOUT_MS);
    if (message === null) return { ok: false, status: 504, error: "El connector no confirmó el cambio a tiempo. Recarga para ver los permisos que declara." };
    if (message.status !== "ok") {
      return { ok: false, status: message.status === "rejected" ? 409 : 502, error: message.summary || "El connector no aplicó los permisos." };
    }

    const at = new Date().toISOString();
    const capabilities: ServerCapabilities = { ...(this.capsMemo.get(buildingId) ?? before), ...permissions, managed: true };
    this.capsMemo.set(buildingId, capabilities);
    this.allowPtyMemo.set(connectorId, permissions.allowPty);
    await this.admin.upsertCapabilities(buildingId, capabilities, at);
    await this.connectors.setHelloAllowPty(connectorId, permissions.allowPty);
    if (permissions.allowPty) await this.setTerminal(buildingId, true);
    if (!permissions.allowTasks) await this.failUnsentTasks(buildingId);
    await this.notify(
      buildingId,
      [{ kind: "permission.changed", severity: permissionsExpand(before, permissions) ? "warn" : "info", title: "Permisos del servidor cambiados", body: describePermissions(permissions) }],
      at,
    );
    return { ok: true, capabilities };
  }

  private async setTerminal(buildingId: string, enabled: boolean): Promise<void> {
    await this.connectors.setTerminalEnabled(this.env.WORLD_ID, buildingId, enabled);
    await this.terminalToggled(buildingId, enabled);
  }

  /** RPC: los ajustes cambiaron; si el connector está conectado se le envían ya (si no, al reconectar). */
  async settingsChanged(buildingId: string, settings: ServerSettings): Promise<void> {
    const socket = this.connectorSocket(buildingId);
    if (socket) this.sendToConnector(socket, { type: "settings", autoUpdate: settings.autoUpdate, autoUpdateHour: settings.autoUpdateHour });
  }

  // --- Tareas a agentes (parte A) ---

  /** Repositorio de tareas con la clave de cifrado; null (y registro) si falta `AES_KEY`. */
  private async taskRepository(context: string): Promise<D1TaskRepository | null> {
    const key = await importAuditKey(this.env.AES_KEY);
    if (key.ok) return new D1TaskRepository(this.env.DB, key.key);
    console.error(JSON.stringify({ level: "error", msg: `world-room: sin AES_KEY válida no se procesan tareas (${context})`, reason: key.reason }));
    return null;
  }

  /**
   * RPC (parte B): última medida de cada servidor. Solo vive en memoria (D1 ya no guarda métricas, migración
   * 0008): tras despertar, un servidor no tiene medida hasta su siguiente latido y cuenta como sin métricas.
   */
  async latestMetrics(): Promise<Record<string, BuildingMetrics>> {
    return Object.fromEntries([...this.metricsMemo].map(([id, m]) => [id, { ...m }]));
  }

  /** RPC: entrega `task.create`/`task.cancel` (ya auditados por la ruta). false si no hay connector conectado. */
  async sendTask(buildingId: string, message: WorkerTaskMessage): Promise<boolean> {
    const socket = this.connectorSocket(buildingId);
    if (!socket) return false;
    this.sendToConnector(socket, message);
    return true;
  }

  /** `task.update`: se busca por id Y por el servidor del connector que lo envía. */
  private async onTaskUpdate(att: ConnectorAttachment, update: TaskUpdate): Promise<void> {
    try {
      const tasks = await this.taskRepository("task.update");
      if (!tasks) return;
      const row = await tasks.row(att.buildingId, update.taskId);
      if (!row) return;
      const status = nextTaskStatus(row.status, update.status);
      if (status === null) return;
      const at = new Date().toISOString();
      const changed = await tasks.change(row, {
        status,
        at,
        ...(update.kanbanId !== undefined ? { kanbanId: update.kanbanId } : {}),
        ...(update.result !== undefined ? { result: update.result } : {}),
        ...(update.error !== undefined ? { error: update.error } : {}),
      });
      if (!changed || !isTerminalTask(status)) return;
      await this.audit({ buildingId: att.buildingId, sessionId: null, actor: `connector:${att.connectorId}`, kind: "task.result", mode: null, detail: `tarea=${row.id} estado=${status} perfil=${row.profile}` });
      await tasks.prune(att.buildingId);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo procesar task.update", error: String(error) }));
    }
  }

  /**
   * Tras el hello: reenvía lo que el connector pudo no recibir. `task.create` es idempotente (el id es la
   * clave de kanban) y `task.cancel` también. Un connector anterior no entiende `task.*`: no recibe nada.
   * Si se anuncia sin «Tareas», lo no enviado falla en vez de esperar para siempre.
   */
  private async resendTasks(ws: WebSocket, buildingId: string, version: string | null): Promise<void> {
    if (!versionAtLeast(version, TASKS_MIN_VERSION)) return;
    try {
      const tasks = await this.taskRepository("reenvío");
      if (!tasks) return;
      const allowTasks = (this.capsMemo.get(buildingId) ?? (await this.admin.getCapabilities(buildingId))).allowTasks;
      if (!allowTasks) await this.failUnsentTasks(buildingId, tasks);
      const rows = await tasks.inStatus(buildingId, allowTasks ? ["sending", "queued", "running", "attention", "cancelling"] : ["cancelling"]);
      for (const row of rows) {
        if (row.status === "cancelling") {
          this.sendToConnector(ws, { type: "task.cancel", taskId: row.id });
          continue;
        }
        const spec = await tasks.spec(row);
        if (spec) this.sendToConnector(ws, { type: "task.create", taskId: row.id, profile: row.profile, title: spec.title, body: spec.body });
      }
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudieron reenviar las tareas", error: String(error) }));
    }
  }

  /** «Tareas» apagado: lo que aún no confirmó el connector ya no le llegará. */
  private async failUnsentTasks(buildingId: string, repository?: D1TaskRepository): Promise<void> {
    try {
      const tasks = repository ?? (await this.taskRepository("permiso apagado"));
      if (!tasks) return;
      const at = new Date().toISOString();
      let failed = false;
      for (const row of await tasks.inStatus(buildingId, ["sending"])) {
        failed = (await tasks.change(row, { status: "failed", at, error: "El permiso «Tareas» se desactivó antes de enviarla" })) || failed;
      }
      if (failed) await tasks.prune(buildingId);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudieron cerrar las tareas pendientes", error: String(error) }));
    }
  }

  // --- Agentes de Hermes ---

  /** Encola la instantánea del servidor; se procesan en serie y solo la más reciente. */
  private queueHermes(buildingId: string, snapshot: HermesSnapshot): Promise<void> {
    this.hermesLatest.set(buildingId, snapshot);
    if (!this.hermesDraining) {
      this.hermesDraining = (async () => {
        for (;;) {
          const next = this.hermesLatest.entries().next();
          if (next.done) return;
          const [id, latest] = next.value;
          this.hermesLatest.delete(id);
          try {
            await this.applyHermes(id, latest);
          } catch (error) {
            console.error(JSON.stringify({ level: "error", msg: "world-room: fallo al aplicar agentes de Hermes", error: String(error) }));
          }
        }
      })().finally(() => {
        this.hermesDraining = null;
      });
    }
    return this.hermesDraining;
  }

  private async applyHermes(buildingId: string, snapshot: HermesSnapshot): Promise<void> {
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === buildingId);
    if (!building || building.connector?.status === "revoked") return;
    const plan = planHermesUpsert(building, snapshot.agents);
    if (isStructural(plan)) {
      // Mismo patrón que las mutaciones REST: vaciar pendientes → D1 → recargar → world.changed.
      await this.flushPending();
      await this.connectors.applyHermesPlan(plan);
      await this.reloadFromStore();
    }
    await this.applyStateUpdates(plan.stateUpdates);
  }

  /** Cambios de estado de agentes de Hermes por la ruta de ingesta (difusión inmediata). */
  private async applyStateUpdates(updates: readonly HermesStateUpdate[]): Promise<void> {
    for (const u of updates) {
      const event: NormalizedAgentStateEvent = { agentId: u.agentId, state: u.state, at: u.at, task: u.task, tokensToday: u.tokensToday };
      await this.ingestAgentState(event);
    }
  }

  // --- Auditoría ---

  /** Escribe la entrada (detalle cifrado con AES_KEY). Lanza si D1 falla: el llamador decide. */
  private async audit(input: AuditInput): Promise<void> {
    const key = await importAuditKey(this.env.AES_KEY);
    const record = await sealAuditRecord(key.ok ? key.key : null, input, crypto.randomUUID(), new Date().toISOString());
    await this.connectors.insertAudit(record);
  }

  // --- Terminal ---

  private async acceptTerminal(route: Extract<SocketRoute, { kind: "terminal" }>): Promise<Response> {
    const { buildingId, actor } = route;
    if (!this.world?.buildings.some((b) => b.id === buildingId)) return jsonResponse(404, { error: `No existe el servidor ${buildingId}` });
    const sessionId = crypto.randomUUID();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, socketTags(route, sessionId));
    const now = Date.now();
    const attachment: TerminalAttachment = {
      kind: "terminal",
      buildingId,
      sessionId,
      actor,
      ...(route.session ? { sid: route.session.sid, exp: route.session.exp } : {}),
      mode: null,
      ready: false,
      openedAt: now,
      lastActivityAt: now,
      line: newLineState(),
    };
    server.serializeAttachment(attachment);
    if (route.session) await this.ensureAlarmBy(route.session.exp * 1000 + 500);
    return new Response(null, { status: 101, webSocket: client });
  }

  private sendTerminal(ws: WebSocket, message: TerminalServerMessage): void {
    sendJson(ws, message);
  }

  private terminalReady(ws: WebSocket, att: TerminalAttachment): void {
    this.sendTerminal(ws, {
      type: "term.ready",
      sessionId: att.sessionId,
      mode: att.mode ?? "readonly",
      allowlist: READONLY_COMMANDS,
      idleTimeoutSec: TERMINAL_IDLE_TIMEOUT_SEC,
    });
  }

  /** Serializa por sesión: la auditoría (await) no puede desordenar la entrada. */
  private onTerminalMessage(ws: WebSocket, sessionId: string, raw: string | ArrayBuffer): Promise<void> {
    const previous = this.terminalChains.get(sessionId) ?? Promise.resolve();
    const next = previous
      .then(() => this.handleTerminalMessage(ws, raw))
      .catch((error: unknown) => {
        console.error(JSON.stringify({ level: "error", msg: "world-room: fallo en la terminal", error: String(error) }));
        this.sendTerminal(ws, { type: "term.error", message: "Error interno de la terminal: la sesión se cierra." });
        closeQuietly(ws, 1011, "error");
      });
    this.terminalChains.set(sessionId, next);
    void next.finally(() => {
      if (this.terminalChains.get(sessionId) === next) this.terminalChains.delete(sessionId);
    });
    return next;
  }

  private async handleTerminalMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const att = terminalAttachment(ws); // fresco: el mensaje anterior pudo cambiarlo
    if (!att || typeof raw !== "string") return;
    const message = parseTerminalClientMessage(raw);
    if (!message) {
      this.sendTerminal(ws, { type: "term.error", message: "Mensaje de terminal no válido" });
      return;
    }
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === att.buildingId);
    if (!building) {
      await this.closeTerminal(ws, att, "el servidor ya no existe", null, { notifyConnector: false, sendExit: true });
      return;
    }
    const now = Date.now();
    const base = { buildingId: att.buildingId, sessionId: att.sessionId, actor: att.actor };

    switch (message.type) {
      case "term.open": {
        if (att.mode !== null) {
          this.sendTerminal(ws, { type: "term.error", message: "La sesión ya está abierta" });
          return;
        }
        const connector = building.connector;
        const socket = this.connectorSocket(building.id);
        if (!connector || connector.status !== "online" || !socket) {
          this.sendTerminal(ws, { type: "term.error", message: "El connector de este servidor no está en línea." });
          return;
        }
        if (message.mode === "pty") {
          const reason = ptyOpenError(connector.terminalEnabled, message.confirm);
          if (reason) {
            this.sendTerminal(ws, { type: "term.error", message: reason });
            return;
          }
        }
        // Auditar ANTES de abrir: si no se puede registrar, no se abre.
        const detail = message.mode === "pty" ? `terminal completa ${message.cols}x${message.rows}` : "solo lectura";
        await this.audit({ ...base, kind: "terminal.open", mode: message.mode, detail });
        att.mode = message.mode;
        att.lastActivityAt = now;
        att.ready = message.mode === "readonly";
        ws.serializeAttachment(att);
        if (message.mode === "readonly") this.terminalReady(ws, att);
        else this.sendToConnector(socket, { type: "pty.open", sessionId: att.sessionId, cols: message.cols, rows: message.rows });
        return;
      }
      case "term.exec": {
        if (att.mode !== "readonly" || !att.ready) {
          this.sendTerminal(ws, { type: "term.error", message: "term.exec solo existe en una sesión de solo lectura abierta" });
          return;
        }
        const command = message.command;
        if (!isReadonlyCommand(command)) {
          // El intento queda auditado; el comando NUNCA llega al servidor.
          await this.audit({ ...base, kind: "command", mode: "readonly", detail: `RECHAZADO: ${command}` });
          this.sendTerminal(ws, { type: "term.error", message: "Comando no permitido en modo solo lectura." });
          return;
        }
        const socket = this.connectorSocket(building.id);
        if (!socket) {
          this.sendTerminal(ws, { type: "term.error", message: "El connector de este servidor no está en línea." });
          return;
        }
        await this.audit({ ...base, kind: "command", mode: "readonly", detail: command });
        att.lastActivityAt = now;
        ws.serializeAttachment(att);
        this.sendToConnector(socket, { type: "exec", sessionId: att.sessionId, command });
        return;
      }
      case "term.input": {
        if (att.mode !== "pty" || !att.ready) {
          this.sendTerminal(ws, { type: "term.error", message: "La entrada solo se admite en una terminal completa abierta" });
          return;
        }
        if (!building.connector?.terminalEnabled) {
          await this.closeTerminal(ws, att, "terminal completa deshabilitada", null, { notifyConnector: true, sendExit: true });
          return;
        }
        const socket = this.connectorSocket(building.id);
        const bytes = base64ToBytes(message.b64);
        if (!socket || !bytes) {
          this.sendTerminal(ws, { type: "term.error", message: "El connector de este servidor no está en línea." });
          return;
        }
        // CADA Enter (y cada trozo de teclas crudas) se audita antes de que la entrada llegue al
        // shell; si una escritura falla, se lanza aquí, la sesión se cierra y nada se reenvía.
        await auditThenForward(
          att.line,
          bytes,
          (detail) => this.audit({ ...base, kind: "command", mode: "pty", detail }),
          () => {
            att.lastActivityAt = now;
            ws.serializeAttachment(att);
            this.sendToConnector(socket, { type: "pty.data", sessionId: att.sessionId, b64: message.b64 });
          },
        );
        return;
      }
      case "term.resize": {
        const socket = this.connectorSocket(building.id);
        if (att.mode === "pty" && att.ready && socket) {
          this.sendToConnector(socket, { type: "pty.resize", sessionId: att.sessionId, cols: message.cols, rows: message.rows });
        }
        return;
      }
      case "term.close":
        await this.closeTerminal(ws, att, "sesión cerrada", null, { notifyConnector: true, sendExit: true });
        return;
    }
  }

  /**
   * RPC (fase 10, entrega 3): UN comando de solo lectura en nombre de una clave de agente, en
   * petición/respuesta. Mismas condiciones y misma auditoría que `term.open` (solo lectura) +
   * `term.exec` + `term.close` de la terminal web: connector en línea, comando EXACTO de la lista
   * cerrada (si no, se audita RECHAZADO y nada llega al servidor), y apertura y comando auditados
   * ANTES de enviar. No exige `terminalEnabled` ni `--allow-pty`. La ruta ya comprobó clave, alcance,
   * servidor y `AES_KEY`.
   */
  async keyReadonlyExec(buildingId: string, actor: string, command: string): Promise<KeyExecResult> {
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === buildingId);
    if (!building) return { ok: false, status: 404, error: `No existe el servidor ${buildingId}` };
    const socket = this.connectorSocket(buildingId);
    if (!building.connector || building.connector.status !== "online" || !socket) {
      return { ok: false, status: 409, error: "El connector de este servidor no está en línea." };
    }
    const sessionId = crypto.randomUUID();
    const base = { buildingId, sessionId, actor, mode: "readonly" as const };
    if (!isReadonlyCommand(command)) {
      // El intento queda auditado; el comando NUNCA llega al servidor.
      await this.audit({ ...base, kind: "command", detail: `RECHAZADO: ${command}` });
      return { ok: false, status: 422, error: "Comando no permitido en modo solo lectura." };
    }
    let running = 0;
    for (const waiter of this.keyExecs.values()) if (waiter.buildingId === buildingId) running += 1;
    if (running >= KEY_EXEC_MAX_CONCURRENT) return { ok: false, status: 429, error: "Demasiados comandos en curso en este servidor. Reintenta en unos segundos." };

    const output = new BoundedOutput();
    type End = Parameters<KeyExecWaiter["settle"]>[0] | { kind: "timeout" };
    let settle: (end: End) => void = () => undefined;
    const ended = new Promise<End>((resolve) => (settle = resolve));
    // El hueco se reserva ANTES del primer await: una ráfaga simultánea no puede saltarse el tope.
    this.keyExecs.set(sessionId, { buildingId, output, settle });
    try {
      // Auditar ANTES de enviar: si no se puede registrar, no se ejecuta.
      await this.audit({ ...base, kind: "terminal.open", detail: "solo lectura" });
      await this.audit({ ...base, kind: "command", detail: command });
    } catch (error) {
      this.keyExecs.delete(sessionId);
      throw error;
    }
    const timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => settle({ kind: "timeout" }), KEY_EXEC_TIMEOUT_MS);
    let end: End;
    try {
      this.sendToConnector(socket, { type: "exec", sessionId, command });
      end = await ended;
    } catch {
      // Socket que se cerró entre la comprobación y el envío.
      end = { kind: "error", message: "El connector de este servidor no está disponible." };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.keyExecs.delete(sessionId);
    }
    // La sesión termina SIEMPRE en el host (también tras el tiempo máximo) y su cierre se audita.
    const live = this.connectorSocket(buildingId);
    if (live) {
      try {
        this.sendToConnector(live, { type: "session.close", sessionId });
      } catch {
        // Socket ya cerrado: no queda nada que cerrar en el host.
      }
    }
    const reason = end.kind === "exit" ? end.reason || "comando finalizado" : end.kind === "timeout" ? "tiempo máximo agotado" : `error: ${end.message}`;
    try {
      await this.audit({ ...base, kind: "terminal.close", detail: reason });
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo auditar el cierre", error: String(error) }));
    }
    if (end.kind === "timeout") return { ok: false, status: 504, error: "El servidor no respondió a tiempo." };
    if (end.kind === "error") return { ok: false, status: 502, error: end.message };
    const cutByHost = end.code === null && end.reason.startsWith(CONNECTOR_TRUNCATED_PREFIX);
    if (end.code === null && !cutByHost) {
      if (end.reason.startsWith(CONNECTOR_TIMEOUT_PREFIX)) {
        return { ok: false, status: 504, error: `El comando no terminó en el servidor: ${end.reason}.` };
      }
      return { ok: false, status: 502, error: `El servidor no completó el comando: ${end.reason || "sin motivo"}.` };
    }
    return { ok: true, response: { command, output: output.text(), truncated: output.truncated || cutByHost, exitCode: end.code } };
  }

  // --- Terminal completa para claves de agente (fase 10, entrega 3) ---

  private saveKeyPty(session: KeyPtySession): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO key_pty_sessions (session_id, json) VALUES (?, ?)", session.sessionId, JSON.stringify(session));
  }

  /** La sesión viva, SOLO si es de esa clave y de ese servidor; si no, como si no existiera. */
  private ownKeyPty(buildingId: string, keyId: string, sessionId: string): KeyPtySession | null {
    const session = this.keyPtys.get(sessionId);
    return session && session.keyId === keyId && session.buildingId === buildingId ? session : null;
  }

  private ownKeyPtyTombstone(buildingId: string, keyId: string, sessionId: string): KeyPtyTombstone | null {
    const tomb = this.keyPtyClosed.get(sessionId);
    return tomb && tomb.keyId === keyId && tomb.buildingId === buildingId ? tomb : null;
  }

  private keyPtyBuffer(sessionId: string): CursorBuffer {
    let buffer = this.keyPtyOutput.get(sessionId);
    if (!buffer) {
      buffer = new CursorBuffer();
      this.keyPtyOutput.set(sessionId, buffer);
    }
    return buffer;
  }

  private wakeKeyPty(sessionId: string): void {
    const waiters = this.keyPtyWaiters.get(sessionId);
    if (!waiters) return;
    this.keyPtyWaiters.delete(sessionId);
    for (const wake of waiters) wake();
  }

  /** Serializa por sesión (misma cola que la terminal web): la auditoría no puede desordenar la entrada. */
  private chainKeyPty<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.terminalChains.get(sessionId) ?? Promise.resolve()).then(fn);
    const next = run.then(
      () => undefined,
      () => undefined,
    );
    this.terminalChains.set(sessionId, next);
    void next.finally(() => {
      if (this.terminalChains.get(sessionId) === next) this.terminalChains.delete(sessionId);
    });
    return run;
  }

  /** ¿El connector vigente arrancó con `--allow-pty`? Lo que declaró en su hello (memoria o D1). */
  private async connectorAllowsPty(connectorId: string): Promise<boolean> {
    const memo = this.allowPtyMemo.get(connectorId);
    if (memo !== undefined) return memo;
    const row = await this.env.DB.prepare("SELECT fingerprint FROM connectors WHERE id = ? AND revoked_at IS NULL").bind(connectorId).first<{ fingerprint: string | null }>();
    let allow = false;
    try {
      const hello: unknown = row?.fingerprint ? JSON.parse(row.fingerprint) : null;
      allow = typeof hello === "object" && hello !== null && (hello as Record<string, unknown>)["allowPty"] === true;
    } catch {
      allow = false;
    }
    this.allowPtyMemo.set(connectorId, allow);
    return allow;
  }

  /**
   * RPC: abre una PTY en nombre de una clave de agente. TODAS las condiciones se comprueban aquí, en
   * el momento de abrir y contra el estado guardado (nada de la petición las suple):
   *   a. la clave está vigente y tiene `terminal:pty`;
   *   b. existe concesión humana para (clave, servidor) — hace de `confirm` de la terminal web;
   *   c. el servidor está dentro de los `buildingIds` de la clave;
   *   d. el servidor tiene la terminal completa habilitada;
   *   e. el connector está en línea y arrancó con `--allow-pty` (y el host, al recibir `pty.open`,
   *      tiene la última palabra).
   * `terminal.open` se audita ANTES de enviar nada al host.
   */
  /**
   * Las condiciones a–e de `keyPtyOpen`, leídas del estado guardado en este instante. Devuelve el
   * rechazo, o lo necesario para abrir.
   */
  private async keyPtyOpenConditions(
    buildingId: string,
    keyId: string,
  ): Promise<{ ok: false; status: 403 | 404 | 409; error: string } | { ok: true; socket: WebSocket; keyExpiresAt: number }> {
    const world = await this.ensureLoaded();
    const building = world?.buildings.find((b) => b.id === buildingId);
    if (!building) return { ok: false, status: 404, error: `No existe el servidor ${buildingId}` };
    const key = await new D1AgentKeyRepository(this.env.DB).get(this.env.WORLD_ID, keyId);
    if (!key || agentKeyStatus(key, Date.now()) !== "active") return { ok: false, status: 403, error: "La clave no está vigente" };
    if (!key.scopes.includes("terminal:pty")) return { ok: false, status: 403, error: "La clave no tiene el alcance necesario (terminal:pty)" };
    if (key.buildingIds !== null && !key.buildingIds.includes(buildingId)) return { ok: false, status: 403, error: "La clave no tiene acceso a este servidor" };
    if (!key.ptyBuildingIds.includes(buildingId)) {
      return { ok: false, status: 403, error: "Una persona debe permitir antes la terminal completa de esta clave en este servidor" };
    }
    const connector = building.connector;
    if (!connector || connector.status !== "online" || !this.connectorSocket(buildingId)) return { ok: false, status: 409, error: "El connector de este servidor no está en línea." };
    // La concesión humana (comprobada arriba) es la confirmación: la misma regla que la terminal web.
    const refused = ptyOpenError(connector.terminalEnabled, true);
    if (refused) return { ok: false, status: 409, error: refused };
    if (!(await this.connectorAllowsPty(connector.id))) return { ok: false, status: 409, error: "El connector de este servidor no se arrancó con --allow-pty." };
    // Tras los awaits el estado en memoria puede haber cambiado: se vuelve a leer de forma síncrona.
    const live = (await this.ensureLoaded())?.buildings.find((b) => b.id === buildingId)?.connector;
    const socket = this.connectorSocket(buildingId);
    if (!live || live.status !== "online" || !socket) return { ok: false, status: 409, error: "El connector de este servidor no está en línea." };
    const disabled = ptyOpenError(live.terminalEnabled, true);
    if (disabled) return { ok: false, status: 409, error: disabled };
    return { ok: true, socket, keyExpiresAt: Date.parse(key.expiresAt) };
  }

  async keyPtyOpen(buildingId: string, keyId: string, cols: number, rows: number): Promise<KeyPtyResult<KeyPtyOpenResponse>> {
    const now = Date.now();
    // Primera comprobación: rechaza pronto, sin auditar ni reservar nada.
    const allowed = await this.keyPtyOpenConditions(buildingId, keyId);
    if (!allowed.ok) return allowed;
    let mine = 0;
    for (const other of this.keyPtys.values()) if (other.keyId === keyId) mine += 1;
    if (mine >= KEY_PTY_MAX_SESSIONS_PER_KEY) return { ok: false, status: 409, error: `Esta clave ya tiene ${KEY_PTY_MAX_SESSIONS_PER_KEY} sesiones de terminal abiertas: cierra una antes.` };

    const session: KeyPtySession = {
      sessionId: crypto.randomUUID(),
      buildingId,
      keyId,
      actor: keyActor(keyId),
      keyExpiresAt: allowed.keyExpiresAt,
      cols,
      rows,
      ready: false,
      openedAt: now,
      lastActivityAt: now,
      line: newLineState(),
    };
    // Se reserva ANTES del primer await: dos aperturas simultáneas no pueden saltarse el tope.
    this.keyPtys.set(session.sessionId, session);
    try {
      // Auditar ANTES de abrir: si no se puede registrar, no se abre.
      await this.audit({ buildingId, sessionId: session.sessionId, actor: session.actor, kind: "terminal.open", mode: "pty", detail: `terminal completa ${cols}x${rows}` });
    } catch (error) {
      this.keyPtys.delete(session.sessionId);
      throw error;
    }
    if (!this.keyPtys.has(session.sessionId)) return { ok: false, status: 409, error: "La sesión se cerró antes de abrirse." };
    // Segunda comprobación, con la sesión YA reservada: una revocación que se completó mientras se
    // esperaba a D1 se ve aquí; una posterior encuentra la sesión reservada y la cierra ella misma.
    const still = await this.keyPtyOpenConditions(buildingId, keyId);
    if (!still.ok) {
      await this.closeKeyPty(session, `no se abrió: ${still.error}`, null, false);
      return still;
    }
    if (!this.keyPtys.has(session.sessionId)) return { ok: false, status: 409, error: "La sesión se cerró antes de abrirse." };
    const socket = still.socket;
    this.saveKeyPty(session);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const opened = new Promise<{ ok: true } | { ok: false; message: string; timeout?: true }>((resolve) => {
      this.keyPtyOpening.set(session.sessionId, resolve);
      timer = setTimeout(() => resolve({ ok: false, message: "el servidor no respondió a tiempo", timeout: true }), KEY_PTY_OPEN_TIMEOUT_MS);
    });
    let result: Awaited<typeof opened>;
    try {
      this.sendToConnector(socket, { type: "pty.open", sessionId: session.sessionId, cols, rows });
      result = await opened;
    } catch {
      result = { ok: false, message: "el connector no está disponible" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.keyPtyOpening.delete(session.sessionId);
    }
    if (!result.ok) {
      // Solo tras el tiempo máximo puede quedar algo abierto en el host: se le pide cerrarlo.
      await this.closeKeyPty(session, `no se abrió: ${result.message}`, null, result.timeout === true);
      return result.timeout === true ? { ok: false, status: 504, error: "El servidor no respondió a tiempo." } : { ok: false, status: 409, error: `No se abrió la terminal: ${result.message}` };
    }
    await this.ensureAlarmBy(Math.min(now + 30_000, session.keyExpiresAt + 500));
    return {
      ok: true,
      response: { sessionId: session.sessionId, cols, rows, cursor: 0, idleTimeoutSec: TERMINAL_IDLE_TIMEOUT_SEC, maxSessionSec: TERMINAL_MAX_SESSION_MS / 1000 },
    };
  }

  /** RPC: teclea en la PTY de una clave. CADA Enter se audita ANTES de reenviar (auditThenForward). */
  keyPtyWrite(buildingId: string, keyId: string, sessionId: string, b64: string): Promise<KeyPtyResult<KeyPtyWriteResponse>> {
    return this.chainKeyPty(sessionId, async (): Promise<KeyPtyResult<KeyPtyWriteResponse>> => {
      const session = this.ownKeyPty(buildingId, keyId, sessionId);
      if (!session) {
        const tomb = this.ownKeyPtyTombstone(buildingId, keyId, sessionId);
        return tomb ? { ok: false, status: 409, error: `La sesión está cerrada: ${tomb.reason}` } : { ok: false, status: 404, error: KEY_PTY_NOT_FOUND };
      }
      const now = Date.now();
      if (now >= session.keyExpiresAt) {
        await this.closeKeyPty(session, "clave caducada", null, true);
        return { ok: false, status: 409, error: "La sesión está cerrada: clave caducada" };
      }
      const world = await this.ensureLoaded();
      const building = world?.buildings.find((b) => b.id === buildingId);
      if (!building?.connector?.terminalEnabled) {
        await this.closeKeyPty(session, building ? "terminal completa deshabilitada" : "el servidor ya no existe", null, true);
        return { ok: false, status: 409, error: "La sesión está cerrada: terminal completa deshabilitada" };
      }
      const socket = this.connectorSocket(buildingId);
      const bytes = base64ToBytes(b64);
      if (!session.ready || !socket || !bytes || bytes.length === 0) return { ok: false, status: 409, error: "El connector de este servidor no está en línea." };
      const base = { buildingId, sessionId, actor: session.actor, kind: "command" as const, mode: "pty" as const };
      let gone = false;
      try {
        await auditThenForward(
          session.line,
          bytes,
          (detail) => this.audit({ ...base, detail }),
          () => {
            // La sesión pudo cerrarse mientras se auditaba: ni se guarda de nuevo ni se reenvía nada.
            if (this.keyPtys.get(sessionId) !== session) {
              gone = true;
              return;
            }
            session.lastActivityAt = now;
            this.saveKeyPty(session);
            this.sendToConnector(socket, { type: "pty.data", sessionId, b64 });
          },
        );
      } catch (error) {
        // Sin auditoría nada llega al shell, y la sesión no sigue abierta a medias.
        await this.closeKeyPty(session, "error interno de la terminal", null, true);
        throw error;
      }
      if (gone) {
        const tomb = this.ownKeyPtyTombstone(buildingId, keyId, sessionId);
        return { ok: false, status: 409, error: `La sesión está cerrada: ${tomb?.reason ?? "se cerró durante la escritura"}` };
      }
      return { ok: true, response: { accepted: bytes.length } };
    });
  }

  /** RPC: salida desde `cursor`; puede esperar hasta `waitMs` a que haya salida nueva o la sesión se cierre. */
  async keyPtyRead(buildingId: string, keyId: string, sessionId: string, cursor: number, waitMs: number): Promise<KeyPtyResult<KeyPtyReadResponse>> {
    const view = (): { buffer: CursorBuffer; tomb: KeyPtyTombstone | null } | null => {
      if (this.ownKeyPty(buildingId, keyId, sessionId)) return { buffer: this.keyPtyBuffer(sessionId), tomb: null };
      const tomb = this.ownKeyPtyTombstone(buildingId, keyId, sessionId);
      return tomb ? { buffer: tomb.output, tomb } : null;
    };
    let current = view();
    if (!current) return { ok: false, status: 404, error: KEY_PTY_NOT_FOUND };
    const wait = Math.min(waitMs, KEY_PTY_READ_MAX_WAIT_MS);
    if (!current.tomb && wait > 0 && current.buffer.end <= cursor) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake: () => void = () => undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        const waiters = this.keyPtyWaiters.get(sessionId) ?? new Set<() => void>();
        waiters.add(resolve);
        this.keyPtyWaiters.set(sessionId, waiters);
        timer = setTimeout(resolve, wait);
      });
      if (timer !== undefined) clearTimeout(timer);
      this.keyPtyWaiters.get(sessionId)?.delete(wake);
      current = view();
      if (!current) return { ok: false, status: 404, error: KEY_PTY_NOT_FOUND };
    }
    const chunk = current.buffer.read(cursor, KEY_PTY_READ_MAX_BYTES);
    return {
      ok: true,
      response: { output: chunk.output, cursor: chunk.next, dropped: chunk.dropped, closed: current.tomb !== null, exitCode: current.tomb?.code ?? null, reason: current.tomb?.reason ?? null },
    };
  }

  /** RPC: cierra la sesión (el shell termina en el host). Idempotente para su dueña. */
  async keyPtyClose(buildingId: string, keyId: string, sessionId: string): Promise<KeyPtyResult<KeyPtyCloseResponse>> {
    const session = this.ownKeyPty(buildingId, keyId, sessionId);
    if (!session) {
      return this.ownKeyPtyTombstone(buildingId, keyId, sessionId) ? { ok: true, response: { closed: true } } : { ok: false, status: 404, error: KEY_PTY_NOT_FOUND };
    }
    await this.chainKeyPty(sessionId, () => this.closeKeyPty(session, "sesión cerrada", null, true));
    return { ok: true, response: { closed: true } };
  }

  /**
   * RPC (S4): cierra YA las sesiones PTY de una clave — todas (clave revocada) o las de un servidor
   * (concesión retirada). El shell termina en el host: no basta con rechazar la siguiente petición.
   */
  async keyPtyRevoked(keyId: string, buildingId: string | null, reason: string): Promise<number> {
    let closed = 0;
    for (const session of [...this.keyPtys.values()]) {
      if (session.keyId !== keyId || (buildingId !== null && session.buildingId !== buildingId)) continue;
      await this.closeKeyPty(session, reason, null, true);
      closed += 1;
    }
    return closed;
  }

  private async onKeyPtyMessage(
    session: KeyPtySession,
    message: Exclude<ConnectorInbound, { type: "hello" | "capabilities" | "heartbeat" | "agents" | "state" | "action.result" | "task.update" }>,
  ): Promise<void> {
    switch (message.type) {
      case "pty.opened":
        if (!session.ready) {
          session.ready = true;
          this.saveKeyPty(session);
          this.keyPtyOpening.get(session.sessionId)?.({ ok: true });
        }
        return;
      case "pty.data": {
        const data = session.ready ? base64ToBytes(message.b64) : null;
        if (data) {
          this.keyPtyBuffer(session.sessionId).push(data);
          this.wakeKeyPty(session.sessionId);
        }
        return;
      }
      case "pty.exit":
        await this.closeKeyPty(session, message.reason || "el shell terminó", message.code, false);
        return;
      case "error":
        // La PTY no llegó a abrirse (p. ej. connector sin --allow-pty o tope de sesiones del host).
        if (!session.ready) this.keyPtyOpening.get(session.sessionId)?.({ ok: false, message: message.message });
        return;
      default:
        return;
    }
  }

  /** Cierra una sesión de clave: avisa al host, audita (línea pendiente + cierre) y despierta las lecturas. */
  private async closeKeyPty(session: KeyPtySession, reason: string, code: number | null, notifyConnector: boolean): Promise<void> {
    // Se retira antes de los awaits: un segundo cierre concurrente no duplica nada.
    if (!this.keyPtys.delete(session.sessionId)) return;
    this.ctx.storage.sql.exec("DELETE FROM key_pty_sessions WHERE session_id = ?", session.sessionId);
    const pending = flushLine(session.line);
    const now = Date.now();
    for (const [id, tomb] of this.keyPtyClosed) {
      if (now - tomb.closedAt > KEY_PTY_TOMBSTONE_MS || this.keyPtyClosed.size >= KEY_PTY_TOMBSTONE_MAX) this.keyPtyClosed.delete(id);
    }
    this.keyPtyClosed.set(session.sessionId, { buildingId: session.buildingId, keyId: session.keyId, reason, code, output: this.keyPtyBuffer(session.sessionId), closedAt: now });
    this.keyPtyOutput.delete(session.sessionId);
    this.keyPtyOpening.get(session.sessionId)?.({ ok: false, message: reason });
    this.wakeKeyPty(session.sessionId);
    if (notifyConnector) {
      const socket = this.connectorSocket(session.buildingId);
      if (socket) {
        try {
          this.sendToConnector(socket, { type: "session.close", sessionId: session.sessionId });
        } catch {
          // Socket ya cerrado: el host cierra sus PTY al perder la conexión.
        }
      }
    }
    const base = { buildingId: session.buildingId, sessionId: session.sessionId, actor: session.actor, mode: "pty" as const };
    try {
      if (pending !== null) await this.audit({ ...base, kind: "command", detail: `${pending} (sin Enter)` });
      await this.audit({ ...base, kind: "terminal.close", detail: reason });
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo auditar el cierre", error: String(error) }));
    }
  }

  /** Mensajes del connector para una sesión: solo a terminales del MISMO servidor. */
  private async relayToTerminal(
    connector: ConnectorAttachment,
    message: Exclude<ConnectorInbound, { type: "hello" | "capabilities" | "heartbeat" | "agents" | "state" | "action.result" | "task.update" }>,
  ): Promise<void> {
    if (message.sessionId === null) return;
    // Sesión de solo lectura de una clave de agente: no hay socket de navegador, la salida se acumula.
    const keyExec = this.keyExecs.get(message.sessionId);
    if (keyExec) {
      if (keyExec.buildingId !== connector.buildingId) return;
      if (message.type === "exec.output") keyExec.output.pushBase64(message.b64);
      else if (message.type === "exec.exit") keyExec.settle({ kind: "exit", code: message.code, reason: message.reason });
      else if (message.type === "error") keyExec.settle({ kind: "error", message: message.message });
      return;
    }
    // Sesión PTY de una clave de agente: la salida se acumula para sus lecturas con cursor.
    const keyPty = this.keyPtys.get(message.sessionId);
    if (keyPty) {
      if (keyPty.buildingId === connector.buildingId) await this.onKeyPtyMessage(keyPty, message);
      return;
    }
    const ws = this.ctx.getWebSockets(terminalSessionTag(message.sessionId))[0];
    const att = ws ? terminalAttachment(ws) : null;
    if (!ws || !att || att.buildingId !== connector.buildingId) return;
    switch (message.type) {
      case "exec.output":
      case "pty.data":
        this.sendTerminal(ws, { type: "term.output", b64: message.b64 });
        return;
      case "exec.exit":
        // Fin de UN comando de solo lectura: la sesión sigue abierta para el siguiente.
        this.sendTerminal(ws, { type: "term.exit", code: message.code, reason: message.reason || "comando finalizado" });
        return;
      case "pty.opened":
        if (att.mode === "pty" && !att.ready) {
          att.ready = true;
          ws.serializeAttachment(att);
          this.terminalReady(ws, att);
        }
        return;
      case "pty.exit":
        await this.closeTerminal(ws, att, message.reason || "el shell terminó", message.code, { notifyConnector: false, sendExit: true });
        return;
      case "error":
        this.sendTerminal(ws, { type: "term.error", message: message.message });
        if (att.mode === "pty" && !att.ready) {
          // La PTY no llegó a abrirse (p. ej. connector sin --allow-pty).
          await this.closeTerminal(ws, att, `no se abrió: ${message.message}`, null, { notifyConnector: false, sendExit: true });
        }
        return;
    }
  }

  /** Cierra la sesión: avisa al connector, audita (línea pendiente + cierre) y cierra el socket. */
  private async closeTerminal(
    ws: WebSocket,
    att: TerminalAttachment,
    reason: string,
    code: number | null,
    opts: { notifyConnector: boolean; sendExit: boolean },
  ): Promise<void> {
    const mode = att.mode;
    const pending = flushLine(att.line);
    // Se marca cerrada antes de los awaits: un segundo cierre concurrente no duplica auditoría.
    att.mode = null;
    att.ready = false;
    try {
      ws.serializeAttachment(att);
    } catch {
      // Socket ya cerrado: el adjunto da igual.
    }
    if (mode !== null) {
      if (opts.notifyConnector) {
        const socket = this.connectorSocket(att.buildingId);
        if (socket) this.sendToConnector(socket, { type: "session.close", sessionId: att.sessionId });
      }
      const base = { buildingId: att.buildingId, sessionId: att.sessionId, actor: att.actor, mode };
      try {
        if (pending !== null && mode === "pty") await this.audit({ ...base, kind: "command", detail: `${pending} (sin Enter)` });
        await this.audit({ ...base, kind: "terminal.close", detail: reason });
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "world-room: no se pudo auditar el cierre", error: String(error) }));
      }
    }
    if (opts.sendExit) {
      this.sendTerminal(ws, { type: "term.exit", code, reason });
      closeQuietly(ws, 1000, "cerrada");
    }
  }

  private async closeBuildingTerminals(buildingId: string, reason: string, onlyPty: boolean): Promise<void> {
    for (const ws of this.ctx.getWebSockets(terminalBuildingTag(buildingId))) {
      const att = terminalAttachment(ws);
      if (!att || (onlyPty && att.mode !== "pty")) continue;
      await this.closeTerminal(ws, att, reason, null, { notifyConnector: true, sendExit: true });
    }
    // Las sesiones de claves de agente son siempre PTY: se cierran por los mismos motivos.
    for (const session of [...this.keyPtys.values()]) {
      if (session.buildingId === buildingId) await this.closeKeyPty(session, reason, null, true);
    }
  }
}
