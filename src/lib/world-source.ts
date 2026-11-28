// Capa worldSource (Fase 2): la UI es la misma y solo cambia de dónde sale el mundo.
// - demo: mundo simulado de la Fase 1, sin backend.
// - api: GET /api/world + WebSocket /ws/world con el protocolo de src/lib/protocol.ts (solo admin).
// - public (Fase 4): GET /api/public/world + WebSocket /ws/public; nunca toca rutas de administración.
// Importable en Node (pruebas): nada toca `window` ni `location` al cargar el módulo.
import { demoWorld } from "../data/demo-world";
import {
  AGENT_STATES,
  BUILDING_STYLES,
  CONNECTOR_STATUSES,
  FLOOR_KINDS,
  SERVER_STATES,
  SPRITE_PALETTES,
  type Agent,
  type AgentSource,
  type Building,
  type BuildingMetrics,
  type ConnectorInfo,
  type Floor,
  type ServerState,
  type World,
} from "./types";
import { parsePublicMessage, parsePublicWorld, publicToWorld } from "./public-world";
import {
  ALERT_RULES,
  ALERT_SEVERITIES,
  type Alert,
  type ConnectionStatus,
  type ServerMessage,
  type WorldSnapshot,
  type WorldSourceKind,
} from "./protocol";

export type WorldListener = (world: WorldSnapshot, status: ConnectionStatus) => void;
/** Cambios de estado de la conexión, también antes de que llegue el primer mundo. */
export type StatusListener = (status: ConnectionStatus) => void;

export interface WorldSource {
  kind: WorldSourceKind;
  /** Devuelve la función que cancela la suscripción (y cierra la conexión, en modo api). */
  subscribe(listener: WorldListener, onStatus?: StatusListener): () => void;
  /** Vuelve a pedir el mundo (tras una mutación REST); sin efecto si no hay suscripción activa. */
  refresh?: () => void;
}

/* ------------------------------------------------------------------ */
/* Validación mínima de JSON entrante (unknown → tipos del contrato)    */
/* ------------------------------------------------------------------ */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isIsoDate(value: unknown): value is string {
  return isString(value) && !Number.isNaN(Date.parse(value));
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return isString(value) && (list as readonly string[]).includes(value);
}

/** Una métrica solo es válida con su hora de medición (regla de oro: nada inventado). */
export function isBuildingMetrics(value: unknown): value is BuildingMetrics {
  return (
    isRecord(value) &&
    isNumber(value["cpu"]) &&
    isNumber(value["ram"]) &&
    isNumber(value["disk"]) &&
    isNumber(value["load"]) &&
    isNumber(value["uptimeDays"]) &&
    isIsoDate(value["measuredAt"])
  );
}

/**
 * Estado público del connector (Fase 3). Nunca trae secretos: solo id, estado, versión,
 * hostname, último heartbeat y si la terminal completa está habilitada. Inválido → null.
 */
export function parseConnectorInfo(value: unknown): ConnectorInfo | null {
  if (!isRecord(value)) return null;
  const { id, status, version, hostname, lastHeartbeatAt, terminalEnabled } = value;
  if (
    !isString(id) ||
    !oneOf(CONNECTOR_STATUSES, status) ||
    !(version === null || isString(version)) ||
    !(hostname === null || isString(hostname)) ||
    !(lastHeartbeatAt === null || isIsoDate(lastHeartbeatAt)) ||
    typeof terminalEnabled !== "boolean"
  ) {
    return null;
  }
  return { id, status, version, hostname, lastHeartbeatAt, terminalEnabled };
}

const AGENT_SOURCES: readonly AgentSource[] = ["demo", "manual", "hermes"];

/** Un origen desconocido (versión futura del Worker) se descarta en vez de rechazar el mundo. */
function sanitizeAgent(agent: Agent): Agent {
  const source: unknown = agent.source;
  if (source === undefined || oneOf(AGENT_SOURCES, source)) return agent;
  const copy = { ...agent };
  delete copy.source;
  return copy;
}

