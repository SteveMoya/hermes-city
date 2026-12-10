// Middleware de autenticación para /api/* y /ws/* (IMPLEMENTATION §5 y §8). Falla CERRADO:
// 1. ACCESS_TEAM_DOMAIN y ACCESS_AUD definidos → JWT de Cloudflare Access obligatorio
//    (cabecera Cf-Access-Jwt-Assertion o cookie CF_Authorization), verificado con RS256.
// 2. Ninguno definido y DEV_AUTH_BYPASS === "true" → se permite (solo desarrollo local).
// 3. Cualquier otro caso → 401 (o 500 si Access está configurado a medias).
//
// Excepciones (y SOLO estas):
//   - GET /api/health (sin datos).
//   - Rutas de máquina del connector (MACHINE_ROUTES en connectors.ts: POST
//     /api/connectors/register y GET /ws/connector), que se autentican con credenciales propias
//     (token de un solo uso / secreto Bearer) en su manejador. En Cloudflare Access hay que crear
//     una aplicación con política BYPASS solo para esas dos rutas; el resto queda tras Access.
//
// Expone el actor (email de Access, o "dev" con el bypass local) en c.get("actor") para la
// auditoría. Los tokens nunca se registran.
// No importa env.ts a propósito: así las pruebas en Node cargan este módulo sin workers-types.
//
// FASE 4: `authorize()` es el middleware de la aplicación (un solo punto, sobre "*"). Lista blanca
// EXACTA (método + ruta) de rutas públicas; las de máquina conservan sus credenciales; TODO lo
// demás exige administrador: cookie de sesión firmada, o (opcional) JWT de Access, o el bypass de
// desarrollo (solo con DEV_AUTH_BYPASS="true" y sin ADMIN_*). Las mutaciones autenticadas por
// credenciales "ambientales" (cookie) exigen además X-AC-Client: web y un Origin coincidente.
// `accessAuth()` (solo Access) se conserva por compatibilidad con las pruebas de la Fase 3.
//
// FASE 10: claves de agente. En una ruta de administrador, `Authorization: Bearer ack_…` se evalúa
// SOLO como clave (nunca cae a cookie, bypass ni Access): 401 si no vale, 403 si lleva Origin o la
// ruta no está en la lista blanca de key-scopes.ts, 429 por encima del límite, 503 si D1 no responde.
// Las rutas públicas y de máquina no miran esa cabecera.
//
// FASE 10 (entrega 2): endpoint MCP. `/mcp` se autentica SOLO con `Authorization: Bearer` de una clave
// de tipo `mcp` (nunca cookie, bypass de desarrollo ni Access) y las rutas REST solo admiten claves de
// tipo `api`: el tipo equivocado responde 403. Las herramientas MCP despachan a las rutas REST con una
// petición INTERNA que se reconoce por identidad de objeto (`delegateKeyRequest`), no por cabeceras:
// nada que un cliente envíe puede hacerse pasar por ella.
import type { Context, MiddlewareHandler, Next } from "hono";
import { getCookie } from "hono/cookie";
import type { AgentKeyKind, AgentKeyScope } from "../../src/lib/keys-protocol";
import { CLIENT_HEADER, CLIENT_HEADER_VALUE } from "../../src/lib/protocol";
import { authenticateAgentKey, keyActor, LAST_USED_GRANULARITY_MS, parseAgentKeyBearer, type AgentKeyRow, type AgentKeyStore } from "./agent-keys";
import { D1AgentKeyRepository } from "./agent-keys-db";
import { AUTH_AUDIT_BUILDING } from "./audit";
import { writeAuditEntry } from "./audit-log";
import { isMachineRoute } from "./connectors";
import { cachedJwks, extractAccessToken, resolveAuthMode, verifyAccessJwt, type AuthEnv } from "./jwt";
import { keyRejectAuditLimiter, keyRequestLimiter, unknownKeyRejectAuditLimiter } from "./key-rate-limit";
import { authorizeKeyRoute } from "./key-scopes";
import { isSessionRevoked } from "./revoked-sessions";
import { loadAdminConfig, SESSION_COOKIE, verifySession, constantTimeEqual } from "./session";
import { stripInvisible } from "./text-safety";

/** Rutas públicas: solo la comprobación de vida, que no expone datos. */
const PUBLIC_PATHS = new Set(["/api/health"]);

