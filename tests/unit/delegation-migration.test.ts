// Verificador independiente (sonda): 0015 sobre una base con datos de 0001–0014 no toca filas existentes.
import { describe, expect, it } from "vitest";
import { applyMigration, createTestD1, migrationFiles } from "./auth-d1.test";

const OLD_KEY_COLUMNS = "id, world_id, name, kind, secret_hash, prefix, scopes, building_ids, created_by, created_at, expires_at, revoked_at, last_used_at";
const OLD_TASK_COLUMNS = "id, building_id, profile, status, kanban_id, spec_ciphertext, spec_iv, result_ciphertext, result_iv, created_by, created_at, updated_at, finished_at";

describe("sonda: migración 0015 sobre datos existentes", () => {
  it("añade columnas nulas y la tabla nueva sin cambiar ninguna fila previa", () => {
    const { sql } = createTestD1({ before: "0015" });
    const building = (sql.prepare("SELECT id FROM buildings ORDER BY rowid LIMIT 1").all()[0] as { id: string }).id;
    sql.prepare(`INSERT INTO agent_keys (${OLD_KEY_COLUMNS}) VALUES ('k1','demo','cron','mcp','hash1','ack_1234','["read","audit"]','["${building}"]','steve','2026-12-01T00:00:00.000Z','2027-01-01T00:00:00.000Z',NULL,'2026-12-02T00:00:00.000Z')`).run();
    sql.prepare(`INSERT INTO agent_keys (${OLD_KEY_COLUMNS}) VALUES ('k2','demo','old','api','hash2','ack_5678','["read"]',NULL,'steve','2026-11-01T00:00:00.000Z','2026-11-08T00:00:00.000Z','2026-11-05T00:00:00.000Z',NULL)`).run();
    sql.prepare(`INSERT INTO agent_tasks (${OLD_TASK_COLUMNS}) VALUES ('t1',?, 'default','done','kb-1','c','iv','rc','riv','steve','2026-12-01T00:00:00.000Z','2026-12-01T00:01:00.000Z','2026-12-01T00:01:00.000Z')`).run(building);
    sql.prepare(`INSERT INTO agent_tasks (${OLD_TASK_COLUMNS}) VALUES ('t2',?, 'default','running',NULL,'c2','iv2',NULL,NULL,'steve','2026-12-02T00:00:00.000Z','2026-12-02T00:00:00.000Z',NULL)`).run(building);
    const snapshot = () => JSON.stringify([
      sql.prepare(`SELECT ${OLD_KEY_COLUMNS} FROM agent_keys ORDER BY id`).all(),
      sql.prepare(`SELECT ${OLD_TASK_COLUMNS} FROM agent_tasks ORDER BY id`).all(),
      sql.prepare("SELECT * FROM buildings ORDER BY id").all(),
      sql.prepare("SELECT * FROM audit_log ORDER BY id").all(),
    ]);
    const before = snapshot();
    const file = migrationFiles().find((f) => f.startsWith("0015"));
    expect(file).toBe("0015_collaboration.sql");
    applyMigration(sql, file!);
    expect(snapshot()).toBe(before);
    expect(sql.prepare("SELECT COUNT(*) AS n FROM agent_keys WHERE origin_building_id IS NOT NULL").all()).toEqual([{ n: 0 }]);
    expect(sql.prepare("SELECT COUNT(*) AS n FROM agent_tasks WHERE origin_building_id IS NOT NULL OR origin_key_id IS NOT NULL").all()).toEqual([{ n: 0 }]);
    expect(sql.prepare("SELECT COUNT(*) AS n FROM building_collaboration").all()).toEqual([{ n: 0 }]);
    expect(sql.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // Borrar el servidor de origen deja la clave sin origen; la tarea delegada conserva el suyo.
    const other = (sql.prepare("SELECT id FROM buildings WHERE id != ? ORDER BY rowid LIMIT 1").all(building)[0] as { id: string }).id;
    sql.prepare("UPDATE agent_keys SET origin_building_id = ? WHERE id = 'k1'").run(other);
    sql.prepare("UPDATE agent_tasks SET origin_building_id = ?, origin_key_id = 'k1' WHERE id = 't2'").run(other);
    sql.prepare("INSERT INTO building_collaboration VALUES (?, 1, 'steve', 't')").run(other);
    sql.prepare("DELETE FROM buildings WHERE id = ?").run(other);
    expect(sql.prepare("SELECT origin_building_id FROM agent_keys WHERE id = 'k1'").all()).toEqual([{ origin_building_id: null }]);
    expect(sql.prepare("SELECT origin_building_id, origin_key_id FROM agent_tasks WHERE id = 't2'").all()).toEqual([{ origin_building_id: other, origin_key_id: "k1" }]);
    expect(sql.prepare("SELECT COUNT(*) AS n FROM building_collaboration").all()).toEqual([{ n: 0 }]);
  });
});
