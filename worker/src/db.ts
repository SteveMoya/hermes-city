// Capa de repositorio (IMPLEMENTATION §3, Fase 2, punto 2): la interfaz WorldRepository
// aísla el resto del Worker de D1 para poder cambiar de base. Todas las consultas van
// parametrizadas con .bind() (§8); las escrituras relacionadas se agrupan con batch().
import type { Alert, AlertRule, AlertSeverity, WorldSnapshot } from "../../src/lib/protocol";
import type {
  Agent,
  AgentSource,
  AgentState,
  Building,
  BuildingMetrics,
  BuildingStyle,
  ConnectorInfo,
  ConnectorStatus,
  Floor,
  FloorKind,
  ServerState,
  SpritePaletteName,
  TimeOfDay,
  World,
} from "../../src/lib/types";
import type { AgentInput, BuildingInput, FloorInput } from "./validation";

/** Error de dominio con código HTTP sugerido (404 inexistente, 409 conflicto). */
export class RepoError extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/** Cambio de estado de agente pendiente de persistir (lo produce la ingesta del WorldRoom). */
export interface AgentStateWrite {
  agentId: string;
  state: AgentState;
  task: string | null;
  tokensToday?: number;
  at: string;
  /** Estado anterior: si difiere, se registra un evento state_change; si no, uno task. */
  previousState: AgentState;
}

export interface MetricsWrite {
  id: string;
  buildingId: string;
  metrics: BuildingMetrics;
}

export interface BuildingStateWrite {
  buildingId: string;
  state: ServerState;
}

export interface PendingBatch {
  agentStates: AgentStateWrite[];
  metrics: MetricsWrite[];
  buildingStates: BuildingStateWrite[];
}

export interface WorldExport {
  version: 1;
  exportedAt: string;
  world: WorldSnapshot;
  /** Histórico completo de alertas (abiertas y resueltas). */
  alertHistory: Alert[];
  /** Histórico de métricas por servidor, más reciente primero. */
  metricsHistory: Array<BuildingMetrics & { buildingId: string }>;
}

export interface WorldRepository {
  getWorld(worldId: string): Promise<World | null>;
  getOpenAlerts(worldId: string): Promise<Alert[]>;
  /** Último cambio de estado registrado por agente (para la regla "error > 15 min"). */
  getLastStateChange(agentIds: readonly string[]): Promise<Record<string, string>>;
  createBuilding(worldId: string, input: BuildingInput & { name: string }, id: string): Promise<void>;
  updateBuilding(worldId: string, id: string, input: BuildingInput): Promise<void>;
  deleteBuilding(worldId: string, id: string): Promise<void>;
  createFloor(worldId: string, input: FloorInput & { buildingId: string; name: string; kind: FloorKind; position: number }, id: string): Promise<void>;
  updateFloor(worldId: string, id: string, input: FloorInput): Promise<void>;
  deleteFloor(worldId: string, id: string): Promise<void>;
  createAgent(worldId: string, input: AgentInput & { floorId: string; name: string }, id: string, now: string): Promise<void>;
  updateAgent(worldId: string, id: string, input: AgentInput, now: string): Promise<void>;
  deleteAgent(worldId: string, id: string): Promise<void>;
  /** Mueve respetando la capacidad del piso destino (409 si está lleno). */
  moveAgent(worldId: string, agentId: string, floorId: string): Promise<void>;
  insertAlerts(alerts: readonly Alert[]): Promise<void>;
  resolveAlerts(ids: readonly string[], resolvedAt: string): Promise<void>;
  /** Persiste en un único batch la ingesta acumulada por el WorldRoom. */
  writePending(batch: PendingBatch, newId: () => string): Promise<void>;
  exportWorld(worldId: string, now: string): Promise<WorldExport | null>;
}

// --- Filas de D1 (snake_case) ---

interface WorldRow {
  id: string;
  name: string;
  owner_id: string;
}

interface BuildingRow {
  id: string;
  name: string;
  host: string | null;
  provider: string | null;
  region: string | null;
  os: string | null;
  state: ServerState;
  facade_color: string;
  accent_color: string;
  time_of_day: TimeOfDay;
  style: BuildingStyle | null;
  position_x: number;
  position_z: number;
}

