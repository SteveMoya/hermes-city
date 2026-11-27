// Higiene de textos en el borde del Worker (T10, avisos A3 y A9 del verificador T9).
// Módulo PURO (sin bindings): se prueba en Node con tests/unit/worker-text-safety.test.ts.
//   - stripInvisible: quita controles bidi y caracteres de anchura cero. Un nombre o una tarea
//     con U+202E (RLO) se ve en la UI distinto de lo que es (suplantación visual).
//   - redactSecrets: sustituye por [redactado] lo que tiene aspecto de credencial (sk-…, ghp_…,
//     xox…, AKIA…, JWT, rachas hex/base64 largas). Mismos patrones que connector/redact.go.

/**
 * Controles bidi (U+202A–U+202E, U+2066–U+2069, U+200E/F, U+061C) y anchura cero
 * (U+200B–U+200D, U+2060, U+FEFF).
 */
const INVISIBLE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u200B-\u200D\u2060\uFEFF]/g;

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, "");
}

export const REDACTED = "[redactado]";

/** Credenciales con prefijo conocido (\b evita casar dentro de palabras como "task-…"). */
const KNOWN_SECRETS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI / Anthropic (sk-proj-…, sk-ant-…)
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // GitHub (token fino)
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub (clásico, OAuth, app…)
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS (id de clave de acceso)
  /\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{4,}){1,2}/g, // JWT
];
/** Rachas hexadecimales de 32 o más (hashes, claves en hex). */
const HEX_RUN = /\b[0-9a-fA-F]{32,}\b/g;
/** Rachas tipo base64/base64url de 32 o más: se redactan si mezclan mayúsculas, minúsculas y dígitos. */
const BASE64_RUN = /[A-Za-z0-9+/_=-]{32,}/g;

function looksRandom(run: string): boolean {
  return /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run);
}

/**
 * Credenciales con prefijo conocido y rachas hex ≥ 32. Es la que se aplica a nombres y modelos
 * (sin la heurística base64, que confundiría ids como "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B").
 */
export function redactKnownSecrets(text: string): string {
  let out = text;
  for (const pattern of KNOWN_SECRETS) out = out.replace(pattern, REDACTED);
  return out.replace(HEX_RUN, REDACTED);
}

/** Títulos y tareas: redactKnownSecrets + rachas base64 ≥ 32 que mezclan mayúsculas, minúsculas y dígitos. */
export function redactSecrets(text: string): string {
  return redactKnownSecrets(text).replace(BASE64_RUN, (run) => (looksRandom(run) ? REDACTED : run));
}
