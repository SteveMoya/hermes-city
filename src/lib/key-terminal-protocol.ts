// Contrato de la terminal para claves de agente (fase 10, entrega 3). Solo tipos y constantes.
//
// Una clave NO abre `/ws/terminal`: usa rutas REST de petición/respuesta.
// - SOLO LECTURA (alcance `terminal:readonly`): un comando EXACTO de `READONLY_COMMANDS`
//   (src/lib/protocol.ts) por petición, con tiempo máximo y tope de salida.
// - COMPLETA (alcance `terminal:pty`): una sesión PTY que mantiene el Worker, con abrir / escribir /
//   leer con cursor / cerrar. Abrir exige, además del alcance: concesión humana para ese servidor,
//   servidor dentro de los de la clave, terminal completa habilitada en el servidor y connector en
//   línea arrancado con `--allow-pty`. Ningún campo de la petición suple la concesión.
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
  /** Recorte del Worker (256 KiB) o del connector (64 KB); en este último caso `exitCode` es null. */
  truncated: boolean;
  /** Código de salida que informó el connector; `null` si la salida se recortó en el host. */
  exitCode: number | null;
}

/* ------------------------------------------------------------------ */
/* Terminal completa (PTY)                                             */
/* ------------------------------------------------------------------ */

/** Sesiones PTY vivas que admite una misma clave (además del tope de 4 por connector, que aplica el host). */
export const KEY_PTY_MAX_SESSIONS_PER_KEY = 2;
/** Espera máxima a que el host confirme (o rechace) la apertura. */
export const KEY_PTY_OPEN_TIMEOUT_MS = 10_000;
/** Entrada máxima por petición de escritura, en bytes UTF-8 (el mismo tope que `term.input`). */
export const KEY_PTY_MAX_INPUT_BYTES = 16 * 1024;
/** Salida que se conserva por sesión; lo más antiguo se descarta (la lectura lo indica con `dropped`). */
export const KEY_PTY_OUTPUT_BUFFER_BYTES = 256 * 1024;
/** Salida máxima por lectura. */
export const KEY_PTY_READ_MAX_BYTES = 64 * 1024;
/** Espera máxima de una lectura a que haya salida nueva. */
export const KEY_PTY_READ_MAX_WAIT_MS = 20_000;
export const KEY_PTY_DEFAULT_COLS = 120;
export const KEY_PTY_DEFAULT_ROWS = 32;

/** Cuerpo de `POST …/terminal/sessions`. Objeto cerrado: `confirm` o cualquier otro campo es un 400. */
export interface KeyPtyOpenRequest {
  /** 1–500; por omisión `KEY_PTY_DEFAULT_COLS`. */
  cols?: number;
  /** 1–500; por omisión `KEY_PTY_DEFAULT_ROWS`. */
  rows?: number;
}

/** Respuesta 201 de abrir. `sessionId` es aleatorio y solo vale para la clave que abrió la sesión. */
export interface KeyPtyOpenResponse {
  sessionId: string;
  cols: number;
  rows: number;
  /** Cursor inicial para la primera lectura. */
  cursor: number;
  /** Segundos sin ENTRADA tras los que la sesión se cierra sola. */
  idleTimeoutSec: number;
  maxSessionSec: number;
}

/** Cuerpo de `POST …/sessions/:sessionId/input`: texto que se teclea tal cual (incluye `\r` para Enter). */
export interface KeyPtyWriteRequest {
  input: string;
}

export interface KeyPtyWriteResponse {
  /** Bytes entregados al shell. */
  accepted: number;
}

/** Respuesta de `GET …/sessions/:sessionId/output?cursor=N&waitMs=M`. */
export interface KeyPtyReadResponse {
  /** Salida desde `cursor` (UTF-8), como mucho `KEY_PTY_READ_MAX_BYTES`. */
  output: string;
  /** Cursor para la siguiente lectura. */
  cursor: number;
  /** true si parte de la salida pedida ya no se conserva (búfer acotado). */
  dropped: boolean;
  closed: boolean;
  exitCode: number | null;
  /** Motivo del cierre; `null` mientras la sesión sigue abierta. */
  reason: string | null;
}

export interface KeyPtyCloseResponse {
  closed: true;
}

/** Rutas de terminal para claves. Solo claves de agente: una sesión humana recibe 403. */
export const KEY_TERMINAL_ROUTES = {
  exec: (buildingId: string) => `/api/buildings/${encodeURIComponent(buildingId)}/terminal/exec`,
  sessions: (buildingId: string) => `/api/buildings/${encodeURIComponent(buildingId)}/terminal/sessions`,
  input: (buildingId: string, sessionId: string) => `/api/buildings/${encodeURIComponent(buildingId)}/terminal/sessions/${encodeURIComponent(sessionId)}/input`,
  output: (buildingId: string, sessionId: string) => `/api/buildings/${encodeURIComponent(buildingId)}/terminal/sessions/${encodeURIComponent(sessionId)}/output`,
  close: (buildingId: string, sessionId: string) => `/api/buildings/${encodeURIComponent(buildingId)}/terminal/sessions/${encodeURIComponent(sessionId)}/close`,
} as const;
