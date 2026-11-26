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
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { isMachineRoute } from "./connectors";
import { cachedJwks, extractAccessToken, resolveAuthMode, verifyAccessJwt, type AuthEnv } from "./jwt";

/** Rutas públicas: solo la comprobación de vida, que no expone datos. */
const PUBLIC_PATHS = new Set(["/api/health"]);

export type AuthVariables = { actor: string };
export type AuthAppEnv = { Bindings: AuthEnv; Variables: AuthVariables };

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
