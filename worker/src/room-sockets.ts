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
}

export interface TerminalAttachment {
  kind: "terminal";
  buildingId: string;
  sessionId: string;
  /** Email de Access (o "dev" con el bypass local): actor de la auditoría. */
  actor: string;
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
}

/** Adjunto ilegible o de forma desconocida: el socket se cierra (nunca se trata como otro tipo). */
export interface InvalidAttachment {
  kind: "invalid";
}

export type SocketAttachment = ConnectorAttachment | TerminalAttachment | WorldAttachment | InvalidAttachment;

/** Lo mínimo del DurableObjectState que usa la selección de sockets (se prueba con un doble). */
export interface SocketHub {
  getWebSockets(tag?: string): WebSocket[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Lee el adjunto (lo escribe solo este objeto, pero se valida igual). Sin adjunto = world (los
 * sockets de mundo aceptados antes de T10 no tenían); cualquier forma desconocida = invalid.
 */
export function attachmentOf(ws: WebSocket): SocketAttachment {
  const raw: unknown = ws.deserializeAttachment();
  if (raw === null || raw === undefined) return { kind: "world" };
  if (!isRecord(raw)) return { kind: "invalid" };
  if (raw["kind"] === "world") return { kind: "world" };
  if (raw["kind"] === "connector") {
    const connectorId = raw["connectorId"];
    const buildingId = raw["buildingId"];
    if (typeof connectorId === "string" && typeof buildingId === "string") return { kind: "connector", connectorId, buildingId };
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
      return { kind: "terminal", buildingId, sessionId, actor, mode, ready, openedAt, lastActivityAt, line };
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

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
