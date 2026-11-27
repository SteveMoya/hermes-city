// Terminal web (IMPLEMENTATION §3 Fase 3 y §7): reglas PURAS que el WorldRoom aplica al relé
// navegador ⇄ connector. Se prueban en Node (tests/unit/terminal-*.test.ts).
//   - readonly (por defecto): solo term.exec con un comando EXACTO de READONLY_COMMANDS.
//   - pty: exige terminalEnabled en el servidor Y term.open.confirm === true en la sesión.
//   - Auditoría de la PTY: CADA Enter produce una entrada ANTES de reenviar la entrada; si la
//     línea no se puede reconstruir con fiabilidad, la entrada lleva las teclas crudas (T10, B2).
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

// --- Reconstrucción de líneas para la auditoría de la PTY (T10: B2 y A5) ---
//
// Garantía: CADA Enter (CR, LF o Ctrl-O) produce una entrada de auditoría, y se escribe ANTES
// de reenviar la entrada al connector (auditThenForward). Si la línea es "limpia" (solo texto
// imprimible y retroceso) la entrada es la línea reconstruida. Si no se puede reconstruir con
// fiabilidad (historial ↑/↓, Ctrl-U/Y/W/R, Tab, movimientos del cursor, cualquier secuencia de
// escape, pegado entre corchetes) o está vacía, la entrada lleva una MARCA y las TECLAS CRUDAS
// desde el Enter anterior. Las teclas crudas se guardan en el adjunto en trozos de
// RAW_CHUNK_BYTES: al llenarse uno se audita en el acto, así nada se pierde ni se esconde en
// medio de una línea larga. La reconstrucción es solo una ayuda de lectura: la completitud la
// dan las teclas crudas, que no dependen del parser de escapes. El parser termina en CR/LF/
// Ctrl-O y tras MAX_ESCAPE_BYTES bytes, así que nunca se arrastra entre mensajes sin límite.
//
// Limitación conocida (decisión T10): una tecla re-asignada con `bind` a accept-line, o un
// .inputrc con macros, ejecuta sin CR/LF; esas teclas aparecen en la siguiente entrada.

/** Marca de una línea que no se puede reconstruir con fiabilidad (va con las teclas crudas). */
export const UNRELIABLE_LINE_MARKER = "[línea no reconstruible]";
/** Marca de un Enter sobre una línea vacía (también se audita, con sus teclas). */
export const EMPTY_LINE_MARKER = "[línea vacía]";
/** Marca de un trozo de teclas auditado antes del Enter (línea larga). */
export const RAW_CHUNK_MARKER = "[teclas sin Enter]";
/** A5: de una línea larga se conservan la cabeza y la cola: el comando siempre se ve. */
export const AUDIT_LINE_HEAD = 200;
export const AUDIT_LINE_TAIL = 100;
export const MAX_AUDIT_LINE = AUDIT_LINE_HEAD + AUDIT_LINE_TAIL;
/** Teclas crudas por entrada (en el adjunto van en hex: 2 caracteres por byte; máx. 2 KB en total). */
export const RAW_CHUNK_BYTES = 192;
/** Una secuencia de escape no puede durar más que esto: después se da por terminada. */
export const MAX_ESCAPE_BYTES = 64;

/**
 * Estado serializable (cabe en el adjunto del WebSocket, máx. 2 KB).
 * text: cabeza de la línea reconstruida · tail/omitted: cola y caracteres perdidos entre ambas ·
 * utf8: bytes de un carácter incompleto · esc/escLen: parser de escapes (0 normal, 1 tras ESC,
 * 2 CSI, 3 SS3, 4 cadena OSC/DCS) y bytes consumidos · cr: el último byte fue \r ·
 * unreliable: hubo teclas que impiden reconstruir la línea · raw: teclas crudas (hex) desde el
 * último Enter o el último trozo · chunks: trozos ya auditados de esta línea.
 */
export interface LineState {
  text: string;
  tail: string;
  omitted: number;
  utf8: number[];
  esc: 0 | 1 | 2 | 3 | 4;
  escLen: number;
  cr: boolean;
  unreliable: boolean;
  raw: string;
  chunks: number;
}

export function newLineState(): LineState {
  return { text: "", tail: "", omitted: 0, utf8: [], esc: 0, escLen: 0, cr: false, unreliable: false, raw: "", chunks: 0 };
}

function utf8Length(lead: number): number {
  if (lead >= 0xf0) return 4;
  if (lead >= 0xe0) return 3;
  if (lead >= 0xc0) return 2;
  return 1;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });

/** Teclas crudas (hex) → texto legible y sin ambigüedad: \r \n \t \e \\ \" y \xNN. */
export function escapeKeys(hex: string): string {
  let out = "";
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const b = Number.parseInt(hex.slice(i, i + 2), 16);
    if (b === 0x0d) out += "\\r";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x09) out += "\\t";
    else if (b === 0x1b) out += "\\e";
    else if (b === 0x5c) out += "\\\\";
    else if (b === 0x22) out += '\\"';
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b);
    else out += `\\x${b.toString(16).padStart(2, "0")}`;
  }
  return out;
}

