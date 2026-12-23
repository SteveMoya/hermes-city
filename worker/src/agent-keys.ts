// Claves de agente (fase 10): alta y autenticación. Lógica PURA sobre una interfaz de almacén
// (AgentKeyStore): D1 en producción (agent-keys-db.ts), memoria en las pruebas.
//   - Secreto: prefijo de tipo + 32 bytes aleatorios en base64url. Sale del Worker UNA vez, en la
//     respuesta de alta. En el almacén solo queda su SHA-256 y un prefijo visible para reconocerla.
//   - Una clave vale mientras no esté revocada ni caducada, y solo dentro de su mundo.
//   - Si el almacén no responde, la autenticación DENIEGA (falla cerrado).
// El contrato (tipos, patrón del secreto, límites) vive en src/lib/keys-protocol.ts.
import {
  AGENT_KEY_DISPLAY_PREFIX_LENGTH,
  AGENT_KEY_SECRET_PATTERN,
  AGENT_KEY_SECRET_PREFIX,
  type AgentKeyInfo,
  type AgentKeyKind,
  type AgentKeyScope,
  type AgentKeyStatus,
} from "../../src/lib/keys-protocol";
import { randomToken, sha256Hex } from "./crypto";

const DAY_MS = 86_400_000;

/** Como mucho una escritura de `last_used_at` por clave en este intervalo (presupuesto de D1). */
export const LAST_USED_GRANULARITY_MS = 10 * 60_000;

/** Prefijo de actor de la auditoría para una clave: `key:<id>`. */
export const KEY_ACTOR_PREFIX = "key:";

export function keyActor(id: string): string {
  return `${KEY_ACTOR_PREFIX}${id}`;
}

/** Fila de una clave tal como se guarda. Nunca contiene el secreto, solo su hash. */
export interface AgentKeyRow {
  id: string;
  worldId: string;
  name: string;
  kind: AgentKeyKind;
  secretHash: string;
  prefix: string;
  scopes: AgentKeyScope[];
  /** `null` = todos los servidores. */
  buildingIds: string[] | null;
  /** Servidor desde el que delega (alcance `tasks:delegate`); `null` si no tiene. */
  originBuildingId: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

/** Fila + servidores donde una persona le concedió la terminal completa (ordenados). */
export type AgentKeyRecord = AgentKeyRow & { ptyBuildingIds: string[] };

export interface AgentKeyStore {
  /** Inserta SOLO si hay menos de `maxActive` claves vivas en ese mundo (atómico). */
  insertIfBelowLimit(row: AgentKeyRow, nowIso: string, maxActive: number): Promise<boolean>;
  findBySecretHash(worldId: string, secretHash: string): Promise<AgentKeyRow | null>;
  get(worldId: string, id: string): Promise<AgentKeyRecord | null>;
  /** Más reciente primero. */
  list(worldId: string): Promise<AgentKeyRecord[]>;
  /** Revoca y retira sus concesiones de terminal. null si no existe; idempotente si ya lo estaba. */
  revoke(worldId: string, id: string, nowIso: string): Promise<AgentKeyRecord | null>;
  /** Borra la clave y sus concesiones de terminal. false si no existía en ese mundo. */
  delete(worldId: string, id: string): Promise<boolean>;
  setPtyGrant(keyId: string, buildingId: string, enabled: boolean, grantedBy: string, nowIso: string): Promise<void>;
  /** Anota el uso solo si el valor guardado es nulo o anterior a `staleBeforeIso`. */
  touchLastUsed(id: string, nowIso: string, staleBeforeIso: string): Promise<void>;
}

// --- Alta ---

export interface NewAgentKey {
  worldId: string;
  name: string;
  kind: AgentKeyKind;
  scopes: AgentKeyScope[];
  buildingIds: string[] | null;
  /** Solo con `tasks:delegate`; por omisión, ninguno. */
  originBuildingId?: string | null;
  expiresInDays: number;
  createdBy: string;
}

export interface MintDeps {
  newId: () => string;
  newRandom: () => string;
}

const DEFAULT_DEPS: MintDeps = { newId: () => crypto.randomUUID(), newRandom: () => randomToken(32) };

/** Genera la clave. `secret` es lo ÚNICO que lleva el secreto: no se guarda ni se registra. */
export async function mintAgentKey(input: NewAgentKey, now: number, deps: MintDeps = DEFAULT_DEPS): Promise<{ row: AgentKeyRow; secret: string }> {
  const secret = `${AGENT_KEY_SECRET_PREFIX[input.kind]}${deps.newRandom()}`;
  const row: AgentKeyRow = {
    id: deps.newId(),
    worldId: input.worldId,
    name: input.name,
    kind: input.kind,
    secretHash: await sha256Hex(secret),
    prefix: secret.slice(0, AGENT_KEY_DISPLAY_PREFIX_LENGTH),
    scopes: [...input.scopes],
    buildingIds: input.buildingIds === null ? null : [...input.buildingIds],
    originBuildingId: input.originBuildingId ?? null,
    createdBy: input.createdBy,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + input.expiresInDays * DAY_MS).toISOString(),
    revokedAt: null,
    lastUsedAt: null,
  };
  return { row, secret };
}

// --- Estado y proyección ---

/** Revocada gana a caducada. Una fecha de caducidad ilegible cuenta como caducada (falla cerrado). */
export function agentKeyStatus(row: Pick<AgentKeyRow, "revokedAt" | "expiresAt">, now: number): AgentKeyStatus {
  if (row.revokedAt !== null) return "revoked";
  const expires = Date.parse(row.expiresAt);
  return Number.isFinite(expires) && expires > now ? "active" : "expired";
}

