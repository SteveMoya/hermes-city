// Cliente tipado de los endpoints de administración de la Fase 5 (contrato: admin-protocol.ts).
// Reutiliza `requestJson` de api-client (cabecera X-AC-Client, cookie, 401 → onUnauthorized) y valida
// las respuestas: llegan como unknown y nada se inventa si la forma no cuadra.
import {
  ACTION_STATUSES,
  NOTIFICATION_KINDS,
  SERVER_ACTIONS,
  STORAGE_OPS,
  type ActionArgs,
  type ActionRecord,
  type AppNotification,
  type CrowdSecAlert,
  type CrowdSecDecision,
  type CrowdSecState,
  type NotificationList,
  type NotificationSeverity,
  type ProcessesState,
  type ScanResult,
  type SecurityState,
  type ServerAction,
  type PermissionsUpdateRequest,
  type ReinstallRequest,
  type ReinstallResponse,
  type ServerAdminBundle,
  type ServerCapabilities,
  type ServerSettings,
  type StorageAudit,
  type StorageDirSize,
  type StorageDownload,
  type StorageEntry,
  type StorageListing,
  type StorageRemoved,
  type StorageRequest,
  type StorageResponse,
  type StorageText,
  type StorageWritten,
  type UpdatesState,
} from "./admin-protocol";
import { ApiError, requestJson, type ApiOptions } from "./api-client";
import { DELEGATION_ROUTES, type CollaborationResponse } from "./delegation-protocol";
import { TASK_STATUSES, type AgentTask, type TaskCreateRequest } from "./tasks-protocol";

const UNEXPECTED = "Respuesta inesperada del servidor";
const enc = encodeURIComponent;
type JsonRecord = Record<string, unknown>;
type Method = Parameters<typeof requestJson>[0];

/* ------------------------------------------------------------------ */
/* Validación                                                           */
/* ------------------------------------------------------------------ */

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isIso = (v: unknown): v is string => isString(v) && !Number.isNaN(Date.parse(v));
const strOrNull = (v: unknown): string | null | undefined => (v === null ? null : isString(v) ? v : undefined);

function parseCapabilities(v: unknown): ServerAdminBundle["capabilities"] | null {
  if (!isRecord(v)) return null;
  const { allowActions, packageManager, clamav } = v;
  const pm = packageManager === null ? null : packageManager === "apt" || packageManager === "dnf" || packageManager === "pacman" ? packageManager : undefined;
  if (typeof allowActions !== "boolean" || pm === undefined || typeof clamav !== "boolean") return null;
  // Un Worker anterior no envía los permisos gestionados: se tratan como «los fija el host».
  return {
    managed: v["managed"] === true,
    allowActions,
    allowPty: v["allowPty"] === true,
    allowTasks: v["allowTasks"] === true,
    fileRoots: Array.isArray(v["fileRoots"]) ? v["fileRoots"].filter(isString) : [],
    filesWrite: v["filesWrite"] === true,
    packageManager: pm,
    clamav,
    crowdsec: v["crowdsec"] === true,
  };
}

export function parseSettings(v: unknown): ServerSettings | null {
  if (!isRecord(v)) return null;
  const { autoUpdate, autoUpdateHour } = v;
  if (typeof autoUpdate !== "boolean" || !isNumber(autoUpdateHour) || !Number.isInteger(autoUpdateHour) || autoUpdateHour < 0 || autoUpdateHour > 23) return null;
  return { autoUpdate, autoUpdateHour };
}

function parseUpdates(v: unknown): UpdatesState | null {
  if (!isRecord(v)) return null;
  const { manager, pending, count, securityCount, rebootRequired, measuredAt } = v;
  if ((manager !== "apt" && manager !== "dnf" && manager !== "pacman") || !Array.isArray(pending)) return null;
  if (!isNumber(count) || !(securityCount === null || isNumber(securityCount)) || typeof rebootRequired !== "boolean" || !isIso(measuredAt)) return null;
  const list: UpdatesState["pending"] = [];
  for (const raw of pending) {
    if (!isRecord(raw) || !isString(raw["name"]) || !isString(raw["to"])) continue;
    const from = strOrNull(raw["from"]);
    if (from === undefined) continue;
    list.push({ name: raw["name"], from, to: raw["to"] });
  }
  return { manager, pending: list, count, securityCount, rebootRequired, measuredAt };
}

