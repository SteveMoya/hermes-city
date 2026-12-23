// WebSocket /ws/terminal simulado para las pruebas E2E de la terminal: no hace falta Worker
// ni connector. Se instala DESPUÉS de installMockApi (la ruta registrada más tarde gana).
import type { Page, WebSocketRoute } from "@playwright/test";
import { READONLY_COMMANDS, type TerminalMode } from "../../../src/lib/protocol";

export interface TerminalMock {
  /** Mensajes del navegador ya decodificados, en orden de llegada. */
  received: Array<Record<string, unknown>>;
  /** Envía `text` como term.output (UTF-8 → base64) a todas las sesiones abiertas. */
  output: (text: string) => void;
  /** Envía `count` líneas numeradas: «<prefix> 1», «<prefix> 2»… */
  outputLines: (count: number, prefix: string) => void;
  /** Envía un mensaje cualquiera del servidor a todas las sesiones abiertas. */
  send: (message: Record<string, unknown>) => void;
}

function toBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** Líneas numeradas terminadas en \r\n (válidas tanto para exec como para el PTY). */
export function numberedLines(count: number, prefix: string): string {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}\r\n`).join("");
}

/**
 * Sesión falsa: responde a term.open con term.ready y a cada term.exec con `linesPerExec`
 * líneas numeradas, suficientes para llenar el historial de la terminal.
 */
export async function installTerminalMock(page: Page, options: { linesPerExec?: number } = {}): Promise<TerminalMock> {
  const linesPerExec = options.linesPerExec ?? 200;
  const sockets: WebSocketRoute[] = [];
  const mock: TerminalMock = {
    received: [],
    output: (text) => {
      for (const ws of sockets) ws.send(JSON.stringify({ type: "term.output", b64: toBase64(text) }));
    },
    outputLines: (count, prefix) => mock.output(numberedLines(count, prefix)),
    send: (message) => {
      for (const ws of sockets) ws.send(JSON.stringify(message));
    },
  };

  await page.routeWebSocket(/\/ws\/terminal/, (ws) => {
    sockets.push(ws);
    ws.onMessage((raw) => {
      if (typeof raw !== "string") return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      mock.received.push(message);
      if (message["type"] === "term.open") {
        const mode: TerminalMode = message["mode"] === "pty" ? "pty" : "readonly";
        ws.send(
          JSON.stringify({
            type: "term.ready",
            sessionId: "sess-e2e",
            mode,
            allowlist: mode === "readonly" ? [...READONLY_COMMANDS] : [],
            idleTimeoutSec: 600,
          }),
        );
      } else if (message["type"] === "term.exec") {
        ws.send(JSON.stringify({ type: "term.output", b64: toBase64(numberedLines(linesPerExec, "linea")) }));
      }
    });
  });

  return mock;
}
