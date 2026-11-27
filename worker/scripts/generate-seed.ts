// Genera worker/migrations/0002_seed_demo.sql a partir de src/data/demo-world.ts.
// Uso (Node ≥ 22.18, con type stripping): node worker/scripts/generate-seed.ts
// Las marcas de tiempo son ESTÁTICAS (relativas a SEED_BASE) para que la migración sea
// reproducible: demo-world las calcula con Date.now(), aquí se recalculan en minutos enteros.
import { writeFileSync } from "node:fs";
import { demoWorld } from "../../src/data/demo-world.ts";

const SEED_BASE = Date.parse("2026-11-26T12:00:00.000Z");
const loadedAt = Date.now();

/** Convierte una marca relativa a "ahora" en la misma distancia respecto a SEED_BASE. */
function rebase(iso: string): string {
  const minutesAgo = Math.round((loadedAt - Date.parse(iso)) / 60_000);
  return new Date(SEED_BASE - minutesAgo * 60_000).toISOString();
}

function sql(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

function row(values: Array<string | number | null>): string {
  return `(${values.map(sql).join(", ")})`;
}

const base = new Date(SEED_BASE).toISOString();
const lines: string[] = [
  "-- Mundo demo de agents.city (generado por worker/scripts/generate-seed.ts desde src/data/demo-world.ts).",
  "-- Marcas de tiempo estáticas: las métricas envejecen y las reglas lo dirán (sin heartbeat), nunca se inventan.",
  "",
  `INSERT INTO worlds (id, name, owner_id, created_at, updated_at) VALUES ${row([demoWorld.id, demoWorld.name, demoWorld.ownerId, base, base])};`,
  "",
];

for (const b of demoWorld.buildings) {
  lines.push(
    "INSERT INTO buildings (id, world_id, name, host, provider, region, os, state, facade_color, accent_color, time_of_day, position_x, position_z, created_at) VALUES " +
      row([b.id, demoWorld.id, b.name, b.host, b.provider, b.region, b.os, b.state, b.skin.facadeColor, b.skin.accentColor, b.skin.timeOfDay, b.position.x, b.position.z, base]) +
      ";",
  );
  for (const f of b.floors) {
    lines.push(
      "INSERT INTO floors (id, building_id, name, kind, position, capacity, decoration) VALUES " +
        row([f.id, b.id, f.name, f.kind, f.position, f.capacity, null]) +
        ";",
    );
    for (const a of f.agents) {
      lines.push(
        "INSERT INTO agents (id, floor_id, name, role, state, model, task, sprite_pack, sprite_palette, tokens_today, last_seen_at) VALUES " +
          row([a.id, f.id, a.name, a.role, a.state, a.model, a.task, a.sprite.pack, a.sprite.palette, a.tokensToday, rebase(a.lastSeenAt)]) +
          ";",
      );
      // Agentes en error: evento de cambio de estado para que la regla "error > 15 min" sepa desde cuándo.
      if (a.state === "error") {
        lines.push(
          "INSERT INTO agent_events (id, agent_id, kind, payload, created_at) VALUES " +
            row([`seed-${a.id}-error`, a.id, "state_change", JSON.stringify({ from: "working", to: "error" }), rebase(a.lastSeenAt)]) +
            ";",
        );
      }
    }
  }
  if (b.metrics) {
    const m = b.metrics;
    lines.push(
      "INSERT INTO building_metrics (id, building_id, cpu, ram, disk, load, uptime_days, measured_at) VALUES " +
        row([`seed-${b.id}-metrics`, b.id, m.cpu, m.ram, m.disk, m.load, m.uptimeDays, rebase(m.measuredAt)]) +
        ";",
    );
  }
  lines.push("");
}

const target = new URL("../migrations/0002_seed_demo.sql", import.meta.url);
writeFileSync(target, lines.join("\n"));
process.stdout.write(`seed escrito en ${target.pathname}\n`);