function parseSecurity(v: unknown): SecurityState | null {
  if (!isRecord(v)) return null;
  const { engine, available, lastScan, measuredAt } = v;
  if (engine !== "clamav" || typeof available !== "boolean" || !isIso(measuredAt)) return null;
  if (lastScan === null) return { engine, available, lastScan: null, measuredAt };
  if (!isRecord(lastScan)) return null;
  const { startedAt, finishedAt, scannedFiles, infected, paths } = lastScan;
  if (!isIso(startedAt) || !isIso(finishedAt) || !isNumber(scannedFiles) || !Array.isArray(infected) || !Array.isArray(paths)) return null;
  const found: ScanResult["infected"] = [];
  for (const raw of infected) {
    if (isRecord(raw) && isString(raw["path"]) && isString(raw["signature"])) found.push({ path: raw["path"], signature: raw["signature"] });
  }
  return { engine, available, lastScan: { startedAt, finishedAt, scannedFiles, infected: found, paths: paths.filter(isString) }, measuredAt };
}

const numOrNull = (v: unknown): number | null | undefined => (v === null ? null : isNumber(v) ? v : undefined);

function parseCrowdSecAlert(v: unknown): CrowdSecAlert | null {
  if (!isRecord(v)) return null;
  const { id, scenario, sourceIp, createdAt } = v;
  const sourceCountry = strOrNull(v["sourceCountry"]);
  const eventsCount = numOrNull(v["eventsCount"]);
  if (!isNumber(id) || !isString(scenario) || !isString(sourceIp) || !isIso(createdAt) || sourceCountry === undefined || eventsCount === undefined) return null;
  return { id, scenario, sourceIp, sourceCountry, createdAt, eventsCount };
}

function parseCrowdSecDecision(v: unknown): CrowdSecDecision | null {
  if (!isRecord(v)) return null;
  const { id, value, type, scope, duration, origin } = v;
  const scenario = strOrNull(v["scenario"]);
  if (!isNumber(id) || !isString(value) || !isString(type) || !isString(scope) || !isString(duration) || !isString(origin) || scenario === undefined) return null;
  return { id, value, type, scope, duration, origin, scenario };
}

/** Estado de CrowdSec: sin la forma del contrato es null; una fila malformada se descarta. */
function parseCrowdSec(v: unknown): CrowdSecState | null {
  if (!isRecord(v) || typeof v["installed"] !== "boolean" || !Array.isArray(v["alerts"]) || !Array.isArray(v["decisions"]) || !isIso(v["measuredAt"])) return null;
  const version = strOrNull(v["version"]);
  if (version === undefined) return null;
  const alerts: CrowdSecAlert[] = [];
  for (const raw of v["alerts"]) {
    const alert = parseCrowdSecAlert(raw);
    if (alert) alerts.push(alert);
  }
  const decisions: CrowdSecDecision[] = [];
  for (const raw of v["decisions"]) {
    const decision = parseCrowdSecDecision(raw);
    if (decision) decisions.push(decision);
  }
  return { installed: v["installed"], version, alerts, decisions, measuredAt: v["measuredAt"] };
}

function parseProcesses(v: unknown): ProcessesState | null {
  if (!isRecord(v) || !Array.isArray(v["processes"]) || !isIso(v["measuredAt"])) return null;
  const processes: ProcessesState["processes"] = [];
  for (const raw of v["processes"]) {
    if (!isRecord(raw)) continue;
    const { pid, name, user, cpuPercent, memBytes, cmd } = raw;
    if (!isNumber(pid) || !isString(name) || !isString(user) || !(cpuPercent === null || isNumber(cpuPercent)) || !isNumber(memBytes) || !isString(cmd)) continue;
    processes.push({ pid, name, user, cpuPercent, memBytes, cmd });
  }
  return { processes, measuredAt: v["measuredAt"] };
}

