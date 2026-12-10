// Terminal para claves de agente (fase 10, entrega 3): reglas PURAS. El relé con el connector vive en
// el WorldRoom (world-do.ts) y la ruta en key-terminal-route.ts.
import {
  KEY_EXEC_MAX_OUTPUT_BYTES,
  KEY_PTY_DEFAULT_COLS,
  KEY_PTY_DEFAULT_ROWS,
  KEY_PTY_MAX_INPUT_BYTES,
  KEY_PTY_OUTPUT_BUFFER_BYTES,
  KEY_PTY_READ_MAX_WAIT_MS,
} from "../../src/lib/key-terminal-protocol";
import { base64ToBytes, bytesToBase64 } from "./crypto";

/** Mismo tope que `term.exec` en la terminal web (terminal.ts). */
const MAX_COMMAND_LENGTH = 200;

/**
 * Cuerpo de `POST …/terminal/exec`: un objeto con `command` (texto) y NADA más. Un campo extra
 * (`confirm`, `mode`…) es un 400: ningún campo de la petición puede pedir más que solo lectura.
 * Que el comando esté en la lista cerrada lo decide el WorldRoom (y queda auditado si no lo está).
 */
export function parseKeyExecBody(body: unknown): { ok: true; command: string } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, error: "Se esperaba un objeto JSON {command}" };
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "command") return { ok: false, error: "El cuerpo solo admite el campo command" };
  const command = record["command"];
  if (typeof command !== "string" || command.length === 0 || command.length > MAX_COMMAND_LENGTH) return { ok: false, error: "command debe ser un texto de 1 a 200 caracteres" };
  return { ok: true, command };
}

/** Salida acumulada de un comando, acotada: lo que excede el tope se descarta y se marca. */
export class BoundedOutput {
  private readonly chunks: Uint8Array[] = [];
  private bytes = 0;
  truncated = false;

  constructor(private readonly limit: number = KEY_EXEC_MAX_OUTPUT_BYTES) {}

  /** Añade un fragmento en base64 (tal como llega del connector). Un base64 no válido se ignora. */
  pushBase64(b64: string): void {
    const data = base64ToBytes(b64);
    if (!data || data.length === 0) return;
    const room = this.limit - this.bytes;
    if (room <= 0) {
      this.truncated = true;
      return;
    }
    const part = data.length > room ? data.subarray(0, room) : data;
    if (part.length < data.length) this.truncated = true;
    this.chunks.push(part);
    this.bytes += part.length;
  }

