// Cliente de la terminal web (Fase 3): WebSocket /ws/terminal con el protocolo de src/lib/protocol.ts.
// Sin React ni xterm: la UI (src/components/Terminal.tsx) le pasa callbacks y pinta la salida.
// Importable en Node (pruebas): nada toca `window` al cargar el módulo.
import {
  READONLY_COMMANDS,
  TERMINAL_MODES,
  type ReadonlyCommand,
  type TerminalClientMessage,
  type TerminalMode,
  type TerminalServerMessage,
} from "./protocol";

/* ------------------------------------------------------------------ */
/* Validación mínima (unknown → tipos del contrato)                     */
/* ------------------------------------------------------------------ */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isTerminalMode(value: unknown): value is TerminalMode {
  return isString(value) && (TERMINAL_MODES as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ */
/* Base64 ⇄ bytes (UTF-8): el protocolo transporta la salida en base64   */
/* ------------------------------------------------------------------ */

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Bytes de un base64 estándar; null si no es base64 válido (no lanza). */
export function base64ToBytes(b64: string): Uint8Array | null {
  const clean = b64.replace(/\s+/g, "");
  if (clean.length % 4 === 1 || !BASE64_RE.test(clean)) return null;
  let binary: string;
  try {
    binary = atob(clean);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Texto → UTF-8 → base64 (lo que viaja en term.input). */
export function encodeUtf8Base64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

/** base64 → UTF-8 → texto; los bytes inválidos se sustituyen por U+FFFD. null si no es base64. */
export function decodeUtf8Base64(b64: string): string | null {
  const bytes = base64ToBytes(b64);
  return bytes ? new TextDecoder().decode(bytes) : null;
}

/* ------------------------------------------------------------------ */
/* Allowlist del modo solo lectura                                       */
/* ------------------------------------------------------------------ */

/** Quita espacios de los extremos y colapsa los repetidos: "  df   -h " → "df -h". */
export function normalizeCommand(input: string): string {
  return input.trim().replace(/\s+/g, " ");
}

export function isReadonlyCommand(value: string): value is ReadonlyCommand {
  return (READONLY_COMMANDS as readonly string[]).includes(value);
}

/**
 * Comando canónico si está permitido; null si no. Tiene que estar en READONLY_COMMANDS
 * y, cuando el servidor anunció su allowlist (term.ready), también en ella: defensa en
 * profundidad, el Worker y el connector vuelven a validarlo.
 */
export function matchReadonlyCommand(input: string, serverAllowlist?: readonly string[]): ReadonlyCommand | null {
  const normalized = normalizeCommand(input);
  if (!isReadonlyCommand(normalized)) return null;
  if (serverAllowlist && !serverAllowlist.includes(normalized)) return null;
  return normalized;
}

/* ------------------------------------------------------------------ */
/* Mensajes                                                              */
/* ------------------------------------------------------------------ */

/** Mensaje del servidor validado; formas desconocidas o mal formadas → null (se ignoran). */
export function parseTerminalServerMessage(value: unknown): TerminalServerMessage | null {
  if (!isRecord(value)) return null;
  switch (value["type"]) {
    case "term.ready": {
      const { sessionId, mode, allowlist, idleTimeoutSec } = value;
      if (
        !isString(sessionId) ||
        sessionId.length === 0 ||
        !isTerminalMode(mode) ||
        !Array.isArray(allowlist) ||
        !allowlist.every(isString) ||
        !isFiniteNumber(idleTimeoutSec) ||
        idleTimeoutSec < 0
      ) {
        return null;
      }
      return { type: "term.ready", sessionId, mode, allowlist: allowlist.slice(), idleTimeoutSec };
    }
    case "term.output": {
      const b64 = value["b64"];
      return isString(b64) && base64ToBytes(b64) !== null ? { type: "term.output", b64 } : null;
    }
    case "term.exit": {
      const { code, reason } = value;
      if (!(code === null || (isFiniteNumber(code) && Number.isInteger(code))) || !isString(reason)) return null;
      return { type: "term.exit", code, reason };
    }
    case "term.error": {
      const message = value["message"];
      return isString(message) ? { type: "term.error", message } : null;
    }
    default:
      return null;
  }
}

/** Trama de texto del WebSocket → mensaje validado (JSON roto o binario → null). */
export function parseTerminalFrame(data: unknown): TerminalServerMessage | null {
  if (!isString(data)) return null;
  try {
    return parseTerminalServerMessage(JSON.parse(data));
  } catch {
    return null;
  }
}

export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;
const MAX_COLS = 500;
const MAX_ROWS = 200;

/** Tamaño entero y acotado (FitAddon puede proponer 0 si el contenedor aún no tiene tamaño). */
export function clampTerminalSize(cols: number, rows: number): { cols: number; rows: number } {
  const c = Number.isFinite(cols) ? Math.round(cols) : DEFAULT_COLS;
  const r = Number.isFinite(rows) ? Math.round(rows) : DEFAULT_ROWS;
  return { cols: Math.min(MAX_COLS, Math.max(2, c)), rows: Math.min(MAX_ROWS, Math.max(1, r)) };
}

/** URL del WebSocket de la terminal: hereda ws/wss y host de la página (o de baseUrl si es absoluta). */
export function terminalSocketUrl(buildingId: string, page: { protocol: string; host: string }, baseUrl = ""): string {
  const query = `?buildingId=${encodeURIComponent(buildingId)}`;
  if (/^https?:\/\//i.test(baseUrl)) {
    return `${baseUrl.replace(/^http/i, "ws").replace(/\/$/, "")}/ws/terminal${query}`;
  }
  const scheme = page.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${page.host}${baseUrl.replace(/\/$/, "")}/ws/terminal${query}`;
}

/** "Se cierra tras 10 min sin actividad": segundos → texto corto en español. */
export function describeIdleTimeout(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "sin límite";
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/* ------------------------------------------------------------------ */
/* Desplazamiento del historial (reglas puras; la UI las aplica a xterm) */
/* ------------------------------------------------------------------ */

/**
 * ¿La vista sigue pegada al final? `viewportY` es la primera línea visible y `baseY` la primera
 * línea de la última pantalla. Si el usuario subió a leer, la salida nueva no debe arrastrarle.
 */
export function isAtBottom(viewportY: number, baseY: number): boolean {
  if (!Number.isFinite(viewportY) || !Number.isFinite(baseY)) return true;
  return viewportY >= baseY;
}

export interface TouchScrollStep {
  /** Líneas enteras que hay que desplazar ahora (negativo = hacia el historial). */
  lines: number;
  /** Píxeles que aún no completan una fila: se pasan al siguiente movimiento. */
  restPx: number;
}

/**
 * Convierte un arrastre táctil en líneas. xterm 6 no desplaza con el dedo, así que la UI acumula
 * los píxeles de cada touchmove y mueve el historial fila a fila.
 */
export function touchScrollStep(restPx: number, deltaPx: number, rowHeightPx: number): TouchScrollStep {
  if (!Number.isFinite(rowHeightPx) || rowHeightPx <= 0 || !Number.isFinite(deltaPx) || !Number.isFinite(restPx)) {
    return { lines: 0, restPx: 0 };
  }
  const total = restPx + deltaPx;
  const lines = Math.trunc(total / rowHeightPx);
  // `lines === 0` evita devolver -0, que no es igual a 0 para quien compare con Object.is.
  return lines === 0 ? { lines: 0, restPx: total } : { lines, restPx: total - lines * rowHeightPx };
}

export type ScrollKeyAction = { kind: "lines"; amount: number } | { kind: "top" } | { kind: "bottom" };

export interface ScrollKeyModifiers {
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

/**
 * Tecla → desplazamiento del historial (solo lectura; en el PTY las teclas son del shell).
 * La página deja una fila de contexto. Con Ctrl/Alt/Meta no se interviene.
 */
export function scrollKeyAction(key: string, rows: number, modifiers: ScrollKeyModifiers = {}): ScrollKeyAction | null {
  if (modifiers.ctrlKey || modifiers.altKey || modifiers.metaKey) return null;
  const page = Math.max(1, (Number.isFinite(rows) ? Math.round(rows) : 1) - 1);
  switch (key) {
    case "PageUp":
      return { kind: "lines", amount: -page };
    case "PageDown":
      return { kind: "lines", amount: page };
    case "ArrowUp":
      return { kind: "lines", amount: -1 };
    case "ArrowDown":
      return { kind: "lines", amount: 1 };
    case "Home":
      return { kind: "top" };
    case "End":
      return { kind: "bottom" };
    default:
      return null;
  }
}

/**
 * Zona realmente visible (visualViewport): con el teclado virtual abierto es más baja que la
 * ventana y `dvh` no lo refleja. null = no hay dato fiable y el CSS se queda con `dvh`; también
 * con zoom de pellizco, que encoge el viewport visual sin que haya teclado.
 */
export function terminalViewportBox(
  viewport: { height: number; offsetTop: number; scale?: number } | null | undefined,
): { height: number; top: number } | null {
  if (!viewport || !Number.isFinite(viewport.height) || viewport.height <= 0) return null;
  if (viewport.scale !== undefined && Math.abs(viewport.scale - 1) > 0.01) return null;
  const top = Number.isFinite(viewport.offsetTop) ? Math.max(0, Math.round(viewport.offsetTop)) : 0;
  return { height: Math.round(viewport.height), top };
}

/* ------------------------------------------------------------------ */
/* Cliente de sesión                                                     */
/* ------------------------------------------------------------------ */

/** Subconjunto de WebSocket que usa el cliente (las pruebas inyectan uno falso). */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
}

const SOCKET_OPEN = 1;

/** Adaptador del WebSocket del navegador a SocketLike. */
export function browserSocket(url: string): SocketLike {
  const ws = new WebSocket(url);
  const socket: SocketLike = {
    get readyState() {
      return ws.readyState;
    },
    send: (data) => ws.send(data),
    close: () => ws.close(),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.onopen = () => socket.onopen?.();
  ws.onmessage = (event: MessageEvent<unknown>) => socket.onmessage?.({ data: event.data });
  ws.onclose = (event) => socket.onclose?.({ code: event.code, reason: event.reason });
  ws.onerror = () => socket.onerror?.();
  return socket;
}

/**
 * connecting: abriendo el WebSocket · opening: term.open enviado, esperando term.ready ·
 * ready: sesión activa · closed: terminada (por exit, error de red o cierre del usuario).
 */
export type TerminalSessionStatus = "connecting" | "opening" | "ready" | "closed";

export interface TerminalSessionInfo {
  sessionId: string;
  mode: TerminalMode;
  allowlist: readonly string[];
  idleTimeoutSec: number;
}

export interface TerminalClientHandlers {
  onStatus?: (status: TerminalSessionStatus) => void;
  onReady?: (info: TerminalSessionInfo) => void;
  /** Bytes crudos (UTF-8): xterm los decodifica aunque un carácter llegue partido en dos tramas. */
  onOutput?: (bytes: Uint8Array) => void;
  onExit?: (code: number | null, reason: string) => void;
  onError?: (message: string) => void;
}

export interface TerminalClientOptions extends TerminalClientHandlers {
  url: string;
  mode: TerminalMode;
  cols: number;
  rows: number;
  /** Confirmación explícita del usuario; obligatoria para pty (si falta, no se abre nada). */
  confirm?: boolean;
  createSocket?: (url: string) => SocketLike;
}

export type ExecResult =
  | { ok: true; command: ReadonlyCommand }
  | { ok: false; reason: "not-allowed" | "not-ready" | "wrong-mode"; message: string };

export interface TerminalClient {
  readonly mode: TerminalMode;
  getStatus(): TerminalSessionStatus;
  getSession(): TerminalSessionInfo | null;
  /** Solo readonly: valida contra la allowlist ANTES de enviar; lo no permitido nunca sale. */
  exec(input: string): ExecResult;
  /** Solo pty: teclas/pegado del usuario, en UTF-8 → base64. */
  input(data: string): boolean;
  resize(cols: number, rows: number): void;
  /** Envía term.close (si la sesión sigue viva) y cierra el socket. Idempotente. */
  close(): void;
}

export function openTerminalSession(options: TerminalClientOptions): TerminalClient {
  const { mode } = options;
  let status: TerminalSessionStatus = "connecting";
  let session: TerminalSessionInfo | null = null;
  let size = clampTerminalSize(options.cols, options.rows);
  let sentSize = size;
  let finished = false;
  let socket: SocketLike | null = null;

  const setStatus = (next: TerminalSessionStatus): void => {
    if (next === status) return;
    status = next;
    options.onStatus?.(next);
  };

  const send = (msg: TerminalClientMessage): boolean => {
    if (!socket || socket.readyState !== SOCKET_OPEN) return false;
    socket.send(JSON.stringify(msg));
    return true;
  };

  /** Fin de la sesión: suelta el socket y deja de notificar. */
  const finish = (): void => {
    if (finished) return;
    finished = true;
    setStatus("closed");
    const current = socket;
    socket = null;
    if (current) {
      current.onopen = null;
      current.onmessage = null;
      current.onclose = null;
      current.onerror = null;
      current.close();
    }
  };

  const client: TerminalClient = {
    mode,
    getStatus: () => status,
    getSession: () => session,
    exec(input) {
      if (mode !== "readonly") {
        return { ok: false, reason: "wrong-mode", message: "En la terminal completa se escribe directamente." };
      }
      const command = matchReadonlyCommand(input, session?.allowlist);
      if (!command) {
        return {
          ok: false,
          reason: "not-allowed",
          message: "Comando no permitido en modo solo lectura: usa uno de la lista.",
        };
      }
      if (status !== "ready" || !send({ type: "term.exec", command })) {
        return { ok: false, reason: "not-ready", message: "La sesión todavía no está lista." };
      }
      return { ok: true, command };
    },
    input(data) {
      if (mode !== "pty" || status !== "ready" || data.length === 0) return false;
      return send({ type: "term.input", b64: encodeUtf8Base64(data) });
    },
    resize(cols, rows) {
      size = clampTerminalSize(cols, rows);
      if (status !== "ready") return; // se aplica al llegar term.ready
      if (size.cols === sentSize.cols && size.rows === sentSize.rows) return;
      if (send({ type: "term.resize", ...size })) sentSize = size;
    },
    close() {
      if (finished) return;
      // term.close primero: el servidor audita el cierre y mata el proceso del PTY.
      if (status === "opening" || status === "ready") send({ type: "term.close" });
      finish();
    },
  };

  // La terminal completa exige confirmación explícita por sesión: sin ella no se abre nada.
  if (mode === "pty" && options.confirm !== true) {
    queueMicrotask(() => {
      options.onError?.("La terminal completa exige confirmación explícita antes de abrirse.");
      finish();
    });
    return client;
  }

  const ws = (options.createSocket ?? browserSocket)(options.url);
  socket = ws;

  ws.onopen = () => {
    const open: TerminalClientMessage =
      mode === "pty" ? { type: "term.open", mode, ...size, confirm: true } : { type: "term.open", mode, ...size };
    if (send(open)) {
      sentSize = size;
      setStatus("opening");
    }
  };

  ws.onmessage = (event) => {
    const msg = parseTerminalFrame(event.data);
    if (!msg) return;
    switch (msg.type) {
      case "term.ready":
        // Defensa: si el servidor abre un modo distinto del pedido, no se usa la sesión.
        if (msg.mode !== mode) {
          options.onError?.("El servidor abrió un modo de terminal distinto del solicitado; sesión cerrada.");
          client.close();
          return;
        }
        session = { sessionId: msg.sessionId, mode: msg.mode, allowlist: msg.allowlist, idleTimeoutSec: msg.idleTimeoutSec };
        setStatus("ready");
        options.onReady?.(session);
        // Un cambio de tamaño ocurrido mientras se abría la sesión se envía ahora.
        client.resize(size.cols, size.rows);
        return;
      case "term.output": {
        const bytes = base64ToBytes(msg.b64);
        if (bytes && bytes.length > 0) options.onOutput?.(bytes);
        return;
      }
      case "term.exit":
        options.onExit?.(msg.code, msg.reason);
        finish();
        return;
      case "term.error":
        options.onError?.(msg.message);
        return;
    }
  };

  ws.onclose = (event) => {
    if (finished) return;
    if (status === "ready") {
      options.onExit?.(null, event.reason || "Conexión con la terminal cerrada");
    } else {
      // El upgrade rechazado (401, 403, 503…) llega al navegador como un cierre 1006 sin detalle.
      const detail = event.reason ? `: ${event.reason}` : ` (código ${event.code})`;
      options.onError?.(`No se pudo abrir la terminal${detail}. Revisa la sesión y que el connector esté en línea.`);
    }
    finish();
  };

  // onerror siempre va seguido de onclose: el mensaje se da allí, con el código.
  ws.onerror = () => undefined;

  return client;
}