/* ------------------------------------------------------------------ */
/* Almacenamiento (canal síncrono del connector)                        */
/* ------------------------------------------------------------------ */

function parseStorageEntry(v: unknown): StorageEntry | null {
  if (!isRecord(v)) return null;
  const { name, path, dir, sizeBytes, modifiedAt } = v;
  if (!isString(name) || !isString(path) || typeof dir !== "boolean") return null;
  if (!(sizeBytes === null || isNumber(sizeBytes))) return null;
  if (!(modifiedAt === null || isIso(modifiedAt))) return null;
  return { name, path, dir, sizeBytes, modifiedAt };
}

function parseStorageAudit(v: unknown): StorageAudit | null {
  if (!isRecord(v) || !isRecord(v["usage"])) return null;
  const usage = v["usage"];
  const { mount, totalBytes, usedBytes, freeBytes, measuredAt } = usage;
  if (!isString(mount) || !isNumber(totalBytes) || !isNumber(usedBytes) || !isNumber(freeBytes) || !isIso(measuredAt)) return null;
  if (!Array.isArray(v["topDirs"]) || !Array.isArray(v["biggestFiles"]) || !Array.isArray(v["roots"]) || !isIso(v["measuredAt"])) return null;
  const topDirs: StorageDirSize[] = [];
  for (const raw of v["topDirs"]) {
    if (isRecord(raw) && isString(raw["path"]) && isNumber(raw["bytes"])) topDirs.push({ path: raw["path"], bytes: raw["bytes"] });
  }
  const biggestFiles: StorageEntry[] = [];
  for (const raw of v["biggestFiles"]) {
    const entry = parseStorageEntry(raw);
    if (entry) biggestFiles.push(entry);
  }
  return {
    usage: { mount, totalBytes, usedBytes, freeBytes, measuredAt },
    topDirs,
    biggestFiles,
    roots: v["roots"].filter(isString),
    measuredAt: v["measuredAt"],
  };
}

function parseStorageListing(v: unknown): StorageListing | null {
  if (!isRecord(v) || !isString(v["path"]) || !Array.isArray(v["entries"]) || !isIso(v["measuredAt"])) return null;
  const parent = strOrNull(v["parent"]);
  if (parent === undefined) return null;
  const entries: StorageEntry[] = [];
  for (const raw of v["entries"]) {
    const entry = parseStorageEntry(raw);
    if (entry) entries.push(entry);
  }
  return { path: v["path"], parent, entries, measuredAt: v["measuredAt"] };
}

function parseStorageResponse(v: unknown): StorageResponse | null {
  if (!isRecord(v)) return null;
  const op = STORAGE_OPS.find((known) => known === v["op"]);
  if (!op) return null;
  switch (op) {
    case "audit": {
      const audit = parseStorageAudit(v["audit"]);
      return audit ? { op, audit } : null;
    }
    case "list": {
      const listing = parseStorageListing(v["listing"]);
      return listing ? { op, listing } : null;
    }
    case "read": {
      const file = v["file"];
      if (!isRecord(file) || !isString(file["path"]) || !isString(file["base64"]) || !isNumber(file["sizeBytes"])) return null;
      return { op, file: { path: file["path"], base64: file["base64"], sizeBytes: file["sizeBytes"] } };
    }
    case "text": {
      const text = v["text"];
      if (!isRecord(text) || !isString(text["path"]) || !isString(text["text"]) || !isNumber(text["sizeBytes"]) || typeof text["binary"] !== "boolean") return null;
      const modifiedAt = strOrNull(text["modifiedAt"]);
      if (modifiedAt === undefined) return null;
      return { op, text: { path: text["path"], text: text["text"], sizeBytes: text["sizeBytes"], modifiedAt, binary: text["binary"] } };
    }
    case "write": {
      const written = v["written"];
      if (!isRecord(written) || !isString(written["path"]) || !isNumber(written["bytesWritten"]) || !isIso(written["writtenAt"])) return null;
      const backupPath = strOrNull(written["backupPath"]);
      if (backupPath === undefined) return null;
      return { op, written: { path: written["path"], bytesWritten: written["bytesWritten"], backupPath, writtenAt: written["writtenAt"] } };
    }
    case "remove": {
      const removed = v["removed"];
      if (!isRecord(removed) || !Array.isArray(removed["removed"]) || !isIso(removed["removedAt"])) return null;
      return { op, removed: { removed: removed["removed"].filter(isString), removedAt: removed["removedAt"] } };
    }
  }
}

