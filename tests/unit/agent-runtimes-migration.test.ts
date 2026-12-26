// Migración 0019: amplía el CHECK de agents.runtime para admitir 'claude' y 'codex' SIN reconstruir la tabla.
// En D1 las claves foráneas están activas: un DROP TABLE agents haría un DELETE implícito que borraría en
// cascada agent_events y alerts. Esta prueba aplica 0001–0018 sobre datos reales, aplica 0019 con las FK
// activas y comprueba que no se pierde ni cambia ninguna fila, en agents ni en ninguna otra tabla.
import { describe, expect, it } from "vitest";
import { applyMigration, migrationFiles, openSqlite, type SqliteDb } from "./auth-d1.test";

const OLD_RUNTIMES = ["hermes", "opencode", "antigravity"] as const;

function tables(sql: SqliteDb): string[] {
  return (sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'd1_%' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
}

/** Contenido completo de cada tabla, en orden de inserción. */
function snapshot(sql: SqliteDb): Record<string, Array<Record<string, unknown>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of tables(sql)) out[table] = sql.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
  return out;
}

function count(sql: SqliteDb, table: string): number {
  return Number((sql.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).all()[0] as { n: number | bigint }).n);
}

/** Base con 0001–0018 aplicadas, las FK activas y agentes de cada runtime anterior con filas hijas. */
function seeded(): SqliteDb {
  const sql = openSqlite();
  sql.exec("PRAGMA foreign_keys = ON");
  for (const file of migrationFiles().filter((f) => f < "0019")) applyMigration(sql, file);
  const insertAgent = sql.prepare(
    "INSERT INTO agents (id, floor_id, name, role, state, model, task, sprite_pack, sprite_palette, tokens_today, last_seen_at, source, runtime) VALUES (?, 'dokploy-01-infra', ?, ?, 'working', 'm', 'tarea', 'core', 'cobalt', 7, 't', 'hermes', ?)",
  );
  for (const runtime of OLD_RUNTIMES) {
    const id = `rt-${runtime}`;
    insertAgent.run(id, runtime, runtime === "hermes" ? "Hermes agent" : "App", runtime);
    sql.prepare("INSERT INTO agent_events (id, agent_id, kind, payload, created_at) VALUES (?, ?, 'task', '{}', 't')").run(`ev-${runtime}`, id);
    sql.prepare("INSERT INTO alerts (id, building_id, agent_id, rule, severity, message) VALUES (?, 'dokploy-01', ?, 'r', 'warning', 'm')").run(`al-${runtime}`, id);
  }
  sql.prepare("INSERT INTO agent_tasks (id, building_id, profile, status, spec_ciphertext, spec_iv, created_by, created_at, updated_at) VALUES ('task-1', 'dokploy-01', 'default', 'queued', 'c', 'iv', 'steve', 't', 't')").run();
  return sql;
}