interface FloorRow {
  id: string;
  building_id: string;
  name: string;
  kind: FloorKind;
  position: number;
  capacity: number;
}

interface AgentRow {
  id: string;
  floor_id: string;
  name: string;
  role: string | null;
  state: AgentState;
  model: string | null;
  task: string | null;
  sprite_pack: string;
  sprite_palette: SpritePaletteName;
  tokens_today: number;
  last_seen_at: string | null;
  /** Fase 3 (migración 0003); ausente en bases sin migrar. */
  source?: string | null;
}

/** Fila pública del connector vigente de cada servidor (nunca hashes ni secretos). */
export interface ConnectorRow {
  id: string;
  building_id: string;
  status: string;
  version: string | null;
  hostname: string | null;
  last_heartbeat: string | null;
  revoked_at: string | null;
  terminal_enabled: number;
}

const AGENT_SOURCES: readonly AgentSource[] = ["demo", "manual", "hermes"];
const CONNECTOR_STATUSES: readonly ConnectorStatus[] = ["pending", "online", "offline", "revoked"];

export function toConnectorInfo(row: ConnectorRow): ConnectorInfo {
  const revoked = row.revoked_at !== null;
  const status = revoked ? "revoked" : (CONNECTOR_STATUSES.find((s) => s === row.status) ?? "offline");
  return {
    id: row.id,
    status,
    version: row.version,
    hostname: row.hostname,
    lastHeartbeatAt: row.last_heartbeat,
    terminalEnabled: !revoked && row.terminal_enabled === 1,
  };
}

interface MetricsRow {
  building_id: string;
  cpu: number;
  ram: number;
  disk: number;
  load: number;
  uptime_days: number;
  measured_at: string;
}

interface AlertRow {
  id: string;
  building_id: string | null;
  agent_id: string | null;
  rule: AlertRule;
  severity: AlertSeverity;
  message: string;
  created_at: string;
  resolved_at: string | null;
}

/** Hora de referencia cuando un agente nunca reportó (filas antiguas): epoch, no "ahora". */
const NEVER_SEEN = new Date(0).toISOString();

function toMetrics(row: MetricsRow): BuildingMetrics {
  return {
    cpu: row.cpu,
    ram: row.ram,
    disk: row.disk,
    load: row.load,
    uptimeDays: row.uptime_days,
    measuredAt: row.measured_at,
  };
}

function toAgent(row: AgentRow): Agent {
  const agent: Agent = {
    id: row.id,
    name: row.name,
    role: row.role ?? "",
    state: row.state,
    model: row.model ?? "",
    task: row.task,
    sprite: { pack: row.sprite_pack, palette: row.sprite_palette },
    tokensToday: row.tokens_today,
    lastSeenAt: row.last_seen_at ?? NEVER_SEEN,
  };
  const source = AGENT_SOURCES.find((s) => s === row.source);
  if (source) agent.source = source;
  return agent;
}