/** "key" = clave de agente (fase 10): Bearer, sin cookie, limitada por alcances (key-scopes.ts). */
export type AuthKind = "session" | "access" | "dev" | "key";
export type AuthVariables = {
  actor: string;
  authKind?: AuthKind;
  sid?: string;
  sessionExp?: number;
  /** Solo con authKind "key": id, tipo, alcances y servidores (null = todos) de la clave. */
  keyId?: string;
  keyKind?: AgentKeyKind;
  keyScopes?: readonly AgentKeyScope[];
  keyBuildingIds?: readonly string[] | null;
  /** Solo en un despacho interno de una herramienta MCP: lo fija `captureDelegatedKey`, nunca un cliente. */
  delegatedKey?: DelegatedKey;
};
export type AuthAppEnv = { Bindings: AuthEnv; Variables: AuthVariables };

// --- Lista blanca de rutas públicas (Fase 4) ---

const PUBLIC_READ_PATHS: ReadonlySet<string> = new Set(["/api/health", "/api/auth/me", "/api/public/world", "/ws/public"]);
const PUBLIC_POST_PATHS: ReadonlySet<string> = new Set(["/api/auth/login", "/api/auth/logout"]);

export type RouteClass = "public" | "machine" | "admin";

/**
 * Clasifica por MÉTODO y RUTA exactos (la ruta es la ya decodificada por Hono, la misma con la
 * que se enruta). Cualquier cosa que no esté en la lista es "admin": falla cerrado. HEAD se trata
 * como GET (Hono lo atiende con el manejador GET) y no puede mutar nada.
 */
export function classifyRoute(method: string, path: string): RouteClass {
  if ((method === "GET" || method === "HEAD") && PUBLIC_READ_PATHS.has(path)) return "public";
  if (method === "POST" && PUBLIC_POST_PATHS.has(path)) return "public";
  if (isMachineRoute(method, path)) return "machine";
  return "admin";
}

export const MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export type Principal = { ok: true; actor: string; kind: Exclude<AuthKind, "key">; sid?: string; exp?: number };
export type Denial = { ok: false; status: 401 | 500; error: string };

type AuthBindings = { Bindings: AuthEnv };

async function verifyAccessRequest<E extends AuthBindings>(c: Context<E>): Promise<Principal | Denial> {
  const token = extractAccessToken(c.req.header("Cf-Access-Jwt-Assertion"), getCookie(c, "CF_Authorization"));
  if (!token) return { ok: false, status: 401, error: "No autenticado" };
  const teamDomain = c.env.ACCESS_TEAM_DOMAIN ?? "";
  try {
    const result = await verifyAccessJwt(token, { teamDomain, aud: c.env.ACCESS_AUD ?? "" }, cachedJwks(teamDomain), Math.floor(Date.now() / 1000));
    if (!result.ok) return { ok: false, status: 401, error: "Sesión no válida" };
    return { ok: true, actor: result.claims.email ?? result.claims.sub ?? "access", kind: "access" };
  } catch {
    // Error de red al pedir los certificados u otro fallo: se deniega.
    return { ok: false, status: 401, error: "Sesión no válida" };
  }
}

/** Sesión propia: cookie firmada, vigente y del usuario administrador ACTUAL del entorno. */
async function verifySessionRequest<E extends AuthBindings>(c: Context<E>): Promise<Principal | null> {
  const cookie = getCookie(c, SESSION_COOKIE);
  if (!cookie) return null;
  const config = await loadAdminConfig(c.env);
  if (!config) return null;
  const payload = await verifySession(config.secret, cookie, Math.floor(Date.now() / 1000));
  if (!payload || !(await constantTimeEqual(payload.u, config.username))) return null;
  // Cerrar sesión invalida la cookie en el servidor; si no se puede comprobar, se deniega.
  if (await isSessionRevoked(c.env.DB, payload.sid)) return null;
  return { ok: true, actor: payload.u, kind: "session", sid: payload.sid, exp: payload.exp };
}

/** ¿Quién hace la petición? Sesión → Access (opcional) → bypass de desarrollo → denegado. */
export async function resolvePrincipal<E extends AuthBindings>(c: Context<E>): Promise<Principal | Denial> {
  const session = await verifySessionRequest(c);
  if (session) return session;
  const mode = resolveAuthMode(c.env);
  if (mode === "dev-bypass") return { ok: true, actor: "dev", kind: "dev" };
  if (mode === "misconfigured") {
    console.error(JSON.stringify({ level: "error", msg: "auth: ACCESS_TEAM_DOMAIN y ACCESS_AUD deben definirse juntos" }));
    return { ok: false, status: 500, error: "Autenticación mal configurada" };
  }
  if (mode === "access") return verifyAccessRequest(c);
  return { ok: false, status: 401, error: "No autenticado" };
}

