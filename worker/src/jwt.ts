// Verificación de JWT de Cloudflare Access (RS256) con WebCrypto, sin dependencias.
// Separado del middleware para poder probarlo con claves generadas en las pruebas.
import type { SessionStoreDb } from "./revoked-sessions";

export interface Jwk {
  kid?: string;
  kty: string;
  alg?: string;
  n?: string;
  e?: string;
}

export interface AccessConfig {
  /** Dominio del equipo sin esquema, p. ej. "steve.cloudflareaccess.com". */
  teamDomain: string;
  aud: string;
}

export interface JwtClaims {
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  sub?: string;
  email?: string;
}

export type VerifyResult = { ok: true; claims: JwtClaims } | { ok: false; reason: string };

/** Margen para relojes desajustados al comprobar exp/nbf. */
const CLOCK_SKEW_S = 60;

/** Normaliza "https://equipo.cloudflareaccess.com/" → "equipo.cloudflareaccess.com". */
export function normalizeTeamDomain(raw: string): string {
  return raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

export function certsUrl(teamDomain: string): string {
  return `https://${normalizeTeamDomain(teamDomain)}/cdn-cgi/access/certs`;
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) return null;
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function decodeJson(segment: string): unknown {
  const bytes = base64UrlToBytes(segment);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toClaims(payload: Record<string, unknown>): JwtClaims {
  const claims: JwtClaims = {};
  const aud = payload["aud"];
  if (typeof aud === "string") claims.aud = aud;
  else if (Array.isArray(aud) && aud.every((a): a is string => typeof a === "string")) claims.aud = aud;
  for (const key of ["iss", "sub", "email"] as const) {
    const value = payload[key];
    if (typeof value === "string") claims[key] = value;
  }
  for (const key of ["exp", "nbf", "iat"] as const) {
    const value = payload[key];
    if (typeof value === "number") claims[key] = value;
  }
  return claims;
}

/**
 * Verifica firma RS256 (con la clave del `kid`), `aud`, `iss`, `exp` y `nbf`.
 * `getKeys(forceRefresh)` devuelve las claves públicas (JWKS) del equipo.
 */
export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  getKeys: (forceRefresh: boolean) => Promise<Jwk[]>,
  nowSeconds: number,
): Promise<VerifyResult> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "formato" };
  const [h, p, s] = parts as [string, string, string];
  const header = decodeJson(h);
  const payload = decodeJson(p);
  const signature = base64UrlToBytes(s);
  if (!isRecord(header) || !isRecord(payload) || !signature) return { ok: false, reason: "formato" };
  // Solo RS256: rechaza "none", HS256 y cualquier otro algoritmo.
  if (header["alg"] !== "RS256") return { ok: false, reason: "algoritmo" };
  const kid = header["kid"];
  if (typeof kid !== "string") return { ok: false, reason: "kid" };

  let jwk = (await getKeys(false)).find((k) => k.kid === kid);
  if (!jwk) jwk = (await getKeys(true)).find((k) => k.kid === kid); // rotación de claves
  if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e) return { ok: false, reason: "clave" };

  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    return { ok: false, reason: "clave" };
  }
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, new TextEncoder().encode(`${h}.${p}`));
  if (!valid) return { ok: false, reason: "firma" };

  const claims = toClaims(payload);
  const auds = typeof claims.aud === "string" ? [claims.aud] : (claims.aud ?? []);
  if (!auds.includes(config.aud)) return { ok: false, reason: "aud" };
  if (claims.iss !== `https://${normalizeTeamDomain(config.teamDomain)}`) return { ok: false, reason: "iss" };
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < nowSeconds) return { ok: false, reason: "exp" };
  if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > nowSeconds) return { ok: false, reason: "nbf" };
  return { ok: true, claims };
}

// --- Caché de JWKS por equipo (en memoria del isolate) ---

const JWKS_TTL_MS = 10 * 60_000;
/** Evita martillear el endpoint de certs si llegan tokens con kid desconocido. */
const JWKS_MIN_REFRESH_MS = 30_000;

interface CacheEntry {
  keys: Jwk[];
  fetchedAt: number;
}

const jwksCache = new Map<string, CacheEntry>();

function parseJwks(body: unknown): Jwk[] {
  if (!isRecord(body) || !Array.isArray(body["keys"])) return [];
  const keys: Jwk[] = [];
  for (const raw of body["keys"]) {
    if (!isRecord(raw) || typeof raw["kty"] !== "string") continue;
    const jwk: Jwk = { kty: raw["kty"] };
    for (const field of ["kid", "alg", "n", "e"] as const) {
      const value = raw[field];
      if (typeof value === "string") jwk[field] = value;
    }
    keys.push(jwk);
  }
  return keys;
}

/** Devuelve un lector de JWKS con caché para el dominio dado. */
export function cachedJwks(teamDomain: string, fetcher: typeof fetch = fetch): (forceRefresh: boolean) => Promise<Jwk[]> {
  const url = certsUrl(teamDomain);
  return async (forceRefresh) => {
    const entry = jwksCache.get(url);
    const now = Date.now();
    const fresh = entry && now - entry.fetchedAt < JWKS_TTL_MS;
    const recentlyFetched = entry && now - entry.fetchedAt < JWKS_MIN_REFRESH_MS;
    if (entry && ((fresh && !forceRefresh) || recentlyFetched)) return entry.keys;
    const response = await fetcher(url, { headers: { accept: "application/json" } });
    if (!response.ok) {
      // Sin certs no se puede verificar: se deniega (fallo cerrado) salvo caché previa.
      return entry?.keys ?? [];
    }
    const keys = parseJwks(await response.json());
    jwksCache.set(url, { keys, fetchedAt: now });
    return keys;
  };
}

// --- Modo de autenticación (lógica pura, compartida con el middleware y las pruebas) ---

export interface AuthEnv {
  /** Base D1: la sesión se contrasta con la lista de sesiones cerradas (revoked-sessions.ts). */
  DB?: SessionStoreDb;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  DEV_AUTH_BYPASS?: string;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  ADMIN_PASSWORD_HASH?: string;
  SESSION_SECRET?: string;
}

export type AuthMode = "access" | "dev-bypass" | "deny" | "misconfigured";

export function resolveAuthMode(env: AuthEnv): AuthMode {
  const team = (env.ACCESS_TEAM_DOMAIN ?? "").trim();
  const aud = (env.ACCESS_AUD ?? "").trim();
  if (team && aud) return "access";
  // Solo uno de los dos: configuración rota → se deniega siempre, aunque haya bypass.
  if (team || aud) return "misconfigured";
  // El bypass es SOLO para desarrollo local sin administrador: con cualquier ADMIN_* se apaga.
  const adminConfigured = [env.ADMIN_USERNAME, env.ADMIN_PASSWORD, env.ADMIN_PASSWORD_HASH].some((v) => (v ?? "").trim() !== "");
  return env.DEV_AUTH_BYPASS === "true" && !adminConfigured ? "dev-bypass" : "deny";
}

/** Extrae el token de Access: primero la cabecera, después la cookie. */
export function extractAccessToken(header: string | undefined, cookie: string | undefined): string | null {
  const token = (header ?? cookie ?? "").trim();
  return token.length > 0 ? token : null;
}