function renderLine(state: LineState): string {
  return state.omitted > 0 ? `${state.text}…${state.tail}` : state.text + state.tail;
}

function lineIsEmpty(state: LineState): boolean {
  return state.text === "" && state.tail === "" && state.omitted === 0;
}

/** Reparte una línea completa (sin omitidos) entre cabeza y cola. */
function setLine(state: LineState, full: string): void {
  const chars = Array.from(full);
  state.text = chars.slice(0, AUDIT_LINE_HEAD).join("");
  state.tail = chars.slice(AUDIT_LINE_HEAD).join("");
  if (Array.from(state.tail).length > AUDIT_LINE_TAIL) {
    const tail = Array.from(state.tail);
    state.omitted += tail.length - AUDIT_LINE_TAIL;
    state.tail = tail.slice(-AUDIT_LINE_TAIL).join("");
  }
}

function appendChar(state: LineState, ch: string): void {
  // A5: los blancos iniciales no se guardan (no cambian el comando y podían esconderlo).
  if (ch === " " && lineIsEmpty(state)) return;
  if (state.tail === "" && state.omitted === 0 && state.text.length < AUDIT_LINE_HEAD) {
    state.text += ch;
    return;
  }
  const tail = Array.from(state.tail + ch);
  if (tail.length > AUDIT_LINE_TAIL) {
    state.omitted += tail.length - AUDIT_LINE_TAIL;
    state.tail = tail.slice(-AUDIT_LINE_TAIL).join("");
  } else {
    state.tail = tail.join("");
  }
}

/** Borra el último carácter (code point) de la línea. */
function backspace(state: LineState): void {
  state.utf8 = [];
  if (state.tail !== "") {
    const chars = Array.from(state.tail);
    chars.pop();
    state.tail = chars.join("");
    return;
  }
  if (state.omitted > 0) {
    // El carácter borrado no se conserva: la reconstrucción deja de ser exacta.
    state.omitted -= 1;
    state.unreliable = true;
    return;
  }
  const chars = Array.from(state.text);
  chars.pop();
  state.text = chars.join("");
}

/** Ctrl-W (como unix-word-rubout: conserva el espacio anterior). Aproximado: marca la línea. */
function deleteWord(state: LineState): void {
  state.utf8 = [];
  state.unreliable = true;
  if (state.omitted > 0) {
    state.tail = state.tail.replace(/\S+\s*$/, "");
    return;
  }
  setLine(state, (state.text + state.tail).replace(/\S+\s*$/, ""));
}

function clearLine(state: LineState): void {
  state.text = "";
  state.tail = "";
  state.omitted = 0;
  state.utf8 = [];
}

/** Guarda el byte en las teclas crudas; si el trozo está lleno, lo audita antes. */
function recordRaw(state: LineState, b: number, out: string[]): void {
  if (state.raw.length >= RAW_CHUNK_BYTES * 2) {
    state.chunks += 1;
    out.push(`${RAW_CHUNK_MARKER} ${state.chunks}: "${escapeKeys(state.raw)}"`);
    state.raw = "";
  }
  state.raw += b.toString(16).padStart(2, "0");
}

/** Avanza el parser de escapes con un byte que pertenece a la secuencia. */
function stepEscape(state: LineState, b: number): void {
  switch (state.esc) {
    case 1:
      // ESC [ → CSI · ESC O → SS3 · ESC ] P X ^ _ → cadena (OSC/DCS/SOS/PM/APC) · ESC ESC → sigue.
      if (b === 0x5b) state.esc = 2;
      else if (b === 0x4f) state.esc = 3;
      else if (b === 0x5d || b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) state.esc = 4;
      else if (b !== 0x1b) state.esc = 0; // Alt+tecla: dos bytes
      break;
    case 2:
      if (b >= 0x40 && b <= 0x7e) state.esc = 0;
      break;
    case 3:
      state.esc = 0;
      break;
    case 4:
      if (b === 0x07) state.esc = 0;
      else if (b === 0x1b) state.esc = 1; // ST = ESC \\
      break;
    default:
      state.esc = 0;
  }
  if (state.esc === 0) state.escLen = 0;
}

/** Cierra la línea en curso y devuelve SU entrada de auditoría (siempre hay una). */
function takeLine(state: LineState, suffix: string): string {
  const text = renderLine(state) + suffix;
  const keys = escapeKeys(state.raw);
  const blank = text.trim() === "";
  const reliable = !state.unreliable && state.chunks === 0 && state.omitted === 0;
  let detail: string;
  if (reliable && !blank) detail = text;
  else if (reliable) detail = `${EMPTY_LINE_MARKER} teclas: "${keys}"`;
  else if (blank) detail = `${UNRELIABLE_LINE_MARKER} teclas: "${keys}"`;
  else detail = `${UNRELIABLE_LINE_MARKER} texto≈${JSON.stringify(text)} teclas: "${keys}"`;
  clearLine(state);
  state.unreliable = false;
  state.raw = "";
  state.chunks = 0;
  return detail;
}