/** Mismo origen (o el servidor de desarrollo en modo bypass). Sin cabecera Origin = cliente que no es navegador. */
export function originMatches<E extends AuthBindings>(c: Context<E>): boolean {
  const origin = c.req.header("Origin");
  if (origin === undefined) return true;
  if (origin === new URL(c.req.url).origin) return true;
  return resolveAuthMode(c.env) === "dev-bypass" && DEV_ORIGINS.has(origin);
}

/** Orígenes del frontend en desarrollo (astro dev / preview). Solo con DEV_AUTH_BYPASS. */
export const DEV_ORIGINS: ReadonlySet<string> = new Set(["http://localhost:4321", "http://127.0.0.1:4321"]);

// --- Claves de agente (fase 10) ---

/** Lo que el guard de claves necesita del entorno y AuthEnv no declara (Env real lo trae todo). */
type KeyGuardEnv = { DB?: unknown; WORLD_ID?: string; AES_KEY?: string | undefined };
/** Cualquier aplicación Hono que lleve las variables del middleware (index.ts, storage-route.ts). */
type KeyAppEnv = { Bindings: object; Variables: AuthVariables };

/**
 * Anota un Bearer de clave rechazado. Nunca el secreto: solo el prefijo visible, el motivo, el método
 * y la ruta (sin query). Acotado en memoria para que un agente en bucle o un desconocido no conviertan
 * cada petición en una escritura de D1. Un fallo al auditar no cambia la respuesta (ya es una negativa).
 */
/** Tope de la ruta anotada en un rechazo: suficiente para cualquier ruta real de la API. */
const AUDITED_PATH_MAX = 200;

/**
 * Ruta tal como se anota en la auditoría. La escribe quien hace la petición (también sin credencial),
 * así que se le quitan los caracteres invisibles y de control —no puede fabricar líneas ni campos
 * falsos en el detalle— y se recorta.
 */
function auditedPath(path: string): string {
  return stripInvisible(path).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, AUDITED_PATH_MAX);
}

async function auditKeyRejection<E extends KeyAppEnv>(c: Context<E>, keyId: string | null, reason: string, prefix: string | null): Promise<void> {
  const now = Date.now();
  const allowed = keyId === null ? unknownKeyRejectAuditLimiter.take("*", now) : keyRejectAuditLimiter.take(`${keyId}:${reason}`, now);
  if (!allowed.ok) return;
  const env = c.env as KeyGuardEnv;
  if (!env.DB) return;
  try {
    await writeAuditEntry(
      { DB: env.DB as D1Database, AES_KEY: env.AES_KEY },
      {
        buildingId: AUTH_AUDIT_BUILDING,
        sessionId: null,
        actor: keyActor(keyId ?? "desconocida"),
        kind: "key.reject",
        mode: null,
        detail: `motivo=${reason}${keyId === null && prefix !== null ? ` prefijo=${prefix}` : ""} metodo=${c.req.method} ruta=${auditedPath(c.req.path)}`,
      },
    );
  } catch (error) {
    console.error(JSON.stringify({ level: "error", msg: "auth: no se pudo auditar el rechazo de una clave de agente", error: String(error) }));
  }
}

/** Ruta del endpoint MCP (worker/src/mcp.ts). No es pública ni de máquina: tiene su propio guard. */
export const MCP_PATH = "/mcp";

const MCP_CHALLENGE = 'Bearer realm="agents.city MCP"';

/** Mensaje cuando la clave no es del tipo que admite la superficie (indexado por el tipo esperado). */
const KIND_MISMATCH: Record<AgentKeyKind, string> = {
  api: "Las claves de tipo MCP solo se pueden usar en el endpoint /mcp",
  mcp: "El endpoint MCP solo admite claves de tipo MCP",
};

function keyStore(c: Context<AuthAppEnv>): AgentKeyStore | undefined {
  const env = c.env as KeyGuardEnv;
  return env.DB && env.WORLD_ID ? new D1AgentKeyRepository(env.DB as D1Database) : undefined;
}