function toAlert(row: AlertRow): Alert {
  return {
    id: row.id,
    buildingId: row.building_id,
    agentId: row.agent_id,
    rule: row.rule,
    severity: row.severity,
    message: row.message,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

/** Ensambla el árbol World → Building → Floor → Agent a partir de filas planas. */
export function assembleWorld(
  world: WorldRow,
  buildings: readonly BuildingRow[],
  floors: readonly FloorRow[],
  agents: readonly AgentRow[],
  latestMetrics: readonly MetricsRow[],
  connectors: readonly ConnectorRow[] = [],
): World {
  const connectorByBuilding = new Map(connectors.map((c) => [c.building_id, toConnectorInfo(c)]));
  const agentsByFloor = new Map<string, Agent[]>();
  for (const row of agents) {
    const list = agentsByFloor.get(row.floor_id) ?? [];
    list.push(toAgent(row));
    agentsByFloor.set(row.floor_id, list);
  }
  const floorsByBuilding = new Map<string, Floor[]>();
  for (const row of floors) {
    const list = floorsByBuilding.get(row.building_id) ?? [];
    list.push({
      id: row.id,
      name: row.name,
      kind: row.kind,
      position: row.position,
      capacity: row.capacity,
      agents: agentsByFloor.get(row.id) ?? [],
    });
    floorsByBuilding.set(row.building_id, list);
  }
  const metricsByBuilding = new Map(latestMetrics.map((m) => [m.building_id, toMetrics(m)]));
  return {
    id: world.id,
    name: world.name,
    ownerId: world.owner_id,
    buildings: buildings.map(
      (b): Building => ({
        id: b.id,
        name: b.name,
        host: b.host ?? "",
        provider: b.provider ?? "",
        region: b.region ?? "",
        os: b.os ?? "",
        state: b.state,
        skin: { facadeColor: b.facade_color, accentColor: b.accent_color, timeOfDay: b.time_of_day, ...(b.style ? { style: b.style } : {}) },
        position: { x: b.position_x, z: b.position_z },
        metrics: metricsByBuilding.get(b.id) ?? null,
        // Orden por posición explícita, no por orden de creación.
        floors: (floorsByBuilding.get(b.id) ?? []).sort((x, y) => x.position - y.position),
        connector: connectorByBuilding.get(b.id) ?? null,
      }),
    ),
  };
}

// Subconsultas reutilizadas para limitar cada operación al mundo actual.
const BUILDING_IN_WORLD = "SELECT id FROM buildings WHERE world_id = ?";

/**
 * Última medición de cada servidor del mundo (`?` = world_id). Va por el índice (building_id, measured_at):
 * lee ~1 fila por edificio. La versión anterior (ROW_NUMBER sobre toda la tabla) leía ≈10 000 filas por
 * llamada y agotó el cupo diario del plan gratuito de D1 (5 M de filas leídas).
 */
export const LATEST_METRICS_SQL = `SELECT m.building_id, m.cpu, m.ram, m.disk, m.load, m.uptime_days, m.measured_at
  FROM buildings b
  JOIN building_metrics m ON m.id = (
    SELECT id FROM building_metrics WHERE building_id = b.id ORDER BY measured_at DESC LIMIT 1
  )
  WHERE b.world_id = ?`;

/** Las mediciones más antiguas que esto (respecto a la nueva) se borran al guardar: la tabla no crece sin límite. */
export const METRICS_RETENTION_MS = 24 * 60 * 60 * 1000;
const FLOOR_IN_WORLD = `SELECT id FROM floors WHERE building_id IN (${BUILDING_IN_WORLD})`;

export class D1WorldRepository implements WorldRepository {
  constructor(private readonly db: D1Database) {}

  async getWorld(worldId: string): Promise<World | null> {
    const [worlds, buildings, floors, agents, metrics, connectors] = await this.db.batch([
      this.db.prepare("SELECT id, name, owner_id FROM worlds WHERE id = ?").bind(worldId),
      this.db
        .prepare(
          `SELECT id, name, host, provider, region, os, state, facade_color, accent_color, time_of_day, style,
                  position_x, position_z
             FROM buildings WHERE world_id = ? ORDER BY created_at, rowid`,
        )
        .bind(worldId),
      this.db
        .prepare(
          `SELECT id, building_id, name, kind, position, capacity
             FROM floors WHERE building_id IN (${BUILDING_IN_WORLD}) ORDER BY building_id, position`,
        )
        .bind(worldId),
      this.db
        .prepare(
          `SELECT id, floor_id, name, role, state, model, task, sprite_pack, sprite_palette, tokens_today, last_seen_at, source
             FROM agents WHERE floor_id IN (${FLOOR_IN_WORLD}) ORDER BY rowid`,
        )
        .bind(worldId),
      // Última medición por servidor (Building.metrics); sin filas = sin telemetría.
      this.db.prepare(LATEST_METRICS_SQL).bind(worldId),
      // Connector vigente por servidor (Fase 3): el activo más reciente; si no hay, el último revocado.
      this.db
        .prepare(
          `SELECT id, building_id, status, version, hostname, last_heartbeat, revoked_at, terminal_enabled FROM (
             SELECT *, ROW_NUMBER() OVER (
                      PARTITION BY building_id ORDER BY (revoked_at IS NULL) DESC, created_at DESC, rowid DESC) AS rn
               FROM connectors WHERE building_id IN (${BUILDING_IN_WORLD})
           ) WHERE rn = 1`,
        )
        .bind(worldId),
    ]);
    const world = (worlds?.results as WorldRow[] | undefined)?.[0];
    if (!world) return null;
    return assembleWorld(
      world,
      (buildings?.results ?? []) as BuildingRow[],
      (floors?.results ?? []) as FloorRow[],
      (agents?.results ?? []) as AgentRow[],
      (metrics?.results ?? []) as MetricsRow[],
      (connectors?.results ?? []) as ConnectorRow[],
    );
  }

  async getOpenAlerts(worldId: string): Promise<Alert[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, building_id, agent_id, rule, severity, message, created_at, resolved_at
           FROM alerts
          WHERE resolved_at IS NULL
            AND (building_id IN (${BUILDING_IN_WORLD})
                 OR agent_id IN (SELECT id FROM agents WHERE floor_id IN (${FLOOR_IN_WORLD})))
          ORDER BY created_at DESC`,
      )
      .bind(worldId, worldId)
      .all<AlertRow>();
    return results.map(toAlert);
  }

  async getLastStateChange(agentIds: readonly string[]): Promise<Record<string, string>> {
    if (agentIds.length === 0) return {};
    // Marcadores generados (?, ?, …): el número varía, los valores siempre van por bind.
    const placeholders = agentIds.map(() => "?").join(", ");
    const { results } = await this.db
      .prepare(
        `SELECT agent_id, MAX(created_at) AS since FROM agent_events
          WHERE kind = 'state_change' AND agent_id IN (${placeholders}) GROUP BY agent_id`,
      )
      .bind(...agentIds)
      .all<{ agent_id: string; since: string }>();
    const out: Record<string, string> = {};
    for (const row of results) out[row.agent_id] = row.since;
    return out;
  }

  // --- Edificios ---

  async createBuilding(worldId: string, input: BuildingInput & { name: string }, id: string): Promise<void> {
    const exists = await this.db.prepare("SELECT 1 FROM buildings WHERE id = ?").bind(id).first();
    if (exists) throw new RepoError(409, `Ya existe un servidor con id ${id}`);
    const insert = this.db
      .prepare(
        `INSERT INTO buildings (id, world_id, name, host, provider, region, os, state, facade_color, accent_color,
                                time_of_day, style, position_x, position_z, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        worldId,
        input.name,
        input.host ?? null,
        input.provider ?? null,
        input.region ?? null,
        input.os ?? null,
        input.state ?? "healthy",
        input.skin?.facadeColor ?? "#35435F",
        input.skin?.accentColor ?? "#38BDF8",
        input.skin?.timeOfDay ?? "night",
        input.skin?.style ?? null,
        input.position?.x ?? 0,
        input.position?.z ?? 0,
        new Date().toISOString(),
      );
    // El edificio y sus pisos iniciales se escriben en un único batch (atómico en D1).
    const floors = (input.floors ?? []).map((floor, position) =>
      this.db
        .prepare("INSERT INTO floors (id, building_id, name, kind, position, capacity) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), id, floor.name, floor.kind, position, floor.capacity ?? 3),
    );
    await this.db.batch([insert, ...floors]);
  }

  async updateBuilding(worldId: string, id: string, input: BuildingInput): Promise<void> {
    const sets: string[] = [];
    const values: Array<string | number> = [];
    const add = (column: string, value: string | number | undefined): void => {
      if (value === undefined) return;
      sets.push(`${column} = ?`);
      values.push(value);
    };
    add("name", input.name);
    add("host", input.host);
    add("provider", input.provider);
    add("region", input.region);
    add("os", input.os);
    add("state", input.state);
    add("facade_color", input.skin?.facadeColor);
    add("accent_color", input.skin?.accentColor);
    add("time_of_day", input.skin?.timeOfDay);
    add("style", input.skin?.style);
    add("position_x", input.position?.x);
    add("position_z", input.position?.z);
    if (sets.length === 0) return;
    const result = await this.db
      .prepare(`UPDATE buildings SET ${sets.join(", ")} WHERE id = ? AND world_id = ?`)
      .bind(...values, id, worldId)
      .run();
    if (result.meta.changes === 0) throw new RepoError(404, `No existe el servidor ${id}`);
  }

  async deleteBuilding(worldId: string, id: string): Promise<void> {
    const result = await this.db.prepare("DELETE FROM buildings WHERE id = ? AND world_id = ?").bind(id, worldId).run();
    if (result.meta.changes === 0) throw new RepoError(404, `No existe el servidor ${id}`);
  }

  // --- Pisos ---

  async createFloor(
    worldId: string,
    input: FloorInput & { buildingId: string; name: string; kind: FloorKind; position: number },
    id: string,
  ): Promise<void> {
    const building = await this.db
      .prepare("SELECT 1 FROM buildings WHERE id = ? AND world_id = ?")
      .bind(input.buildingId, worldId)
      .first();
    if (!building) throw new RepoError(404, `No existe el servidor ${input.buildingId}`);
    const exists = await this.db.prepare("SELECT 1 FROM floors WHERE id = ?").bind(id).first();
    if (exists) throw new RepoError(409, `Ya existe un piso con id ${id}`);
    // Inserción condicionada: una sola sentencia evita dos pisos en la misma posición.
    const result = await this.db
      .prepare(
        `INSERT INTO floors (id, building_id, name, kind, position, capacity)
         SELECT ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM floors WHERE building_id = ? AND position = ?)`,
      )
      .bind(id, input.buildingId, input.name, input.kind, input.position, input.capacity ?? 3, input.buildingId, input.position)
      .run();
    if (result.meta.changes === 0) throw new RepoError(409, `La posición ${input.position} ya está ocupada en ${input.buildingId}`);
  }

  async updateFloor(worldId: string, id: string, input: FloorInput): Promise<void> {
    const floor = await this.db
      .prepare(
        `SELECT f.building_id, (SELECT COUNT(*) FROM agents a WHERE a.floor_id = f.id) AS agent_count
           FROM floors f WHERE f.id = ? AND f.building_id IN (${BUILDING_IN_WORLD})`,
      )
      .bind(id, worldId)
      .first<{ building_id: string; agent_count: number }>();
    if (!floor) throw new RepoError(404, `No existe el piso ${id}`);
    if (input.capacity !== undefined && input.capacity < floor.agent_count) {
      throw new RepoError(409, `El piso tiene ${floor.agent_count} agentes: la capacidad no puede bajar de ahí`);
    }
    if (input.position !== undefined) {
      const taken = await this.db
        .prepare("SELECT 1 FROM floors WHERE building_id = ? AND position = ? AND id <> ?")
        .bind(floor.building_id, input.position, id)
        .first();
      if (taken) throw new RepoError(409, `La posición ${input.position} ya está ocupada`);
    }
    const sets: string[] = [];
    const values: Array<string | number> = [];
    for (const [column, value] of [
      ["name", input.name],
      ["kind", input.kind],
      ["position", input.position],
      ["capacity", input.capacity],
    ] as const) {
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(value);
    }
    if (sets.length === 0) return;
    await this.db.prepare(`UPDATE floors SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  }

  async deleteFloor(worldId: string, id: string): Promise<void> {
    const result = await this.db
      .prepare(`DELETE FROM floors WHERE id = ? AND building_id IN (${BUILDING_IN_WORLD})`)
      .bind(id, worldId)
      .run();
    if (result.meta.changes === 0) throw new RepoError(404, `No existe el piso ${id}`);
  }

  // --- Agentes ---

  /** Comprueba que el piso exista en el mundo; lanza 404 si no. */
  private async requireFloor(worldId: string, floorId: string): Promise<void> {
    const floor = await this.db
      .prepare(`SELECT 1 FROM floors WHERE id = ? AND building_id IN (${BUILDING_IN_WORLD})`)
      .bind(floorId, worldId)
      .first();
    if (!floor) throw new RepoError(404, `No existe el piso ${floorId}`);
  }

  async createAgent(worldId: string, input: AgentInput & { floorId: string; name: string }, id: string, now: string): Promise<void> {
    await this.requireFloor(worldId, input.floorId);
    const exists = await this.db.prepare("SELECT 1 FROM agents WHERE id = ?").bind(id).first();
    if (exists) throw new RepoError(409, `Ya existe un agente con id ${id}`);
    // Inserción condicionada a la capacidad, en una sola sentencia (sin carrera entre contar e insertar).
    const result = await this.db
      .prepare(
        `INSERT INTO agents (id, floor_id, name, role, state, model, task, sprite_pack, sprite_palette, tokens_today, last_seen_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE (SELECT COUNT(*) FROM agents WHERE floor_id = ?) < (SELECT capacity FROM floors WHERE id = ?)`,
      )
      .bind(
        id,
        input.floorId,
        input.name,
        input.role ?? null,
        input.state ?? "idle",
        input.model ?? null,
        input.task ?? null,
        input.sprite?.pack ?? "core",
        input.sprite?.palette ?? "cobalt",
        input.tokensToday ?? 0,
        now,
        input.floorId,
        input.floorId,
      )
      .run();
    if (result.meta.changes === 0) throw new RepoError(409, `El piso ${input.floorId} está lleno`);
  }

  async updateAgent(worldId: string, id: string, input: AgentInput, now: string): Promise<void> {
    const scope = `id = ? AND floor_id IN (${FLOOR_IN_WORLD})`;
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const add = (column: string, value: string | number | null | undefined): void => {
      if (value === undefined) return;
      sets.push(`${column} = ?`);
      values.push(value);
    };
    add("name", input.name);
    add("role", input.role);
    add("state", input.state);
    add("model", input.model);
    add("task", input.task);
    add("sprite_pack", input.sprite?.pack);
    add("sprite_palette", input.sprite?.palette);
    add("tokens_today", input.tokensToday);
    if (sets.length === 0) return;
    const statements: D1PreparedStatement[] = [];
    if (input.state !== undefined) {
      // El evento se inserta ANTES del UPDATE y solo si el estado cambia de verdad.
      statements.push(
        this.db
          .prepare(
            `INSERT INTO agent_events (id, agent_id, kind, payload, created_at)
             SELECT ?, id, 'state_change', json_object('from', state, 'to', ?, 'source', 'rest'), ?
               FROM agents WHERE ${scope} AND state <> ?`,
          )
          .bind(crypto.randomUUID(), input.state, now, id, worldId, input.state),
      );
    }
    statements.push(this.db.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE ${scope}`).bind(...values, id, worldId));
    const results = await this.db.batch(statements);
    const update = results[results.length - 1];
    if (!update || update.meta.changes === 0) throw new RepoError(404, `No existe el agente ${id}`);
  }

  async deleteAgent(worldId: string, id: string): Promise<void> {
    const result = await this.db
      .prepare(`DELETE FROM agents WHERE id = ? AND floor_id IN (${FLOOR_IN_WORLD})`)
      .bind(id, worldId)
      .run();
    if (result.meta.changes === 0) throw new RepoError(404, `No existe el agente ${id}`);
  }

  async moveAgent(worldId: string, agentId: string, floorId: string): Promise<void> {
    const agent = await this.db
      .prepare(`SELECT floor_id FROM agents WHERE id = ? AND floor_id IN (${FLOOR_IN_WORLD})`)
      .bind(agentId, worldId)
      .first<{ floor_id: string }>();
    if (!agent) throw new RepoError(404, `No existe el agente ${agentId}`);
    await this.requireFloor(worldId, floorId);
    if (agent.floor_id === floorId) return;
    // Capacidad comprobada en la misma sentencia que el cambio: atómico en D1.
    const result = await this.db
      .prepare(
        `UPDATE agents SET floor_id = ?1
          WHERE id = ?2
            AND (SELECT COUNT(*) FROM agents WHERE floor_id = ?1) < (SELECT capacity FROM floors WHERE id = ?1)`,
      )
      .bind(floorId, agentId)
      .run();
    if (result.meta.changes === 0) throw new RepoError(409, `El piso ${floorId} está lleno`);
  }

  // --- Alertas ---

  async insertAlerts(alerts: readonly Alert[]): Promise<void> {
    if (alerts.length === 0) return;
    // Condicionadas a que el objetivo exista: un fallo anularía todo el batch.
    await this.db.batch(
      alerts.map((a) =>
        this.db
          .prepare(
            `INSERT INTO alerts (id, building_id, agent_id, rule, severity, message, created_at, resolved_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?
              WHERE (?2 IS NULL OR EXISTS (SELECT 1 FROM buildings WHERE id = ?2))
                AND (?3 IS NULL OR EXISTS (SELECT 1 FROM agents WHERE id = ?3))`,
          )
          .bind(a.id, a.buildingId, a.agentId, a.rule, a.severity, a.message, a.createdAt, a.resolvedAt),
      ),
    );
  }

  async resolveAlerts(ids: readonly string[], resolvedAt: string): Promise<void> {
    if (ids.length === 0) return;
    await this.db.batch(
      ids.map((id) => this.db.prepare("UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL").bind(resolvedAt, id)),
    );
  }

  // --- Ingesta acumulada ---

  async writePending(batch: PendingBatch, newId: () => string): Promise<void> {
    const statements: D1PreparedStatement[] = [];
    for (const w of batch.agentStates) {
      const changed = w.state !== w.previousState;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO agent_events (id, agent_id, kind, payload, created_at)
             SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM agents WHERE id = ?2)`,
          )
          .bind(
            newId(),
            w.agentId,
            changed ? "state_change" : "task",
            JSON.stringify({ from: w.previousState, to: w.state, task: w.task, source: "ingest" }),
            w.at,
          ),
        this.db
          .prepare(
            `UPDATE agents SET state = ?, task = ?, tokens_today = COALESCE(?, tokens_today), last_seen_at = ? WHERE id = ?`,
          )
          .bind(w.state, w.task, w.tokensToday ?? null, w.at, w.agentId),
      );
    }
    for (const m of batch.metrics) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO building_metrics (id, building_id, cpu, ram, disk, load, uptime_days, measured_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM buildings WHERE id = ?2)`,
          )
          .bind(m.id, m.buildingId, m.metrics.cpu, m.metrics.ram, m.metrics.disk, m.metrics.load, m.metrics.uptimeDays, m.metrics.measuredAt),
      );
      const measuredMs = Date.parse(m.metrics.measuredAt);
      if (Number.isFinite(measuredMs)) {
        statements.push(
          this.db
            .prepare("DELETE FROM building_metrics WHERE building_id = ? AND measured_at < ?")
            .bind(m.buildingId, new Date(measuredMs - METRICS_RETENTION_MS).toISOString()),
        );
      }
    }
    for (const s of batch.buildingStates) {
      statements.push(this.db.prepare("UPDATE buildings SET state = ? WHERE id = ?").bind(s.state, s.buildingId));
    }
    if (statements.length > 0) await this.db.batch(statements);
  }

  async exportWorld(worldId: string, now: string): Promise<WorldExport | null> {
    const world = await this.getWorld(worldId);
    if (!world) return null;
    const [alerts, metrics] = await this.db.batch([
      this.db
        .prepare(
          `SELECT id, building_id, agent_id, rule, severity, message, created_at, resolved_at FROM alerts
            WHERE building_id IN (${BUILDING_IN_WORLD})
               OR agent_id IN (SELECT id FROM agents WHERE floor_id IN (${FLOOR_IN_WORLD}))
            ORDER BY created_at DESC`,
        )
        .bind(worldId, worldId),
      this.db
        .prepare(
          `SELECT building_id, cpu, ram, disk, load, uptime_days, measured_at FROM building_metrics
            WHERE building_id IN (${BUILDING_IN_WORLD}) ORDER BY measured_at DESC`,
        )
        .bind(worldId),
    ]);
    const alertHistory = ((alerts?.results ?? []) as AlertRow[]).map(toAlert);
    return {
      version: 1,
      exportedAt: now,
      world: { ...world, alerts: alertHistory.filter((a) => a.resolvedAt === null) },
      alertHistory,
      metricsHistory: ((metrics?.results ?? []) as MetricsRow[]).map((m) => ({ buildingId: m.building_id, ...toMetrics(m) })),
    };
  }
}