  /** Texto UTF-8 (los bytes no válidos se sustituyen; nunca lanza). */
  text(): string {
    const all = new Uint8Array(this.bytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      all.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(all);
  }
}

/* ------------------------------------------------------------------ */
/* Terminal completa (PTY)                                             */
/* ------------------------------------------------------------------ */

/** Id de sesión: UUID v4 (122 bits aleatorios), el mismo formato que usa la terminal web. */
export const KEY_PTY_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Parsed<T> = { ok: true; value: T } | { ok: false; status: 400 | 413; error: string };

function closedRecord(body: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  return Object.keys(record).every((key) => allowed.includes(key)) ? record : null;
}

function terminalSize(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 500 ? value : null;
}

/**
 * Cuerpo de abrir una sesión: `{cols?, rows?}` y NADA más. `confirm`, `mode`, `granted`… son un 400:
 * la confirmación de una terminal completa para una clave es la concesión humana guardada en el
 * servidor, y ningún campo de la petición puede suplirla.
 */
export function parseKeyPtyOpenBody(body: unknown): Parsed<{ cols: number; rows: number }> {
  const record = closedRecord(body, ["cols", "rows"]);
  if (!record) return { ok: false, status: 400, error: "El cuerpo solo admite los campos cols y rows" };
  const cols = terminalSize(record["cols"], KEY_PTY_DEFAULT_COLS);
  const rows = terminalSize(record["rows"], KEY_PTY_DEFAULT_ROWS);
  if (cols === null || rows === null) return { ok: false, status: 400, error: "cols y rows deben ser enteros entre 1 y 500" };
  return { ok: true, value: { cols, rows } };
}

/** Cuerpo de escribir: `{input}` (texto no vacío) y nada más; como mucho 16 KB ya codificado en UTF-8. */
export function parseKeyPtyWriteBody(body: unknown): Parsed<{ b64: string; bytes: number }> {
  const record = closedRecord(body, ["input"]);
  const input = record?.["input"];
  if (!record || typeof input !== "string" || input.length === 0) return { ok: false, status: 400, error: "El cuerpo solo admite el campo input (texto no vacío)" };
  // Cada unidad UTF-16 ocupa al menos un byte: si ya excede, ni se codifica.
  if (input.length > KEY_PTY_MAX_INPUT_BYTES) return { ok: false, status: 413, error: "La entrada supera los 16 KB por mensaje" };
  const bytes = new TextEncoder().encode(input);
  if (bytes.length > KEY_PTY_MAX_INPUT_BYTES) return { ok: false, status: 413, error: "La entrada supera los 16 KB por mensaje" };
  return { ok: true, value: { b64: bytesToBase64(bytes), bytes: bytes.length } };
}

function queryInteger(raw: string | undefined, max: number): number | null {
  if (raw === undefined) return 0;
  if (!/^\d{1,15}$/.test(raw)) return null;
  const value = Number(raw);
  return value <= max ? value : null;
}

/** `?cursor=N&waitMs=M`: enteros no negativos; `waitMs` como mucho `KEY_PTY_READ_MAX_WAIT_MS`. Por omisión, 0. */
export function parseKeyPtyReadQuery(cursor: string | undefined, waitMs: string | undefined): Parsed<{ cursor: number; waitMs: number }> {
  const at = queryInteger(cursor, Number.MAX_SAFE_INTEGER);
  const wait = queryInteger(waitMs, KEY_PTY_READ_MAX_WAIT_MS);
  if (at === null || wait === null) return { ok: false, status: 400, error: `cursor y waitMs deben ser enteros no negativos (waitMs como mucho ${KEY_PTY_READ_MAX_WAIT_MS})` };
  return { ok: true, value: { cursor: at, waitMs: wait } };
}

/**
 * Salida de una sesión PTY con cursor ABSOLUTO (bytes desde que se abrió). Conserva como mucho
 * `limit` bytes: lo más antiguo se descarta y una lectura por detrás lo sabe (`dropped`).
 */
export class CursorBuffer {
  private chunks: Uint8Array[] = [];
  private size = 0;
  /** Posición absoluta del primer byte que aún se conserva. */
  private base = 0;

  constructor(private readonly limit: number = KEY_PTY_OUTPUT_BUFFER_BYTES) {}

  /** Posición absoluta siguiente al último byte recibido. */
  get end(): number {
    return this.base + this.size;
  }

  push(data: Uint8Array): void {
    if (data.length === 0) return;
    this.chunks.push(data);
    this.size += data.length;
    while (this.size > this.limit) {
      const head = this.chunks[0];
      if (!head) break;
      const excess = this.size - this.limit;
      if (head.length <= excess) {
        this.chunks.shift();
        this.size -= head.length;
        this.base += head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.size -= excess;
        this.base += excess;
      }
    }
  }

  /** Hasta `max` bytes desde `cursor`, sin partir un carácter UTF-8 al final. Nunca lanza. */
  read(cursor: number, max: number): { output: string; next: number; dropped: boolean } {
    const dropped = cursor < this.base || cursor > this.end;
    const start = Math.min(Math.max(cursor, this.base), this.end);
    const length = Math.min(max, this.end - start);
    const out = new Uint8Array(length);
    let skip = start - this.base;
    let filled = 0;
    for (const chunk of this.chunks) {
      if (filled >= length) break;
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      const part = chunk.subarray(skip, skip + (length - filled));
      out.set(part, filled);
      filled += part.length;
      skip = 0;
    }
    let cut = length;
    // Un carácter multibyte a medias al final se deja para la siguiente lectura.
    for (let back = 1; back <= 3 && back <= length; back++) {
      const byte = out[length - back] ?? 0;
      if ((byte & 0xc0) === 0x80) continue;
      const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      if (need > back && length - back > 0) cut = length - back;
      break;
    }
    return { output: new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(out.subarray(0, cut)), next: start + cut, dropped };
  }
}