function parseArgs(v: unknown): ActionArgs | null {
  if (!isRecord(v)) return null;
  const args: ActionArgs = {};
  if (isNumber(v["pid"])) args.pid = v["pid"];
  if (v["signal"] === "TERM" || v["signal"] === "KILL" || v["signal"] === "HUP") args.signal = v["signal"];
  if (Array.isArray(v["paths"])) args.paths = v["paths"].filter(isString);
  // crowdsec.enroll: el Worker solo devuelve la forma redactada («…» + 4 caracteres).
  if (isString(v["key"])) args.key = v["key"];
  return args;
}

export function parseActionRecord(v: unknown): ActionRecord | null {
  if (!isRecord(v)) return null;
  const { id, buildingId, action, args, status, requestedAt, finishedAt, summary } = v;
  const knownAction: ServerAction | undefined = SERVER_ACTIONS.find((a) => a === action);
  const knownStatus = ACTION_STATUSES.find((s) => s === status);
  const finished = finishedAt === null ? null : isIso(finishedAt) ? finishedAt : undefined;
  const sum = strOrNull(summary);
  if (!isString(id) || !isString(buildingId) || !knownAction || !knownStatus || !isIso(requestedAt) || finished === undefined || sum === undefined) return null;
  return { id, buildingId, action: knownAction, args: args === null || args === undefined ? null : parseArgs(args), status: knownStatus, requestedAt, finishedAt: finished, summary: sum };
}

function parseBundle(v: unknown): ServerAdminBundle | null {
  if (!isRecord(v) || !isString(v["buildingId"]) || !Array.isArray(v["actions"])) return null;
  const capabilities = parseCapabilities(v["capabilities"]);
  const settings = parseSettings(v["settings"]);
  if (!capabilities || !settings) return null;
  const updates = v["updates"] == null ? null : parseUpdates(v["updates"]);
  const security = v["security"] == null ? null : parseSecurity(v["security"]);
  const processes = v["processes"] == null ? null : parseProcesses(v["processes"]);
  const crowdsec = v["crowdsec"] == null ? null : parseCrowdSec(v["crowdsec"]);
  if (updates === null && v["updates"] != null) return null;
  if (security === null && v["security"] != null) return null;
  if (processes === null && v["processes"] != null) return null;
  if (crowdsec === null && v["crowdsec"] != null) return null;
  const actions: ActionRecord[] = [];
  for (const raw of v["actions"]) {
    const parsed = parseActionRecord(raw);
    if (parsed) actions.push(parsed);
  }
  return { buildingId: v["buildingId"], capabilities, settings, updates, security, processes, crowdsec, actions };
}

function parseNotification(v: unknown): AppNotification | null {
  if (!isRecord(v)) return null;
  const { id, buildingId, buildingName, kind, severity, title, body, createdAt, readAt } = v;
  const knownKind = NOTIFICATION_KINDS.find((k) => k === kind);
  const knownSeverity: NotificationSeverity | undefined = severity === "info" || severity === "warn" || severity === "critical" ? severity : undefined;
  const read = readAt === null ? null : isIso(readAt) ? readAt : undefined;
  if (!isString(id) || !isString(buildingId) || !isString(buildingName) || !knownKind || !knownSeverity || !isString(title) || !isString(body) || !isIso(createdAt) || read === undefined) return null;
  return { id, buildingId, buildingName, kind: knownKind, severity: knownSeverity, title, body, createdAt, readAt: read };
}

