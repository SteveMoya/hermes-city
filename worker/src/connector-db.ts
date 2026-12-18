// Repositorio D1 de la Fase 3: connectors, tokens de instalación, auditoría y agentes de Hermes.
// Consultas parametrizadas (§8); nunca se devuelven hashes fuera de este módulo salvo para
// autenticar. Implementa ConnectorStore (connectors.ts) para la lógica pura de alta.
import type { ConnectorStatus } from "../../src/lib/types";
import type { AuditRecord } from "./audit";
import type { ConnectorCredentials, ConnectorStore, ConsumeResult, NewConnectorRow } from "./connectors";
import { HERMES_FLOOR_MIN_CAPACITY, HERMES_FLOOR_NAME, type HermesPlan } from "./hermes";

const BUILDING_IN_WORLD = "SELECT id FROM buildings WHERE world_id = ?";
// Auditoría: filas de servidores de ESTE mundo, más las que ya no pertenecen a ningún servidor
// existente (eventos de sesión con building_id "_auth" y servidores borrados): la auditoría
// sobrevive al borrado y solo la ve el administrador. Las de servidores de OTRO mundo no.
const AUDIT_VISIBLE = `(building_id IN (${BUILDING_IN_WORLD}) OR building_id NOT IN (SELECT id FROM buildings))`;

interface AuditRow {
  id: string;
  building_id: string;
  session_id: string | null;
  actor: string;
  kind: AuditRecord["kind"];
  mode: AuditRecord["mode"];
  detail_ciphertext: string | null;
  detail_iv: string | null;
  created_at: string;
  /** Migración 0004 (A6). Ausente o NULL = fila v1. */
  aad_version?: number | null;
}

export class D1ConnectorRepository implements ConnectorStore {
  constructor(private readonly db: D1Database) {}

  async buildingExists(worldId: string, buildingId: string): Promise<boolean> {
    const row = await this.db.prepare("SELECT 1 FROM buildings WHERE id = ? AND world_id = ?").bind(buildingId, worldId).first();
    return row !== null;
  }

  // --- Tokens de instalación ---

  async insertToken(row: { tokenHash: string; buildingId: string; expiresAt: string; createdAt: string; createdBy: string }): Promise<void> {
    await this.db
      .prepare("INSERT INTO connector_tokens (token_hash, building_id, expires_at, used_at, created_at, created_by) VALUES (?, ?, ?, NULL, ?, ?)")
      .bind(row.tokenHash, row.buildingId, row.expiresAt, row.createdAt, row.createdBy)
      .run();
  }

  async consumeToken(tokenHash: string, nowIso: string): Promise<ConsumeResult> {
    // Una sola sentencia: dos registros simultáneos con el mismo token no pueden ganar ambos.
    const consumed = await this.db
      .prepare(
        `UPDATE connector_tokens SET used_at = ?1
          WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1
          RETURNING building_id, created_by`,
      )
      .bind(nowIso, tokenHash)
      .first<{ building_id: string; created_by: string }>();
    if (consumed) return { status: "ok", buildingId: consumed.building_id, createdBy: consumed.created_by };
    const row = await this.db
      .prepare("SELECT used_at, expires_at FROM connector_tokens WHERE token_hash = ?")
      .bind(tokenHash)
      .first<{ used_at: string | null; expires_at: string }>();
    if (!row) return { status: "unknown" };
    return { status: row.used_at !== null ? "used" : "expired" };
  }

  // --- Connectors ---

