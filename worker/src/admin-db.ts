// Repositorio D1 de la Fase 5: estado medido, acciones, ajustes, capacidades y notificaciones.
// Consultas parametrizadas (§8). Todo lo que sale de aquí es solo para el administrador: nada de esto
// entra en el mundo ni en la proyección pública.
import {
  ACTION_STATUSES,
  ACTION_TIMEOUT_MS,
  DEFAULT_SERVER_SETTINGS,
  NOTIFICATION_KINDS,
  SERVER_ACTIONS,
  type ActionArgs,
  type ActionRecord,
  type ActionStatus,
  type AppNotification,
  type NotificationKind,
  type NotificationList,
  type NotificationSeverity,
  type PackageManager,
  type ServerAction,
  type ServerAdminBundle,
  type ConnectorPermissions,
  type ServerCapabilities,
  type ServerSettings,
  type StateKind,
  type StateOf,
} from "../../src/lib/admin-protocol";
import { failureNotification, MAX_NOTIFICATIONS_PER_BUILDING, type NotificationDraft } from "./admin-rules";

const BUILDING_IN_WORLD = "SELECT id FROM buildings WHERE world_id = ?";
const LIVE = "('pending','running')";
/** Las acciones que devuelve el paquete de administración. */
export const BUNDLE_ACTIONS = 20;

