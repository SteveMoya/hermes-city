// API de agents.city (IMPLEMENTATION §5): Hono sobre Cloudflare Workers.
// Las mutaciones van al repositorio (D1) y después avisan al WorldRoom, que difunde por WS.
// Las lecturas del mundo salen del WorldRoom (estado en vivo, incluye ingesta aún no persistida).
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { accessAuth } from "./auth";
import { D1WorldRepository, RepoError, type WorldRepository } from "./db";
import type { Env } from "./env";
import { resolveAuthMode } from "./jwt";
import {
  parseAgentStateEvent,
  parseCreateAgent,
  parseCreateBuilding,
  parseCreateFloor,
  parseMetricsEvent,
  parseMoveAgent,
  parsePatchAgent,
  parsePatchBuilding,
  parsePatchFloor,
  type Result,
} from "./validation";
import type { RoomResult } from "./world-do";

export { WorldRoom } from "./world-do";

type AppEnv = { Bindings: Env };
type Ctx = Context<AppEnv>;

const app = new Hono<AppEnv>();

/** Orígenes del frontend en desarrollo (astro dev / preview). CORS solo con DEV_AUTH_BYPASS. */
const DEV_ORIGINS = new Set(["http://localhost:4321", "http://127.0.0.1:4321"]);

function room(env: Env) {
  return env.WORLD_ROOM.get(env.WORLD_ROOM.idFromName(env.WORLD_ID));
}

function repo(env: Env): WorldRepository {
  return new D1WorldRepository(env.DB);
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
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type"],
    maxAge: 600,
  }),
);

app.use("/api/*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "Cuerpo demasiado grande (máx. 64 KB)" }, 413) }));
app.use("/api/*", accessAuth());
app.use("/ws/*", accessAuth());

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

/** Comprobación de vida pública (sin datos): útil para el balanceador y el connector. */
app.get("/api/health", (c) => c.json({ ok: true }));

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

app.delete("/api/buildings/:id", async (c) => {
  const id = c.req.param("id");
  return mutate(c, (r) => r.deleteBuilding(c.env.WORLD_ID, id), () => c.body(null, 204));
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

// Connector: Fase 3 (token de un solo uso, hash, revocación). Aún no implementado.
app.post("/api/connectors/register", (c) => c.json({ error: "El registro de connectors llega en la Fase 3" }, 501));
app.post("/api/connectors/:id/revoke", (c) => c.json({ error: "La revocación de connectors llega en la Fase 3" }, 501));

// WebSocket en vivo: autenticado por el middleware, servido por el WorldRoom.
app.get("/ws/world", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Se esperaba una conexión WebSocket" }, 426);
  }
  // Defensa contra secuestro de WebSocket entre sitios: el Origin del navegador debe ser el
  // propio sitio (o el dev server en modo local). Los clientes sin navegador no envían Origin.
  const origin = c.req.header("Origin");
  if (origin !== undefined) {
    const sameOrigin = origin === new URL(c.req.url).origin;
    const devOrigin = resolveAuthMode(c.env) === "dev-bypass" && DEV_ORIGINS.has(origin);
    if (!sameOrigin && !devOrigin) return c.json({ error: "Origen no permitido" }, 403);
  }
  const response = await room(c.env).fetch(c.req.raw);
  // Las respuestas que no son 101 se copian para poder añadir cabeceras de seguridad.
  return response.status === 101 ? response : new Response(response.body, response);
});

app.notFound((c) => c.json({ error: "Ruta no encontrada" }, 404));

app.onError((error, c) => {
  // Solo el mensaje: nunca cabeceras, cuerpos ni tokens.
  console.error(JSON.stringify({ level: "error", msg: "api: error no controlado", path: c.req.path, error: error.message }));
  return c.json({ error: "Error interno" }, 500);
});

export default app;