function isAgent(value: unknown): value is Agent {
  if (!isRecord(value)) return false;
  const sprite = value["sprite"];
  return (
    isString(value["id"]) &&
    isString(value["name"]) &&
    isString(value["role"]) &&
    oneOf(AGENT_STATES, value["state"]) &&
    isString(value["model"]) &&
    (value["task"] === null || isString(value["task"])) &&
    isRecord(sprite) &&
    isString(sprite["pack"]) &&
    oneOf(SPRITE_PALETTES, sprite["palette"]) &&
    isNumber(value["tokensToday"]) &&
    isString(value["lastSeenAt"])
  );
}

function isFloor(value: unknown): value is Floor {
  if (!isRecord(value)) return false;
  const agents = value["agents"];
  return (
    isString(value["id"]) &&
    isString(value["name"]) &&
    oneOf(FLOOR_KINDS, value["kind"]) &&
    isNumber(value["position"]) &&
    isNumber(value["capacity"]) &&
    Array.isArray(agents) &&
    agents.every(isAgent)
  );
}

/** Edificio validado; unas métricas sin measuredAt se descartan (null = sin telemetría). */
function parseBuilding(value: unknown): Building | null {
  if (!isRecord(value)) return null;
  const skin = value["skin"];
  const position = value["position"];
  const floors = value["floors"];
  if (
    !isString(value["id"]) ||
    !isString(value["name"]) ||
    !isString(value["host"]) ||
    !isString(value["provider"]) ||
    !isString(value["region"]) ||
    !isString(value["os"]) ||
    !oneOf(SERVER_STATES, value["state"]) ||
    !isRecord(skin) ||
    !isString(skin["facadeColor"]) ||
    !isString(skin["accentColor"]) ||
    (skin["timeOfDay"] !== "day" && skin["timeOfDay"] !== "night") ||
    !isRecord(position) ||
    !isNumber(position["x"]) ||
    !isNumber(position["z"]) ||
    !Array.isArray(floors) ||
    !floors.every(isFloor)
  ) {
    return null;
  }
  const metrics = value["metrics"];
  const rawConnector = value["connector"];
  return {
    id: value["id"],
    name: value["name"],
    host: value["host"],
    provider: value["provider"],
    region: value["region"],
    os: value["os"],
    state: value["state"],
    skin: {
      facadeColor: skin["facadeColor"],
      accentColor: skin["accentColor"],
      timeOfDay: skin["timeOfDay"],
      // Un estilo desconocido (versión futura) se descarta: la escena elige uno estable.
      ...(oneOf(BUILDING_STYLES, skin["style"]) ? { style: skin["style"] } : {}),
    },
    position: { x: position["x"], z: position["z"] },
    metrics: isBuildingMetrics(metrics) ? metrics : null,
    floors: floors.map((floor) => ({ ...floor, agents: floor.agents.map(sanitizeAgent) })),
    // Fase 3: connector presente → validado (mal formado = sin connector); ausente → se omite.
    ...(rawConnector === undefined ? {} : { connector: parseConnectorInfo(rawConnector) }),
  };
}

export function isAlert(value: unknown): value is Alert {
  return (
    isRecord(value) &&
    isString(value["id"]) &&
    (value["buildingId"] === null || isString(value["buildingId"])) &&
    (value["agentId"] === null || isString(value["agentId"])) &&
    oneOf(ALERT_RULES, value["rule"]) &&
    oneOf(ALERT_SEVERITIES, value["severity"]) &&
    isString(value["message"]) &&
    isString(value["createdAt"]) &&
    (value["resolvedAt"] === null || isString(value["resolvedAt"]))
  );
}

/** Mundo validado o null. Las alertas inválidas se descartan; si faltan, lista vacía. */
export function parseWorldSnapshot(value: unknown): WorldSnapshot | null {
  if (!isRecord(value)) return null;
  const rawBuildings = value["buildings"];
  if (!isString(value["id"]) || !isString(value["name"]) || !isString(value["ownerId"]) || !Array.isArray(rawBuildings)) {
    return null;
  }
  const buildings: Building[] = [];
  for (const raw of rawBuildings) {
    const building = parseBuilding(raw);
    if (!building) return null;
    buildings.push(building);
  }
  const rawAlerts = value["alerts"];
  const alerts = Array.isArray(rawAlerts) ? rawAlerts.filter(isAlert) : [];
  return {
    id: value["id"],
    name: value["name"],
    ownerId: value["ownerId"],
    buildings,
    alerts,
    // Solo `true` cuenta: el servidor sirve una copia local porque la base de datos no responde.
    ...(value["storageLimited"] === true ? { storageLimited: true } : {}),
  };
}

