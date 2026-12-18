// Cliente REST tipado: connectors, terminal completa, auditoría y (Fase 4) CRUD de servidores.
// Todas las rutas son del mismo origen, con la cookie de sesión propia (credentials: same-origin)
// y la cabecera X-AC-Client en cada petición (exigida por el Worker en las que modifican datos).
// Las respuestas llegan como unknown y se validan aquí; los errores salen en español.
import {
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  TERMINAL_MODES,
  type AuditEntry,
  type ConnectorTokenRequest,
  type ConnectorTokenResponse,
  type TerminalToggleRequest,
} from "./protocol";
import type { AgentState, BuildingSkin, ConnectorInfo, FloorKind, ServerState, SpritePaletteName } from "./types";
import { parseConnectorInfo } from "./world-source";

/** Error de la API con mensaje listo para la UI. status 0 = sin respuesta (red caída). */
export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export const SESSION_INVALID_MESSAGE = "Tu sesión caducó";
const UNEXPECTED_RESPONSE = "Respuesta inesperada del servidor";

export interface ApiOptions {
  /** Prefijo de la API (por defecto, el mismo origen). */
  baseUrl?: string;
  /** fetch inyectable para pruebas. */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/* ------------------------------------------------------------------ */
/* Validación (unknown → contrato)                                      */
/* ------------------------------------------------------------------ */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isIsoDate(value: unknown): value is string {
  return isString(value) && !Number.isNaN(Date.parse(value));
}

export function parseConnectorTokenResponse(value: unknown): ConnectorTokenResponse | null {
  if (!isRecord(value)) return null;
  const { token, expiresAt, installCommand } = value;
  if (!isString(token) || token.length === 0 || !isIsoDate(expiresAt) || !isString(installCommand) || installCommand.length === 0) {
    return null;
  }
  return { token, expiresAt, installCommand };
}

const AUDIT_KINDS: readonly AuditEntry["kind"][] = [
  "terminal.open",
  "terminal.close",
  "command",
  "connector.register",
  "connector.revoke",
  "terminal.toggle",
  "auth.login",
  "auth.fail",
  "auth.logout",
  "auth.lockout",
  "building.delete",
  "action.request",
  "action.result",
  "settings.update",
  "permission.update",
  "key.create",
  "key.revoke",
  "key.pty.grant",
  "key.pty.revoke",
  "key.reject",
  "task.create",
  "task.cancel",
  "task.result",
];

export function parseAuditEntry(value: unknown): AuditEntry | null {
  if (!isRecord(value)) return null;
  const { id, buildingId, sessionId, actor, kind, mode, detail, createdAt } = value;
  const knownKind = AUDIT_KINDS.find((k) => k === kind);
  const knownMode = TERMINAL_MODES.find((m) => m === mode);
  if (
    !isString(id) ||
    !isString(buildingId) ||
    !(sessionId === null || isString(sessionId)) ||
    !isString(actor) ||
    knownKind === undefined ||
    !(mode === null || knownMode !== undefined) ||
    !(detail === null || isString(detail)) ||
    !isIsoDate(createdAt)
  ) {
    return null;
  }
  return { id, buildingId, sessionId, actor, kind: knownKind, mode: knownMode ?? null, detail, createdAt };
}

/** Lista de auditoría: acepta un array o { entries: [...] }; las entradas inválidas se descartan. */
export function parseAuditList(value: unknown): AuditEntry[] | null {
  const list = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value["entries"]) ? value["entries"] : null;
  if (!list) return null;
  const entries: AuditEntry[] = [];
  for (const raw of list) {
    const entry = parseAuditEntry(raw);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Connector devuelto por revocar/conmutar: el objeto en sí o { connector }. Otra forma → null. */
export function parseConnectorPayload(value: unknown): ConnectorInfo | null {
  if (isRecord(value) && "connector" in value) return parseConnectorInfo(value["connector"]);
  return parseConnectorInfo(value);
}

/* ------------------------------------------------------------------ */
/* Errores HTTP → mensaje para la UI                                    */
/* ------------------------------------------------------------------ */

function serverErrorText(data: unknown): string | null {
  if (!isRecord(data)) return null;
  const text = data["error"] ?? data["message"];
  if (!isString(text)) return null;
  const trimmed = text.trim();
  return trimmed.length === 0 ? null : trimmed.slice(0, 200);
}

/** Mensaje en español para un estado HTTP; usa el texto del Worker cuando aporta detalle. */
export function describeHttpError(status: number, serverMessage: string | null = null): string {
  if (status === 0) return "Sin conexión con el servidor";
  // 401 siempre con el mismo texto: es la señal de que hay que volver a iniciar sesión.
  if (status === 401) return SESSION_INVALID_MESSAGE;
  if (status === 429) return "Demasiadas solicitudes: espera un momento";
  // Los 502/503/504 del Worker NO son fallos internos: llevan la causa en español («el connector no
  // pudo leer la carpeta: permiso denegado», «no respondió a tiempo»). Descartarlos dejaba al
  // administrador con «Error del servidor (502)» y sin la única información que explicaba el fallo.
  // Un 500 sigue genérico: es un fallo no controlado y su texto puede ser interno.
  if (serverMessage && status !== 500) return serverMessage;
  switch (status) {
    case 403:
      return "Sin permiso para esta acción";
    case 404:
      return "No encontrado: puede que el servidor o el connector ya no exista";
    case 409:
      return "Conflicto con el estado actual: recarga e inténtalo de nuevo";
    case 410:
      return "Ya no está disponible (caducado o revocado)";
    case 501:
      return serverMessage ?? "Función aún no disponible en el servidor";
    case 503:
      return serverMessage ?? "Servicio no disponible";
    default:
      return status >= 500 ? `Error del servidor (${status})` : `Solicitud rechazada (${status})`;
  }
}

/* ------------------------------------------------------------------ */
/* Petición base                                                        */
/* ------------------------------------------------------------------ */

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

/**
 * Registra qué hacer cuando una llamada de administración devuelve 401 (sesión caducada):
 * la interfaz vuelve a la vista pública y vuelve a mostrar el acceso. Devuelve cómo quitarlo.
 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): () => void {
  unauthorizedHandler = handler;
  return () => {
    if (unauthorizedHandler === handler) unauthorizedHandler = null;
  };
}

export interface RequestExtras {
  /** Mensaje propio según estado y cabeceras (el login usa Retry-After). Sin él, 401 no avisa a la sesión. */
  errorMessage?: (status: number, headers: Headers) => string;
}

export async function requestJson(
  method: Method,
  path: string,
  body: unknown,
  options: ApiOptions,
  extras: RequestExtras = {},
): Promise<unknown> {
  const doFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const url = `${(options.baseUrl ?? "").replace(/\/$/, "")}${path}`;
  const headers: Record<string, string> = { accept: "application/json", [CLIENT_HEADER]: CLIENT_HEADER_VALUE };
  const init: RequestInit = { method, credentials: "same-origin", headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  if (options.signal) init.signal = options.signal;

  let response: Response;
  try {
    response = await doFetch(url, init);
  } catch (error) {
    // La cancelación se propaga tal cual: quien abortó ya no espera respuesta.
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(describeHttpError(0), 0);
  }

  const text = await response.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const message = extras.errorMessage
      ? extras.errorMessage(response.status, response.headers)
      : describeHttpError(response.status, serverErrorText(data));
    // 401 en una llamada de administración (no en el login): la sesión caducó.
    if (response.status === 401 && !extras.errorMessage) unauthorizedHandler?.();
    throw new ApiError(message, response.status);
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* Rutas de la Fase 3                                                   */
/* ------------------------------------------------------------------ */

/** POST /api/connectors/token → token de un solo uso (10 min) + comando de instalación. */
export async function requestConnectorToken(buildingId: string, options: ApiOptions = {}): Promise<ConnectorTokenResponse> {
  const body: ConnectorTokenRequest = { buildingId };
  const data = await requestJson("POST", "/api/connectors/token", body, options);
  const parsed = parseConnectorTokenResponse(data);
  if (!parsed) throw new ApiError(UNEXPECTED_RESPONSE, 200);
  return parsed;
}

/** POST /api/connectors/:id/revoke → el connector queda revocado (si el Worker lo devuelve, se usa). */
export async function revokeConnector(connectorId: string, options: ApiOptions = {}): Promise<ConnectorInfo | null> {
  const data = await requestJson("POST", `/api/connectors/${encodeURIComponent(connectorId)}/revoke`, undefined, options);
  return parseConnectorPayload(data);
}

/** PATCH /api/buildings/:id/terminal { enabled } → habilita/deshabilita la terminal completa. */
export async function setTerminalEnabled(
  buildingId: string,
  enabled: boolean,
  options: ApiOptions = {},
): Promise<ConnectorInfo | null> {
  const body: TerminalToggleRequest = { enabled };
  const data = await requestJson("PATCH", `/api/buildings/${encodeURIComponent(buildingId)}/terminal`, body, options);
  return parseConnectorPayload(data);
}

/** GET /api/audit?buildingId=…&limit=… → registro de auditoría, más reciente primero. */
export async function fetchAuditLog(buildingId: string, limit = 20, options: ApiOptions = {}): Promise<AuditEntry[]> {
  const query = new URLSearchParams({ buildingId, limit: String(Math.max(1, Math.min(200, Math.round(limit)))) });
  const data = await requestJson("GET", `/api/audit?${query.toString()}`, undefined, options);
  const entries = parseAuditList(data);
  if (!entries) throw new ApiError(UNEXPECTED_RESPONSE, 200);
  return entries;
}

/* ------------------------------------------------------------------ */
/* Fase 4: CRUD de servidores, pisos y agentes                          */
/* ------------------------------------------------------------------ */

export interface BuildingWrite {
  name?: string;
  host?: string;
  provider?: string;
  region?: string;
  os?: string;
  state?: ServerState;
  /** Parcial: el Worker rellena lo que falte. */
  skin?: Partial<BuildingSkin>;
  position?: { x: number; z: number };
}

export interface FloorCreate {
  buildingId: string;
  name: string;
  kind: FloorKind;
  position: number;
  capacity?: number;
}

export interface FloorWrite {
  name?: string;
  kind?: FloorKind;
  position?: number;
  capacity?: number;
}

export interface AgentCreate {
  floorId: string;
  name: string;
  role?: string;
  state?: AgentState;
  model?: string;
  task?: string | null;
  sprite?: { pack?: string; palette?: SpritePaletteName };
}

export interface AgentWrite {
  name?: string;
  role?: string;
  state?: AgentState;
  model?: string;
  task?: string | null;
  sprite?: { pack?: string; palette?: SpritePaletteName };
}

function parseIdResponse(data: unknown): { id: string } {
  if (typeof data === "object" && data !== null && "id" in data && typeof data.id === "string" && data.id.length > 0) {
    return { id: data.id };
  }
  throw new ApiError(UNEXPECTED_RESPONSE, 200);
}

const enc = encodeURIComponent;

/** POST /api/buildings → { id } del servidor nuevo (el Worker lo coloca en el siguiente solar libre). */
export async function createBuilding(body: BuildingWrite & { name: string }, options: ApiOptions = {}): Promise<{ id: string }> {
  return parseIdResponse(await requestJson("POST", "/api/buildings", body, options));
}

export async function patchBuilding(id: string, body: BuildingWrite, options: ApiOptions = {}): Promise<{ id: string }> {
  return parseIdResponse(await requestJson("PATCH", `/api/buildings/${enc(id)}`, body, options));
}

/** DELETE /api/buildings/:id → revoca el connector y borra pisos, agentes y métricas (la auditoría se conserva). */
export async function deleteBuilding(id: string, options: ApiOptions = {}): Promise<void> {
  await requestJson("DELETE", `/api/buildings/${enc(id)}`, undefined, options);
}

export async function createFloor(body: FloorCreate, options: ApiOptions = {}): Promise<{ id: string }> {
  return parseIdResponse(await requestJson("POST", "/api/floors", body, options));
}

export async function patchFloor(id: string, body: FloorWrite, options: ApiOptions = {}): Promise<{ id: string }> {
  return parseIdResponse(await requestJson("PATCH", `/api/floors/${enc(id)}`, body, options));
}

export async function deleteFloor(id: string, options: ApiOptions = {}): Promise<void> {
  await requestJson("DELETE", `/api/floors/${enc(id)}`, undefined, options);
}

export async function createAgent(body: AgentCreate, options: ApiOptions = {}): Promise<{ id: string }> {
  return parseIdResponse(await requestJson("POST", "/api/agents", body, options));
}

export async function patchAgent(id: string, body: AgentWrite, options: ApiOptions = {}): Promise<{ id: string }> {
  return parseIdResponse(await requestJson("PATCH", `/api/agents/${enc(id)}`, body, options));
}

export async function deleteAgent(id: string, options: ApiOptions = {}): Promise<void> {
  await requestJson("DELETE", `/api/agents/${enc(id)}`, undefined, options);
}

/** POST /api/agents/:id/move { floorId } → mueve el agente a otro piso. */
export async function moveAgent(id: string, floorId: string, options: ApiOptions = {}): Promise<void> {
  await requestJson("POST", `/api/agents/${enc(id)}/move`, { floorId }, options);
}