/** Último uso con granularidad gruesa: como mucho una escritura por clave cada 10 minutos. */
async function touchKeyUsage(store: AgentKeyStore | undefined, key: AgentKeyRow, now: number): Promise<void> {
  const lastUsed = key.lastUsedAt === null ? Number.NaN : Date.parse(key.lastUsedAt);
  if (!store || now - lastUsed < LAST_USED_GRANULARITY_MS) return;
  try {
    await store.touchLastUsed(key.id, new Date(now).toISOString(), new Date(now - LAST_USED_GRANULARITY_MS).toISOString());
  } catch (error) {
    console.error(JSON.stringify({ level: "error", msg: "auth: no se pudo anotar el uso de la clave de agente", error: String(error) }));
  }
}

function setKeyPrincipal(c: Context<AuthAppEnv>, key: { id: string; kind: AgentKeyKind; scopes: readonly AgentKeyScope[]; buildingIds: readonly string[] | null }): void {
  c.set("actor", keyActor(key.id));
  c.set("authKind", "key");
  c.set("keyId", key.id);
  c.set("keyKind", key.kind);
  c.set("keyScopes", key.scopes);
  c.set("keyBuildingIds", key.buildingIds);
}

/**
 * Admite (o rechaza) una clave presentada; común a REST y a MCP. Orden: forma y vigencia (401; 503 si
 * D1 no responde) → sin `Origin` de navegador (403) → tipo de clave que la superficie admite (403) →
 * límite por clave (429). Devuelve la clave o la respuesta de rechazo. Nunca cae a otra credencial.
 */
async function admitAgentKey(c: Context<AuthAppEnv>, presented: string, expectedKind: AgentKeyKind, now: number, store: AgentKeyStore | undefined): Promise<AgentKeyRow | Response> {
  const env = c.env as KeyGuardEnv;
  const auth = await authenticateAgentKey(presented, env.WORLD_ID ?? "", store, now);
  if (!auth.ok) {
    // Mal formada: ni consulta ni auditoría (no hay nada que identificar). D1 caído: tampoco se escribe.
    if (auth.reason !== "malformed" && auth.reason !== "unavailable") await auditKeyRejection(c, auth.keyId ?? null, auth.reason, auth.prefix ?? null);
    if (expectedKind === "mcp" && auth.status === 401) c.header("WWW-Authenticate", MCP_CHALLENGE);
    return c.json({ error: auth.error }, auth.status);
  }
  const key = auth.key;
  // Una clave no se usa desde una página web: cualquier Origin (también el propio) la invalida.
  if (c.req.header("Origin") !== undefined) {
    await auditKeyRejection(c, key.id, "origin", null);
    return c.json({ error: "Las claves de agente no se pueden usar desde un navegador" }, 403);
  }
  // Cada tipo de clave vale en UNA superficie: `api` en REST, `mcp` en /mcp.
  if (key.kind !== expectedKind) {
    await auditKeyRejection(c, key.id, "kind", null);
    return c.json({ error: KIND_MISMATCH[expectedKind] }, 403);
  }
  const quota = keyRequestLimiter.take(key.id, now);
  if (!quota.ok) {
    c.header("Retry-After", String(quota.retryAfterSeconds));
    return c.json({ error: "Demasiadas peticiones con esta clave. Espera antes de reintentar." }, 429);
  }
  return key;
}

/**
 * Petición a una ruta de administrador que presenta una clave de agente. Se evalúa SOLO como clave:
 * nunca cae a la cookie, al bypass de desarrollo ni a Access. Tras admitirla (`admitAgentKey`, tipo
 * `api`) decide la tabla ruta → alcance y servidor (403). Las claves no usan X-AC-Client: no son
 * credenciales ambientales.
 */
async function authorizeAgentKey(c: Context<AuthAppEnv>, next: Next, presented: string): Promise<Response | void> {
  const now = Date.now();
  const store = keyStore(c);
  const key = await admitAgentKey(c, presented, "api", now, store);
  if (key instanceof Response) return key;
  const decision = authorizeKeyRoute(c.req.method, c.req.path, key.scopes, key.buildingIds);
  if (!decision.ok) {
    await auditKeyRejection(c, key.id, decision.reason, null);
    return c.json({ error: decision.error }, 403);
  }
  await touchKeyUsage(store, key, now);
  setKeyPrincipal(c, key);
  return next();
}

// --- Endpoint MCP (fase 10, entrega 2) ---

