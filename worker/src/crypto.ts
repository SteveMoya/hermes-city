// Criptografía del Worker con WebCrypto, sin dependencias (IMPLEMENTATION §3 Fase 3 y §8):
// hashes SHA-256 de tokens y secretos, tokens aleatorios y AES-GCM para el detalle de auditoría.
// Módulo PURO (sin bindings de Cloudflare): se prueba en Node con tests/unit/audit-crypto.test.ts.

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export const AES_KEY_BYTES = 32;
const IV_BYTES = 12;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Base64 estándar (con relleno opcional) → bytes; null si no es base64 válido. */
export function base64ToBytes(input: string): Uint8Array<ArrayBuffer> | null {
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

/** Token aleatorio de `byteLength` bytes en base64url (por defecto 32 bytes = 256 bits). */
export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

// --- AES-GCM para la auditoría ---

export type AuditKeyStatus = { ok: true; key: CryptoKey } | { ok: false; reason: "missing" | "invalid" };

/** Mensajes de las rutas de terminal cuando no hay clave (fallan cerradas con 503). */
export const MISSING_AES_KEY_MESSAGE = "terminal deshabilitada: falta AES_KEY";
export const INVALID_AES_KEY_MESSAGE = "terminal deshabilitada: AES_KEY inválida (se esperan 32 bytes en base64)";

const keyCache = new Map<string, Promise<AuditKeyStatus>>();

/** Importa AES_KEY (base64 de 32 bytes). Cacheado por valor dentro del isolate. */
export function importAuditKey(raw: string | undefined): Promise<AuditKeyStatus> {
  const value = (raw ?? "").trim();
  if (value === "") return Promise.resolve({ ok: false, reason: "missing" });
  const cached = keyCache.get(value);
  if (cached) return cached;
  const pending = (async (): Promise<AuditKeyStatus> => {
    const bytes = base64ToBytes(value);
    if (!bytes || bytes.length !== AES_KEY_BYTES) return { ok: false, reason: "invalid" };
    const key = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    return { ok: true, key };
  })();
  keyCache.set(value, pending);
  return pending;
}

export function auditKeyErrorMessage(reason: "missing" | "invalid"): string {
  return reason === "missing" ? MISSING_AES_KEY_MESSAGE : INVALID_AES_KEY_MESSAGE;
}

export interface SealedText {
  ciphertext: string; // base64
  iv: string; // base64 (12 bytes, aleatorio por mensaje)
}

/**
 * Cifra con AES-GCM. `aad` (datos asociados, no secretos) ata el texto a su fila: si alguien
 * mueve el cifrado a otra fila o cambia su tipo, el descifrado falla.
 */
export async function sealText(key: CryptoKey, plaintext: string, aad: string): Promise<SealedText> {
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(plaintext),
  );
  return { ciphertext: bytesToBase64(new Uint8Array(ciphertext)), iv: bytesToBase64(iv) };
}

/** Descifra; null si la etiqueta GCM no cuadra (manipulado, otra clave u otra fila). */
export async function openText(key: CryptoKey, sealed: SealedText, aad: string): Promise<string | null> {
  const iv = base64ToBytes(sealed.iv);
  const data = base64ToBytes(sealed.ciphertext);
  if (!iv || iv.length !== IV_BYTES || !data) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, key, data);
    return decoder.decode(plain);
  } catch {
    return null;
  }
}
