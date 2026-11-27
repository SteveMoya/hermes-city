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
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { CLIENT_HEADER, CLIENT_HEADER_VALUE } from "../../src/lib/protocol";
import { isMachineRoute } from "./connectors";
import { cachedJwks, extractAccessToken, resolveAuthMode, verifyAccessJwt, type AuthEnv } from "./jwt";
import { isSessionRevoked } from "./revoked-sessions";
import { loadAdminConfig, SESSION_COOKIE, verifySession, constantTimeEqual } from "./session";

/** Rutas públicas: solo la comprobación de vida, que no expone datos. */
const PUBLIC_PATHS = new Set(["/api/health"]);

export type AuthKind = "session" | "access" | "dev";
export type AuthVariables = { actor: string; authKind?: AuthKind; sid?: string; sessionExp?: number };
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

export type Principal = { ok: true; actor: string; kind: AuthKind; sid?: string; exp?: number };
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

/** Middleware de autorización de la Fase 4 (se monta sobre "*"). */
export function authorize(): MiddlewareHandler<AuthAppEnv> {
  return async (c, next) => {
    const routeClass = classifyRoute(c.req.method, c.req.path);
    if (routeClass !== "admin") return next();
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