/** Carpetas guardadas como JSON (las escribió este mismo repositorio); ilegible = ninguna. */
function parseRoots(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

interface ActionRow {
  id: string;
  building_id: string;
  action: string;
  args: string | null;
  status: string;
  requested_at: string;
  finished_at: string | null;
  summary: string | null;
}

interface NotificationRow {
  id: string;
  building_id: string;
  building_name: string;
  kind: string;
  severity: string;
  title: string;
  body: string;
  created_at: string;
  read_at: string | null;
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toAction(row: ActionRow): ActionRecord {
  const action = (SERVER_ACTIONS as readonly string[]).includes(row.action) ? (row.action as ServerAction) : "proc.list";
  const status = (ACTION_STATUSES as readonly string[]).includes(row.status) ? (row.status as ActionStatus) : "failed";
  // `args` lo escribe solo este módulo, ya validado (parseActionRequest).
  const args = parseJson(row.args) as ActionArgs | null;
  return { id: row.id, buildingId: row.building_id, action, args, status, requestedAt: row.requested_at, finishedAt: row.finished_at, summary: row.summary };
}

function toNotification(row: NotificationRow): AppNotification {
  const kind = (NOTIFICATION_KINDS as readonly string[]).includes(row.kind) ? (row.kind as NotificationKind) : "action.failed";
  const severity: NotificationSeverity = row.severity === "critical" || row.severity === "warn" ? row.severity : "info";
  return { id: row.id, buildingId: row.building_id, buildingName: row.building_name, kind, severity, title: row.title, body: row.body, createdAt: row.created_at, readAt: row.read_at };
}

/** Texto de resumen de una acción vencida. */
function timeoutSummary(action: ServerAction): string {
  const minutes = Math.max(1, Math.round(ACTION_TIMEOUT_MS[action] / 60_000));
  const limit = ACTION_TIMEOUT_MS[action] < 60_000 ? `${Math.round(ACTION_TIMEOUT_MS[action] / 1000)} s` : `${minutes} min`;
  return `Sin respuesta del servidor en ${limit}.`;
}

export class D1AdminRepository {
  constructor(private readonly db: D1Database) {}

  // --- Servidores ---

  /** Nombre del servidor (para `confirm`); null si no existe en este mundo. */
  async buildingName(worldId: string, buildingId: string): Promise<string | null> {
    const row = await this.db.prepare("SELECT name FROM buildings WHERE id = ? AND world_id = ?").bind(buildingId, worldId).first<{ name: string }>();
    return row?.name ?? null;
  }

  /** ¿Hay un connector activo (no revocado) y en línea? Lo mantiene el WorldRoom en `connectors.status`. */
  async connectorVersion(buildingId: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT version FROM connectors WHERE building_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .bind(buildingId)
      .first<{ version: string | null }>();
    return row?.version ?? null;
  }

  async connectorOnline(buildingId: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT status FROM connectors WHERE building_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .bind(buildingId)
      .first<{ status: string }>();
    return row?.status === "online";
  }

  // --- Capacidades y ajustes ---

  async getCapabilities(buildingId: string): Promise<ServerCapabilities> {
    const row = await this.db
      .prepare("SELECT allow_actions, package_manager, clamav, crowdsec, managed, allow_pty, allow_tasks, file_roots, files_write FROM server_capabilities WHERE building_id = ?")
      .bind(buildingId)
      .first<{ allow_actions: number; package_manager: string | null; clamav: number; crowdsec: number; managed: number; allow_pty: number; allow_tasks: number; file_roots: string; files_write: number }>();
    if (!row) return { managed: false, allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, packageManager: null, clamav: false, crowdsec: false };
    const manager = row.package_manager === "apt" || row.package_manager === "dnf" || row.package_manager === "pacman" ? (row.package_manager as PackageManager) : null;
    return {
      managed: row.managed === 1,
      allowActions: row.allow_actions === 1,
      allowPty: row.allow_pty === 1,
      allowTasks: row.allow_tasks === 1,
      fileRoots: parseRoots(row.file_roots),
      filesWrite: row.files_write === 1,
      packageManager: manager,
      clamav: row.clamav === 1,
      crowdsec: row.crowdsec === 1,
    };
  }

  /**
   * Permisos que valen AHORA. La terminal exige dos llaves (la del connector y `terminal_enabled`): si
   * falta una está cerrada, y volver a abrirla cuenta como activar.
   */
  async effectivePermissions(buildingId: string): Promise<{ managed: boolean; permissions: ConnectorPermissions }> {
    const [caps, connector] = await Promise.all([
      this.getCapabilities(buildingId),
      this.db
        .prepare("SELECT terminal_enabled FROM connectors WHERE building_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .bind(buildingId)
        .first<{ terminal_enabled: number }>(),
    ]);
    return {
      managed: caps.managed,
      permissions: { allowActions: caps.allowActions, allowPty: caps.allowPty && connector?.terminal_enabled === 1, allowTasks: caps.allowTasks, fileRoots: caps.fileRoots, filesWrite: caps.filesWrite },
    };
  }

  async upsertCapabilities(buildingId: string, caps: ServerCapabilities, at: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at, managed, allow_pty, allow_tasks, file_roots, files_write, crowdsec)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(building_id) DO UPDATE SET allow_actions = excluded.allow_actions, package_manager = excluded.package_manager,
           clamav = excluded.clamav, updated_at = excluded.updated_at, managed = excluded.managed, allow_pty = excluded.allow_pty, allow_tasks = excluded.allow_tasks,
           file_roots = excluded.file_roots, files_write = excluded.files_write, crowdsec = excluded.crowdsec`,
      )
      .bind(buildingId, caps.allowActions ? 1 : 0, caps.packageManager, caps.clamav ? 1 : 0, at, caps.managed ? 1 : 0, caps.allowPty ? 1 : 0, caps.allowTasks ? 1 : 0, JSON.stringify(caps.fileRoots), caps.filesWrite ? 1 : 0, caps.crowdsec === true ? 1 : 0)
      .run();
  }

  async getSettings(buildingId: string): Promise<ServerSettings> {
    const row = await this.db
      .prepare("SELECT auto_update, auto_update_hour FROM server_settings WHERE building_id = ?")
      .bind(buildingId)
      .first<{ auto_update: number; auto_update_hour: number }>();
    return row ? { autoUpdate: row.auto_update === 1, autoUpdateHour: row.auto_update_hour } : { ...DEFAULT_SERVER_SETTINGS };
  }

  async upsertSettings(buildingId: string, settings: ServerSettings): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO server_settings (building_id, auto_update, auto_update_hour) VALUES (?, ?, ?)
         ON CONFLICT(building_id) DO UPDATE SET auto_update = excluded.auto_update, auto_update_hour = excluded.auto_update_hour`,
      )
      .bind(buildingId, settings.autoUpdate ? 1 : 0, settings.autoUpdateHour)
      .run();
  }

  // --- Estado medido ---

  async getState<K extends StateKind>(buildingId: string, kind: K): Promise<StateOf<K> | null> {
    const row = await this.db.prepare("SELECT data FROM server_state WHERE building_id = ? AND kind = ?").bind(buildingId, kind).first<{ data: string }>();
    // Lo escribió este módulo con la forma ya validada por connector-protocol.ts.
    return row ? (parseJson(row.data) as StateOf<K> | null) : null;
  }

  async upsertState(buildingId: string, kind: StateKind, data: unknown, measuredAt: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO server_state (building_id, kind, data, measured_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(building_id, kind) DO UPDATE SET data = excluded.data, measured_at = excluded.measured_at`,
      )
      .bind(buildingId, kind, JSON.stringify(data), measuredAt)
      .run();
  }

  // --- Acciones ---

  /**
   * Registra una acción `pending` SOLO si el servidor no tiene otra viva (una sola sentencia: dos
   * peticiones simultáneas no pueden ganar ambas). false = ya había una en curso (429).
   */
  async insertActionIfIdle(record: { id: string; buildingId: string; action: ServerAction; args: ActionArgs | null; requestedAt: string }): Promise<boolean> {
    const result = await this.db
      .prepare(
        `INSERT INTO server_actions (id, building_id, action, args, status, requested_at)
         SELECT ?1, ?2, ?3, ?4, 'pending', ?5
          WHERE NOT EXISTS (SELECT 1 FROM server_actions WHERE building_id = ?2 AND status IN ${LIVE})`,
      )
      .bind(record.id, record.buildingId, record.action, record.args === null ? null : JSON.stringify(record.args), record.requestedAt)
      .run();
    return result.meta.changes === 1;
  }

  async getAction(buildingId: string, actionId: string): Promise<ActionRecord | null> {
    const row = await this.db.prepare("SELECT * FROM server_actions WHERE id = ? AND building_id = ?").bind(actionId, buildingId).first<ActionRow>();
    return row ? toAction(row) : null;
  }

  async listActions(buildingId: string, limit = BUNDLE_ACTIONS): Promise<ActionRecord[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM server_actions WHERE building_id = ? ORDER BY requested_at DESC, rowid DESC LIMIT ?")
      .bind(buildingId, limit)
      .all<ActionRow>();
    return results.map(toAction);
  }

  /** Pasa a `running` una acción `pending` ya entregada al connector. */
  async markRunning(actionId: string): Promise<void> {
    await this.db.prepare("UPDATE server_actions SET status = 'running' WHERE id = ? AND status = 'pending'").bind(actionId).run();
  }

  /** Cierra una acción viva (pending o running) del servidor; null si no existía, era de otro o ya estaba cerrada. */
  async finishAction(buildingId: string, actionId: string, status: Exclude<ActionStatus, "pending" | "running">, summary: string | null, at: string): Promise<ActionRecord | null> {
    const row = await this.db
      // Excepción: `reboot` y `shutdown` responden ok ANTES de ejecutar; si el helper falla después, el connector
      // manda un `failed` con el mismo id y debe corregir el estado (si no, la UI diría «Reiniciando» o
      // «Apagando» para siempre). El ok inicial es el final de la acción: la desconexión posterior no la toca.
      .prepare(
        `UPDATE server_actions SET status = ?, finished_at = ?, summary = ? WHERE id = ? AND building_id = ? AND (status IN ${LIVE} OR (? = 'failed' AND action IN ('reboot','shutdown') AND status = 'ok')) RETURNING *`,
      )
      .bind(status, at, summary, actionId, buildingId, status)
      .first<ActionRow>();
    return row ? toAction(row) : null;
  }

  /** Hay una acción pendiente/en curso de este tipo (p. ej. updates.apply) o terminada hace poco. */
  async hasLiveAction(buildingId: string, action: ServerAction): Promise<boolean> {
    const row = await this.db
      .prepare(`SELECT 1 FROM server_actions WHERE building_id = ? AND action = ? AND status IN ${LIVE} LIMIT 1`)
      .bind(buildingId, action)
      .first();
    return row !== null;
  }

  /**
   * Marca `timeout` las acciones vivas que pasaron su plazo (ACTION_TIMEOUT_MS) y avisa. Se llama de forma
   * perezosa al leer o pedir acciones de UN servidor y desde la alarma del WorldRoom para TODOS (sin
   * buildingId): así una acción abandonada se cierra y notifica aunque nadie mire el panel.
   */
  async expireStale(worldId: string, nowMs: number, buildingId?: string): Promise<ActionRecord[]> {
    const live = buildingId
      ? await this.db.prepare(`SELECT * FROM server_actions WHERE building_id = ? AND status IN ${LIVE}`).bind(buildingId).all<ActionRow>()
      : await this.db.prepare(`SELECT * FROM server_actions WHERE status IN ${LIVE} AND building_id IN (${BUILDING_IN_WORLD})`).bind(worldId).all<ActionRow>();
    const expired: ActionRecord[] = [];
    const at = new Date(nowMs).toISOString();
    for (const row of live.results) {
      const record = toAction(row);
      const started = Date.parse(record.requestedAt);
      if (Number.isNaN(started) || nowMs - started <= ACTION_TIMEOUT_MS[record.action]) continue;
      const closed = await this.finishAction(record.buildingId, record.id, "timeout", timeoutSummary(record.action), at);
      if (!closed) continue; // otro lo cerró entre medias
      expired.push(closed);
      const note = failureNotification(closed.action, "timeout", closed.summary);
      if (note) await this.insertNotification({ ...note, buildingId: closed.buildingId, at });
    }
    return expired;
  }

  async bundle(worldId: string, buildingId: string): Promise<ServerAdminBundle> {
    await this.expireStale(worldId, Date.now(), buildingId);
    const [capabilities, settings, updates, security, processes, crowdsec, actions] = await Promise.all([
      this.getCapabilities(buildingId),
      this.getSettings(buildingId),
      this.getState(buildingId, "updates"),
      this.getState(buildingId, "security"),
      this.getState(buildingId, "processes"),
      this.getState(buildingId, "crowdsec"),
      this.listActions(buildingId),
    ]);
    return { buildingId, capabilities, settings, updates, security, processes, crowdsec, actions };
  }

  // --- Notificaciones ---

  /**
   * Inserta una notificación. No duplica: una idéntica (mismo servidor, tipo, título y cuerpo) todavía
   * sin leer se descarta (false). Aplica la retención de MAX_NOTIFICATIONS_PER_BUILDING.
   */
  async insertNotification(draft: NotificationDraft): Promise<boolean> {
    const duplicate = await this.db
      .prepare("SELECT 1 FROM notifications WHERE building_id = ? AND kind = ? AND title = ? AND body = ? AND read_at IS NULL LIMIT 1")
      .bind(draft.buildingId, draft.kind, draft.title, draft.body)
      .first();
    if (duplicate) return false;
    await this.db
      .prepare("INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
      .bind(crypto.randomUUID(), draft.buildingId, draft.kind, draft.severity, draft.title, draft.body, draft.at)
      .run();
    await this.enforceRetention(draft.buildingId);
    return true;
  }

  /** Máx. N por servidor: caen primero las leídas más antiguas y, si aún sobran, las más antiguas sin más. */
  private async enforceRetention(buildingId: string): Promise<void> {
    const count = await this.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE building_id = ?").bind(buildingId).first<{ n: number }>();
    const excess = (count?.n ?? 0) - MAX_NOTIFICATIONS_PER_BUILDING;
    if (excess <= 0) return;
    await this.db
      .prepare(
        `DELETE FROM notifications WHERE id IN (
           SELECT id FROM notifications WHERE building_id = ? AND read_at IS NOT NULL ORDER BY created_at ASC, rowid ASC LIMIT ?)`,
      )
      .bind(buildingId, excess)
      .run();
    const after = await this.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE building_id = ?").bind(buildingId).first<{ n: number }>();
    const rest = (after?.n ?? 0) - MAX_NOTIFICATIONS_PER_BUILDING;
    if (rest > 0) {
      await this.db
        .prepare("DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE building_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?)")
        .bind(buildingId, rest)
        .run();
    }
  }

  /** Último aviso de conectividad (offline u online) del servidor, o null si no hay. */
  async lastConnectivityNotice(buildingId: string): Promise<"server.offline" | "server.online" | null> {
    const row = await this.db
      .prepare("SELECT kind FROM notifications WHERE building_id = ? AND kind IN ('server.offline','server.online') ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .bind(buildingId)
      .first<{ kind: string }>();
    return row?.kind === "server.offline" || row?.kind === "server.online" ? row.kind : null;
  }

  /** ¿Se creó una notificación de este tipo desde `sinceIso`? (leída o no). */
  async hasRecentNotification(buildingId: string, kind: NotificationKind, sinceIso: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 FROM notifications WHERE building_id = ? AND kind = ? AND created_at >= ? LIMIT 1")
      .bind(buildingId, kind, sinceIso)
      .first();
    return row !== null;
  }

  async listNotifications(worldId: string, opts: { unreadOnly: boolean; limit: number }): Promise<NotificationList> {
    const { results } = await this.db
      .prepare(
        `SELECT n.id, n.building_id, b.name AS building_name, n.kind, n.severity, n.title, n.body, n.created_at, n.read_at
           FROM notifications n JOIN buildings b ON b.id = n.building_id
          WHERE b.world_id = ?1 ${opts.unreadOnly ? "AND n.read_at IS NULL" : ""}
          ORDER BY n.created_at DESC, n.rowid DESC LIMIT ?2`,
      )
      .bind(worldId, opts.limit)
      .all<NotificationRow>();
    return { notifications: results.map(toNotification), unreadCount: await this.unreadCount(worldId) };
  }

  async unreadCount(worldId: string): Promise<number> {
    const row = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL AND building_id IN (${BUILDING_IN_WORLD})`)
      .bind(worldId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** Borra las notificaciones ya leídas del mundo; las no leídas se quedan. */
  async deleteRead(worldId: string): Promise<void> {
    await this.db.prepare(`DELETE FROM notifications WHERE read_at IS NOT NULL AND building_id IN (${BUILDING_IN_WORLD})`).bind(worldId).run();
  }

  /** Marca como leídas (las ya leídas conservan su hora). */
  async markRead(worldId: string, ids: readonly string[], all: boolean, at: string): Promise<void> {
    if (all) {
      await this.db
        .prepare(`UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND building_id IN (${BUILDING_IN_WORLD})`)
        .bind(at, worldId)
        .run();
      return;
    }
    for (const id of ids) {
      await this.db
        .prepare(`UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL AND building_id IN (${BUILDING_IN_WORLD})`)
        .bind(at, id, worldId)
        .run();
    }
  }
}
