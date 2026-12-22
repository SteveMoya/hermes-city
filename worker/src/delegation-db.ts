// Colaboración entre servidores en D1 (migración 0015): el interruptor por servidor y lo que hace falta saber de
// cada servidor con «Colaboración» activa para decidir a cuál delegar. Consultas parametrizadas.
import type { DelegationCandidate } from "../../src/lib/delegation-protocol";
import type { BuildingMetrics } from "../../src/lib/types";
import { versionAtLeast } from "../../src/lib/permissions";
import { isTerminalTask, TASK_STATUSES, TASKS_MIN_VERSION } from "../../src/lib/tasks-protocol";

const TERMINAL_SQL = TASK_STATUSES.filter((s) => isTerminalTask(s))
  .map((s) => `'${s}'`)
  .join(",");
/** Rol con el que el Worker guarda cada perfil de Hermes (hermes.ts, `hermesRole("profile")`). */
const HERMES_PROFILE_ROLE = "Hermes agent";
const STATES = ["healthy", "warning", "critical", "offline"] as const;

interface CandidateRow {
  id: string;
  name: string;
  state: string;
  conn_status: string | null;
  conn_version: string | null;
  allow_tasks: number | null;
  live: number;
  live_delegated: number;
}

export class D1DelegationRepository {
  constructor(private readonly db: D1Database) {}

  async collaboration(buildingId: string): Promise<boolean> {
    const row = await this.db.prepare("SELECT enabled FROM building_collaboration WHERE building_id = ?").bind(buildingId).first<{ enabled: number }>();
    return row?.enabled === 1;
  }

  async setCollaboration(buildingId: string, enabled: boolean, by: string, at: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO building_collaboration (building_id, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(building_id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .bind(buildingId, enabled ? 1 : 0, by, at)
      .run();
  }

  /** Servidor de origen: nombre e interruptor; null si ya no existe en este mundo. */
  async origin(worldId: string, buildingId: string): Promise<{ name: string; collaboration: boolean } | null> {
    const row = await this.db
      .prepare("SELECT b.name AS name, COALESCE(bc.enabled, 0) AS enabled FROM buildings b LEFT JOIN building_collaboration bc ON bc.building_id = b.id WHERE b.id = ? AND b.world_id = ?")
      .bind(buildingId, worldId)
      .first<{ name: string; enabled: number }>();
    return row ? { name: row.name, collaboration: row.enabled === 1 } : null;
  }

  /** Servidores de este mundo con «Colaboración» activa, ordenados por id. Las métricas vienen del WorldRoom. */
  async candidates(worldId: string, metrics: Readonly<Record<string, BuildingMetrics>>): Promise<DelegationCandidate[]> {
    const latestConnector = "FROM connectors c WHERE c.building_id = b.id AND c.revoked_at IS NULL ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1";
    const [buildings, profiles] = await Promise.all([
      this.db
        .prepare(
          `SELECT b.id, b.name, b.state,
                  (SELECT c.status ${latestConnector}) AS conn_status,
                  (SELECT c.version ${latestConnector}) AS conn_version,
                  sc.allow_tasks,
                  (SELECT COUNT(*) FROM agent_tasks t WHERE t.building_id = b.id AND t.status NOT IN (${TERMINAL_SQL})) AS live,
                  (SELECT COUNT(*) FROM agent_tasks t WHERE t.building_id = b.id AND t.origin_building_id IS NOT NULL AND t.status NOT IN (${TERMINAL_SQL})) AS live_delegated
             FROM buildings b
             JOIN building_collaboration bc ON bc.building_id = b.id AND bc.enabled = 1
             LEFT JOIN server_capabilities sc ON sc.building_id = b.id
            WHERE b.world_id = ?
            ORDER BY b.id`,
        )
        .bind(worldId)
        .all<CandidateRow>(),
      this.db
        .prepare(
          `SELECT f.building_id AS building_id, a.name AS name
             FROM agents a JOIN floors f ON f.id = a.floor_id JOIN buildings b ON b.id = f.building_id
            WHERE b.world_id = ? AND a.role = ?
            ORDER BY a.name`,
        )
        .bind(worldId, HERMES_PROFILE_ROLE)
        .all<{ building_id: string; name: string }>(),
    ]);
    const byBuilding = new Map<string, string[]>();
    for (const p of profiles.results) {
      const list = byBuilding.get(p.building_id) ?? [];
      if (!list.includes(p.name)) list.push(p.name);
      byBuilding.set(p.building_id, list);
    }
    return buildings.results.map((row) => {
      const measured = metrics[row.id];
      return {
      serverId: row.id,
      name: row.name,
      online: row.conn_status === "online",
      allowTasks: row.allow_tasks === 1,
      versionOk: versionAtLeast(row.conn_version, TASKS_MIN_VERSION),
      state: STATES.find((s) => s === row.state) ?? "offline",
      profiles: byBuilding.get(row.id) ?? [],
      liveTasks: row.live,
      liveDelegated: row.live_delegated,
      cpu: measured?.cpu ?? null,
      ram: measured?.ram ?? null,
      measuredAt: measured?.measuredAt ?? null,
      };
    });
  }
}