  async insertConnector(row: NewConnectorRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO connectors (id, building_id, token_hash, version, last_heartbeat, revoked_at, status, hostname,
                                 fingerprint, secret_hash, terminal_enabled, created_at)
         VALUES (?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, ?, 0, ?)`,
      )
      .bind(
        row.id,
        row.buildingId,
        row.tokenHash,
        row.fingerprint.version,
        row.fingerprint.hostname,
        JSON.stringify(row.fingerprint),
        row.secretHash,
        row.createdAt,
      )
      .run();
  }

  async revokeOtherConnectors(buildingId: string, exceptId: string, nowIso: string): Promise<string[]> {
    const { results } = await this.db
      .prepare(
        `UPDATE connectors SET revoked_at = ?, status = 'revoked', terminal_enabled = 0
          WHERE building_id = ? AND id <> ? AND revoked_at IS NULL RETURNING id`,
      )
      .bind(nowIso, buildingId, exceptId)
      .all<{ id: string }>();
    return results.map((r) => r.id);
  }

  async findBySecretHash(secretHash: string): Promise<ConnectorCredentials | null> {
    const row = await this.db
      .prepare("SELECT id, building_id, revoked_at FROM connectors WHERE secret_hash = ?")
      .bind(secretHash)
      .first<{ id: string; building_id: string; revoked_at: string | null }>();
    return row ? { id: row.id, buildingId: row.building_id, revokedAt: row.revoked_at } : null;
  }

  /** Revoca un connector del mundo. null si no existe; idempotente si ya estaba revocado. */
  async revoke(worldId: string, connectorId: string, nowIso: string): Promise<{ buildingId: string; revokedAt: string } | null> {
    const row = await this.db
      .prepare(`SELECT building_id, revoked_at FROM connectors WHERE id = ? AND building_id IN (${BUILDING_IN_WORLD})`)
      .bind(connectorId, worldId)
      .first<{ building_id: string; revoked_at: string | null }>();
    if (!row) return null;
    if (row.revoked_at !== null) return { buildingId: row.building_id, revokedAt: row.revoked_at };
    await this.db
      .prepare("UPDATE connectors SET revoked_at = ?, status = 'revoked', terminal_enabled = 0 WHERE id = ? AND revoked_at IS NULL")
      .bind(nowIso, connectorId)
      .run();
    return { buildingId: row.building_id, revokedAt: nowIso };
  }

  /** Revoca TODOS los connectors activos de un servidor (antes de borrarlo); devuelve sus ids. */
  async revokeAllForBuilding(worldId: string, buildingId: string, nowIso: string): Promise<string[]> {
    const result = await this.db
      .prepare(
        `UPDATE connectors SET revoked_at = ?, status = 'revoked', terminal_enabled = 0
          WHERE building_id = ? AND revoked_at IS NULL AND building_id IN (${BUILDING_IN_WORLD}) RETURNING id`,
      )
      .bind(nowIso, buildingId, worldId)
      .all<{ id: string }>();
    return result.results.map((r) => r.id);
  }

  /** Cambia la terminal completa del connector activo del servidor; null si no hay ninguno. */
  async setTerminalEnabled(worldId: string, buildingId: string, enabled: boolean): Promise<string | null> {
    const row = await this.db
      .prepare(
        `UPDATE connectors SET terminal_enabled = ?
          WHERE id = (SELECT id FROM connectors
                       WHERE building_id = ? AND revoked_at IS NULL
                         AND building_id IN (${BUILDING_IN_WORLD})
                       ORDER BY created_at DESC, rowid DESC LIMIT 1)
          RETURNING id`,
      )
      .bind(enabled ? 1 : 0, buildingId, worldId)
      .first<{ id: string }>();
    return row?.id ?? null;
  }

  async setStatus(connectorId: string, status: Exclude<ConnectorStatus, "revoked">, lastHeartbeat: string | null): Promise<void> {
    await this.db
      .prepare("UPDATE connectors SET status = ?, last_heartbeat = COALESCE(?, last_heartbeat) WHERE id = ? AND revoked_at IS NULL")
      .bind(status, lastHeartbeat, connectorId)
      .run();
  }

  async updateHello(connectorId: string, hello: { version: string; hostname: string; os: string; arch: string }): Promise<void> {
    await this.db
      .prepare("UPDATE connectors SET version = ?, hostname = ?, fingerprint = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(hello.version || null, hello.hostname || null, JSON.stringify(hello), connectorId)
      .run();
  }

  /** El connector cambió su permiso de terminal sin reconectar: el hello guardado debe decir lo mismo. */
  async setHelloAllowPty(connectorId: string, allowPty: boolean): Promise<void> {
    await this.db
      .prepare("UPDATE connectors SET fingerprint = json_set(COALESCE(fingerprint, '{}'), '$.allowPty', json(?)) WHERE id = ? AND revoked_at IS NULL")
      .bind(allowPty ? "true" : "false", connectorId)
      .run();
  }

  // --- Auditoría ---

  async insertAudit(record: AuditRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO audit_log (id, building_id, session_id, actor, kind, mode, detail_ciphertext, detail_iv, created_at, aad_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.buildingId,
        record.sessionId,
        record.actor,
        record.kind,
        record.mode,
        record.detailCiphertext,
        record.detailIv,
        record.createdAt,
        record.aadVersion,
      )
      .run();
  }

  /** Más reciente primero; sin buildingId, todo el mundo actual. */
  async listAudit(worldId: string, buildingId: string | null, limit: number): Promise<AuditRecord[]> {
    const statement = buildingId
      ? this.db
          .prepare(
            `SELECT * FROM audit_log WHERE building_id = ? AND ${AUDIT_VISIBLE}
              ORDER BY created_at DESC, rowid DESC LIMIT ?`,
          )
          .bind(buildingId, worldId, limit)
      : this.db
          .prepare(`SELECT * FROM audit_log WHERE ${AUDIT_VISIBLE} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
          .bind(worldId, limit);
    const { results } = await statement.all<AuditRow>();
    return results.map((r) => ({
      id: r.id,
      buildingId: r.building_id,
      sessionId: r.session_id,
      actor: r.actor,
      kind: r.kind,
      mode: r.mode,
      detailCiphertext: r.detail_ciphertext,
      detailIv: r.detail_iv,
      createdAt: r.created_at,
      // Cualquier valor distinto de 1/2 se conserva tal cual: openAuditRecord no lo abre.
      aadVersion: (r.aad_version ?? 1) as AuditRecord["aadVersion"],
    }));
  }

