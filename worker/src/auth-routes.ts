// Rutas de sesión (Fase 4): POST /api/auth/login, POST /api/auth/logout y GET /api/auth/me.
// Las tres son públicas (auth.ts las deja pasar por método y ruta exactos); aquí se aplica el
// resto de la defensa: JSON obligatorio, Origin propio, límite de intentos ANTES de mirar la
// contraseña, mensaje genérico, cookie firmada y auditoría sin secretos.
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { AuthState } from "../../src/lib/protocol";
import { AUTH_AUDIT_BUILDING, type AuditKind } from "./audit";
import { writeAuditEntry } from "./audit-log";
import { originMatches, resolvePrincipal, type AuthVariables } from "./auth";
import { ipHash } from "./derived";
import type { Env } from "./env";
import { LOGIN_MAX_FAILURES, LoginLimiter } from "./login-limiter";
import { revokeSession } from "./revoked-sessions";
import {
  checkCredentials,
  clearSessionCookie,
  cookieShouldBeSecure,
  loadAdminConfig,
  newSessionId,
  SESSION_COOKIE,
  SESSION_TTL_SEC,
  sessionCookie,
  signSession,
  verifySession,
  type AdminConfig,
} from "./session";

type AuthRoutesEnv = { Bindings: Env; Variables: AuthVariables };

export const authRoutes = new Hono<AuthRoutesEnv>();

const MAX_LOGIN_FIELD = 256;
const GENERIC_FAILURE = "Credenciales no válidas";

/** Escribe una entrada de sesión; un fallo de auditoría nunca debe bloquear ni delatar nada. */
async function audit(env: Env, kind: AuditKind, actor: string, sid: string | null, ipTag: string): Promise<void> {
  try {
    await writeAuditEntry(env, { buildingId: AUTH_AUDIT_BUILDING, sessionId: sid, actor, kind, mode: null, detail: `ip=${ipTag}` });
  } catch (error) {
    console.error(JSON.stringify({ level: "error", msg: "auth: no se pudo auditar un evento de sesión", error: String(error) }));
  }
}

async function readCredentials(request: Request): Promise<{ username: string; password: string } | null> {
  const type = request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return null;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { username, password } = body as Record<string, unknown>;
  if (typeof username !== "string" || typeof password !== "string") return null;
  if (username.length > MAX_LOGIN_FIELD || password.length > MAX_LOGIN_FIELD) return null;
  return { username, password };
}

authRoutes.post("/login", async (c) => {
  const config: AdminConfig | null = await loadAdminConfig(c.env);
  if (!config) return c.json({ error: "Administración no configurada" }, 503);
  if (!originMatches(c)) return c.json({ error: "Origen no permitido" }, 403);
  const credentials = await readCredentials(c.req.raw);
  if (!credentials) return c.json({ error: "Cuerpo no válido: se espera JSON {username, password}" }, 400);

  const now = Date.now();
  const ipTag = (await ipHash(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown"));
  const short = ipTag.slice(0, 12);
  const limiter = new LoginLimiter(c.env.DB);

  // El intento se RESERVA (atómico) ANTES de mirar la contraseña: una IP bloqueada no aprende
  // nada y una ráfaga en paralelo no puede probar más de 5 contraseñas por ventana.
  const slot = await limiter.reserve(ipTag, now);
  if (!slot.allowed) {
    return c.json({ error: "Demasiados intentos. Inténtalo más tarde." }, 429, { "Retry-After": String(slot.retryAfterSec) });
  }

  const ok = await checkCredentials(config, credentials.username, credentials.password);
  if (!ok) {
    await audit(c.env, "auth.fail", "anónimo", null, short);
    if (slot.lastAllowed) await audit(c.env, "auth.lockout", "anónimo", null, short);
    return c.json({ error: GENERIC_FAILURE }, 401);
  }

  await limiter.reset(ipTag);
  const iat = Math.floor(now / 1000);
  const exp = iat + SESSION_TTL_SEC;
  const sid = newSessionId();
  const value = await signSession(config.secret, { u: config.username, iat, exp, sid });
  await audit(c.env, "auth.login", config.username, sid, short);
  const state: AuthState = { authenticated: true, username: config.username, expiresAt: new Date(exp * 1000).toISOString() };
  return c.json(state, 200, { "Set-Cookie": sessionCookie(value, SESSION_TTL_SEC, cookieShouldBeSecure(c.req.url)) });
});

authRoutes.post("/logout", async (c) => {
  if (!originMatches(c)) return c.json({ error: "Origen no permitido" }, 403);
  const headers = { "Set-Cookie": clearSessionCookie(cookieShouldBeSecure(c.req.url)) };
  const state: AuthState = { authenticated: false };
  const config = await loadAdminConfig(c.env);
  const cookie = getCookie(c, SESSION_COOKIE);
  const session = config && cookie ? await verifySession(config.secret, cookie, Math.floor(Date.now() / 1000)) : null;
  if (session) {
    // Invalida la cookie en el servidor (una cookie robada deja de valer) y cierra YA los sockets
    // de administrador de ESTA sesión (mundo y terminal).
    await revokeSession(c.env.DB, session.sid, session.exp, Date.now());
    await c.env.WORLD_ROOM.get(c.env.WORLD_ROOM.idFromName(c.env.WORLD_ID)).closeSessionSockets(session.sid);
    const ipTag = (await ipHash(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown")).slice(0, 12);
    await audit(c.env, "auth.logout", session.u, session.sid, ipTag);
  }
  return c.json(state, 200, headers);
});

/** Pública: nunca 401. El frontend decide con esto si muestra la vista pública o la de administrador. */
authRoutes.get("/me", async (c) => {
  const principal = await resolvePrincipal(c);
  const state: AuthState = { authenticated: false };
  if (principal.ok) {
    state.authenticated = true;
    state.username = principal.actor;
    if (principal.exp !== undefined) state.expiresAt = new Date(principal.exp * 1000).toISOString();
  }
  return c.json(state);
});

export { LOGIN_MAX_FAILURES };
