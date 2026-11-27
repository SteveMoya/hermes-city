// Sesión de administrador (Fase 4, IMPLEMENTATION §8). Módulo PURO (WebCrypto, sin bindings):
//   - Cookie `ac_session` = base64url(payload JSON) "." base64url(HMAC-SHA256(SESSION_SECRET)).
//     Payload {u, iat, exp, sid}; 12 h de vida; la firma se verifica con crypto.subtle.verify
//     (tiempo constante). Caducada, manipulada o basura ⇒ null (no autenticado).
//   - Credenciales desde variables de entorno: ADMIN_USERNAME + (ADMIN_PASSWORD_HASH | ADMIN_PASSWORD)
//     + SESSION_SECRET. Si el hash está definido GANA y, si es inválido, NO se cae a la contraseña
//     en claro. Cualquier configuración ausente o débil ⇒ loadAdminConfig devuelve null ⇒ el
//     login queda deshabilitado (503). Nunca hay una vía de entrada por omisión.
//   - Comparaciones en tiempo constante: se comparan resúmenes SHA-256 de igual longitud, sin
//     salida temprana, y el usuario y la contraseña se evalúan SIEMPRE los dos.
// Nada de esto se registra: ni el secreto, ni contraseñas, ni cookies.

const encoder = new TextEncoder();

export const SESSION_COOKIE = "ac_session";
/** Vida de la sesión: 12 h. */
export const SESSION_TTL_SEC = 12 * 3600;
/** Margen para relojes desajustados al comprobar `iat`. */
const CLOCK_SKEW_SEC = 60;

export const PBKDF2_PREFIX = "pbkdf2-sha256";
/** OWASP/NIST mínimo razonable; workerd además limita PBKDF2 a 100 000 iteraciones como máximo. */
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 1_000_000;
const MIN_SALT_BYTES = 16;
const HASH_BYTES = 32;
export const MIN_PASSWORD_LENGTH = 8;
const MAX_FIELD_LENGTH = 256;

// --- Codificación ---

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64(input: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input) || input.length % 4 === 1) return null;
  try {
    const binary = atob(input);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  return decodeBase64(input.replace(/-/g, "+").replace(/_/g, "/"));
}

function hexToBytes(input: string): Uint8Array<ArrayBuffer> | null {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(input)) return null;
  const bytes = new Uint8Array(input.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(input.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** SESSION_SECRET: hex o base64 (estándar o url) de al menos 32 bytes; si no, null (débil). */
export function parseSecret(raw: string | undefined): Uint8Array<ArrayBuffer> | null {
  const value = (raw ?? "").trim();
  if (value === "") return null;
  const bytes = hexToBytes(value) ?? decodeBase64(value) ?? base64UrlToBytes(value);
  return bytes && bytes.length >= 32 ? bytes : null;
}

// --- Comparación en tiempo constante ---

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  // Sin salida temprana: recorre siempre la longitud mayor y mezcla la diferencia de longitudes.
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** Compara dos textos por sus resúmenes SHA-256 (misma longitud siempre, sin filtrar la del dato). */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return equalBytes(ha, hb);
}

// --- Cookie firmada ---

export interface SessionPayload {
  /** Nombre de usuario administrador. */
  u: string;
  /** Emitida / caduca (segundos Unix). */
  iat: number;
  exp: number;
  /** Id de sesión aleatorio: liga los sockets de administrador para cerrarlos al salir. */
  sid: string;
}

function hmacKey(secret: Uint8Array<ArrayBuffer>, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

export async function signSession(secret: Uint8Array<ArrayBuffer>, payload: SessionPayload): Promise<string> {
  const body = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(body)));
  return `${body}.${bytesToBase64Url(signature)}`;
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** Verifica firma, forma y vigencia. Cualquier fallo ⇒ null. */
export async function verifySession(secret: Uint8Array<ArrayBuffer>, cookie: string | undefined, nowSec: number): Promise<SessionPayload | null> {
  if (!cookie || cookie.length > 1024) return null;
  const parts = cookie.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts as [string, string];
  const signature = base64UrlToBytes(sig);
  const bytes = base64UrlToBytes(body);
  if (!signature || !bytes) return null;
  // La firma se comprueba ANTES de interpretar el payload.
  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), signature, encoder.encode(body));
  if (!valid) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { u, iat, exp, sid } = parsed as Record<string, unknown>;
  if (typeof u !== "string" || typeof sid !== "string" || !isInteger(iat) || !isInteger(exp)) return null;
  if (u === "" || sid === "") return null;
  if (exp <= nowSec) return null;
  if (iat > nowSec + CLOCK_SKEW_SEC) return null;
  if (exp - iat > SESSION_TTL_SEC) return null;
  return { u, iat, exp, sid };
}

