// API de agents.city (IMPLEMENTATION §5): Hono sobre Cloudflare Workers.
// Las mutaciones van al repositorio (D1) y después avisan al WorldRoom, que difunde por WS.
// Las lecturas del mundo salen del WorldRoom (estado en vivo, incluye ingesta aún no persistida).
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { AGENT_KEY_MAX_ACTIVE, type AgentKeyCreateResponse, type AgentKeyDeleteResponse, type AgentKeyListResponse, type AgentKeyResponse } from "../../src/lib/keys-protocol";
import { CLIENT_HEADER, type ConnectorTokenResponse } from "../../src/lib/protocol";
import { D1AdminRepository } from "./admin-db";
import { agentKeyStatus, mintAgentKey, toAgentKeyInfo } from "./agent-keys";
import { D1AgentKeyRepository } from "./agent-keys-db";
import { AUTH_AUDIT_BUILDING, openAuditRecord, type AuditInput } from "./audit";
import { authorize, captureDelegatedKey, denyAgentKey, denyKeyWithoutScope, DEV_ORIGINS, MCP_PATH, originMatches, type AuthVariables } from "./auth";
import { authRoutes } from "./auth-routes";
import { writeAuditEntry } from "./audit-log";
import { D1ConnectorRepository } from "./connector-db";
import { authenticateConnector, installCommand, mintConnectorToken, registerConnector } from "./connectors";
import { auditKeyErrorMessage, importAuditKey, randomToken, sha256Hex } from "./crypto";
import { D1WorldRepository, RepoError, type WorldRepository } from "./db";
import type { Env } from "./env";
import { resolveAuthMode } from "./jwt";
import { actionScope } from "./key-scopes";
import { createMcpRoutes } from "./mcp";
import { permissionsRoutes } from "./permissions-route";
import { tasksRoutes } from "./tasks-route";
import { delegationRoutes } from "./delegation-route";
import { keyTerminalRoutes } from "./key-terminal-route";
import { storageRoutes } from "./storage-route";
import {
  isValidActionId,
  isValidAgentKeyId,
  isValidId,
  parseActionRequest,
  storedActionArgs,
  parseAgentKeyCreate,
  parseAgentKeyPtyGrant,
  parseAgentStateEvent,
  parseAuditQuery,
  parseConnectorTokenRequest,
  parseCreateAgent,
  parseCreateBuilding,
  parseCreateFloor,
  parseMetricsEvent,
  parseMoveAgent,
  parseNotificationsQuery,
  parseNotificationsClearRead,
  parseNotificationsRead,
  parsePatchAgent,
  parsePatchBuilding,
  parsePatchFloor,
  parseServerSettings,
  parseTerminalToggle,
  type Result,
} from "./validation";
import type { RoomResult } from "./world-do";
import { ipHash } from "./derived";
import {
  ACTOR_HEADER,
  BUILDING_ID_HEADER,
  buildRoomRequest,
  CONNECTOR_ID_HEADER,
  IP_HEADER,
  SESSION_EXP_HEADER,
  SESSION_ID_HEADER,
  type SocketRouteKind,
} from "./ws-route";

export { WorldRoom } from "./world-do";

type AppEnv = { Bindings: Env; Variables: AuthVariables };
type Ctx = Context<AppEnv>;

const app = new Hono<AppEnv>();

// Fase 10: lo PRIMERO, antes de que nada toque la petición: reconocer un despacho interno de una
// herramienta MCP por identidad de objeto (auth.ts). No concede nada por sí mismo: `authorize()` decide.
app.use("*", captureDelegatedKey());

function room(env: Env) {
  return env.WORLD_ROOM.get(env.WORLD_ROOM.idFromName(env.WORLD_ID));
}

function repo(env: Env): WorldRepository {
  return new D1WorldRepository(env.DB);
}

function connectorRepo(env: Env): D1ConnectorRepository {
  return new D1ConnectorRepository(env.DB);
}

function adminRepo(env: Env): D1AdminRepository {
  return new D1AdminRepository(env.DB);
}

function keyRepo(env: Env): D1AgentKeyRepository {
  return new D1AgentKeyRepository(env.DB);
}

// --- Cabeceras de seguridad (§8): panel no indexable, sin caché, sin incrustar ---
app.use("*", async (c, next) => {
  await next();
  // Una respuesta 101 (WebSocket) viene del Durable Object con cabeceras inmutables.
  if (c.res.status === 101) return;
  const headers = c.res.headers;
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
});

// CORS solo en desarrollo local (bypass activo y sin Access): la UI de astro dev está en otro puerto.
app.use(
  "/api/*",
  cors({
    origin: (origin, c: Ctx) => (resolveAuthMode(c.env) === "dev-bypass" && DEV_ORIGINS.has(origin) ? origin : null),
    allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", CLIENT_HEADER],
    maxAge: 600,
  }),
);

// Fase 7: la subida de ficheros (`POST /api/buildings/:id/storage` con `op:"write"`) lleva el
// contenido en base64 —hasta 4 MiB, ~5,6 MB—, así que esa ruta tiene su propio tope (lo pone
// storage-route.ts, DESPUÉS de `authorize`: un anónimo no puede reservar 6 MB de cuerpo). Aquí solo
// se la excluye del tope general; el resto sigue limitado a 64 KB.
const jsonBodyLimit = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "Cuerpo demasiado grande (máx. 64 KB)" }, 413) });
const STORAGE_PATH = /^\/api\/buildings\/[^/]+\/storage$/;
app.use("/api/*", (c, next) => (STORAGE_PATH.test(c.req.path) ? next() : jsonBodyLimit(c, next)));
// Fase 10: el endpoint MCP comparte el tope de 64 KB (también para `storage_write`).
app.use(MCP_PATH, jsonBodyLimit);
// Fase 4: UN solo punto de autorización sobre TODAS las rutas (lista blanca pública exacta; lo demás
// exige administrador). Las rutas de sesión van montadas más abajo y son públicas por esa lista.
app.use("*", authorize());

