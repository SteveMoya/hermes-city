// Cliente REST tipado para las rutas de la Fase 3: connectors, terminal completa y auditoría.
// Todas las rutas son del mismo origen, con la cookie de Cloudflare Access (credentials: include).
// Las respuestas llegan como unknown y se validan aquí; los errores salen en español.
import {
  TERMINAL_MODES,
  type AuditEntry,
  type ConnectorTokenRequest,
  type ConnectorTokenResponse,
  type TerminalToggleRequest,
} from "./protocol";
import type { ConnectorInfo } from "./types";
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

export const SESSION_INVALID_MESSAGE = "Sesión no válida (Cloudflare Access)";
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
  // 401 siempre con el mismo texto: es la señal de que hay que volver a pasar por Access.
  if (status === 401) return SESSION_INVALID_MESSAGE;
  if (status === 429) return "Demasiadas solicitudes: espera un momento";
  if (serverMessage && status < 500) return serverMessage;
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

type Method = "GET" | "POST" | "PATCH";

async function requestJson(method: Method, path: string, body: unknown, options: ApiOptions): Promise<unknown> {
  const doFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const url = `${(options.baseUrl ?? "").replace(/\/$/, "")}${path}`;
  const headers: Record<string, string> = { accept: "application/json" };
  const init: RequestInit = { method, credentials: "include", headers };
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
  if (!response.ok) throw new ApiError(describeHttpError(response.status, serverErrorText(data)), response.status);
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