/** Lo que sale por la API: sin secreto ni hash. */
export function toAgentKeyInfo(record: AgentKeyRecord, now: number): AgentKeyInfo {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    prefix: record.prefix,
    scopes: [...record.scopes],
    buildingIds: record.buildingIds === null ? null : [...record.buildingIds],
    ptyBuildingIds: [...record.ptyBuildingIds],
    originBuildingId: record.originBuildingId,
    status: agentKeyStatus(record, now),
    createdAt: record.createdAt,
    createdBy: record.createdBy,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    lastUsedAt: record.lastUsedAt,
  };
}

// --- Autenticación ---

/**
 * ¿La cabecera Authorization presenta una clave de agente? Devuelve lo que sigue al esquema Bearer
 * cuando empieza por `ack_` (aunque esté mal formado: quien presenta una clave se evalúa SOLO como
 * clave), o null si no es una clave (se ignora, como siempre se ignoró Authorization).
 */
export function parseAgentKeyBearer(authorization: string | undefined): string | null {
  const match = /^Bearer\s+(ack_.*)$/i.exec((authorization ?? "").trim());
  return match?.[1] ?? null;
}

export type AgentKeyRejection = "malformed" | "unknown" | "revoked" | "expired" | "unavailable";

export type AgentKeyAuth =
  | { ok: true; key: AgentKeyRow }
  | { ok: false; status: 401 | 503; reason: AgentKeyRejection; error: string; keyId?: string; prefix?: string };

/**
 * Valida un secreto presentado. 401 si está mal formado (sin consultar el almacén), es desconocido,
 * está revocado o caducó; 503 si el almacén no responde. Nunca concede por defecto.
 */
export async function authenticateAgentKey(secret: string, worldId: string, store: AgentKeyStore | undefined, now: number): Promise<AgentKeyAuth> {
  if (!AGENT_KEY_SECRET_PATTERN.test(secret)) return { ok: false, status: 401, reason: "malformed", error: "Clave de agente no válida" };
  const prefix = secret.slice(0, AGENT_KEY_DISPLAY_PREFIX_LENGTH);
  if (!store) return { ok: false, status: 503, reason: "unavailable", error: "No se pudo comprobar la clave de agente" };
  let found: AgentKeyRow | null;
  try {
    found = await store.findBySecretHash(worldId, await sha256Hex(secret));
  } catch {
    return { ok: false, status: 503, reason: "unavailable", error: "No se pudo comprobar la clave de agente" };
  }
  if (!found) return { ok: false, status: 401, reason: "unknown", error: "Clave de agente no válida", prefix };
  const status = agentKeyStatus(found, now);
  if (status === "revoked") return { ok: false, status: 401, reason: "revoked", error: "Clave de agente revocada", keyId: found.id, prefix: found.prefix };
  if (status === "expired") return { ok: false, status: 401, reason: "expired", error: "Clave de agente caducada", keyId: found.id, prefix: found.prefix };
  return { ok: true, key: found };
}

// --- Almacén en memoria (pruebas) ---

export class MemoryAgentKeyStore implements AgentKeyStore {
  private readonly rows = new Map<string, AgentKeyRow>();
  private readonly grants = new Map<string, Set<string>>();

  private record(row: AgentKeyRow): AgentKeyRecord {
    return { ...row, scopes: [...row.scopes], buildingIds: row.buildingIds === null ? null : [...row.buildingIds], ptyBuildingIds: [...(this.grants.get(row.id) ?? [])].sort() };
  }

  async insertIfBelowLimit(row: AgentKeyRow, nowIso: string, maxActive: number): Promise<boolean> {
    const now = Date.parse(nowIso);
    const active = [...this.rows.values()].filter((r) => r.worldId === row.worldId && agentKeyStatus(r, now) === "active").length;
    if (active >= maxActive) return false;
    this.rows.set(row.id, { ...row });
    return true;
  }

  async findBySecretHash(worldId: string, secretHash: string): Promise<AgentKeyRow | null> {
    const row = [...this.rows.values()].find((r) => r.worldId === worldId && r.secretHash === secretHash);
    return row ? { ...row } : null;
  }

  async get(worldId: string, id: string): Promise<AgentKeyRecord | null> {
    const row = this.rows.get(id);
    return row && row.worldId === worldId ? this.record(row) : null;
  }

  async list(worldId: string): Promise<AgentKeyRecord[]> {
    return [...this.rows.values()]
      .filter((r) => r.worldId === worldId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => this.record(r));
  }

  async revoke(worldId: string, id: string, nowIso: string): Promise<AgentKeyRecord | null> {
    const row = this.rows.get(id);
    if (!row || row.worldId !== worldId) return null;
    if (row.revokedAt === null) row.revokedAt = nowIso;
    this.grants.delete(id);
    return this.record(row);
  }

  async delete(worldId: string, id: string): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.worldId !== worldId) return false;
    this.rows.delete(id);
    this.grants.delete(id);
    return true;
  }

  async setPtyGrant(keyId: string, buildingId: string, enabled: boolean): Promise<void> {
    const set = this.grants.get(keyId) ?? new Set<string>();
    if (enabled) set.add(buildingId);
    else set.delete(buildingId);
    this.grants.set(keyId, set);
  }

  async touchLastUsed(id: string, nowIso: string, staleBeforeIso: string): Promise<void> {
    const row = this.rows.get(id);
    if (row && (row.lastUsedAt === null || row.lastUsedAt < staleBeforeIso)) row.lastUsedAt = nowIso;
  }
}