  // --- Agentes de Hermes ---

  /** Aplica la parte estructural del plan en un único batch atómico. */
  async applyHermesPlan(plan: HermesPlan): Promise<void> {
    const statements: D1PreparedStatement[] = [];
    if (plan.createFloor) {
      // Posición = la siguiente libre, calculada en la misma sentencia (sin carreras).
      statements.push(
        this.db
          .prepare(
            `INSERT INTO floors (id, building_id, name, kind, position, capacity, decoration, source)
             SELECT ?1, ?2, ?3, 'workspace', (SELECT COALESCE(MAX(position), -1) + 1 FROM floors WHERE building_id = ?2), ?4, NULL, 'hermes'
              WHERE NOT EXISTS (SELECT 1 FROM floors WHERE id = ?1)`,
          )
          .bind(plan.floorId, plan.buildingId, HERMES_FLOOR_NAME, HERMES_FLOOR_MIN_CAPACITY),
      );
    }
    for (const a of plan.inserts) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO agents (id, floor_id, name, role, state, model, task, sprite_pack, sprite_palette, tokens_today, last_seen_at, source, runtime)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'core', ?, ?, ?, 'hermes', ?)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role, state = excluded.state,
               model = excluded.model, task = excluded.task, tokens_today = excluded.tokens_today,
               last_seen_at = excluded.last_seen_at, runtime = excluded.runtime
             WHERE agents.source = 'hermes'`,
          )
          .bind(a.id, a.floorId, a.name, a.role, a.state, a.model || null, a.task, a.palette, a.tokensToday, a.lastSeenAt, a.runtime),
      );
    }
    for (const u of plan.updates) {
      statements.push(
        this.db.prepare("UPDATE agents SET name = ?, role = ?, model = ? WHERE id = ? AND source = 'hermes'").bind(u.name, u.role, u.model || null, u.id),
      );
    }
    for (const id of plan.deletes) {
      statements.push(this.db.prepare("DELETE FROM agents WHERE id = ? AND source = 'hermes'").bind(id));
    }
    // Capacidad del piso de Hermes = max(3, agentes que tenga). Nunca se toca otro piso.
    statements.push(
      this.db
        .prepare(
          `UPDATE floors SET capacity = MAX(?2, (SELECT COUNT(*) FROM agents WHERE floor_id = ?1))
            WHERE id = ?1 AND source = 'hermes'`,
        )
        .bind(plan.floorId, HERMES_FLOOR_MIN_CAPACITY),
    );
    await this.db.batch(statements);
  }
}