// --- Utilidades ---

async function readJson(c: Ctx): Promise<unknown> {
  // Solo JSON explícito: un POST text/plain entre sitios no se interpreta (defensa CSRF).
  const type = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return undefined;
  try {
    return await c.req.json<unknown>();
  } catch {
    return undefined;
  }
}

function badRequest(c: Ctx, result: Extract<Result<unknown>, { ok: false }>) {
  return c.json({ error: result.error }, 400);
}

function roomError(c: Ctx, result: Extract<RoomResult, { ok: false }>) {
  return c.json({ error: result.error }, result.status);
}

/** Actor de la auditoría (lo fija el middleware de Access). */
function actorOf(c: Ctx): string {
  return c.get("actor") ?? "desconocido";
}

/** Escribe una entrada de auditoría; sin AES_KEY se registra el hecho pero no el detalle. */
function writeAudit(env: Env, input: AuditInput): Promise<void> {
  return writeAuditEntry(env, input);
}

/** Rutas de terminal y auditoría: sin AES_KEY válida responden 503 (fallan cerradas). */
async function requireAuditKey(c: Ctx): Promise<CryptoKey | Response> {
  const key = await importAuditKey(c.env.AES_KEY);
  return key.ok ? key.key : c.json({ error: auditKeyErrorMessage(key.reason) }, 503);
}

/** Defensa contra secuestro de WebSocket entre sitios (mismo criterio en /ws/world y /ws/terminal). */
function originAllowed(c: Ctx): boolean {
  // Los clientes sin navegador no envían Origin.
  return originMatches(c);
}

/**
 * Reenvía un upgrade al WorldRoom (B1, T10). El TIPO de socket lo decide la ruta de Hono que
 * atendió la petición (ya decodificada y autenticada) y viaja en X-AC-Route sobre una petición
 * CANÓNICA (ws-route.ts): el DO nunca mira la URL cruda. Se borran las X-AC-* del cliente y las
 * credenciales (Authorization, cookies, JWT de Access): el secreto no viaja al objeto.
 */
async function forwardUpgrade(c: Ctx, kind: SocketRouteKind, internal: Record<string, string> = {}): Promise<Response> {
  const response = await room(c.env).fetch(buildRoomRequest(c.req.raw, kind, internal));
  // Las respuestas que no son 101 se copian para poder añadir cabeceras de seguridad.
  return response.status === 101 ? response : new Response(response.body, response);
}

/**
 * Patrón de mutación: vacía la ingesta pendiente del WorldRoom (para que un lote antiguo no
 * pise el cambio REST), escribe en D1 y pide al WorldRoom recargar y difundir.
 */
async function mutate(c: Ctx, write: (r: WorldRepository) => Promise<void>, onSuccess: () => Response): Promise<Response> {
  const stub = room(c.env);
  await stub.flushPending();
  try {
    await write(repo(c.env));
  } catch (error) {
    if (error instanceof RepoError) return c.json({ error: error.message }, error.status);
    throw error;
  }
  await stub.reloadFromStore();
  return onSuccess();
}

// --- Rutas ---

app.route("/api/auth", authRoutes);

/** Comprobación de vida pública (sin datos): útil para el balanceador y el connector. */
app.get("/api/health", (c) => c.json({ ok: true }));

/**
 * Vista pública (Fase 4): SOLO la proyección con lista blanca que construye el WorldRoom. Caché
 * pública corta (5 s), ETag fuerte y 304. Nunca depende de la sesión: con o sin cookie sale lo mismo.
 */
app.get("/api/public/world", async (c) => {
  const world = await room(c.env).getPublicWorld();
  if (!world) return c.json({ error: "Mundo no disponible" }, 503);
  const body = JSON.stringify(world);
  const etag = `"${(await sha256Hex(body)).slice(0, 32)}"`;
  const headers = { ETag: etag, "Cache-Control": "public, max-age=5" };
  const candidates = (c.req.header("If-None-Match") ?? "").split(",").map((v) => v.trim());
  if (candidates.includes(etag)) return new Response(null, { status: 304, headers });
  return new Response(body, { status: 200, headers: { ...headers, "Content-Type": "application/json; charset=UTF-8" } });
});

app.get("/api/world", async (c) => {
  const snapshot = await room(c.env).getSnapshot();
  if (!snapshot) return c.json({ error: "Mundo no encontrado (¿migraciones aplicadas?)" }, 404);
  return c.json(snapshot);
});

app.get("/api/export", async (c) => {
  await room(c.env).flushPending();
  const now = new Date().toISOString();
  const data = await repo(c.env).exportWorld(c.env.WORLD_ID, now);
  if (!data) return c.json({ error: "Mundo no encontrado" }, 404);
  c.header("Content-Disposition", `attachment; filename="agents-city-${c.env.WORLD_ID}-${now.slice(0, 10)}.json"`);
  return c.json(data);
});

