// Cliente REST de las claves de agente (rutas `KEY_ROUTES` del contrato). Solo lo usa la sesión
// humana del panel: viaja con la cookie y la cabecera de cliente de `requestJson`, nunca con una
// clave. Cada respuesta llega como unknown y se valida campo a campo: una forma inesperada es un error.
import { ApiError, requestJson, type ApiOptions } from "./api-client";
import {
  AGENT_KEY_KINDS,
  AGENT_KEY_SCOPES,
  AGENT_KEY_SECRET_PATTERN,
  AGENT_KEY_SECRET_PREFIX,
  KEY_ROUTES,
  type AgentKeyCreateRequest,
  type AgentKeyCreateResponse,
  type AgentKeyInfo,
  type AgentKeyPtyGrantRequest,
  type AgentKeyScope,
  type AgentKeyStatus,
} from "./keys-protocol";

const UNEXPECTED_RESPONSE = "Respuesta inesperada del servidor";
const KEY_STATUSES: readonly AgentKeyStatus[] = ["active", "expired", "revoked"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isIsoDate(value: unknown): value is string {
  return isString(value) && !Number.isNaN(Date.parse(value));
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const list: string[] = [];
  for (const item of value) {
    if (!isString(item) || item.length === 0) return null;
    list.push(item);
  }
  return list;
}

function scopeList(value: unknown): AgentKeyScope[] | null {
  if (!Array.isArray(value)) return null;
  const list: AgentKeyScope[] = [];
  for (const item of value) {
    const scope = AGENT_KEY_SCOPES.find((known) => known === item);
    if (scope === undefined) return null;
    list.push(scope);
  }
  return list;
}

/** Una clave tal como la devuelve el Worker; cualquier campo ausente o de otro tipo → null. */
export function parseAgentKeyInfo(value: unknown): AgentKeyInfo | null {
  if (!isRecord(value)) return null;
  const { id, name, prefix, createdAt, createdBy, expiresAt, revokedAt, lastUsedAt } = value;
  const kind = AGENT_KEY_KINDS.find((known) => known === value["kind"]);
  const status = KEY_STATUSES.find((known) => known === value["status"]);
  const scopes = scopeList(value["scopes"]);
  const buildingIds = value["buildingIds"] === null ? null : stringList(value["buildingIds"]);
  const ptyBuildingIds = stringList(value["ptyBuildingIds"]);
  const originBuildingId = value["originBuildingId"];
  if (
    !isString(id) ||
    id.length === 0 ||
    !isString(name) ||
    kind === undefined ||
    !isString(prefix) ||
    scopes === null ||
    (value["buildingIds"] !== null && buildingIds === null) ||
    ptyBuildingIds === null ||
    !(originBuildingId === null || isString(originBuildingId)) ||
    status === undefined ||
    !isIsoDate(createdAt) ||
    !isString(createdBy) ||
    !isIsoDate(expiresAt) ||
    !(revokedAt === null || isIsoDate(revokedAt)) ||
    !(lastUsedAt === null || isIsoDate(lastUsedAt))
  ) {
    return null;
  }
  return { id, name, kind, prefix, scopes, buildingIds, ptyBuildingIds, originBuildingId, status, createdAt, createdBy, expiresAt, revokedAt, lastUsedAt };
}

/** `{ keys: [...] }`; una sola clave mal formada invalida la lista entera. */
export function parseAgentKeyList(value: unknown): AgentKeyInfo[] | null {
  if (!isRecord(value) || !Array.isArray(value["keys"])) return null;
  const keys: AgentKeyInfo[] = [];
  for (const raw of value["keys"]) {
    const key = parseAgentKeyInfo(raw);
    if (!key) return null;
    keys.push(key);
  }
  return keys;
}

/** `{ key }` de revocar o de cambiar una concesión. */
export function parseAgentKeyResponse(value: unknown): AgentKeyInfo | null {
  return isRecord(value) ? parseAgentKeyInfo(value["key"]) : null;
}

/** `{ key, secret }` del alta: el secreto debe tener el formato del contrato y el tipo de la clave. */
export function parseAgentKeyCreateResponse(value: unknown): AgentKeyCreateResponse | null {
  if (!isRecord(value)) return null;
  const key = parseAgentKeyInfo(value["key"]);
  const secret = value["secret"];
  if (!key || !isString(secret) || !AGENT_KEY_SECRET_PATTERN.test(secret) || !secret.startsWith(AGENT_KEY_SECRET_PREFIX[key.kind])) return null;
  return { key, secret };
}

function expectKey(data: unknown): AgentKeyInfo {
  const key = parseAgentKeyResponse(data);
  if (!key) throw new ApiError(UNEXPECTED_RESPONSE, 200);
  return key;
}

/** GET /api/keys → todas las claves (sin secreto ni hash). */
export async function listAgentKeys(options: ApiOptions = {}): Promise<AgentKeyInfo[]> {
  const keys = parseAgentKeyList(await requestJson("GET", KEY_ROUTES.list, undefined, options));
  if (!keys) throw new ApiError(UNEXPECTED_RESPONSE, 200);
  return keys;
}

/** POST /api/keys → la clave y su secreto, que el Worker no volverá a entregar. */
export async function createAgentKey(body: AgentKeyCreateRequest, options: ApiOptions = {}): Promise<AgentKeyCreateResponse> {
  const created = parseAgentKeyCreateResponse(await requestJson("POST", KEY_ROUTES.create, body, options));
  if (!created) throw new ApiError(UNEXPECTED_RESPONSE, 200);
  return created;
}

/** POST /api/keys/:id/revoke → la clave ya revocada. */
export async function revokeAgentKey(id: string, options: ApiOptions = {}): Promise<AgentKeyInfo> {
  return expectKey(await requestJson("POST", KEY_ROUTES.revoke(id), undefined, options));
}

/** PUT /api/keys/:id/pty/:buildingId { enabled } → la clave con sus concesiones actualizadas. */
export async function setAgentKeyPtyGrant(id: string, buildingId: string, enabled: boolean, options: ApiOptions = {}): Promise<AgentKeyInfo> {
  const body: AgentKeyPtyGrantRequest = { enabled };
  return expectKey(await requestJson("PUT", KEY_ROUTES.ptyGrant(id, buildingId), body, options));
}

/** DELETE /api/keys/:id → el id eliminado; el Worker debe confirmar justo esa clave. */
export async function deleteAgentKey(id: string, options: ApiOptions = {}): Promise<string> {
  const data = await requestJson("DELETE", KEY_ROUTES.delete(id), undefined, options);
  if (!isRecord(data) || data["id"] !== id) throw new ApiError(UNEXPECTED_RESPONSE, 200);
  return id;
}