/** Mensaje del servidor validado; tipos desconocidos o mal formados → null (se ignoran). */
export function parseServerMessage(value: unknown): ServerMessage | null {
  if (!isRecord(value)) return null;
  const type = value["type"];
  switch (type) {
    case "snapshot": {
      const world = parseWorldSnapshot(value["world"]);
      return world ? { type, world } : null;
    }
    case "agent.state": {
      const { agentId, state, task, at } = value;
      if (!isString(agentId) || !oneOf(AGENT_STATES, state) || !(task === null || isString(task)) || !isIsoDate(at)) {
        return null;
      }
      return { type, agentId, state, task, at };
    }
    case "metrics": {
      const { buildingId, metrics, at } = value;
      // Sin measuredAt no hay métrica: se descarta el mensaje entero (S3).
      if (!isString(buildingId) || !isBuildingMetrics(metrics) || !isString(at)) return null;
      return { type, buildingId, metrics, at };
    }
    case "building.state": {
      const { buildingId, state, at } = value;
      if (!isString(buildingId) || !oneOf(SERVER_STATES, state) || !isString(at)) return null;
      return { type, buildingId, state, at };
    }
    case "alert.created": {
      const alert = value["alert"];
      return isAlert(alert) ? { type, alert } : null;
    }
    case "alert.resolved": {
      const alertId = value["alertId"];
      return isString(alertId) ? { type, alertId } : null;
    }
    case "connector.status": {
      const { buildingId, connector, at } = value;
      if (!isString(buildingId) || !isIsoDate(at)) return null;
      if (connector === null) return { type, buildingId, connector: null, at };
      const parsed = parseConnectorInfo(connector);
      return parsed ? { type, buildingId, connector: parsed, at } : null;
    }
    case "world.changed":
    case "pong": {
      const at = value["at"];
      return isString(at) ? { type, at } : null;
    }
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* Reductor puro: aplica un mensaje sin mutar el mundo                  */
/* ------------------------------------------------------------------ */

function updateAgent(world: WorldSnapshot, agentId: string, patch: (agent: Agent) => Agent): WorldSnapshot {
  let changed = false;
  const buildings = world.buildings.map((building) => {
    let buildingChanged = false;
    const floors = building.floors.map((floor) => {
      const index = floor.agents.findIndex((a) => a.id === agentId);
      const current = floor.agents[index];
      if (!current) return floor;
      buildingChanged = true;
      const agents = floor.agents.slice();
      agents[index] = patch(current);
      return { ...floor, agents };
    });
    if (!buildingChanged) return building;
    changed = true;
    return { ...building, floors };
  });
  return changed ? { ...world, buildings } : world;
}

function updateBuilding(world: WorldSnapshot, buildingId: string, patch: (building: Building) => Building): WorldSnapshot {
  const index = world.buildings.findIndex((b) => b.id === buildingId);
  const current = world.buildings[index];
  if (!current) return world;
  const next = patch(current);
  // Sin cambios → misma referencia: React y la escena no repintan por nada.
  if (next === current) return world;
  const buildings = world.buildings.slice();
  buildings[index] = next;
  return { ...world, buildings };
}

function sameConnector(a: ConnectorInfo | null, b: ConnectorInfo | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.version === b.version &&
    a.hostname === b.hostname &&
    a.lastHeartbeatAt === b.lastHeartbeatAt &&
    a.terminalEnabled === b.terminalEnabled
  );
}

/**
 * Aplica un mensaje del servidor al mundo de forma inmutable.
 * Devuelve la misma referencia si el mensaje no cambia nada (ids desconocidos, pong, world.changed).
 * world.changed no se resuelve aquí: la fuente api vuelve a pedir /api/world.
 */
export function applyServerMessage(world: WorldSnapshot, msg: ServerMessage): WorldSnapshot {
  switch (msg.type) {
    case "snapshot":
      return msg.world;
    case "agent.state":
      return updateAgent(world, msg.agentId, (agent) => ({
        ...agent,
        state: msg.state,
        task: msg.task,
        lastSeenAt: msg.at,
      }));
    case "metrics":
      // Defensa en profundidad: una métrica sin measuredAt nunca entra en el mundo (S3).
      if (!isBuildingMetrics(msg.metrics)) return world;
      return updateBuilding(world, msg.buildingId, (building) => ({ ...building, metrics: { ...msg.metrics } }));
    case "building.state":
      return updateBuilding(world, msg.buildingId, (building) =>
        building.state === msg.state ? building : { ...building, state: msg.state },
      );
    case "alert.created": {
      const index = world.alerts.findIndex((a) => a.id === msg.alert.id);
      const alerts = world.alerts.slice();
      if (index >= 0) alerts[index] = msg.alert;
      else alerts.push(msg.alert);
      return { ...world, alerts };
    }
    case "alert.resolved": {
      // world.alerts contiene solo las abiertas: la resuelta sale de la lista.
      if (!world.alerts.some((a) => a.id === msg.alertId)) return world;
      return { ...world, alerts: world.alerts.filter((a) => a.id !== msg.alertId) };
    }
    case "connector.status":
      // Alta, heartbeat, caída o revocación: se sustituye el connector del edificio (copia).
      return updateBuilding(world, msg.buildingId, (building) =>
        sameConnector(building.connector ?? null, msg.connector)
          ? building
          : { ...building, connector: msg.connector === null ? null : { ...msg.connector } },
      );
    case "world.changed":
    case "pong":
      return world;
  }
}

/** Alertas abiertas (sin resolvedAt): las que cuenta el HUD. */
export function openAlerts(world: WorldSnapshot): Alert[] {
  return world.alerts.filter((a) => a.resolvedAt === null);
}

/* ------------------------------------------------------------------ */
/* Fuente demo                                                          */
/* ------------------------------------------------------------------ */

const UNHEALTHY: readonly ServerState[] = ["warning", "critical", "offline"];

/**
 * Alertas derivadas del mundo demo, con el mismo criterio que countAlerts:
 * servidores no sanos + agentes en error.
 */
export function deriveDemoAlerts(world: World, now: number = Date.now()): Alert[] {
  const nowIso = new Date(now).toISOString();
  const alerts: Alert[] = [];
  for (const b of world.buildings) {
    if (!UNHEALTHY.includes(b.state)) continue;
    const m = b.metrics;
    const rule = b.state === "offline" ? "heartbeat_missing" : m && m.ram > m.disk ? "ram_high" : "disk_high";
    const detail =
      rule === "heartbeat_missing" ? "sin heartbeat" : rule === "ram_high" ? `RAM al ${m?.ram ?? 0} %` : `disco al ${m?.disk ?? 0} %`;
    alerts.push({
      id: `demo-${b.id}-${rule}`,
      buildingId: b.id,
      agentId: null,
      rule,
      severity: b.state === "warning" ? "warning" : "critical",
      message: `${b.name}: ${detail}`,
      createdAt: m?.measuredAt ?? nowIso,
      resolvedAt: null,
    });
  }
  for (const b of world.buildings) {
    for (const f of b.floors) {
      for (const a of f.agents) {
        if (a.state !== "error") continue;
        alerts.push({
          id: `demo-${a.id}-agent_error`,
          buildingId: b.id,
          agentId: a.id,
          rule: "agent_error",
          severity: "warning",
          message: `${a.name} en error: ${a.task ?? "sin tarea"}`,
          createdAt: a.lastSeenAt,
          resolvedAt: null,
        });
      }
    }
  }
  return alerts;
}

/** Mundo demo de la Fase 1: se emite una vez, sin red. */
export function createDemoSource(world: World = demoWorld): WorldSource {
  return {
    kind: "demo",
    subscribe(listener, onStatus) {
      const snapshot: WorldSnapshot = { ...world, alerts: deriveDemoAlerts(world) };
      onStatus?.("demo");
      listener(snapshot, "demo");
      // Nada que cerrar: el demo no abre conexiones.
      return () => undefined;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Fuente api: REST + WebSocket con reconexión                          */
/* ------------------------------------------------------------------ */

class UnauthorizedError extends Error {
  constructor() {
    super("sesión caducada");
    this.name = "UnauthorizedError";
  }
}

const PING_INTERVAL_MS = 25_000;
/** Sondeo de respaldo de la vista pública cuando el socket no está abierto. */
export const PUBLIC_POLL_INTERVAL_MS = 10_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** Tras estos intentos fallidos seguidos se muestra "sin conexión" (se sigue reintentando). */
const ATTEMPTS_BEFORE_ERROR = 4;

/** Espera de la reconexión: exponencial con tope y algo de azar para no sincronizar clientes. */
export function backoffDelay(attempt: number, random: number = Math.random()): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.8 + random * 0.4));
}

/** URL del WebSocket: hereda ws/wss y host de la página (o de baseUrl si es absoluta). */
export function websocketUrl(baseUrl: string, page: { protocol: string; host: string }, path = "/ws/world"): string {
  if (/^https?:\/\//i.test(baseUrl)) {
    return `${baseUrl.replace(/^http/i, "ws").replace(/\/$/, "")}${path}`;
  }
  const scheme = page.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${page.host}${baseUrl.replace(/\/$/, "")}${path}`;
}

/** URL del socket público (/ws/public). */
export function publicWebsocketUrl(baseUrl: string, page: { protocol: string; host: string }): string {
  return websocketUrl(baseUrl, page, "/ws/public");
}

export interface ApiSourceHooks {
  /** El Worker respondió 401 al pedir el mundo de administración: la sesión caducó. */
  onUnauthorized?: () => void;
}

export function createApiSource(baseUrl = "", hooks: ApiSourceHooks = {}): WorldSource {
  const apiBase = baseUrl.replace(/\/$/, "");
  let activeRefresh: (() => void) | null = null;
  return {
    kind: "api",
    refresh: () => activeRefresh?.(),
    subscribe(listener, onStatus) {
      let closed = false;
      let world: WorldSnapshot | null = null;
      let status: ConnectionStatus = "connecting";
      let socket: WebSocket | null = null;
      let pingTimer: ReturnType<typeof setInterval> | undefined;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let attempt = 0;
      let fetchController: AbortController | null = null;

      const setStatus = (next: ConnectionStatus): void => {
        if (next === status) return;
        status = next;
        onStatus?.(next);
        if (world) listener(world, next);
      };

      const setWorld = (next: WorldSnapshot): void => {
        if (next === world) return;
        world = next;
        listener(next, status);
      };

      const fetchWorld = async (): Promise<WorldSnapshot> => {
        fetchController?.abort();
        const controller = new AbortController();
        fetchController = controller;
        try {
          const response = await fetch(`${apiBase}/api/world`, {
            credentials: "same-origin",
            headers: { accept: "application/json" },
            signal: controller.signal,
          });
          if (response.status === 401) throw new UnauthorizedError();
          if (!response.ok) throw new Error(`GET /api/world → ${response.status}`);
          const parsed = parseWorldSnapshot(await response.json());
          if (!parsed) throw new Error("GET /api/world: forma inesperada");
          return parsed;
        } finally {
          if (fetchController === controller) fetchController = null;
        }
      };

      const stopSocket = (): void => {
        if (pingTimer !== undefined) clearInterval(pingTimer);
        pingTimer = undefined;
        if (socket) {
          socket.onopen = null;
          socket.onmessage = null;
          socket.onclose = null;
          socket.onerror = null;
          if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close();
          socket = null;
        }
      };

      const scheduleRetry = (): void => {
        if (closed || retryTimer !== undefined) return;
        stopSocket();
        const delay = backoffDelay(attempt);
        attempt += 1;
        // Sin mundo todavía o demasiados fallos seguidos → "sin conexión"; si no, "reconectando".
        setStatus(!world || attempt >= ATTEMPTS_BEFORE_ERROR ? "error" : "reconnecting");
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void connect();
        }, delay);
      };

      /** 401: no se reintenta (sería un bucle); se avisa a la interfaz y se cierra todo. */
      const handleUnauthorized = (): void => {
        closed = true;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = undefined;
        stopSocket();
        hooks.onUnauthorized?.();
      };

      const refetch = async (): Promise<void> => {
        try {
          const next = await fetchWorld();
          if (!closed) setWorld(next);
        } catch (error) {
          if (closed || (error instanceof DOMException && error.name === "AbortError")) return;
          if (error instanceof UnauthorizedError) return handleUnauthorized();
          scheduleRetry();
        }
      };

      const openSocket = (): void => {
        const ws = new WebSocket(websocketUrl(apiBase, window.location));
        socket = ws;
        ws.onopen = () => {
          setStatus("live");
          pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
          }, PING_INTERVAL_MS);
        };
        ws.onmessage = (event: MessageEvent<unknown>) => {
          if (typeof event.data !== "string") return;
          let raw: unknown;
          try {
            raw = JSON.parse(event.data);
          } catch {
            return;
          }
          const msg = parseServerMessage(raw);
          if (!msg) return;
          // El backoff se reinicia con el primer mensaje válido, no al abrir: un servidor que
          // acepta y cierra en seguida (p. ej. sesión caducada) no provoca reintentos en bucle.
          attempt = 0;
          if (msg.type === "world.changed") {
            void refetch();
            return;
          }
          if (msg.type === "snapshot") {
            setWorld(msg.world);
            return;
          }
          if (world) setWorld(applyServerMessage(world, msg));
        };
        ws.onclose = () => scheduleRetry();
        ws.onerror = () => scheduleRetry();
      };

      const connect = async (): Promise<void> => {
        if (closed) return;
        try {
          // Siempre se resincroniza por REST antes de escuchar: tras un corte el mundo pudo cambiar.
          const next = await fetchWorld();
          if (closed) return;
          setWorld(next);
          openSocket();
        } catch (error) {
          if (closed || (error instanceof DOMException && error.name === "AbortError")) return;
          if (error instanceof UnauthorizedError) return handleUnauthorized();
          scheduleRetry();
        }
      };

      onStatus?.(status);
      void connect();
      activeRefresh = () => void refetch();

      return () => {
        closed = true;
        activeRefresh = null;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = undefined;
        fetchController?.abort();
        stopSocket();
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* Fuente pública (Fase 4): solo lectura, sin datos sensibles           */
/* ------------------------------------------------------------------ */

/** Lo mínimo que se usa de un WebSocket (inyectable en pruebas). */
export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  readyState: number;
  send(data: string): void;
  close(): void;
}

export interface PublicSourceOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  createSocket?: (url: string) => SocketLike;
  page?: { protocol: string; host: string };
}

const SOCKET_OPEN = 1;

/**
 * Mundo público: GET /api/public/world, WS /ws/public (public.snapshot), reconexión con backoff
 * y sondeo cada 10 s mientras el socket no esté abierto. No pide nada más al servidor.
 */
export function createPublicSource(options: PublicSourceOptions = {}): WorldSource {
  const apiBase = (options.baseUrl ?? "").replace(/\/$/, "");
  return {
    kind: "api",
    subscribe(listener, onStatus) {
      const doFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
      const openRaw = options.createSocket ?? ((url: string): SocketLike => new WebSocket(url) as unknown as SocketLike);
      let closed = false;
      let world: WorldSnapshot | null = null;
      let status: ConnectionStatus = "connecting";
      let socket: SocketLike | null = null;
      let pingTimer: ReturnType<typeof setInterval> | undefined;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let attempt = 0;

      const emit = (next: WorldSnapshot): void => {
        world = next;
        listener(next, status);
      };
      const setStatus = (next: ConnectionStatus): void => {
        if (next === status) return;
        status = next;
        onStatus?.(next);
        if (world) listener(world, next);
      };
      const adopt = (publicWorld: Parameters<typeof publicToWorld>[0]): void => {
        emit({ ...publicToWorld(publicWorld), alerts: [] });
      };

      const fetchWorld = async (): Promise<void> => {
        const response = await doFetch(`${apiBase}/api/public/world`, {
          method: "GET",
          credentials: "same-origin",
          headers: { accept: "application/json" },
        });
        if (!response.ok) throw new Error(`GET /api/public/world → ${response.status}`);
        const parsed = parsePublicWorld(await response.json());
        if (!parsed) throw new Error("GET /api/public/world: forma inesperada");
        if (!closed) adopt(parsed);
      };

      const stopSocket = (): void => {
        if (pingTimer !== undefined) clearInterval(pingTimer);
        pingTimer = undefined;
        if (socket) {
          socket.onopen = null;
          socket.onmessage = null;
          socket.onclose = null;
          socket.onerror = null;
          if (socket.readyState === 0 || socket.readyState === SOCKET_OPEN) socket.close();
          socket = null;
        }
      };

      const scheduleRetry = (): void => {
        if (closed || retryTimer !== undefined) return;
        stopSocket();
        const delay = backoffDelay(attempt);
        attempt += 1;
        setStatus(!world || attempt >= ATTEMPTS_BEFORE_ERROR ? "error" : "reconnecting");
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void connect();
        }, delay);
      };

      const openSocket = (): void => {
        const page = options.page ?? window.location;
        const ws = openRaw(publicWebsocketUrl(apiBase, page));
        socket = ws;
        ws.onopen = () => {
          setStatus("live");
          pingTimer = setInterval(() => {
            if (ws.readyState === SOCKET_OPEN) ws.send(JSON.stringify({ type: "ping" }));
          }, PING_INTERVAL_MS);
        };
        ws.onmessage = (event) => {
          if (typeof event.data !== "string") return;
          let raw: unknown;
          try {
            raw = JSON.parse(event.data);
          } catch {
            return;
          }
          const msg = parsePublicMessage(raw);
          if (!msg) return;
          attempt = 0;
          if (msg.type === "public.snapshot") adopt(msg.world);
        };
        ws.onclose = () => scheduleRetry();
        ws.onerror = () => scheduleRetry();
      };

      const connect = async (): Promise<void> => {
        if (closed) return;
        try {
          await fetchWorld();
          if (closed) return;
          openSocket();
        } catch {
          if (closed) return;
          scheduleRetry();
        }
      };

      // Respaldo: si el socket no está abierto, se vuelve a pedir el mundo cada 10 s.
      pollTimer = setInterval(() => {
        if (closed || (socket && socket.readyState === SOCKET_OPEN)) return;
        void fetchWorld().catch(() => undefined);
      }, PUBLIC_POLL_INTERVAL_MS);

      onStatus?.(status);
      void connect();

      return () => {
        closed = true;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = undefined;
        if (pollTimer !== undefined) clearInterval(pollTimer);
        pollTimer = undefined;
        stopSocket();
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* Selección de la fuente                                               */
/* ------------------------------------------------------------------ */

function asKind(value: unknown): WorldSourceKind | null {
  return value === "api" || value === "demo" ? value : null;
}

/**
 * Fuente elegida por PUBLIC_WORLD_SOURCE (por defecto demo). En desarrollo `?source=api|demo` la
 * sobrescribe; en una build de producción (PUBLIC_WORLD_SOURCE=api) la query se IGNORA: un visitante
 * no puede forzar el demo (que pinta la interfaz de administrador con datos falsos).
 */
export function resolveSourceKind(envValue: unknown, search: string): WorldSourceKind {
  const fromEnv = asKind(envValue);
  if (fromEnv === "api") return "api";
  return asKind(new URLSearchParams(search).get("source")) ?? fromEnv ?? "demo";
}

export function getWorldSource(): WorldSource {
  const envValue: unknown = import.meta.env["PUBLIC_WORLD_SOURCE"];
  const search = typeof window === "undefined" ? "" : window.location.search;
  return resolveSourceKind(envValue, search) === "api" ? createApiSource() : createDemoSource();
}