export function parseNotificationList(v: unknown): NotificationList | null {
  if (!isRecord(v) || !Array.isArray(v["notifications"]) || !isNumber(v["unreadCount"])) return null;
  const notifications: AppNotification[] = [];
  for (const raw of v["notifications"]) {
    const parsed = parseNotification(raw);
    if (parsed) notifications.push(parsed);
  }
  return { notifications, unreadCount: v["unreadCount"] };
}

/* ------------------------------------------------------------------ */
/* Errores: mensajes específicos de acciones (409 / 422 / 429)          */
/* ------------------------------------------------------------------ */

function actionError(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  if (error.status === 409) {
    return new ApiError("El servidor no está conectado o tiene las acciones desactivadas: actívalas en la pestaña «Permisos»", 409);
  }
  if (error.status === 422) {
    const generic = error.message.startsWith("Solicitud rechazada") || error.message.startsWith("Conflicto");
    return new ApiError(generic ? "Datos no válidos: revisa los argumentos y el nombre escrito" : error.message, 422);
  }
  if (error.status === 429) return new ApiError("Ya hay una acción en curso en este servidor: espera a que termine", 429);
  return error;
}

async function call(method: Method, path: string, body: unknown, options: ApiOptions): Promise<unknown> {
  try {
    return await requestJson(method, path, body, options);
  } catch (error) {
    throw actionError(error);
  }
}

/* ------------------------------------------------------------------ */
/* Endpoints                                                            */
/* ------------------------------------------------------------------ */

