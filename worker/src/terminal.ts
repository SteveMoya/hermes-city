// Terminal web (IMPLEMENTATION §3 Fase 3 y §7): reglas PURAS que el WorldRoom aplica al relé
// navegador ⇄ connector. Se prueban en Node (tests/unit/terminal-*.test.ts).
//   - readonly (por defecto): solo term.exec con un comando EXACTO de READONLY_COMMANDS.
//   - pty: exige terminalEnabled en el servidor Y term.open.confirm === true en la sesión.
//   - Auditoría por LÍNEA en la PTY: se reconstruye lo tecleado hasta cada Enter (\r).
import {
  READONLY_COMMANDS,
  TERMINAL_MODES,
  type ReadonlyCommand,
  type TerminalClientMessage,
} from "../../src/lib/protocol";
import { base64ToBytes } from "./crypto";

/** Inactividad máxima de una sesión (s): sin entrada del usuario se cierra. */
export const TERMINAL_IDLE_TIMEOUT_SEC = 600;
/** Duración máxima de una sesión, haya o no actividad. */
export const TERMINAL_MAX_SESSION_MS = 60 * 60_000;
/** Entrada máxima por mensaje term.input (bytes ya decodificados). */
export const MAX_INPUT_BYTES = 16 * 1024;
/** Mensaje de cliente más largo que se acepta (JSON). */
export const MAX_TERMINAL_MESSAGE = 32 * 1024;
/** Longitud máxima de una línea auditada (el adjunto del socket no admite más de 2 KB). */
export const MAX_AUDIT_LINE = 300;
const MAX_COMMAND_LENGTH = 200;

/** Comparación EXACTA con la allowlist compartida (sin recortar ni normalizar). */
export function isReadonlyCommand(command: unknown): command is ReadonlyCommand {
  return typeof command === "string" && (READONLY_COMMANDS as readonly string[]).includes(command);
}

/** null si la PTY se puede abrir; si no, el motivo (en español) para term.error. */
export function ptyOpenError(terminalEnabled: boolean, confirm: boolean | undefined): string | null {
  if (!terminalEnabled) return "La terminal completa está deshabilitada para este servidor (solo lectura).";
  if (confirm !== true) return "La terminal completa exige confirmación explícita en esta sesión.";
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function size(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 500 ? value : null;
}

/** Valida un mensaje del navegador; null si no es un TerminalClientMessage bien formado. */
export function parseTerminalClientMessage(raw: string): TerminalClientMessage | null {
  if (raw.length > MAX_TERMINAL_MESSAGE) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;
  switch (data["type"]) {
    case "term.open": {
      const mode = data["mode"];
      const cols = size(data["cols"]);
      const rows = size(data["rows"]);
      if (typeof mode !== "string" || !(TERMINAL_MODES as readonly string[]).includes(mode) || cols === null || rows === null) return null;
      const confirm = data["confirm"];
      if (confirm !== undefined && typeof confirm !== "boolean") return null;
      const message: TerminalClientMessage = { type: "term.open", mode: mode === "pty" ? "pty" : "readonly", cols, rows };
      if (confirm !== undefined) message.confirm = confirm;
      return message;
    }
    case "term.exec": {
      const command = data["command"];
      if (typeof command !== "string" || command.length > MAX_COMMAND_LENGTH) return null;
      return { type: "term.exec", command };
    }
    case "term.input": {
      const b64 = data["b64"];
      if (typeof b64 !== "string") return null;
      const bytes = base64ToBytes(b64);
      if (!bytes || bytes.length === 0 || bytes.length > MAX_INPUT_BYTES) return null;
      return { type: "term.input", b64 };
    }
    case "term.resize": {
      const cols = size(data["cols"]);
      const rows = size(data["rows"]);
      return cols === null || rows === null ? null : { type: "term.resize", cols, rows };
    }
    case "term.close":
      return { type: "term.close" };
    default:
      return null;
  }
}

// --- Reconstrucción de líneas para la auditoría de la PTY ---

/**
 * Estado serializable (cabe en el adjunto del WebSocket, máx. 2 KB): texto de la línea en
 * curso, bytes UTF-8 incompletos, estado del parser de secuencias de escape y si el último
 * byte fue \r (para no contar \r\n dos veces).
 */
export interface LineState {
  text: string;
  utf8: number[];
  esc: 0 | 1 | 2 | 3 | 4; // 0 normal · 1 tras ESC · 2 CSI · 3 SS3 · 4 OSC
  cr: boolean;
  truncated: boolean;
}

export function newLineState(): LineState {
  return { text: "", utf8: [], esc: 0, cr: false, truncated: false };
}

function utf8Length(lead: number): number {
  if (lead >= 0xf0) return 4;
  if (lead >= 0xe0) return 3;
  if (lead >= 0xc0) return 2;
  return 1;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });

function appendText(state: LineState, chunk: string): void {
  if (state.truncated) return;
  const room = MAX_AUDIT_LINE - state.text.length;
  if (chunk.length > room) {
    state.text += chunk.slice(0, Math.max(0, room));
    state.truncated = true;
  } else {
    state.text += chunk;
  }
}

function takeLine(state: LineState): string | null {
  const line = state.truncated ? `${state.text}…` : state.text;
  state.text = "";
  state.utf8 = [];
  state.truncated = false;
  return line.trim() === "" ? null : line;
}

/** Borra el último carácter (code point) de la línea. */
function backspace(state: LineState): void {
  state.utf8 = [];
  const chars = Array.from(state.text);
  chars.pop();
  state.text = chars.join("");
  state.truncated = false;
}

/** Borra la última palabra (Ctrl-W, como unix-word-rubout: conserva el espacio anterior). */
function deleteWord(state: LineState): void {
  state.utf8 = [];
  state.text = state.text.replace(/\S+\s*$/, "");
  state.truncated = false;
}

/**
 * Procesa bytes tecleados y devuelve las líneas completadas (Enter = \r o \n).
 * Aplica retroceso (DEL/BS), Ctrl-U, Ctrl-W; Ctrl-C y Ctrl-D se registran como "^C"/"^D";
 * las secuencias de escape (flechas, pegado entre corchetes…) se descartan.
 * Limitación conocida: no ve el historial del shell (flecha arriba) ni el autocompletado.
 */
export function feedLine(state: LineState, bytes: Uint8Array): string[] {
  const lines: string[] = [];
  const emit = (line: string | null): void => {
    if (line !== null) lines.push(line);
  };
  for (const b of bytes) {
    // Secuencias de escape.
    if (state.esc === 1) {
      state.esc = b === 0x5b ? 2 : b === 0x4f ? 3 : b === 0x5d ? 4 : 0;
      continue;
    }
    if (state.esc === 2) {
      if (b >= 0x40 && b <= 0x7e) state.esc = 0;
      continue;
    }
    if (state.esc === 3) {
      state.esc = 0;
      continue;
    }
    if (state.esc === 4) {
      if (b === 0x07) state.esc = 0;
      else if (b === 0x1b) state.esc = 1; // ST = ESC \
      continue;
    }
    const wasCr = state.cr;
    state.cr = b === 0x0d;
    if (b === 0x1b) {
      state.esc = 1;
      continue;
    }
    if (b === 0x0d || b === 0x0a) {
      if (b === 0x0a && wasCr) continue; // \r\n = un solo Enter
      emit(takeLine(state));
      continue;
    }
    if (b === 0x7f || b === 0x08) {
      backspace(state);
      continue;
    }
    if (b === 0x15) {
      state.text = "";
      state.utf8 = [];
      state.truncated = false;
      continue;
    }
    if (b === 0x17) {
      deleteWord(state);
      continue;
    }
    if (b === 0x03) {
      appendText(state, "^C");
      emit(takeLine(state));
      continue;
    }
    if (b === 0x04) {
      if (state.text === "") emit("^D");
      continue;
    }
    if (b === 0x09) {
      appendText(state, "\t");
      continue;
    }
    if (b < 0x20) continue; // resto de controles: sin efecto visible en la línea
    if (b < 0x80) {
      state.utf8 = [];
      appendText(state, String.fromCharCode(b));
      continue;
    }
    // UTF-8 multibyte: se acumula hasta completar el carácter (puede venir partido).
    if (b >= 0xc0) state.utf8 = [b];
    else if (state.utf8.length > 0) state.utf8.push(b);
    else continue; // byte de continuación huérfano
    const first = state.utf8[0];
    if (first !== undefined && state.utf8.length === utf8Length(first)) {
      appendText(state, utf8Decoder.decode(new Uint8Array(state.utf8)));
      state.utf8 = [];
    }
  }
  return lines;
}

/** Al cerrar la sesión: lo tecleado sin Enter (o null si no hay nada). */
export function flushLine(state: LineState): string | null {
  return takeLine(state);
}

/** Valida el estado leído del adjunto del socket (viene de nuestro propio serializeAttachment). */
export function isLineState(value: unknown): value is LineState {
  if (!isRecord(value)) return false;
  return (
    typeof value["text"] === "string" &&
    Array.isArray(value["utf8"]) &&
    typeof value["esc"] === "number" &&
    typeof value["cr"] === "boolean" &&
    typeof value["truncated"] === "boolean"
  );
}