function cookieHeader(value: string, maxAgeSec: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${value}; Max-Age=${maxAgeSec}; Path=/; HttpOnly;${secure ? " Secure;" : ""} SameSite=Strict`;
}

export function sessionCookie(value: string, maxAgeSec: number, secure: boolean): string {
  return cookieHeader(value, maxAgeSec, secure);
}

export function clearSessionCookie(secure: boolean): string {
  return cookieHeader("", 0, secure);
}

/** Secure siempre, salvo http://localhost o 127.0.0.1 (desarrollo local). */
export function cookieShouldBeSecure(requestUrl: string): boolean {
  try {
    const url = new URL(requestUrl);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    return !(url.protocol === "http:" && local);
  } catch {
    return true;
  }
}

// --- Contraseña ---

export interface ParsedPasswordHash {
  iterations: number;
  salt: Uint8Array<ArrayBuffer>;
  hash: Uint8Array<ArrayBuffer>;
}

/** `pbkdf2-sha256$<iteraciones>$<sal b64>$<hash b64>`; null si el formato o los parámetros no valen. */
export function parsePasswordHash(raw: string): ParsedPasswordHash | null {
  const parts = raw.trim().split("$");
  if (parts.length !== 4 || parts[0] !== PBKDF2_PREFIX) return null;
  const [, iterationsText, saltText, hashText] = parts as [string, string, string, string];
  if (!/^\d{1,8}$/.test(iterationsText)) return null;
  const iterations = Number(iterationsText);
  if (iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) return null;
  const salt = decodeBase64(saltText);
  const hash = decodeBase64(hashText);
  if (!salt || salt.length < MIN_SALT_BYTES || !hash || hash.length < HASH_BYTES) return null;
  return { iterations, salt, hash };
}

async function derive(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, bytes * 8));
}

/** Genera la cadena para ADMIN_PASSWORD_HASH (sal aleatoria de 16 bytes). */
export async function hashPassword(password: string, options: { iterations?: number } = {}): Promise<string> {
  const iterations = options.iterations ?? MIN_PBKDF2_ITERATIONS;
  if (iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) throw new Error("iteraciones fuera de rango");
  const salt = new Uint8Array(MIN_SALT_BYTES);
  crypto.getRandomValues(salt);
  const hash = await derive(password, salt, iterations, HASH_BYTES);
  return `${PBKDF2_PREFIX}$${iterations}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

export type AdminPassword = { kind: "plain"; value: string } | ({ kind: "hash" } & ParsedPasswordHash);

export interface AdminConfig {
  username: string;
  password: AdminPassword;
  secret: Uint8Array<ArrayBuffer>;
}

export interface AdminEnv {
  ADMIN_USERNAME?: string | undefined;
  ADMIN_PASSWORD?: string | undefined;
  ADMIN_PASSWORD_HASH?: string | undefined;
  SESSION_SECRET?: string | undefined;
}

/** ¿Hay alguna variable ADMIN_* definida? (el bypass de desarrollo se apaga si la hay). */
export function hasAdminVars(env: AdminEnv): boolean {
  return [env.ADMIN_USERNAME, env.ADMIN_PASSWORD, env.ADMIN_PASSWORD_HASH].some((v) => (v ?? "").trim() !== "");
}

/**
 * Configuración de administrador, o null si falta algo o es débil (login deshabilitado).
 * Si ADMIN_PASSWORD_HASH está definido manda él; si es inválido NO se usa ADMIN_PASSWORD.
 */
export async function loadAdminConfig(env: AdminEnv): Promise<AdminConfig | null> {
  const username = (env.ADMIN_USERNAME ?? "").trim();
  if (username === "" || username.length > MAX_FIELD_LENGTH) return null;
  const secret = parseSecret(env.SESSION_SECRET);
  if (!secret) return null;
  const hashRaw = (env.ADMIN_PASSWORD_HASH ?? "").trim();
  if (hashRaw !== "") {
    const parsed = parsePasswordHash(hashRaw);
    return parsed ? { username, password: { kind: "hash", ...parsed }, secret } : null;
  }
  const plain = env.ADMIN_PASSWORD ?? "";
  if (plain.length < MIN_PASSWORD_LENGTH || plain.length > MAX_FIELD_LENGTH) return null;
  return { username, password: { kind: "plain", value: plain }, secret };
}

/** Usuario y contraseña se evalúan SIEMPRE los dos (sin cortocircuito) y en tiempo constante. */
export async function checkCredentials(config: AdminConfig, username: string, password: string): Promise<boolean> {
  const candidate = password.length > MAX_FIELD_LENGTH ? password.slice(0, MAX_FIELD_LENGTH) : password;
  const userOk = await constantTimeEqual(username, config.username);
  let passwordOk: boolean;
  if (config.password.kind === "plain") {
    passwordOk = await constantTimeEqual(candidate, config.password.value);
  } else {
    try {
      const derived = await derive(candidate, config.password.salt, config.password.iterations, config.password.hash.length);
      passwordOk = equalBytes(derived, config.password.hash);
    } catch {
      passwordOk = false;
    }
  }
  return userOk && passwordOk && password.length <= MAX_FIELD_LENGTH;
}

/** Id de sesión aleatorio (128 bits, hex). */
export function newSessionId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