/** GET /api/buildings/:id/admin → capacidades, ajustes, último estado medido y acciones recientes. */
export async function getServerAdmin(buildingId: string, options: ApiOptions = {}): Promise<ServerAdminBundle> {
  const parsed = parseBundle(await call("GET", `/api/buildings/${enc(buildingId)}/admin`, undefined, options));
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/** Un servidor del mundo, con lo justo para «Todos los servidores» de CrowdSec. */
export interface AdminServerRef {
  id: string;
  name: string;
  connectorStatus: string | null;
  connectorVersion: string | null;
}

/** GET /api/world (sesión de administración) → servidores con su connector. Las filas sin forma se descartan. */
export async function listAdminServers(options: ApiOptions = {}): Promise<AdminServerRef[]> {
  const data = await call("GET", "/api/world", undefined, options);
  if (!isRecord(data) || !Array.isArray(data["buildings"])) throw new ApiError(UNEXPECTED, 200);
  const out: AdminServerRef[] = [];
  for (const raw of data["buildings"]) {
    if (!isRecord(raw) || !isString(raw["id"]) || !isString(raw["name"])) continue;
    const connector = isRecord(raw["connector"]) ? raw["connector"] : null;
    out.push({
      id: raw["id"],
      name: raw["name"],
      connectorStatus: connector && isString(connector["status"]) ? connector["status"] : null,
      connectorVersion: connector && isString(connector["version"]) ? connector["version"] : null,
    });
  }
  return out;
}

export interface ActionRequest {
  action: ServerAction;
  args?: ActionArgs;
  /** Nombre del servidor, en las acciones que exigen confirmación. */
  confirm?: string;
}

/** POST /api/buildings/:id/actions → 202 con el registro de la acción. */
export async function requestAction(buildingId: string, request: ActionRequest, options: ApiOptions = {}): Promise<ActionRecord> {
  const data = await call("POST", `/api/buildings/${enc(buildingId)}/actions`, request, options);
  const parsed = parseActionRecord(isRecord(data) && "action" in data && isRecord(data["action"]) ? data["action"] : data);
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

export async function getAction(buildingId: string, actionId: string, options: ApiOptions = {}): Promise<ActionRecord> {
  const data = await call("GET", `/api/buildings/${enc(buildingId)}/actions/${enc(actionId)}`, undefined, options);
  const parsed = parseActionRecord(isRecord(data) && isRecord(data["action"]) ? data["action"] : data);
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/** PUT /api/buildings/:id/settings → ajustes guardados. */
export async function saveSettings(buildingId: string, settings: ServerSettings, options: ApiOptions = {}): Promise<ServerSettings> {
  const data = await call("PUT", `/api/buildings/${enc(buildingId)}/settings`, settings, options);
  const parsed = parseSettings(data);
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/**
 * PUT /api/buildings/:id/permissions → capacidades confirmadas por el connector. Sus errores se muestran
 * tal cual (contraseña, nombre, sin conexión…): no pasan por los mensajes genéricos de las acciones.
 */
export async function savePermissions(buildingId: string, request: PermissionsUpdateRequest, options: ApiOptions = {}): Promise<ServerCapabilities> {
  const data = await requestJson("PUT", `/api/buildings/${enc(buildingId)}/permissions`, request, options);
  const parsed = isRecord(data) ? parseCapabilities(data["capabilities"]) : null;
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/** POST /api/buildings/:id/reinstall. Los errores llegan con el mensaje del Worker, como en los permisos. */
export async function requestReinstall(buildingId: string, request: ReinstallRequest, options: ApiOptions = {}): Promise<ReinstallResponse["status"]> {
  const data = await requestJson("POST", `/api/buildings/${enc(buildingId)}/reinstall`, request, options);
  const status = isRecord(data) ? data["status"] : null;
  if (status !== "restarting" && status !== "update-required") throw new ApiError(UNEXPECTED, 200);
  return status;
}

/* ------------------------------------------------------------------ */
/* Almacenamiento: POST /api/buildings/:id/storage                     */
/* ------------------------------------------------------------------ */
// Canal síncrono (sin D1): auditoría, explorador, descarga y escritura. Los errores llegan como
// `{error}` con su estado (409 sin connector o sin permisos, 422 escritura sin confirmar, 503 sin
// clave de auditoría) y se muestran tal cual: el 409 de `--allow-files` es información útil.

/** `storage.write` exige confirmar el nombre del edificio (como las acciones confirmadas). */
export type StorageWriteRequest = Extract<StorageRequest, { op: "write" }> & { confirm?: string };

export function requestStorage(buildingId: string, request: { op: "audit" }, options?: ApiOptions): Promise<StorageAudit>;
export function requestStorage(buildingId: string, request: Extract<StorageRequest, { op: "list" }>, options?: ApiOptions): Promise<StorageListing>;
export function requestStorage(buildingId: string, request: Extract<StorageRequest, { op: "read" }>, options?: ApiOptions): Promise<StorageDownload>;
export function requestStorage(buildingId: string, request: Extract<StorageRequest, { op: "text" }>, options?: ApiOptions): Promise<StorageText>;
export function requestStorage(buildingId: string, request: StorageWriteRequest, options?: ApiOptions): Promise<StorageWritten>;
export function requestStorage(
  buildingId: string,
  request: Extract<StorageRequest, { op: "remove" }> & { confirm?: string },
  options?: ApiOptions,
): Promise<StorageRemoved>;
export async function requestStorage(
  buildingId: string,
  request: StorageRequest | StorageWriteRequest,
  options: ApiOptions = {},
): Promise<StorageAudit | StorageListing | StorageDownload | StorageText | StorageWritten | StorageRemoved> {
  const data = await requestJson("POST", `/api/buildings/${enc(buildingId)}/storage`, request, options);
  const parsed = parseStorageResponse(data);
  if (!parsed || parsed.op !== request.op) throw new ApiError(UNEXPECTED, 200);
  // La forma validada se devuelve por `op`: quien pidió `text` recibe un `StorageText`, no una unión.
  switch (parsed.op) {
    case "audit":
      return parsed.audit;
    case "list":
      return parsed.listing;
    case "read":
      return parsed.file;
    case "text":
      return parsed.text;
    case "write":
      return parsed.written;
    case "remove":
      return parsed.removed;
  }
}

/** ArrayBuffer → base64. Por trozos: `String.fromCharCode(...bytes)` revienta con ficheros grandes. */
export function arrayBufferToBase64(buffer: ArrayBufferLike): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] ?? 0);
  return btoa(binary);
}

/** base64 → bytes, para reconstruir el blob de una descarga sin pasar por `any`. */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** GET /api/notifications?unread=1&limit=50. */
export async function listNotifications(query: { unread?: boolean; limit?: number } = {}, options: ApiOptions = {}): Promise<NotificationList> {
  const params = new URLSearchParams();
  if (query.unread) params.set("unread", "1");
  if (query.limit !== undefined) params.set("limit", String(Math.max(1, Math.min(200, Math.round(query.limit)))));
  const qs = params.toString();
  const parsed = parseNotificationList(await call("GET", `/api/notifications${qs ? `?${qs}` : ""}`, undefined, options));
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/** POST /api/notifications/clear-read {} → lista actualizada, ya sin las leídas. */
export async function clearReadNotifications(options: ApiOptions = {}): Promise<NotificationList> {
  const parsed = parseNotificationList(await call("POST", "/api/notifications/clear-read", {}, options));
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/** POST /api/notifications/read {ids?, all?} → lista actualizada. */
export async function markNotificationsRead(target: { ids?: string[]; all?: boolean }, options: ApiOptions = {}): Promise<NotificationList> {
  const parsed = parseNotificationList(await call("POST", "/api/notifications/read", target, options));
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/* ------------------------------------------------------------------ */
/* Sondeo de acciones                                                   */
/* ------------------------------------------------------------------ */

const FINAL: readonly ActionRecord["status"][] = ["ok", "failed", "timeout", "rejected"];
const POLL_BASE_MS = 1000;
const POLL_CAP_MS = 10_000;

/** Espera entre sondeos: 1 s, ×1,5 por intento, tope 10 s. */
export function backoffDelay(attempt: number): number {
  return Math.min(POLL_CAP_MS, Math.round(POLL_BASE_MS * 1.5 ** Math.max(0, attempt)));
}

export interface PollOptions extends ApiOptions {
  sleep?: (ms: number) => Promise<void>;
  onUpdate?: (record: ActionRecord) => void;
  /** Tope de sondeos por seguridad (el Worker marca `timeout` por su cuenta). */
  maxPolls?: number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const id = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(id);
      resolve();
    });
  });
}

/** Consulta la acción con backoff hasta un estado final (ok/failed/timeout/rejected). */
export async function pollAction(buildingId: string, actionId: string, options: PollOptions = {}): Promise<ActionRecord> {
  const { sleep, onUpdate, maxPolls = 600, ...api } = options;
  const wait = sleep ?? ((ms: number) => defaultSleep(ms, api.signal));
  for (let attempt = 0; attempt < maxPolls; attempt++) {
    const record = await getAction(buildingId, actionId, api);
    onUpdate?.(record);
    if (FINAL.includes(record.status)) return record;
    await wait(backoffDelay(attempt));
    if (api.signal?.aborted) throw new DOMException("Sondeo cancelado", "AbortError");
  }
  throw new ApiError("La acción sigue sin terminar: revisa el historial más tarde", 0);
}

/* ------------------------------------------------------------------ */
/* Tareas a los agentes (pestaña «Agentes», contrato: tasks-protocol.ts) */
/* ------------------------------------------------------------------ */
// Los errores llegan con el mensaje del Worker (409 sin conexión o sin permiso «Tareas», 400 cuerpo,
// 503 sin AES_KEY) y se muestran tal cual: dicen qué falta.

export function parseTask(v: unknown): AgentTask | null {
  if (!isRecord(v)) return null;
  const { id, buildingId, profile, title, body, status, result, error, kanbanId, createdAt, updatedAt, finishedAt, originBuildingId } = v;
  const knownStatus = TASK_STATUSES.find((s) => s === status);
  const res = strOrNull(result);
  const err = strOrNull(error);
  const kanban = strOrNull(kanbanId);
  const origin = strOrNull(originBuildingId);
  const finished = finishedAt === null ? null : isIso(finishedAt) ? finishedAt : undefined;
  if (!isString(id) || !isString(buildingId) || !isString(profile) || !isString(title) || !isString(body) || !knownStatus) return null;
  if (res === undefined || err === undefined || kanban === undefined || origin === undefined || !isIso(createdAt) || !isIso(updatedAt) || finished === undefined) return null;
  return { id, buildingId, profile, title, body, status: knownStatus, result: res, error: err, kanbanId: kanban, createdAt, updatedAt, finishedAt: finished, originBuildingId: origin };
}

/** Lista de tareas; las filas que no cuadran se descartan. null si la forma general no cuadra. */
export function parseTaskList(v: unknown): AgentTask[] | null {
  if (!isRecord(v) || !Array.isArray(v["tasks"])) return null;
  const tasks: AgentTask[] = [];
  for (const raw of v["tasks"]) {
    const parsed = parseTask(raw);
    if (parsed) tasks.push(parsed);
  }
  return tasks;
}

function taskOf(data: unknown): AgentTask {
  const parsed = isRecord(data) ? parseTask(data["task"]) : null;
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/** GET /api/buildings/:id/tasks → tareas del servidor, las más recientes primero. */
export async function listTasks(buildingId: string, options: ApiOptions = {}): Promise<AgentTask[]> {
  const parsed = parseTaskList(await requestJson("GET", `/api/buildings/${enc(buildingId)}/tasks`, undefined, options));
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/** POST /api/buildings/:id/tasks → 201 con la tarea creada (en «Enviando»). */
export async function createTask(buildingId: string, request: TaskCreateRequest, options: ApiOptions = {}): Promise<AgentTask> {
  return taskOf(await requestJson("POST", `/api/buildings/${enc(buildingId)}/tasks`, request, options));
}

/** POST /api/buildings/:id/tasks/:taskId/cancel → la tarea en «Cancelando…». */
export async function cancelTask(buildingId: string, taskId: string, options: ApiOptions = {}): Promise<AgentTask> {
  return taskOf(await requestJson("POST", `/api/buildings/${enc(buildingId)}/tasks/${enc(taskId)}/cancel`, undefined, options));
}

/* ------------------------------------------------------------------ */
/* Interruptor «Colaboración» (parte B, contrato: delegation-protocol.ts) */
/* ------------------------------------------------------------------ */

export function parseCollaboration(v: unknown): CollaborationResponse | null {
  if (!isRecord(v) || !isString(v["serverId"]) || typeof v["enabled"] !== "boolean") return null;
  return { serverId: v["serverId"], enabled: v["enabled"] };
}

function collaborationOf(data: unknown): CollaborationResponse {
  const parsed = parseCollaboration(data);
  if (!parsed) throw new ApiError(UNEXPECTED, 200);
  return parsed;
}

/** GET /api/buildings/:id/collaboration → si el servidor colabora (apagado por defecto). */
export async function getCollaboration(buildingId: string, options: ApiOptions = {}): Promise<CollaborationResponse> {
  return collaborationOf(await requestJson("GET", DELEGATION_ROUTES.collaboration(buildingId), undefined, options));
}

/** PUT /api/buildings/:id/collaboration. Apagarlo cancela las delegaciones aún no enviadas desde y hacia el servidor. */
export async function setCollaboration(buildingId: string, enabled: boolean, options: ApiOptions = {}): Promise<CollaborationResponse> {
  return collaborationOf(await requestJson("PUT", DELEGATION_ROUTES.collaboration(buildingId), { enabled }, options));
}
