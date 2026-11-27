// Secretos derivados de SESSION_SECRET (Fase 4). Una sola raíz, un propósito por derivación:
// así la clave que firma la cookie NUNCA se reutiliza tal cual para los ids públicos ni los hashes
// de IP. Si SESSION_SECRET falta o es débil (login deshabilitado) la vista pública debe seguir
// funcionando: se usa entonces una raíz aleatoria por isolate (los ids opacos cambian al reiniciar,
// pero nunca se derivan de un valor público conocido).
import { parseSecret } from "./session";

const encoder = new TextEncoder();

let ephemeralRoot: Uint8Array<ArrayBuffer> | null = null;

function root(sessionSecret: string | undefined): Uint8Array<ArrayBuffer> {
  const configured = parseSecret(sessionSecret);
  if (configured) return configured;
  if (!ephemeralRoot) {
    ephemeralRoot = new Uint8Array(32);
    crypto.getRandomValues(ephemeralRoot);
  }
  return ephemeralRoot;
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

async function hmac(keyBytes: Uint8Array<ArrayBuffer>, text: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
}

/** Clave (hex, 64 caracteres) para un propósito concreto: HMAC(raíz, "agents-city/<propósito>"). */
export async function derivedSecret(sessionSecret: string | undefined, purpose: string): Promise<string> {
  return toHex(await hmac(root(sessionSecret), `agents-city/${purpose}`));
}

/** HMAC de la IP (64 hex). En D1 y en la auditoría solo se guarda esto (o un prefijo), nunca la IP. */
export async function ipHash(sessionSecret: string | undefined, ip: string): Promise<string> {
  const key = new TextEncoder().encode(await derivedSecret(sessionSecret, "ip-v1"));
  return toHex(await hmac(key as Uint8Array<ArrayBuffer>, `ip:${ip}`));
}