// Edificios
app.post("/api/buildings", async (c) => {
  const parsed = parseCreateBuilding(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const id = parsed.value.id ?? crypto.randomUUID();
  return mutate(c, (r) => r.createBuilding(c.env.WORLD_ID, parsed.value, id), () => c.json({ id }, 201));
});

app.patch("/api/buildings/:id", async (c) => {
  const parsed = parsePatchBuilding(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const id = c.req.param("id");
  return mutate(c, (r) => r.updateBuilding(c.env.WORLD_ID, id, parsed.value), () => c.json({ id }));
});

/**
 * Borrar un servidor (Fase 4): revoca sus connectors en D1 y corta sus sockets AL INSTANTE (antes del
 * borrado), cascada de pisos/agentes/métricas/alertas/connectors, la auditoría se conserva y el
 * WorldRoom recarga y difunde world.changed (también a la vista pública).
 */
app.delete("/api/buildings/:id", async (c) => {
  const id = c.req.param("id");
  const store = connectorRepo(c.env);
  if (!(await store.buildingExists(c.env.WORLD_ID, id))) return c.json({ error: `No existe el servidor ${id}` }, 404);
  const revokedIds = await store.revokeAllForBuilding(c.env.WORLD_ID, id, new Date().toISOString());
  await room(c.env).buildingDeleting(id, revokedIds);
  const response = await mutate(c, (r) => r.deleteBuilding(c.env.WORLD_ID, id), () => c.body(null, 204));
  if (response.status === 204) {
    // La auditoría nunca bloquea el borrado: sin AES_KEY se registra el hecho sin detalle.
    try {
      for (const connectorId of revokedIds) {
        await writeAudit(c.env, { buildingId: id, sessionId: null, actor: actorOf(c), kind: "connector.revoke", mode: null, detail: `connector=${connectorId} (servidor eliminado)` });
      }
      await writeAudit(c.env, { buildingId: id, sessionId: null, actor: actorOf(c), kind: "building.delete", mode: null, detail: `servidor=${id}` });
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "api: no se pudo auditar el borrado del servidor", error: String(error) }));
    }
  }
  return response;
});

