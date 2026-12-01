// Fase 4 (T1: S1, S2): los dos guardias del API de agentes que evitan perder datos sin avisar.
// - Un agente de Hermes (source = 'hermes') solo admite cambiar de sprite o de piso: el connector
//   reescribe el resto en cada sincronización, así que un cambio a mano se perdería.
// - Un piso lleno no admite más agentes, ni al crear ni al mover.
// Se prueba contra las rutas reales y SQLite real (migraciones + seed): lo que se comprueba es el
// efecto observable (código, mensaje exacto y que las filas guardadas no cambian).
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE } from "../../worker/src/session";
import { createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const HERMES_MESSAGE = "Los agentes de Hermes solo admiten cambiar de sprite o de piso";

/** Inicia sesión como el administrador sembrado y devuelve las cabeceras de una mutación válida. */
async function session(h: Harness): Promise<Record<string, string>> {
  const login = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  const cookie = /ac_session=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  return { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" };
}

function rows(h: Harness, sqlText: string, ...params: string[]): Array<Record<string, unknown>> {
  return h.d1.sql.prepare(sqlText).all(...params);
}

const agentRow = (h: Harness, id: string): Record<string, unknown> | undefined => rows(h, "SELECT * FROM agents WHERE id = ?", id)[0];
const floorAgents = (h: Harness, floorId: string): string[] =>
  rows(h, "SELECT id FROM agents WHERE floor_id = ? ORDER BY id", floorId).map((r) => String(r["id"]));
const eventCount = (h: Harness, agentId: string): number => rows(h, "SELECT id FROM agent_events WHERE agent_id = ?", agentId).length;
const reloads = (h: Harness): number => h.room.calls["reloadFromStore"]?.length ?? 0;

async function send(h: Harness, headers: Record<string, string>, method: string, path: string, body: unknown): Promise<Response> {
  return h.request(`${ORIGIN}${path}`, { method, headers, body: JSON.stringify(body) });
}

describe("PATCH /api/agents/:id: un agente de Hermes solo admite cambiar de sprite o de piso", () => {
  /** Marca a 'gentle' (sembrado como demo) como agente que gestiona el connector de Hermes. */
  async function hermesRig(): Promise<{ h: Harness; headers: Record<string, string> }> {
    const h = await createHarness();
    h.d1.sql.prepare("UPDATE agents SET source = 'hermes' WHERE id = 'gentle'").run();
    return { h, headers: await session(h) };
  }

  it("rechaza con 409 cambiar el nombre y la fila queda intacta", async () => {
    const { h, headers } = await hermesRig();
    const before = agentRow(h, "gentle");
    expect(before).toMatchObject({ name: "Gentle AI", source: "hermes" });
    const reloadsBefore = reloads(h);

    const res = await send(h, headers, "PATCH", "/api/agents/gentle", { name: "Renombrado a mano" });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: HERMES_MESSAGE });
    expect(agentRow(h, "gentle")).toEqual(before);
    // Sin cambio no se recarga el mundo del WorldRoom.
    expect(reloads(h)).toBe(reloadsBefore);
  });

  it("rechaza con 409 un PATCH que mezcla sprite y estado: no aplica ni el sprite ni el estado ni registra evento", async () => {
    const { h, headers } = await hermesRig();
    const before = agentRow(h, "gentle");
    expect(before).toMatchObject({ state: "working", sprite_palette: "cobalt" });
    const eventsBefore = eventCount(h, "gentle");
    const reloadsBefore = reloads(h);

    const res = await send(h, headers, "PATCH", "/api/agents/gentle", { sprite: { palette: "violet" }, state: "idle" });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: HERMES_MESSAGE });
    expect(agentRow(h, "gentle")).toEqual(before);
    expect(eventCount(h, "gentle")).toBe(eventsBefore);
    expect(reloads(h)).toBe(reloadsBefore);
  });
});

describe("Capacidad de los pisos: un piso lleno no admite más agentes", () => {
  // 'dokploy-01-management' tiene capacidad 2 y el seed le pone un agente ('planner').
  const FULL_FLOOR = "dokploy-01-management";
  const FULL_MESSAGE = `El piso ${FULL_FLOOR} está lleno`;

  /** Ocupa la última plaza libre del piso por la API (201) y deja el piso completo. */
  async function fullFloorRig(): Promise<{ h: Harness; headers: Record<string, string>; occupants: string[] }> {
    const h = await createHarness();
    const headers = await session(h);
    const capacity = rows(h, "SELECT capacity FROM floors WHERE id = ?", FULL_FLOOR)[0]?.["capacity"];
    expect(capacity).toBe(2);
    expect(floorAgents(h, FULL_FLOOR)).toEqual(["planner"]);
    const fill = await send(h, headers, "POST", "/api/agents", { id: "ultima-plaza", floorId: FULL_FLOOR, name: "Última plaza" });
    expect(fill.status).toBe(201);
    const occupants = floorAgents(h, FULL_FLOOR);
    expect(occupants).toEqual(["planner", "ultima-plaza"]);
    return { h, headers, occupants };
  }

  it("POST /api/agents en un piso lleno responde 409 y el piso conserva sus agentes", async () => {
    const { h, headers, occupants } = await fullFloorRig();
    const total = rows(h, "SELECT id FROM agents").length;
    const reloadsBefore = reloads(h);

    const res = await send(h, headers, "POST", "/api/agents", { id: "sobrante", floorId: FULL_FLOOR, name: "Sobrante" });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: FULL_MESSAGE });
    expect(floorAgents(h, FULL_FLOOR)).toEqual(occupants);
    expect(agentRow(h, "sobrante")).toBeUndefined();
    expect(rows(h, "SELECT id FROM agents")).toHaveLength(total);
    expect(reloads(h)).toBe(reloadsBefore);
  });

  it("POST /api/agents/:id/move a un piso lleno responde 409 y el agente sigue en su piso original", async () => {
    const { h, headers, occupants } = await fullFloorRig();
    const before = agentRow(h, "cron-bot");
    expect(before).toMatchObject({ floor_id: "dokploy-01-bar" });
    const reloadsBefore = reloads(h);

    const res = await send(h, headers, "POST", "/api/agents/cron-bot/move", { floorId: FULL_FLOOR });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: FULL_MESSAGE });
    expect(agentRow(h, "cron-bot")).toEqual(before);
    expect(floorAgents(h, FULL_FLOOR)).toEqual(occupants);
    expect(floorAgents(h, "dokploy-01-bar")).toEqual(["cron-bot"]);
    expect(reloads(h)).toBe(reloadsBefore);
  });
});
