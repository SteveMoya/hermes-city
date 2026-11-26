// Durable Object WorldRoom (IMPLEMENTATION §5): un objeto por mundo (idFromName(worldId)).
// - Estado en vivo en memoria (cargado de D1 en el primer uso).
// - WebSocket con la API de hibernación: snapshot al conectar, difusión de cambios, pong al ping.
// - La ingesta se difunde AL INSTANTE (requisito < 2 s) y se persiste en D1 por lotes (~10 s):
//   cada evento se guarda antes en el SQLite propio del objeto (tabla `pending`), así un
//   desalojo o una hibernación no pierde datos; al recargar se reaplica sobre lo leído de D1.
// - alarm(): vacía el lote pendiente y, cada 30 s, evalúa las reglas de alerta.
import { DurableObject } from "cloudflare:workers";
import type { Alert, ServerMessage, WorldSnapshot } from "../../src/lib/protocol";
import type { Agent, Building, BuildingMetrics, ServerState, World } from "../../src/lib/types";
import {
  D1WorldRepository,
  type AgentStateWrite,
  type BuildingStateWrite,
  type MetricsWrite,
  type PendingBatch,
  type WorldRepository,
} from "./db";
import type { Env } from "./env";
import { buildingStateChanges, evaluateRules } from "./rules";
import type { NormalizedAgentStateEvent } from "./validation";

export const RULES_INTERVAL_MS = 30_000;
export const FLUSH_INTERVAL_MS = 10_000;
/** Filas de `pending` por batch de D1. */
const FLUSH_CHUNK = 100;
/** Mensajes del cliente más largos que esto se ignoran (solo se espera {"type":"ping"}). */
const MAX_CLIENT_MESSAGE = 256;

export type RoomResult = { ok: true; at: string } | { ok: false; status: 404 | 503; error: string };

type PendingEntry =
  | { kind: "agent"; data: AgentStateWrite }
  | { kind: "metrics"; data: MetricsWrite }
  | { kind: "building_state"; data: BuildingStateWrite };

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
  } else if (entry.kind === "metrics") {
    const building = world.buildings.find((b) => b.id === entry.data.buildingId);
    if (!building) return;
    // Solo reemplaza la métrica actual si es más reciente (llegadas fuera de orden).
    if (!building.metrics || Date.parse(entry.data.metrics.measuredAt) >= Date.parse(building.metrics.measuredAt)) {
      building.metrics = { ...entry.data.metrics };
    }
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

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.repo = new D1WorldRepository(env.DB);
    void ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS pending (
           seq     INTEGER PRIMARY KEY AUTOINCREMENT,
           kind    TEXT NOT NULL,
           payload TEXT NOT NULL
         )`,
      );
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
      else if (row.kind === "metrics") out.push({ seq: row.seq, entry: { kind: "metrics", data: data as MetricsWrite } });
      else if (row.kind === "building_state") out.push({ seq: row.seq, entry: { kind: "building_state", data: data as BuildingStateWrite } });
    }
    return out;
  }

  private enqueue(entry: PendingEntry): void {
    this.ctx.storage.sql.exec("INSERT INTO pending (kind, payload) VALUES (?, ?)", entry.kind, JSON.stringify(entry.data));
  }

  /** Lee el mundo de D1, reaplica lo pendiente y reconstruye alertas y "error desde". */
  private async loadFromStore(): Promise<void> {
    const worldId = this.env.WORLD_ID;
    const [world, alerts] = await Promise.all([this.repo.getWorld(worldId), this.repo.getOpenAlerts(worldId)]);
    if (!world) {
      this.world = null;
      this.openAlerts = [];
      return;
    }
    const pending = this.readPending();
    for (const { entry } of pending) applyEntry(world, entry);

    const errorAgents = allAgents(world).filter((a) => a.state === "error");
    const known = await this.repo.getLastStateChange(errorAgents.map((a) => a.id));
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
    return { ...world, alerts: [...this.openAlerts] };
  }

  // --- Difusión ---

  private broadcast(message: ServerMessage): void {
    const data = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
        // Socket cerrándose: el runtime lo retirará; no es un error de la sala.
      }
    }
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
          const batch: PendingBatch = { agentStates: [], metrics: [], buildingStates: [] };
          for (const { entry } of rows) {
            if (entry.kind === "agent") batch.agentStates.push(entry.data);
            else if (entry.kind === "metrics") batch.metrics.push(entry.data);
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
    const hasPending = flushFailed || this.readPending(1).length > 0;
    const next = hasPending ? Math.min(now + FLUSH_INTERVAL_MS, this.nextRulesAt) : this.nextRulesAt;
    await this.ctx.storage.setAlarm(Math.max(next, now + 1_000));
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

  async ingestMetrics(buildingId: string, metrics: BuildingMetrics): Promise<RoomResult> {
    const world = await this.ensureLoaded();
    if (!world) return { ok: false, status: 503, error: "Mundo no cargado (¿migraciones aplicadas?)" };
    const building = world.buildings.find((b) => b.id === buildingId);
    if (!building) return { ok: false, status: 404, error: `No existe el servidor ${buildingId}` };
    const at = new Date().toISOString();
    const write: MetricsWrite = { id: crypto.randomUUID(), buildingId, metrics: { ...metrics } };
    this.enqueue({ kind: "metrics", data: write });
    const before = building.metrics;
    applyEntry(world, { kind: "metrics", data: write });
    // Solo se difunde si pasa a ser la métrica vigente (una medición antigua no la pisa).
    if (building.metrics !== before && building.metrics) this.broadcast({ type: "metrics", buildingId, metrics: building.metrics, at });
    await this.runRules(Date.now());
    await this.scheduleFlush();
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

  // --- WebSocket (hibernación) ---

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(JSON.stringify({ error: "Se esperaba una conexión WebSocket" }), {
        status: 426,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    const world = await this.ensureLoaded();
    if (!world) {
      return new Response(JSON.stringify({ error: "Mundo no cargado (¿migraciones aplicadas?)" }), {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    const message: ServerMessage = { type: "snapshot", world: this.snapshot(world) };
    server.send(JSON.stringify(message));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // El cliente solo puede enviar {"type":"ping"}; cualquier otra cosa se ignora.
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
    try {
      // 1005/1006 no se pueden reenviar: se cierra con 1000.
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Ya cerrado.
    }
    // Último cliente fuera: se vacía el lote ("batch cada 10 s o al cerrar sesión", §5).
    if (this.ctx.getWebSockets().filter((s) => s !== ws).length === 0) {
      try {
        await this.flushPending();
      } catch (error) {
        console.error(JSON.stringify({ level: "error", msg: "world-room: fallo al persistir al cerrar", error: String(error) }));
      }
    }
  }
}