// Pisos
app.post("/api/floors", async (c) => {
  const parsed = parseCreateFloor(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const id = parsed.value.id ?? crypto.randomUUID();
  return mutate(c, (r) => r.createFloor(c.env.WORLD_ID, parsed.value, id), () => c.json({ id }, 201));
});

app.patch("/api/floors/:id", async (c) => {
  const parsed = parsePatchFloor(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const id = c.req.param("id");
  return mutate(c, (r) => r.updateFloor(c.env.WORLD_ID, id, parsed.value), () => c.json({ id }));
});

app.delete("/api/floors/:id", async (c) => {
  const id = c.req.param("id");
  return mutate(c, (r) => r.deleteFloor(c.env.WORLD_ID, id), () => c.body(null, 204));
});

// Agentes
app.post("/api/agents", async (c) => {
  const parsed = parseCreateAgent(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const id = parsed.value.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  return mutate(c, (r) => r.createAgent(c.env.WORLD_ID, parsed.value, id, now), () => c.json({ id }, 201));
});

app.patch("/api/agents/:id", async (c) => {
  const parsed = parsePatchAgent(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const id = c.req.param("id");
  const now = new Date().toISOString();
  return mutate(c, (r) => r.updateAgent(c.env.WORLD_ID, id, parsed.value, now), () => c.json({ id }));
});

app.delete("/api/agents/:id", async (c) => {
  const id = c.req.param("id");
  return mutate(c, (r) => r.deleteAgent(c.env.WORLD_ID, id), () => c.body(null, 204));
});

app.post("/api/agents/:id/move", async (c) => {
  const parsed = parseMoveAgent(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const id = c.req.param("id");
  return mutate(c, (r) => r.moveAgent(c.env.WORLD_ID, id, parsed.value.floorId), () => c.json({ id, floorId: parsed.value.floorId }));
});

// Ingesta (S3/S8): difusión inmediata por WS, persistencia por lotes en el WorldRoom.
app.post("/api/ingest/metrics", async (c) => {
  const parsed = parseMetricsEvent(await readJson(c), Date.now());
  if (!parsed.ok) return badRequest(c, parsed);
  const result = await room(c.env).ingestMetrics(parsed.value.buildingId, parsed.value.metrics);
  if (!result.ok) return roomError(c, result);
  return c.json({ ok: true, at: result.at }, 202);
});

app.post("/api/ingest/agent-state", async (c) => {
  const parsed = parseAgentStateEvent(await readJson(c), Date.now());
  if (!parsed.ok) return badRequest(c, parsed);
  const result = await room(c.env).ingestAgentState(parsed.value);
  if (!result.ok) return roomError(c, result);
  return c.json({ ok: true, at: result.at }, 202);
});

// --- Connectors (Fase 3, IMPLEMENTATION §7) ---

/** Token de instalación de un solo uso (10 min). En D1 solo queda su SHA-256. */
app.post("/api/connectors/token", async (c) => {
  const parsed = parseConnectorTokenRequest(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const { buildingId } = parsed.value;
  const store = connectorRepo(c.env);
  if (!(await store.buildingExists(c.env.WORLD_ID, buildingId))) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  const minted = await mintConnectorToken(Date.now());
  await store.insertToken({ tokenHash: minted.tokenHash, buildingId, expiresAt: minted.expiresAt, createdAt: minted.createdAt, createdBy: actorOf(c) });
  const body: ConnectorTokenResponse = {
    token: minted.token,
    expiresAt: minted.expiresAt,
    installCommand: installCommand(new URL(c.req.url).origin, minted.token),
  };
  return c.json(body, 201);
});

/**
 * Alta del connector. Ruta de MÁQUINA: no pasa por Access (Bypass en Cloudflare Access); la
 * credencial es el token de un solo uso, consumido de forma atómica. 401 desconocido, 410 usado
 * o caducado. Devuelve el secreto una sola vez (en D1 solo su hash).
 */
app.post("/api/connectors/register", async (c) => {
  const store = connectorRepo(c.env);
  const result = await registerConnector(await readJson(c), store, Date.now(), { newId: () => crypto.randomUUID(), newSecret: () => randomToken(32) });
  if (!result.ok) return c.json({ error: result.error }, result.status);
  await room(c.env).connectorRegistered(result.buildingId, result.revokedConnectorIds);
  const fp = result.fingerprint;
  try {
    await writeAudit(c.env, {
      buildingId: result.buildingId,
      sessionId: null,
      actor: result.createdBy,
      kind: "connector.register",
      mode: null,
      detail: `connector=${result.connectorId} hostname=${fp.hostname} os=${fp.os} arch=${fp.arch} version=${fp.version}`,
    });
  } catch (error) {
    // El token ya se consumió: perder el secreto por un fallo de auditoría sería peor.
    console.error(JSON.stringify({ level: "error", msg: "api: no se pudo auditar el alta del connector", error: String(error) }));
  }
  return c.json({ connectorId: result.connectorId, secret: result.secret, buildingId: result.buildingId }, 201);
});

/** Revocación inmediata: D1 (revoked_at) → corte del socket → connector.status → auditoría. */
app.post("/api/connectors/:id/revoke", async (c) => {
  const id = c.req.param("id");
  if (!isValidId(id)) return c.json({ error: "id de connector no válido" }, 400);
  const revoked = await connectorRepo(c.env).revoke(c.env.WORLD_ID, id, new Date().toISOString());
  if (!revoked) return c.json({ error: `No existe el connector ${id}` }, 404);
  await room(c.env).connectorRevoked(id, revoked.buildingId);
  // La revocación nunca depende de AES_KEY ni de la auditoría: sin clave se audita sin detalle.
  try {
    await writeAudit(c.env, { buildingId: revoked.buildingId, sessionId: null, actor: actorOf(c), kind: "connector.revoke", mode: null, detail: `connector=${id}` });
  } catch (error) {
    console.error(JSON.stringify({ level: "error", msg: "api: no se pudo auditar la revocación", error: String(error) }));
  }
  return c.json({ id, buildingId: revoked.buildingId, revokedAt: revoked.revokedAt });
});

/** Habilita/deshabilita la terminal PTY completa del servidor (por defecto, solo lectura). */
app.patch("/api/buildings/:id/terminal", async (c) => {
  const key = await requireAuditKey(c);
  if (key instanceof Response) return key;
  const parsed = parseTerminalToggle(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  // En modo gestionado abrir la terminal es un permiso (nombre + contraseña): esta ruta no lo puede saltar.
  if (parsed.value.enabled && (await adminRepo(c.env).getCapabilities(buildingId)).managed) {
    return c.json({ error: "La terminal completa de este servidor se activa en la pestaña «Permisos»." }, 409);
  }
  const store = connectorRepo(c.env);
  const connectorId = await store.setTerminalEnabled(c.env.WORLD_ID, buildingId, parsed.value.enabled);
  if (!connectorId) return c.json({ error: "El servidor no tiene un connector activo" }, 409);
  try {
    await writeAudit(c.env, {
      buildingId,
      sessionId: null,
      actor: actorOf(c),
      kind: "terminal.toggle",
      mode: parsed.value.enabled ? "pty" : "readonly",
      detail: parsed.value.enabled ? "terminal completa habilitada" : "terminal completa deshabilitada (solo lectura)",
    });
  } catch (error) {
    // Sin auditoría no se habilita nada: se vuelve a solo lectura (el lado seguro).
    if (parsed.value.enabled) await store.setTerminalEnabled(c.env.WORLD_ID, buildingId, false);
    throw error;
  }
  await room(c.env).terminalToggled(buildingId, parsed.value.enabled);
  return c.json({ buildingId, connectorId, enabled: parsed.value.enabled });
});


// --- Fase 5: administración de servidores (acciones, estado, ajustes) y notificaciones ---
// Solo administrador (el middleware `authorize` las trata como "admin": sesión, X-AC-Client y Origin
// en las mutaciones). Nada de esto llega a la vista pública.

/** Paquete de administración de un servidor: capacidades, ajustes, último estado medido y acciones recientes. */
app.get("/api/buildings/:id/admin", async (c) => {
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const store = adminRepo(c.env);
  if ((await store.buildingName(c.env.WORLD_ID, buildingId)) === null) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  const bundle = await store.bundle(c.env.WORLD_ID, buildingId);
  // Los procesos viven solo en memoria del objeto (no se guardan en D1).
  return c.json({ ...bundle, processes: await room(c.env).getProcesses(buildingId) });
});

/**
 * Pide una acción al connector. Orden: forma (400) → servidor (404) → argumentos y `confirm` (422) →
 * connector en línea y con --allow-actions (409) → una sola acción viva por servidor (429) → AUDITORÍA →
 * despacho. Si la auditoría falla, la acción se descarta (`rejected`) y no se despacha nada (como la terminal).
 */
app.post("/api/buildings/:id/actions", async (c) => {
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const store = adminRepo(c.env);
  const name = await store.buildingName(c.env.WORLD_ID, buildingId);
  if (name === null) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  const body = await readJson(c);
  // Clave de agente: `proc.list` pide `read`; cualquier otra acción, `actions`. Se decide con el cuerpo
  // tal cual llegó y ANTES de validar, auditar o despachar nada.
  const keyDenied = await denyKeyWithoutScope(c, actionScope(body));
  if (keyDenied) return keyDenied;
  const parsed = parseActionRequest(body, name);
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const { action, args } = parsed.value;

  // proc.list es solo lectura y se pide a cada pocos segundos: va por el objeto, sin acción registrada,
  // sin auditoría y sin tocar D1 (presupuesto del plan gratuito). El resto de acciones, que modifican
  // algo, se registran y auditan ANTES de despachar.
  if (action === "proc.list") {
    const result = await room(c.env).requestProcesses(buildingId);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    const at = new Date().toISOString();
    return c.json(
      { action: { id: crypto.randomUUID(), buildingId, action, args: null, status: "ok", requestedAt: at, finishedAt: at, summary: "Procesos actualizados." } },
      202,
    );
  }

  const key = await requireAuditKey(c);
  if (key instanceof Response) return key;

  const [capabilities, online] = await Promise.all([store.getCapabilities(buildingId), store.connectorOnline(buildingId)]);
  if (!online) return c.json({ error: "El connector de este servidor no está en línea." }, 409);
  if (!capabilities.allowActions) return c.json({ error: "Las acciones de administración están desactivadas en este servidor: actívalas en la pestaña «Permisos»." }, 409);
  // Inscribir en la Console solo tiene sentido con CrowdSec instalado (lo informa el connector en su capacidad).
  if (action === "crowdsec.enroll" && !capabilities.crowdsec) {
    return c.json({ error: "CrowdSec no está instalado en este servidor: instálalo antes de inscribirlo en la Console." }, 409);
  }

  // Una acción abandonada que ya pasó su plazo no debe bloquear el servidor.
  await store.expireStale(c.env.WORLD_ID, Date.now(), buildingId);
  const actionId = crypto.randomUUID();
  const requestedAt = new Date().toISOString();
  // Lo que se guarda y se audita va redactado (la clave de inscripción de CrowdSec); al connector, el original.
  const stored = storedActionArgs(action, args);
  if (!(await store.insertActionIfIdle({ id: actionId, buildingId, action, args: stored, requestedAt }))) {
    return c.json({ error: "Ya hay una acción en curso en este servidor. Espera a que termine." }, 429);
  }
  const discard = (summary: string): Promise<unknown> => store.finishAction(buildingId, actionId, "rejected", summary, new Date().toISOString());
  try {
    await writeAudit(c.env, {
      buildingId,
      sessionId: null,
      actor: actorOf(c),
      kind: "action.request",
      mode: null,
      detail: `accion=${action} id=${actionId}${stored === null ? "" : ` args=${JSON.stringify(stored)}`}`,
    });
  } catch (error) {
    // Sin auditoría no se despacha nada: la acción se descarta para no dejar el servidor bloqueado.
    await discard("No se pudo registrar la auditoría: la acción no se envió.").catch(() => undefined);
    throw error;
  }
  let sent: boolean;
  try {
    sent = await room(c.env).dispatchAction(buildingId, actionId, action, args);
  } catch (error) {
    await discard("No se pudo entregar la acción al connector.").catch(() => undefined);
    throw error;
  }
  if (!sent) {
    await discard("El connector no estaba disponible para recibir la acción.");
    return c.json({ error: "El connector de este servidor no está disponible para recibir la acción." }, 409);
  }
  const record = await store.getAction(buildingId, actionId);
  return c.json({ action: record }, 202);
});

app.get("/api/buildings/:id/actions/:actionId", async (c) => {
  const buildingId = c.req.param("id");
  const actionId = c.req.param("actionId");
  if (!isValidId(buildingId) || !isValidActionId(actionId)) return c.json({ error: "identificador no válido" }, 400);
  const store = adminRepo(c.env);
  await store.expireStale(c.env.WORLD_ID, Date.now(), buildingId);
  const record = await store.getAction(buildingId, actionId);
  if (!record) return c.json({ error: `No existe la acción ${actionId}` }, 404);
  return c.json(record);
});

// Fase 7: canal síncrono de almacenamiento (auditoría de espacio, explorador, descarga, editor y subida).
// Va por el objeto y no por D1; la escritura se audita antes de despachar (storage-route.ts).
app.route("/", storageRoutes);

// Fase 10 (entrega 3): terminal de solo lectura para claves de agente (key-terminal-route.ts).
app.route("/", keyTerminalRoutes);

// Permisos del connector desde el panel (permissions-route.ts): solo una persona, nunca una clave.
app.route("/", permissionsRoutes);

// Tareas a agentes de la pestaña «Agentes» (tasks-route.ts): solo una persona, nunca una clave.
app.route("/", tasksRoutes);
// Parte B: interruptor «Colaboración» (persona) y delegación entre servidores (clave con tasks:delegate).
app.route("/", delegationRoutes);

/** Ajustes del servidor (actualización automática). Se audita ANTES de guardar y se empujan al connector. */
app.put("/api/buildings/:id/settings", async (c) => {
  const key = await requireAuditKey(c);
  if (key instanceof Response) return key;
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const store = adminRepo(c.env);
  if ((await store.buildingName(c.env.WORLD_ID, buildingId)) === null) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  const parsed = parseServerSettings(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  await writeAudit(c.env, {
    buildingId,
    sessionId: null,
    actor: actorOf(c),
    kind: "settings.update",
    mode: null,
    detail: `autoUpdate=${parsed.value.autoUpdate} autoUpdateHour=${parsed.value.autoUpdateHour}`,
  });
  await store.upsertSettings(buildingId, parsed.value);
  try {
    await room(c.env).settingsChanged(buildingId, parsed.value);
  } catch (error) {
    // Guardados: el connector los recibirá al reconectar.
    console.error(JSON.stringify({ level: "error", msg: "api: no se pudieron enviar los ajustes al connector", error: String(error) }));
  }
  return c.json(parsed.value);
});

app.get("/api/notifications", async (c) => {
  const query = parseNotificationsQuery(c.req.query("unread"), c.req.query("limit"));
  if (!query.ok) return badRequest(c, query);
  const store = adminRepo(c.env);
  await store.expireStale(c.env.WORLD_ID, Date.now());
  return c.json(await store.listNotifications(c.env.WORLD_ID, query.value));
});

app.post("/api/notifications/read", async (c) => {
  const parsed = parseNotificationsRead(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const store = adminRepo(c.env);
  await store.markRead(c.env.WORLD_ID, parsed.value.ids, parsed.value.all, new Date().toISOString());
  return c.json(await store.listNotifications(c.env.WORLD_ID, { unreadOnly: false, limit: 50 }));
});

// Botón de la papelera de la campanita: borra las leídas. Solo personas (sin regla en key-scopes → 403 a las claves).
app.post("/api/notifications/clear-read", async (c) => {
  const parsed = parseNotificationsClearRead(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const store = adminRepo(c.env);
  await store.deleteRead(c.env.WORLD_ID);
  return c.json(await store.listNotifications(c.env.WORLD_ID, { unreadOnly: false, limit: 50 }));
});

/** Registro de auditoría descifrado, más reciente primero. */
app.get("/api/audit", async (c) => {
  const key = await requireAuditKey(c);
  if (key instanceof Response) return key;
  const query = parseAuditQuery(c.req.query("buildingId"), c.req.query("limit"));
  if (!query.ok) return badRequest(c, query);
  // Una clave restringida por servidor solo lee la auditoría de sus servidores: ni la de otros, ni la
  // de sesiones (`_auth`), ni la lista sin filtrar. La sesión humana y las claves globales no cambian.
  const keyBuildings = c.get("keyBuildingIds");
  if (keyBuildings && (query.value.buildingId === null || !keyBuildings.includes(query.value.buildingId))) {
    return c.json({ error: "La clave no tiene acceso a la auditoría de ese servidor" }, 403);
  }
  const records = await connectorRepo(c.env).listAudit(c.env.WORLD_ID, query.value.buildingId, query.value.limit);
  return c.json(await Promise.all(records.map((r) => openAuditRecord(key, r))));
});

// --- Fase 10: gestión de claves de agente (KEY_ROUTES de src/lib/keys-protocol.ts) ---
// SOLO sesión humana. Una clave de agente no llega aquí: estas rutas no están en la tabla de
// key-scopes.ts (403 en el middleware) y además cada manejador lo vuelve a comprobar.

app.get("/api/keys", async (c) => {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const now = Date.now();
  const body: AgentKeyListResponse = { keys: (await keyRepo(c.env).list(c.env.WORLD_ID)).map((k) => toAgentKeyInfo(k, now)) };
  return c.json(body);
});

/**
 * Alta. Orden: AES_KEY (503: sin auditoría no hay alta) → forma (400) → servidores existentes (422) →
 * inserción condicionada al tope de claves vivas (409) → AUDITORÍA. Si la auditoría falla, la clave se
 * revoca y el secreto no se entrega. El secreto solo existe en esta respuesta: en D1 queda su SHA-256.
 */
app.post("/api/keys", async (c) => {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const auditKey = await requireAuditKey(c);
  if (auditKey instanceof Response) return auditKey;
  const parsed = parseAgentKeyCreate(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const store = keyRepo(c.env);
  if (parsed.value.buildingIds !== null) {
    const existing = await store.existingBuildingIds(c.env.WORLD_ID, parsed.value.buildingIds);
    const missing = parsed.value.buildingIds.find((id) => !existing.includes(id));
    if (missing !== undefined) return c.json({ error: `No existe el servidor ${missing}` }, 422);
  }
  const origin = parsed.value.originBuildingId;
  if (origin !== null && (await store.existingBuildingIds(c.env.WORLD_ID, [origin])).length === 0) {
    return c.json({ error: `No existe el servidor ${origin}` }, 422);
  }
  const now = Date.now();
  const { row, secret } = await mintAgentKey({ ...parsed.value, worldId: c.env.WORLD_ID, createdBy: actorOf(c) }, now);
  if (!(await store.insertIfBelowLimit(row, new Date(now).toISOString(), AGENT_KEY_MAX_ACTIVE))) {
    return c.json({ error: `Ya hay ${AGENT_KEY_MAX_ACTIVE} claves activas. Revoca alguna antes de crear otra.` }, 409);
  }
  try {
    await writeAudit(c.env, {
      buildingId: AUTH_AUDIT_BUILDING,
      sessionId: null,
      actor: actorOf(c),
      kind: "key.create",
      mode: null,
      detail: `clave=${row.id} nombre=${row.name} tipo=${row.kind} prefijo=${row.prefix} alcances=${row.scopes.join(",")} servidores=${row.buildingIds === null ? "todos" : row.buildingIds.join(",")}${row.originBuildingId === null ? "" : ` origen=${row.originBuildingId}`} caduca=${row.expiresAt}`,
    });
  } catch (error) {
    // Sin rastro no se entrega ninguna clave: queda revocada (el lado seguro).
    await store.revoke(c.env.WORLD_ID, row.id, new Date().toISOString()).catch(() => undefined);
    throw error;
  }
  const body: AgentKeyCreateResponse = { key: toAgentKeyInfo({ ...row, ptyBuildingIds: [] }, now), secret };
  return c.json(body, 201);
});

/**
 * Cierra en el host las sesiones PTY abiertas de una clave (todas, o las de un servidor). Un fallo del
 * objeto no deshace la revocación ya guardada: la clave deja de autenticar igualmente, cada escritura
 * vuelve a exigir la concesión y el host cierra por inactividad.
 */
async function closeKeyTerminals(env: Env, keyId: string, buildingId: string | null, reason: string): Promise<void> {
  try {
    await room(env).keyPtyRevoked(keyId, buildingId, reason);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", msg: "api: no se pudieron cerrar las terminales de la clave", error: String(error) }));
  }
}

/** Revocación inmediata e idempotente. Nunca depende de AES_KEY ni de la auditoría (como la del connector). */
app.post("/api/keys/:id/revoke", async (c) => {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const id = c.req.param("id");
  if (!isValidAgentKeyId(id)) return c.json({ error: "id de clave no válido" }, 400);
  const store = keyRepo(c.env);
  const current = await store.get(c.env.WORLD_ID, id);
  if (!current) return c.json({ error: `No existe la clave ${id}` }, 404);
  const revoked = await store.revoke(c.env.WORLD_ID, id, new Date().toISOString());
  if (!revoked) return c.json({ error: `No existe la clave ${id}` }, 404);
  // Revocación efectiva: sus terminales abiertas se cierran YA en el host (también si ya estaba revocada).
  await closeKeyTerminals(c.env, id, null, "clave revocada");
  if (current.revokedAt === null) {
    try {
      await writeAudit(c.env, { buildingId: AUTH_AUDIT_BUILDING, sessionId: null, actor: actorOf(c), kind: "key.revoke", mode: null, detail: `clave=${id} prefijo=${revoked.prefix}` });
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "api: no se pudo auditar la revocación de la clave", error: String(error) }));
    }
  }
  const body: AgentKeyResponse = { key: toAgentKeyInfo(revoked, Date.now()) };
  return c.json(body);
});

/**
 * Eliminar una clave (viva o no). Orden: id (400) → AES_KEY (503: sin auditoría no hay borrado) →
 * existe (404) → AUDITORÍA ANTES de borrar (si falla, 500 y no se borra nada) → borrado de la fila y
 * sus concesiones → cierre de sus terminales abiertas. Su secreto queda como uno desconocido (401).
 */
app.delete("/api/keys/:id", async (c) => {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const id = c.req.param("id");
  if (!isValidAgentKeyId(id)) return c.json({ error: "id de clave no válido" }, 400);
  const auditKey = await requireAuditKey(c);
  if (auditKey instanceof Response) return auditKey;
  const store = keyRepo(c.env);
  const current = await store.get(c.env.WORLD_ID, id);
  if (!current) return c.json({ error: `No existe la clave ${id}` }, 404);
  // Sin rastro no se borra nada: si la auditoría falla, la excepción corta aquí (500).
  await writeAudit(c.env, { buildingId: AUTH_AUDIT_BUILDING, sessionId: null, actor: actorOf(c), kind: "key.revoke", mode: null, detail: `clave=${id} prefijo=${current.prefix} eliminada` });
  if (!(await store.delete(c.env.WORLD_ID, id))) return c.json({ error: `No existe la clave ${id}` }, 404);
  await closeKeyTerminals(c.env, id, null, "clave eliminada");
  const body: AgentKeyDeleteResponse = { id };
  return c.json(body);
});

/**
 * Concesión de la terminal completa a una clave en UN servidor. Es el paso humano que el alcance
 * `terminal:pty` necesita: sin él, ese alcance no vale en ningún servidor. Conceder exige AES_KEY (503),
 * clave viva (409), alcance `terminal:pty` (422), servidor existente (404) y dentro de los servidores de
 * la clave (422), y se AUDITA ANTES de guardar. Retirar no depende de la auditoría. No toca el
 * interruptor de la PTY del servidor (`PATCH /api/buildings/:id/terminal`).
 */
app.put("/api/keys/:id/pty/:buildingId", async (c) => {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const id = c.req.param("id");
  const buildingId = c.req.param("buildingId");
  if (!isValidAgentKeyId(id)) return c.json({ error: "id de clave no válido" }, 400);
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const parsed = parseAgentKeyPtyGrant(await readJson(c));
  if (!parsed.ok) return badRequest(c, parsed);
  const store = keyRepo(c.env);
  const key = await store.get(c.env.WORLD_ID, id);
  if (!key) return c.json({ error: `No existe la clave ${id}` }, 404);
  const nowIso = new Date().toISOString();
  const detail = `clave=${id} prefijo=${key.prefix}`;
  if (parsed.value.enabled) {
    const auditKey = await requireAuditKey(c);
    if (auditKey instanceof Response) return auditKey;
    if (agentKeyStatus(key, Date.now()) !== "active") return c.json({ error: "La clave está revocada o caducada" }, 409);
    if (!key.scopes.includes("terminal:pty")) return c.json({ error: "La clave no tiene el alcance terminal:pty" }, 422);
    if ((await store.existingBuildingIds(c.env.WORLD_ID, [buildingId])).length === 0) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
    if (key.buildingIds !== null && !key.buildingIds.includes(buildingId)) return c.json({ error: "La clave no tiene acceso a este servidor" }, 422);
    // Sin auditoría no se concede nada: si falla, la excepción corta aquí.
    await writeAudit(c.env, { buildingId, sessionId: null, actor: actorOf(c), kind: "key.pty.grant", mode: "pty", detail });
    await store.setPtyGrant(id, buildingId, true, actorOf(c), nowIso);
  } else {
    await store.setPtyGrant(id, buildingId, false, actorOf(c), nowIso);
    // Retirar la concesión cierra YA las terminales que esta clave tenga abiertas en ese servidor.
    await closeKeyTerminals(c.env, id, buildingId, "concesión de terminal retirada");
    try {
      await writeAudit(c.env, { buildingId, sessionId: null, actor: actorOf(c), kind: "key.pty.revoke", mode: "pty", detail });
    } catch (error) {
      console.error(JSON.stringify({ level: "error", msg: "api: no se pudo auditar la retirada de la terminal de la clave", error: String(error) }));
    }
  }
  const updated = await store.get(c.env.WORLD_ID, id);
  if (!updated) return c.json({ error: `No existe la clave ${id}` }, 404);
  const body: AgentKeyResponse = { key: toAgentKeyInfo(updated, Date.now()) };
  return c.json(body);
});

// --- Fase 10 (entrega 2): endpoint MCP para claves de tipo `mcp` ---
// `authorize()` ya admitió la clave (solo Bearer). Cada herramienta se despacha por ESTA misma
// aplicación a su ruta REST: mismo guard de alcances, misma validación, misma auditoría (mcp.ts).
app.route("/", createMcpRoutes((request, env, executionCtx) => app.fetch(request, env, executionCtx)));

/**
 * Socket del connector. Ruta de MÁQUINA: sin Access; "Authorization: Bearer <secret>".
 * Revocado o desconocido → 401 (el connector se detiene al verlo).
 */
app.get("/ws/connector", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Se esperaba una conexión WebSocket" }, 426);
  }
  const auth = await authenticateConnector(c.req.header("Authorization"), connectorRepo(c.env));
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);
  // Una credencial de connector SOLO produce un socket de connector, llegue por la ruta que llegue.
  return forwardUpgrade(c, "connector", { [CONNECTOR_ID_HEADER]: auth.connectorId, [BUILDING_ID_HEADER]: auth.buildingId });
});

/** Cabeceras internas con la sesión de login (si la hay): el DO cierra el socket al caducar o al hacer logout. */
function sessionHeaders(c: Ctx): Record<string, string> {
  const sid = c.get("sid");
  const exp = c.get("sessionExp");
  return sid !== undefined && exp !== undefined ? { [SESSION_ID_HEADER]: sid, [SESSION_EXP_HEADER]: String(exp) } : {};
}

// WebSocket en vivo de ADMINISTRADOR: autenticado por el middleware, servido por el WorldRoom.
app.get("/ws/world", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Se esperaba una conexión WebSocket" }, 426);
  }
  // El Origin del navegador debe ser el propio sitio (o el dev server en modo local).
  if (!originAllowed(c)) return c.json({ error: "Origen no permitido" }, 403);
  return forwardUpgrade(c, "world", sessionHeaders(c));
});

/**
 * WebSocket PÚBLICO (sin login): el Worker, no el cliente, fija el rol "public" en la petición
 * canónica al DO. El DO solo le envía public.snapshot y pong. La IP viaja hasheada (HMAC) para
 * los topes por IP; nunca la IP en claro.
 */
app.get("/ws/public", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Se esperaba una conexión WebSocket" }, 426);
  }
  if (!originAllowed(c)) return c.json({ error: "Origen no permitido" }, 403);
  const hash = (await ipHash(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown")).slice(0, 24);
  return forwardUpgrade(c, "public", { [IP_HEADER]: hash });
});

/** Terminal web (Access + Origin como /ws/world). Sin AES_KEY → 503: sin auditoría no hay terminal. */
app.get("/ws/terminal", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Se esperaba una conexión WebSocket" }, 426);
  }
  if (!originAllowed(c)) return c.json({ error: "Origen no permitido" }, 403);
  const key = await requireAuditKey(c);
  if (key instanceof Response) return key;
  const buildingId = c.req.query("buildingId");
  if (!isValidId(buildingId)) return c.json({ error: "buildingId es obligatorio y debe ser un identificador" }, 400);
  return forwardUpgrade(c, "terminal", { [BUILDING_ID_HEADER]: buildingId, [ACTOR_HEADER]: actorOf(c), ...sessionHeaders(c) });
});

app.notFound((c) => c.json({ error: "Ruta no encontrada" }, 404));

app.onError((error, c) => {
  // Solo el mensaje: nunca cabeceras, cuerpos ni tokens.
  console.error(JSON.stringify({ level: "error", msg: "api: error no controlado", path: c.req.path, error: error.message }));
  return c.json({ error: "Error interno" }, 500);
});

export default app;
