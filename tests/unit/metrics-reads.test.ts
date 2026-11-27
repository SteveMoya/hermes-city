// Coste de lecturas en D1: el plan gratuito permite 5 M de filas leídas al día y una consulta con
// función de ventana sobre building_metrics las agotó (≈10 000 filas leídas por llamada). La última
// medición por servidor debe salir del índice (1 fila por edificio) y las mediciones antiguas se podan.
import { describe, expect, it } from "vitest";
import { D1WorldRepository, LATEST_METRICS_SQL, METRICS_RETENTION_MS } from "../../worker/src/db";
import { createTestD1 } from "./auth-d1.test";

const BUILDINGS = ["dokploy-01", "hermes-local", "workers-edge"] as const;

function seedMetrics(sql: ReturnType<typeof createTestD1>["sql"], perBuilding: number): void {
  const insert = sql.prepare(
    "INSERT INTO building_metrics (id, building_id, cpu, ram, disk, load, uptime_days, measured_at) VALUES (?, ?, ?, 50, 50, 1, 3, ?)",
  );
  for (const building of BUILDINGS) {
    for (let i = 0; i < perBuilding; i += 1) {
      const at = new Date(Date.UTC(2026, 10, 27, 0, 0, 0) + i * 15_000).toISOString();
      insert.run(`${building}-${i}`, building, i, at);
    }
  }
}

describe("última medición por servidor", () => {
  it("el plan usa el índice y no recorre toda la tabla de métricas", () => {
    const { sql } = createTestD1();
    const plan = sql.prepare(`EXPLAIN QUERY PLAN ${LATEST_METRICS_SQL.replace("?", "'demo'")}`).all();
    const details = plan.map((row) => String(row["detail"]));
    const all = details.join(" | ");
    // Ningún recorrido de la tabla de métricas ni subconsultas materializadas (la ventana ROW_NUMBER anterior
    // lee TODAS las filas del edificio: CO-ROUTINE / SCAN (subquery)).
    for (const step of details) {
      expect(step, all).not.toMatch(/^SCAN (m|building_metrics)\b/);
      expect(step, all).not.toMatch(/CO-ROUTINE|SCAN \(subquery|LIST SUBQUERY/);
    }
    // Una búsqueda por índice y UNA fila por edificio (subconsulta correlacionada con LIMIT 1).
    expect(details.some((d) => /CORRELATED SCALAR SUBQUERY/.test(d)), all).toBe(true);
    expect(details.some((d) => /building_metrics.*USING (COVERING )?INDEX idx_metrics_building/.test(d)), all).toBe(true);
  });

  it("devuelve la medición más reciente de cada edificio", async () => {
    const { db, sql } = createTestD1();
    sql.prepare("DELETE FROM building_metrics").run();
    seedMetrics(sql, 200);
    const world = await new D1WorldRepository(db).getWorld("demo");
    const byId = new Map(world?.buildings.map((b) => [b.id, b.metrics?.cpu]));
    for (const building of BUILDINGS) expect(byId.get(building)).toBe(199);
  });

  it("un edificio sin mediciones queda sin telemetría", async () => {
    const { db, sql } = createTestD1();
    sql.prepare("DELETE FROM building_metrics").run();
    const world = await new D1WorldRepository(db).getWorld("demo");
    expect(world?.buildings.every((b) => b.metrics === null || b.metrics === undefined)).toBe(true);
  });
});

describe("retención de métricas", () => {
  it("al guardar una medición nueva se borran las de ese servidor anteriores a la retención", async () => {
    const { db, sql } = createTestD1();
    sql.prepare("DELETE FROM building_metrics").run();
    const now = Date.UTC(2026, 10, 27, 12, 0, 0);
    const old = new Date(now - METRICS_RETENTION_MS - 60_000).toISOString();
    const recent = new Date(now - 60_000).toISOString();
    const other = new Date(now - METRICS_RETENTION_MS - 60_000).toISOString();
    const insert = sql.prepare("INSERT INTO building_metrics (id, building_id, cpu, ram, disk, load, uptime_days, measured_at) VALUES (?, ?, 1, 1, 1, 1, 1, ?)");
    insert.run("viejo", "hermes-local", old);
    insert.run("reciente", "hermes-local", recent);
    insert.run("viejo-ajeno", "dokploy-01", other);

    await new D1WorldRepository(db).writePending(
      {
        agentStates: [],
        buildingStates: [],
        metrics: [{ id: "nuevo", buildingId: "hermes-local", metrics: { cpu: 9, ram: 9, disk: 9, load: 1, uptimeDays: 1, measuredAt: new Date(now).toISOString() } }],
      },
      () => "id",
    );

    const ids = sql.prepare("SELECT id FROM building_metrics ORDER BY id").all().map((r) => r["id"]);
    expect(ids).toEqual(["nuevo", "reciente", "viejo-ajeno"]);
  });
});