/**
 * Guard de `/mcp`. Solo POST (405 con `Allow` en cualquier otro método, antes de mirar credenciales:
 * no revela nada) y solo `Authorization: Bearer` de una clave de tipo `mcp` vigente. La cookie de
 * sesión, el bypass de desarrollo y Access NO se consultan: sin Bearer de clave la respuesta es 401.
 * Aquí se cuenta la ÚNICA unidad del límite por clave que gasta una llamada MCP.
 */
async function authorizeMcp(c: Context<AuthAppEnv>, next: Next): Promise<Response | void> {
  if (c.req.method !== "POST") {
    c.header("Allow", "POST");
    return c.json({ error: "El endpoint MCP solo admite POST" }, 405);
  }
  const presented = parseAgentKeyBearer(c.req.header("Authorization"));
  if (presented === null) {
    c.header("WWW-Authenticate", MCP_CHALLENGE);
    return c.json({ error: "Falta la clave MCP: usa la cabecera Authorization: Bearer" }, 401);
  }
  const now = Date.now();
  const store = keyStore(c);
  const key = await admitAgentKey(c, presented, "mcp", now, store);
  if (key instanceof Response) return key;
  await touchKeyUsage(store, key, now);
  setKeyPrincipal(c, key);
  return next();
}

/** Clave ya autenticada en `/mcp` en cuyo nombre se despacha una petición interna. */
export interface DelegatedKey {
  id: string;
  scopes: readonly AgentKeyScope[];
  buildingIds: readonly string[] | null;
}

/**
 * Peticiones internas del endpoint MCP, por IDENTIDAD de objeto. Solo el código del Worker puede
 * registrar una (`delegateKeyRequest`); una petición que llega de la red es otro objeto y nunca está
 * aquí, lleve las cabeceras que lleve.
 */
const delegatedRequests = new WeakMap<Request, DelegatedKey>();

/**
 * Debe ser el PRIMER middleware de la aplicación: anota en el contexto si la petición es un despacho
 * interno, antes de que otro middleware (el tope de cuerpo) sustituya `c.req.raw` por otro objeto.
 * Las variables del contexto no las puede fijar un cliente. Sin este middleware un despacho interno
 * no se reconoce: con administrador configurado responde 401 (falla cerrado), pero con
 * `DEV_AUTH_BYPASS` se atendería como actor `dev`. No lo muevas ni lo quites.
 */
export function captureDelegatedKey(): MiddlewareHandler<AuthAppEnv> {
  return async (c, next) => {
    const delegated = delegatedRequests.get(c.req.raw);
    if (delegated) c.set("delegatedKey", delegated);
    return next();
  };
}

/**
 * Marca `request` como despacho interno en nombre de la clave MCP que autenticó `c`. Lanza si `c` no
 * es una petición de `/mcp` ya autenticada con una clave de tipo `mcp`: no hay otra forma de delegar.
 */
export function delegateKeyRequest<E extends KeyAppEnv>(c: Context<E>, request: Request): void {
  const ctx = c as unknown as Context<AuthAppEnv>;
  const id = ctx.get("keyId");
  const scopes = ctx.get("keyScopes");
  if (ctx.get("authKind") !== "key" || ctx.get("keyKind") !== "mcp" || id === undefined || scopes === undefined || ctx.req.path !== MCP_PATH) {
    throw new Error("auth: solo una petición MCP autenticada puede delegar en una ruta REST");
  }
  delegatedRequests.set(request, { id, scopes, buildingIds: ctx.get("keyBuildingIds") ?? null });
}

/**
 * Petición interna de una herramienta MCP. La clave ya se autenticó y contó en `/mcp`, así que aquí no
 * se reautentica ni se gasta cupo, pero la ruta pasa por la MISMA tabla de alcances y servidores que
 * una clave `api` (403 y auditoría del rechazo incluidos) y el manejador ve el mismo actor `key:<id>`.
 */
async function authorizeDelegatedKey(c: Context<AuthAppEnv>, next: Next, key: DelegatedKey): Promise<Response | void> {
  const decision = authorizeKeyRoute(c.req.method, c.req.path, key.scopes, key.buildingIds);
  if (!decision.ok) {
    await auditKeyRejection(c, key.id, decision.reason, null);
    return c.json({ error: decision.error }, 403);
  }
  setKeyPrincipal(c, { ...key, kind: "mcp" });
  return next();
}

/**
 * Rutas cuyo alcance depende del cuerpo (acciones y almacenamiento): el manejador llama a esto con el
 * alcance exacto (key-scopes.ts) ANTES de hacer nada. Devuelve la respuesta 403 si la petición es de
 * una clave sin ese alcance; null si puede seguir (o si no es una clave).
 */