/**
 * Procesa bytes tecleados y devuelve las entradas de auditoría que producen: una por cada
 * Enter (CR, LF o Ctrl-O; \r\n cuenta una vez), una por Ctrl-C ("…^C") o Ctrl-D en línea
 * vacía ("^D"), y un "[teclas sin Enter]" por cada trozo de teclas crudas lleno.
 */
export function feedLine(state: LineState, bytes: Uint8Array): string[] {
  const out: string[] = [];
  // \r\n solo se funde dentro del mismo mensaje: un \n que llega en otro mensaje es otro Enter
  // (el \r anterior pudo no aceptar la línea y ser el \n el que la ejecuta).
  state.cr = false;
  let prev = -1;
  for (const b of bytes) {
    // Un \r citado (Ctrl-V) o precedido de ESC no acepta la línea: el \n siguiente sí cuenta.
    const quoted = prev === 0x16 || prev === 0x1b;
    prev = b;
    // \r\n = un solo Enter: el \n ni cuenta ni se guarda.
    if (b === 0x0a && state.cr) {
      state.cr = false;
      continue;
    }
    state.cr = b === 0x0d && !quoted;
    recordRaw(state, b, out);
    const enter = b === 0x0d || b === 0x0a || b === 0x0f;
    if (state.esc !== 0) {
      if (enter) {
        // CR/LF terminan cualquier secuencia: el Enter cuenta (y se audita) igual.
        state.esc = 0;
        state.escLen = 0;
      } else {
        state.escLen += 1;
        if (state.escLen <= MAX_ESCAPE_BYTES) {
          stepEscape(state, b);
          continue;
        }
        // Demasiado larga: se da por terminada y este byte se procesa como uno normal.
        state.esc = 0;
        state.escLen = 0;
      }
    }
    if (enter) {
      out.push(takeLine(state, ""));
      continue;
    }
    if (b === 0x1b) {
      state.esc = 1;
      state.escLen = 0;
      state.unreliable = true;
      continue;
    }
    if (b === 0x7f || b === 0x08) {
      backspace(state);
      continue;
    }
    if (b === 0x03) {
      out.push(takeLine(state, "^C"));
      continue;
    }
    if (b === 0x04) {
      // En línea vacía es EOF (sale del shell); con texto, borra un carácter (no reconstruible).
      if (lineIsEmpty(state) && !state.unreliable) out.push(takeLine(state, "^D"));
      else state.unreliable = true;
      continue;
    }
    if (b === 0x15) {
      clearLine(state);
      state.unreliable = true; // Ctrl-U guarda lo borrado: Ctrl-Y lo puede volver a pegar
      continue;
    }
    if (b === 0x17) {
      deleteWord(state);
      continue;
    }
    if (b < 0x20) {
      // Tab, Ctrl-R/Y/A/E/K/P/N/T/V…: edición que no se puede seguir desde fuera del shell.
      state.unreliable = true;
      continue;
    }
    if (b < 0x80) {
      state.utf8 = [];
      appendChar(state, String.fromCharCode(b));
      continue;
    }
    // UTF-8 multibyte: se acumula hasta completar el carácter (puede venir partido).
    if (b >= 0xc0) state.utf8 = [b];
    else if (state.utf8.length > 0) state.utf8.push(b);
    else continue; // byte de continuación huérfano
    const first = state.utf8[0];
    if (first !== undefined && state.utf8.length === utf8Length(first)) {
      appendChar(state, utf8Decoder.decode(new Uint8Array(state.utf8)));
      state.utf8 = [];
    }
  }
  return out;
}

/** Al cerrar la sesión: lo tecleado sin Enter (o null si no hay nada). */
export function flushLine(state: LineState): string | null {
  if (state.raw === "" && state.chunks === 0 && lineIsEmpty(state)) return null;
  return takeLine(state, "");
}

/**
 * Audita CADA entrada que produce la entrada tecleada y, SOLO si todas se escribieron, la
 * reenvía. Si una escritura falla, la promesa se rechaza y nada llega al shell.
 */
export async function auditThenForward(state: LineState, bytes: Uint8Array, audit: (detail: string) => Promise<void>, forward: () => void): Promise<void> {
  for (const detail of feedLine(state, bytes)) await audit(detail);
  forward();
}

/** Valida el estado leído del adjunto del socket (viene de nuestro propio serializeAttachment). */
export function isLineState(value: unknown): value is LineState {
  if (!isRecord(value)) return false;
  return (
    typeof value["text"] === "string" &&
    typeof value["tail"] === "string" &&
    typeof value["omitted"] === "number" &&
    Array.isArray(value["utf8"]) &&
    typeof value["esc"] === "number" &&
    typeof value["escLen"] === "number" &&
    typeof value["cr"] === "boolean" &&
    typeof value["unreliable"] === "boolean" &&
    typeof value["raw"] === "string" &&
    typeof value["chunks"] === "number"
  );
}
