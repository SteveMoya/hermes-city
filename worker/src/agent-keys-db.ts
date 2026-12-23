// Repositorio D1 de las claves de agente (migración 0011). Consultas parametrizadas; el hash del
// secreto solo sale de aquí para autenticar. Implementa AgentKeyStore (agent-keys.ts).
import { AGENT_KEY_KINDS, AGENT_KEY_SCOPES, type AgentKeyKind, type AgentKeyScope } from "../../src/lib/keys-protocol";
import type { AgentKeyRecord, AgentKeyRow, AgentKeyStore } from "./agent-keys";

interface KeyRow {
  id: string;
  world_id: string;
  name: string;
  kind: string;
  secret_hash: string;
  prefix: string;
  scopes: string;
  building_ids: string | null;
  origin_building_id: string | null;
  created_by: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

const COLUMNS = "id, world_id, name, kind, secret_hash, prefix, scopes, building_ids, created_by, created_at, expires_at, revoked_at, last_used_at, origin_building_id";

function stringArray(text: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : null;
  } catch {
    return null;
  }
}

/** Alcances guardados → solo los de la lista cerrada. Un valor ilegible deja la clave sin alcances. */
function parseScopes(text: string): AgentKeyScope[] {
  const known: readonly string[] = AGENT_KEY_SCOPES;
  return (stringArray(text) ?? []).filter((v): v is AgentKeyScope => known.includes(v));
}

/** NULL = todos los servidores. Un valor ilegible NUNCA se lee como «todos»: queda en ninguno. */
function parseBuildingIds(text: string | null): string[] | null {
  if (text === null) return null;
  return stringArray(text) ?? [];
}

function toRow(row: KeyRow): AgentKeyRow {
  const kinds: readonly string[] = AGENT_KEY_KINDS;
  return {
    id: row.id,
    worldId: row.world_id,
    name: row.name,
    // El CHECK de la tabla ya lo garantiza; ante un valor raro se trata como "api" (no da permisos).
    kind: (kinds.includes(row.kind) ? row.kind : "api") as AgentKeyKind,
    secretHash: row.secret_hash,
    prefix: row.prefix,
    scopes: parseScopes(row.scopes),
    buildingIds: parseBuildingIds(row.building_ids),
    originBuildingId: row.origin_building_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

export class D1AgentKeyRepository implements AgentKeyStore {
  constructor(private readonly db: D1Database) {}

  async insertIfBelowLimit(row: AgentKeyRow, nowIso: string, maxActive: number): Promise<boolean> {
    // Una sola sentencia: dos altas simultáneas no pueden superar el tope.
    const result = await this.db
      .prepare(
        `INSERT INTO agent_keys (${COLUMNS})
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, NULL, ?14
          WHERE (SELECT COUNT(*) FROM agent_keys WHERE world_id = ?2 AND revoked_at IS NULL AND expires_at > ?12) < ?13`,
      )
      .bind(
        row.id,
        row.worldId,
        row.name,
        row.kind,
        row.secretHash,
        row.prefix,
        JSON.stringify(row.scopes),
        row.buildingIds === null ? null : JSON.stringify(row.buildingIds),
        row.createdBy,
        row.createdAt,
        row.expiresAt,
        nowIso,
        maxActive,
        row.originBuildingId,
      )
      .run();
    return result.meta.changes > 0;
  }

  async findBySecretHash(worldId: string, secretHash: string): Promise<AgentKeyRow | null> {
    const row = await this.db.prepare(`SELECT ${COLUMNS} FROM agent_keys WHERE secret_hash = ? AND world_id = ?`).bind(secretHash, worldId).first<KeyRow>();
    return row ? toRow(row) : null;
  }

  private async grantsOf(keyId: string): Promise<string[]> {
    const { results } = await this.db.prepare("SELECT building_id FROM agent_key_pty_grants WHERE key_id = ? ORDER BY building_id").bind(keyId).all<{ building_id: string }>();
    return results.map((r) => r.building_id);
  }

  async get(worldId: string, id: string): Promise<AgentKeyRecord | null> {
    const row = await this.db.prepare(`SELECT ${COLUMNS} FROM agent_keys WHERE id = ? AND world_id = ?`).bind(id, worldId).first<KeyRow>();
    return row ? { ...toRow(row), ptyBuildingIds: await this.grantsOf(id) } : null;
  }

  async list(worldId: string): Promise<AgentKeyRecord[]> {
    const [keys, grants] = await Promise.all([
      this.db.prepare(`SELECT ${COLUMNS} FROM agent_keys WHERE world_id = ? ORDER BY created_at DESC, rowid DESC`).bind(worldId).all<KeyRow>(),
      this.db
        .prepare("SELECT key_id, building_id FROM agent_key_pty_grants WHERE key_id IN (SELECT id FROM agent_keys WHERE world_id = ?) ORDER BY building_id")
        .bind(worldId)
        .all<{ key_id: string; building_id: string }>(),
    ]);
    const byKey = new Map<string, string[]>();
    for (const g of grants.results) byKey.set(g.key_id, [...(byKey.get(g.key_id) ?? []), g.building_id]);
    return keys.results.map((r) => ({ ...toRow(r), ptyBuildingIds: byKey.get(r.id) ?? [] }));
  }

  async revoke(worldId: string, id: string, nowIso: string): Promise<AgentKeyRecord | null> {
    await this.db.batch([
      this.db.prepare("UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND world_id = ? AND revoked_at IS NULL").bind(nowIso, id, worldId),
      this.db.prepare("DELETE FROM agent_key_pty_grants WHERE key_id IN (SELECT id FROM agent_keys WHERE id = ? AND world_id = ?)").bind(id, worldId),
    ]);
    return this.get(worldId, id);
  }

  async delete(worldId: string, id: string): Promise<boolean> {
    // Las concesiones caen por ON DELETE CASCADE; se borran también explícitamente por si la conexión
    // no aplica las claves foráneas. Un solo lote: o se va todo o no se va nada.
    const [, removed] = await this.db.batch([
      this.db.prepare("DELETE FROM agent_key_pty_grants WHERE key_id IN (SELECT id FROM agent_keys WHERE id = ? AND world_id = ?)").bind(id, worldId),
      this.db.prepare("DELETE FROM agent_keys WHERE id = ? AND world_id = ?").bind(id, worldId),
    ]);
    return (removed?.meta.changes ?? 0) > 0;
  }

  async setPtyGrant(keyId: string, buildingId: string, enabled: boolean, grantedBy: string, nowIso: string): Promise<void> {
    const statement = enabled
      ? this.db
          .prepare("INSERT INTO agent_key_pty_grants (key_id, building_id, granted_by, granted_at) VALUES (?, ?, ?, ?) ON CONFLICT(key_id, building_id) DO NOTHING")
          .bind(keyId, buildingId, grantedBy, nowIso)
      : this.db.prepare("DELETE FROM agent_key_pty_grants WHERE key_id = ? AND building_id = ?").bind(keyId, buildingId);
    await statement.run();
  }

  async touchLastUsed(id: string, nowIso: string, staleBeforeIso: string): Promise<void> {
    await this.db.prepare("UPDATE agent_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)").bind(nowIso, id, staleBeforeIso).run();
  }

  /** De una lista de ids, los que son servidores de este mundo. */
  async existingBuildingIds(worldId: string, ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const { results } = await this.db
      .prepare(`SELECT id FROM buildings WHERE world_id = ? AND id IN (${ids.map(() => "?").join(", ")})`)
      .bind(worldId, ...ids)
      .all<{ id: string }>();
    return results.map((r) => r.id);
  }
}