export async function denyKeyWithoutScope<E extends KeyAppEnv>(c: Context<E>, scope: AgentKeyScope): Promise<Response | null> {
  const ctx = c as unknown as Context<AuthAppEnv>;
  if (ctx.get("authKind") !== "key") return null;
  if ((ctx.get("keyScopes") ?? []).includes(scope)) return null;
  await auditKeyRejection(c, ctx.get("keyId") ?? null, "scope", null);
  return c.json({ error: `La clave no tiene el alcance necesario (${scope})` }, 403);
}

/** Rutas reservadas a una persona (gestión de claves): una clave de agente nunca pasa. */
export function denyAgentKey<E extends KeyAppEnv>(c: Context<E>): Response | null {
  return (c as unknown as Context<AuthAppEnv>).get("authKind") === "key" ? c.json({ error: "Esta ruta no admite claves de agente" }, 403) : null;
}

/** Middleware de autorización de la Fase 4 (se monta sobre "*"). */
export function authorize(): MiddlewareHandler<AuthAppEnv> {
  return async (c, next) => {
    // Despacho interno de una herramienta MCP (por identidad de objeto, nunca por cabeceras).
    const delegated = c.get("delegatedKey");
    if (delegated) return authorizeDelegatedKey(c, next, delegated);
    // El endpoint MCP tiene su propio guard: solo Bearer de una clave `mcp`.
    if (c.req.path === MCP_PATH) return authorizeMcp(c, next);
    const routeClass = classifyRoute(c.req.method, c.req.path);
    if (routeClass !== "admin") return next();
    // Fase 10: `Authorization: Bearer ack_…` se evalúa SOLO como clave de agente. Cualquier otro
    // Authorization se sigue ignorando (ni concede ni estorba a la sesión).
    const presentedKey = parseAgentKeyBearer(c.req.header("Authorization"));
    if (presentedKey !== null) return authorizeAgentKey(c, next, presentedKey);
    const principal = await resolvePrincipal(c);
    if (!principal.ok) return c.json({ error: principal.error }, principal.status);
    // Credenciales ambientales (cookie): una mutación exige la cabecera del cliente y el origen propio.
    if (principal.kind !== "dev" && MUTATING_METHODS.has(c.req.method)) {
      if (c.req.header(CLIENT_HEADER) !== CLIENT_HEADER_VALUE) return c.json({ error: `Falta la cabecera ${CLIENT_HEADER}` }, 403);
      if (!originMatches(c)) return c.json({ error: "Origen no permitido" }, 403);
    }
    c.set("actor", principal.actor);
    c.set("authKind", principal.kind);
    if (principal.sid !== undefined) c.set("sid", principal.sid);
    if (principal.exp !== undefined) c.set("sessionExp", principal.exp);
    return next();
  };
}

export function accessAuth(): MiddlewareHandler<AuthAppEnv> {
  return async (c, next) => {
    if (PUBLIC_PATHS.has(c.req.path)) return next();
    if (isMachineRoute(c.req.method, c.req.path)) return next();
    const mode = resolveAuthMode(c.env);
    if (mode === "dev-bypass") {
      c.set("actor", "dev");
      return next();
    }
    if (mode === "misconfigured") {
      console.error(JSON.stringify({ level: "error", msg: "auth: ACCESS_TEAM_DOMAIN y ACCESS_AUD deben definirse juntos" }));
      return c.json({ error: "Autenticación mal configurada" }, 500);
    }
    if (mode === "deny") return c.json({ error: "No autenticado" }, 401);

    const token = extractAccessToken(c.req.header("Cf-Access-Jwt-Assertion"), getCookie(c, "CF_Authorization"));
    if (!token) return c.json({ error: "No autenticado" }, 401);
    const teamDomain = c.env.ACCESS_TEAM_DOMAIN ?? "";
    try {
      const result = await verifyAccessJwt(
        token,
        { teamDomain, aud: c.env.ACCESS_AUD ?? "" },
        cachedJwks(teamDomain),
        Math.floor(Date.now() / 1000),
      );
      if (!result.ok) return c.json({ error: "Sesión no válida" }, 401);
      c.set("actor", result.claims.email ?? result.claims.sub ?? "access");
    } catch {
      // Error de red al pedir los certificados u otro fallo: se deniega.
      return c.json({ error: "Sesión no válida" }, 401);
    }
    return next();
  };
}
