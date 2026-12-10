// Terminal para claves de agente (fase 10, entrega 3): reglas PURAS. El relé con el connector vive en
// el WorldRoom (world-do.ts) y la ruta en key-terminal-route.ts.
import { KEY_EXEC_MAX_OUTPUT_BYTES } from "../../src/lib/key-terminal-protocol";
import { base64ToBytes } from "./crypto";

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
