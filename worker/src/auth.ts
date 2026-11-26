// Middleware de autenticación para /api/* y /ws/* (IMPLEMENTATION §5 y §8). Falla CERRADO:
// 1. ACCESS_TEAM_DOMAIN y ACCESS_AUD definidos → JWT de Cloudflare Access obligatorio
//    (cabecera Cf-Access-Jwt-Assertion o cookie CF_Authorization), verificado con RS256.
// 2. Ninguno definido y DEV_AUTH_BYPASS === "true" → se permite (solo desarrollo local).
// 3. Cualquier otro caso → 401 (o 500 si Access está configurado a medias).
// No hay más excepciones. Los tokens nunca se registran.
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Env } from "./env";
import { cachedJwks, extractAccessToken, resolveAuthMode, verifyAccessJwt } from "./jwt";

/** Rutas públicas: solo la comprobación de vida, que no expone datos. */
const PUBLIC_PATHS = new Set(["/api/health"]);

export function accessAuth(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    if (PUBLIC_PATHS.has(c.req.path)) return next();
    const mode = resolveAuthMode(c.env);
    if (mode === "dev-bypass") return next();
    if (mode === "misconfigured") {
      console.error(JSON.stringify({ level: "error", msg: "auth: ACCESS_TEAM_DOMAIN y ACCESS_AUD deben definirse juntos" }));
      return c.json({ error: "Autenticación mal configurada" }, 500);
    }
    if (mode === "deny") return c.json({ error: "No autenticado" }, 401);

    const token = extractAccessToken(c.req.header("Cf-Access-Jwt-Assertion"), getCookie(c, "CF_Authorization"));
    if (!token) return c.json({ error: "No autenticado" }, 401);
    try {
      const result = await verifyAccessJwt(
        token,
        { teamDomain: c.env.ACCESS_TEAM_DOMAIN, aud: c.env.ACCESS_AUD },
        cachedJwks(c.env.ACCESS_TEAM_DOMAIN),
        Math.floor(Date.now() / 1000),
      );
      if (!result.ok) return c.json({ error: "Sesión no válida" }, 401);
    } catch {
      // Error de red al pedir los certificados u otro fallo: se deniega.
      return c.json({ error: "Sesión no válida" }, 401);
    }
    return next();
  };
}