describe("migración 0019: runtimes claude y codex", () => {
  it("existe y es la siguiente a 0018", () => {
    expect(migrationFiles()).toContain("0019_agent_runtimes.sql");
  });

  it("las únicas tablas con FK a agents son agent_events y alerts (las que vigila esta prueba)", () => {
    const sql = seeded();
    const children = tables(sql).filter((t) => (sql.prepare(`SELECT "table" FROM pragma_foreign_key_list('${t}')`).all() as Array<{ table: string }>).some((fk) => fk.table === "agents"));
    expect(children.sort()).toEqual(["agent_events", "alerts"]);
  });

  it("con las FK activas conserva todas las filas de agents y de cualquier otra tabla, sin cambios", () => {
    const sql = seeded();
    const before = snapshot(sql);
    expect(before["agent_events"]?.length).toBeGreaterThanOrEqual(3);
    expect(before["alerts"]?.length).toBeGreaterThanOrEqual(3);
    applyMigration(sql, "0019_agent_runtimes.sql");
    expect(snapshot(sql)).toEqual(before);
    for (const runtime of OLD_RUNTIMES) {
      expect(sql.prepare("SELECT runtime FROM agents WHERE id = ?").all(`rt-${runtime}`)).toEqual([{ runtime }]);
    }
    // Los agentes del seed sin runtime explícito siguen en 'hermes'.
    expect(sql.prepare("SELECT runtime FROM agents WHERE id = 'roxy'").all()).toEqual([{ runtime: "hermes" }]);
    expect(count(sql, "agent_tasks")).toBe(1);
  });

  it("acepta claude y codex y sigue rechazando los desconocidos y NULL", () => {
    const sql = seeded();
    applyMigration(sql, "0019_agent_runtimes.sql");
    const insert = (id: string, runtime: string | null) =>
      sql.prepare("INSERT INTO agents (id, floor_id, name, source, runtime) VALUES (?, 'dokploy-01-infra', 'x', 'hermes', ?)").run(id, runtime);
    insert("c1", "claude");
    insert("c2", "codex");
    expect(sql.prepare("SELECT id, runtime FROM agents WHERE id IN ('c1','c2') ORDER BY id").all()).toEqual([
      { id: "c1", runtime: "claude" },
      { id: "c2", runtime: "codex" },
    ]);
    for (const bad of ["gemini", "Claude", ""]) expect(() => insert(`bad-${bad}`, bad), bad).toThrow(/CHECK/);
    expect(() => insert("bad-null", null)).toThrow(/NOT NULL/);
    expect(() => sql.prepare("UPDATE agents SET runtime = 'otro' WHERE id = 'c1'").run()).toThrow(/CHECK/);
    // Sin runtime explícito, el valor por defecto sigue siendo 'hermes'.
    sql.prepare("INSERT INTO agents (id, floor_id, name) VALUES ('d1', 'dokploy-01-infra', 'x')").run();
    expect(sql.prepare("SELECT runtime FROM agents WHERE id = 'd1'").all()).toEqual([{ runtime: "hermes" }]);
  });

  it("deja el esquema íntegro: foreign_key_check e integrity_check limpios, índices y cascada intactos", () => {
    const sql = seeded();
    applyMigration(sql, "0019_agent_runtimes.sql");
    expect(sql.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(sql.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    const columns = sql.prepare("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('agents') ORDER BY cid").all() as Array<{ name: string; type: string; notnull: number; dflt_value: string }>;
    expect(columns.map((c) => c.name)).toEqual(["id", "floor_id", "name", "role", "state", "model", "task", "sprite_pack", "sprite_palette", "tokens_today", "last_seen_at", "source", "runtime"]);
    expect(columns.at(-1)).toEqual({ name: "runtime", type: "TEXT", notnull: 1, dflt_value: "'hermes'" });
    const indexes = (sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agents' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toEqual(["idx_agents_floor"]);
    // La cascada sigue funcionando: borrar un agente borra sus eventos y alertas.
    sql.prepare("DELETE FROM agents WHERE id = 'rt-opencode'").run();
    expect(sql.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE agent_id = 'rt-opencode'").all()).toEqual([{ n: 0 }]);
    expect(sql.prepare("SELECT COUNT(*) AS n FROM alerts WHERE agent_id = 'rt-opencode'").all()).toEqual([{ n: 0 }]);
    expect(count(sql, "agent_events")).toBeGreaterThanOrEqual(2);
  });

  it("las consultas del Worker sobre agents siguen funcionando", () => {
    const sql = seeded();
    applyMigration(sql, "0019_agent_runtimes.sql");
    // Mismas columnas que worker/src/db.ts (lectura) y worker/src/connector-db.ts (upsert).
    const rows = sql.prepare("SELECT id, floor_id, name, role, state, model, task, sprite_pack, sprite_palette, tokens_today, last_seen_at, source, runtime FROM agents WHERE id = 'rt-antigravity'").all();
    expect(rows).toEqual([
      { id: "rt-antigravity", floor_id: "dokploy-01-infra", name: "antigravity", role: "App", state: "working", model: "m", task: "tarea", sprite_pack: "core", sprite_palette: "cobalt", tokens_today: 7, last_seen_at: "t", source: "hermes", runtime: "antigravity" },
    ]);
    sql
      .prepare(
        `INSERT INTO agents (id, floor_id, name, role, state, model, task, sprite_pack, sprite_palette, tokens_today, last_seen_at, source, runtime)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'core', ?, ?, ?, 'hermes', ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role, state = excluded.state,
           model = excluded.model, task = excluded.task, tokens_today = excluded.tokens_today,
           last_seen_at = excluded.last_seen_at, runtime = excluded.runtime
         WHERE agents.source = 'hermes'`,
      )
      .run("rt-antigravity", "dokploy-01-infra", "antigravity", "App", "idle", "m", null, "cobalt", 0, "t2", "codex");
    expect(sql.prepare("SELECT state, runtime FROM agents WHERE id = 'rt-antigravity'").all()).toEqual([{ state: "idle", runtime: "codex" }]);
    expect(sql.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE agent_id = 'rt-antigravity'").all()).toEqual([{ n: 1 }]);
  });
});
