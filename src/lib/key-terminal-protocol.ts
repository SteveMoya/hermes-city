// Contrato de la terminal para claves de agente (fase 10, entrega 3). Solo tipos y constantes.
//
// Una clave NO abre `/ws/terminal`: usa rutas REST de petición/respuesta. En esta entrega existe la
// terminal de SOLO LECTURA (alcance `terminal:readonly`): un comando EXACTO de `READONLY_COMMANDS`
// (src/lib/protocol.ts) por petición, con tiempo máximo y tope de salida.
import type { ReadonlyCommand } from "./protocol";

/** Tiempo máximo que el Worker espera la salida de un comando de solo lectura. */
export const KEY_EXEC_TIMEOUT_MS = 30_000;
/** Tope de la salida devuelta (bytes); lo que exceda se descarta y `truncated` es true. */
export const KEY_EXEC_MAX_OUTPUT_BYTES = 256 * 1024;
/** Comandos de solo lectura de claves en curso que admite un mismo servidor a la vez. */
export const KEY_EXEC_MAX_CONCURRENT = 4;

/** Cuerpo de `POST /api/buildings/:id/terminal/exec`. Objeto cerrado: cualquier otro campo es un 400. */
export interface KeyExecRequest {
  command: ReadonlyCommand;
}

/** Respuesta 200 de `POST /api/buildings/:id/terminal/exec`. */
export interface KeyExecResponse {
  command: ReadonlyCommand;
  /** Salida (stdout y stderr mezclados) decodificada como UTF-8. */
  output: string;
  truncated: boolean;
  /** Código de salida que informó el connector; `null` si no lo informó. */
  exitCode: number | null;
}

/** Rutas de terminal para claves. Solo claves de agente: una sesión humana recibe 403. */
export const KEY_TERMINAL_ROUTES = {
  exec: (buildingId: string) => `/api/buildings/${encodeURIComponent(buildingId)}/terminal/exec`,
} as const;
