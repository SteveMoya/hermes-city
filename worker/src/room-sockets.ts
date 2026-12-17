// Sockets del WorldRoom (API de hibernación): etiquetas y adjuntos serializados.
// Tres tipos de socket conviven en el mismo Durable Object:
//   - world:     navegadores en /ws/world (snapshot + difusión).
//   - connector: el connector de un servidor (/ws/connector); uno por connector.
//   - terminal:  una sesión de terminal del navegador (/ws/terminal); su sessionId nace al aceptar.
// El adjunto (máx. 2 KB) sobrevive a la hibernación del objeto: ahí vive el estado de la sesión.
// El TIPO lo decide el Worker (cabecera interna X-AC-Route, ver ws-route.ts), nunca la URL.
import type { TerminalMode } from "../../src/lib/protocol";
import { isLineState, type LineState } from "./terminal";

export const TAG_WORLD = "world";
export const TAG_CONNECTOR = "connector";
export const TAG_TERMINAL = "terminal";
/** Navegadores anónimos de /ws/public: solo reciben public.snapshot y pong. NUNCA llevan TAG_WORLD. */
export const TAG_PUBLIC = "public";
export const publicIpTag = (ipHash: string): string => `public-ip:${ipHash}`;
/** Sockets de administrador (mundo y terminal) ligados a una sesión de login. */
export const sessionTag = (sid: string): string => `sess:${sid}`;
export const connectorTag = (connectorId: string): string => `connector:${connectorId}`;
export const connectorBuildingTag = (buildingId: string): string => `connector-b:${buildingId}`;
export const terminalBuildingTag = (buildingId: string): string => `terminal-b:${buildingId}`;
export const terminalSessionTag = (sessionId: string): string => `terminal-s:${sessionId}`;

/** WebSocket.readyState abierto (OPEN). */
export const WS_OPEN = 1;

export interface ConnectorAttachment {
  kind: "connector";
  connectorId: string;
  buildingId: string;
  /** Esta conexión ya declaró sus permisos (hello guardado). Hasta entonces los que constan son de la anterior. */
  announced?: true;
}

export interface TerminalAttachment {
  kind: "terminal";
  buildingId: string;
  sessionId: string;
  /** Email de Access (o "dev" con el bypass local): actor de la auditoría. */
  actor: string;
  /** Sesión de login que abrió el socket y su caducidad (segundos Unix); ausentes con Access o el bypass local. */
  sid?: string;
  exp?: number;
  /** null = aún sin term.open (o ya cerrada). */
  mode: TerminalMode | null;
  /** readonly: lista para term.exec · pty: el connector confirmó pty.opened. */
  ready: boolean;
  openedAt: number;
  lastActivityAt: number;
  /** Línea en curso para auditar la PTY por líneas. */
  line: LineState;
}

export interface WorldAttachment {
  kind: "world";
  sid?: string;
  exp?: number;
}

/** Socket anónimo de la vista pública: solo el hash de la IP y su última actividad (ms). */
export interface PublicAttachment {
  kind: "public";
  ipHash: string;
  lastActivityAt: number;
}

/** Adjunto ilegible o de forma desconocida: el socket se cierra (nunca se trata como otro tipo). */
export interface InvalidAttachment {
  kind: "invalid";
}

export type SocketAttachment = ConnectorAttachment | TerminalAttachment | WorldAttachment | PublicAttachment | InvalidAttachment;

/** Lo mínimo del DurableObjectState que usa la selección de sockets (se prueba con un doble). */
export interface SocketHub {
  getWebSockets(tag?: string): WebSocket[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** sid y exp van juntos o ausentes; cualquier otra forma invalida el adjunto. */
function readSession(raw: Record<string, unknown>): { sid: string; exp: number } | Record<string, never> | "invalid" {
  const sid = raw["sid"];
  const exp = raw["exp"];
  if (sid === undefined && exp === undefined) return {};
  if (typeof sid === "string" && typeof exp === "number") return { sid, exp };
  return "invalid";
}

/**
 * Lee el adjunto (lo escribe solo este objeto, pero se valida igual). Sin adjunto = world (los
 * sockets de mundo aceptados antes de T10 no tenían); cualquier forma desconocida = invalid.
 */
export function attachmentOf(ws: WebSocket): SocketAttachment {
  const raw: unknown = ws.deserializeAttachment();
  if (raw === null || raw === undefined) return { kind: "world" };
  if (!isRecord(raw)) return { kind: "invalid" };
  if (raw["kind"] === "world") {
    const session = readSession(raw);
    return session === "invalid" ? { kind: "invalid" } : { kind: "world", ...session };
  }
  if (raw["kind"] === "public") {
    const ipHash = raw["ipHash"];
    const lastActivityAt = raw["lastActivityAt"];
    if (typeof ipHash === "string" && typeof lastActivityAt === "number") return { kind: "public", ipHash, lastActivityAt };
    return { kind: "invalid" };
  }
  if (raw["kind"] === "connector") {
    const connectorId = raw["connectorId"];
    const buildingId = raw["buildingId"];
    if (typeof connectorId === "string" && typeof buildingId === "string") return { kind: "connector", connectorId, buildingId, ...(raw["announced"] === true ? { announced: true } : {}) };
  }
  if (raw["kind"] === "terminal") {
    const buildingId = raw["buildingId"];
    const sessionId = raw["sessionId"];
    const actor = raw["actor"];
    const mode = raw["mode"];
    const ready = raw["ready"];
    const openedAt = raw["openedAt"];
    const lastActivityAt = raw["lastActivityAt"];
    const line = raw["line"];
    if (
      typeof buildingId === "string" &&
      typeof sessionId === "string" &&
      typeof actor === "string" &&
      (mode === null || mode === "readonly" || mode === "pty") &&
      typeof ready === "boolean" &&
      typeof openedAt === "number" &&
      typeof lastActivityAt === "number" &&
      isLineState(line)
    ) {
      const session = readSession(raw);
      if (session === "invalid") return { kind: "invalid" };
      return { kind: "terminal", buildingId, sessionId, actor, ...session, mode, ready, openedAt, lastActivityAt, line };
    }
  }
  return { kind: "invalid" };
}

export function terminalAttachment(ws: WebSocket): TerminalAttachment | null {
  const att = attachmentOf(ws);
  return att.kind === "terminal" ? att : null;
}

/** Envía JSON sin lanzar (un socket cerrándose no es un error de la sala). */
export function sendJson(ws: WebSocket, message: unknown): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // Socket cerrándose: el runtime lo retirará.
  }
}

export function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Ya cerrado.
  }
}

export function jsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders } });
}
