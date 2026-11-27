// T16 (punto 7): gestión de servidores por el administrador. POST/PATCH aceptan skin.style (solo los
// BUILDING_STYLES) y pisos iniciales; DELETE corta los sockets de sus connectors ANTES de borrar,
// cascada de pisos/agentes/métricas/alertas/connectors, conserva la auditoría y avisa al WorldRoom.
import { describe, expect, it } from "vitest";
import { BUILDING_STYLES } from "../../src/lib/types";
import { D1WorldRepository } from "../../worker/src/db";
import { sha256Hex } from "../../worker/src/crypto";
import { SESSION_COOKIE } from "../../worker/src/session";
import { createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";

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

async function world(h: Harness) {
  const w = await new D1WorldRepository(h.d1.db).getWorld("demo");
  if (!w) throw new Error("sin mundo");
  return w;
}

describe("POST /api/buildings: estilo y pisos iniciales", () => {
  it("crea el edificio con skin.style y los pisos de la plantilla en posiciones 0..n-1", async () => {
    const h = await createHarness();
    const headers = await session(h);
    const res = await h.request(`${ORIGIN}/api/buildings`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Servidor nuevo",
        host: "10.0.0.9",
        provider: "Hetzner",
        skin: { facadeColor: "#112233", accentColor: "#AABBCC", timeOfDay: "day", style: "datacenter" },
        floors: [
          { name: "Sala de máquinas", kind: "infra" },
          { name: "Taller", kind: "workspace", capacity: 5 },
          { name: "Bar", kind: "bar", capacity: 2 },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const building = (await world(h)).buildings.find((b) => b.id === id);
    expect(building).toMatchObject({ name: "Servidor nuevo", host: "10.0.0.9", provider: "Hetzner", skin: { facadeColor: "#112233", accentColor: "#AABBCC", timeOfDay: "day", style: "datacenter" } });
    expect(building?.floors.map((f) => [f.name, f.kind, f.position, f.capacity])).toEqual([
      ["Sala de máquinas", "infra", 0, 3],
      ["Taller", "workspace", 1, 5],
      ["Bar", "bar", 2, 2],
    ]);
    expect(h.room.calls["flushPending"]).toHaveLength(1);
    expect(h.room.calls["reloadFromStore"]).toHaveLength(1);
  });

  it("sin skin.style el edificio queda sin estilo (la escena elige uno) y sin pisos si no se piden", async () => {
    const h = await createHarness();
    const res = await h.request(`${ORIGIN}/api/buildings`, { method: "POST", headers: await session(h), body: JSON.stringify({ name: "Vacío" }) });
    const { id } = (await res.json()) as { id: string };
    const building = (await world(h)).buildings.find((b) => b.id === id);
    expect(building?.skin).toEqual({ facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "night" });
    expect(building?.floors).toEqual([]);
  });

  it.each(BUILDING_STYLES)("acepta el estilo %s", async (style) => {
    const h = await createHarness();
    const res = await h.request(`${ORIGIN}/api/buildings`, { method: "POST", headers: await session(h), body: JSON.stringify({ name: "S", skin: { style } }) });
    expect(res.status).toBe(201);
  });

  it.each([
    ["estilo desconocido", { name: "S", skin: { style: "gothic" } }],
    ["estilo no es texto", { name: "S", skin: { style: 3 } }],
    ["estilo con mayúsculas", { name: "S", skin: { style: "Glass" } }],
    ["pisos no es un array", { name: "S", floors: "infra" }],
    ["piso sin nombre", { name: "S", floors: [{ kind: "infra" }] }],
    ["piso con kind inválido", { name: "S", floors: [{ name: "x", kind: "sauna" }] }],
    ["piso con capacidad inválida", { name: "S", floors: [{ name: "x", kind: "bar", capacity: 0 }] }],
    ["demasiados pisos", { name: "S", floors: Array.from({ length: 21 }, (_, i) => ({ name: `p${i}`, kind: "bar" })) }],
    ["piso no es objeto", { name: "S", floors: [7] }],
  ])("rechaza %s con 400 y no crea nada", async (_name, body) => {
    const h = await createHarness();
    const before = rows(h, "SELECT COUNT(*) AS n FROM buildings")[0]?.["n"];
    const res = await h.request(`${ORIGIN}/api/buildings`, { method: "POST", headers: await session(h), body: JSON.stringify(body) });
    expect(res.status).toBe(400);
    expect(rows(h, "SELECT COUNT(*) AS n FROM buildings")[0]?.["n"]).toBe(before);
  });

  it("si falla la inserción de un piso no queda un edificio a medias (atómico)", async () => {
    const h = await createHarness();
    const headers = await session(h);
    h.d1.sql.exec("CREATE TRIGGER boom BEFORE INSERT ON floors WHEN NEW.name = 'BOOM' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const res = await h.request(`${ORIGIN}/api/buildings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "atomico", name: "S", floors: [{ name: "ok", kind: "bar" }, { name: "BOOM", kind: "bar" }] }),
    });
    expect(res.status).toBe(500);
    expect(rows(h, "SELECT id FROM buildings WHERE id = 'atomico'")).toEqual([]);
    expect(rows(h, "SELECT id FROM floors WHERE building_id = 'atomico'")).toEqual([]);
  });
});

describe("PATCH /api/buildings/:id: estilo", () => {
  it("cambia el estilo y lo persiste; uno inválido → 400 sin cambios", async () => {
    const h = await createHarness();
    const headers = await session(h);
    const ok = await h.request(`${ORIGIN}/api/buildings/dokploy-01`, { method: "PATCH", headers, body: JSON.stringify({ skin: { style: "eco" } }) });
    expect(ok.status).toBe(200);
    expect((await world(h)).buildings.find((b) => b.id === "dokploy-01")?.skin).toMatchObject({ style: "eco", facadeColor: "#35435F" });
    const bad = await h.request(`${ORIGIN}/api/buildings/dokploy-01`, { method: "PATCH", headers, body: JSON.stringify({ skin: { style: "gothic" } }) });
    expect(bad.status).toBe(400);
    expect((await world(h)).buildings.find((b) => b.id === "dokploy-01")?.skin.style).toBe("eco");
    const otherPatch = await h.request(`${ORIGIN}/api/buildings/dokploy-01`, { method: "PATCH", headers, body: JSON.stringify({ skin: { accentColor: "#FFFFFF" } }) });
    expect(otherPatch.status).toBe(200);
    expect((await world(h)).buildings.find((b) => b.id === "dokploy-01")?.skin.style).toBe("eco");
  });
});

describe("DELETE /api/buildings/:id", () => {
  async function withConnector(h: Harness): Promise<string> {
    const secretHash = await sha256Hex("s".repeat(43));
    h.d1.sql
      .prepare("INSERT INTO connectors (id, building_id, token_hash, status, secret_hash, created_at, terminal_enabled) VALUES ('conn-1', 'dokploy-01', 'th', 'online', ?, '2026-11-26T12:00:00Z', 1)")
      .run(secretHash);
    return "conn-1";
  }

  it("corta los sockets de sus connectors ANTES de borrar y cascada pisos, agentes, métricas, alertas y connectors; conserva la auditoría", async () => {
    const h = await createHarness();
    const headers = await session(h);
    await withConnector(h);
    h.d1.sql
      .prepare("INSERT INTO alerts (id, building_id, agent_id, rule, severity, message, created_at) VALUES ('al-1', 'dokploy-01', NULL, 'disk_high', 'critical', 'Disco', '2026-11-26T12:00:00Z')")
      .run();
    h.d1.sql
      .prepare("INSERT INTO audit_log (id, building_id, session_id, actor, kind, mode, created_at) VALUES ('old-audit', 'dokploy-01', NULL, 'steve', 'connector.register', NULL, '2026-11-26T11:00:00Z')")
      .run();
    // Orden observable: el aviso de cierre de sockets llega al DO antes que la recarga posterior al borrado.
    const timeline: string[] = [];
    const room = h.room.calls;
    const order = new Proxy(room, {
      set(target, key, value: unknown[][]) {
        timeline.push(String(key));
        target[String(key)] = value;
        return true;
      },
    });
    h.room.calls = order;

    const res = await h.request(`${ORIGIN}/api/buildings/dokploy-01`, { method: "DELETE", headers });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");

    expect(h.room.calls["buildingDeleting"]).toEqual([["dokploy-01", ["conn-1"]]]);
    expect(timeline.indexOf("buildingDeleting")).toBeGreaterThanOrEqual(0);
    expect(timeline.indexOf("buildingDeleting")).toBeLessThan(timeline.indexOf("reloadFromStore"));
    expect(h.room.calls["reloadFromStore"]).toHaveLength(1);

    for (const table of ["buildings", "floors", "agents", "alerts", "connectors", "building_metrics", "connector_tokens"]) {
      const column = table === "buildings" ? "id" : table === "agents" ? "floor_id" : "building_id";
      const where = table === "agents" ? "floor_id LIKE 'dokploy-01-%'" : `${column} = 'dokploy-01'`;
      expect(rows(h, `SELECT 1 FROM ${table} WHERE ${where}`), table).toEqual([]);
    }
    // Los demás edificios siguen intactos.
    expect(rows(h, "SELECT id FROM buildings ORDER BY id").map((r) => r["id"])).toEqual(["hermes-local", "workers-edge"]);

    const audit = rows(h, "SELECT id, kind, actor, building_id FROM audit_log WHERE building_id = 'dokploy-01' ORDER BY rowid");
    expect(audit.map((r) => r["id"])).toContain("old-audit");
    expect(audit.filter((r) => r["kind"] === "connector.revoke")).toHaveLength(1);
    expect(audit.filter((r) => r["kind"] === "building.delete")).toEqual([expect.objectContaining({ actor: "steve" })]);
  });

  it("tras el borrado, el secreto del connector ya no abre /ws/connector (401)", async () => {
    const h = await createHarness();
    await withConnector(h);
    const secret = "s".repeat(43);
    const before = await h.request(`${ORIGIN}/ws/connector`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${secret}` } });
    expect(before.status).toBe(200); // el stub del DO acepta: el Worker autenticó
    await h.request(`${ORIGIN}/api/buildings/dokploy-01`, { method: "DELETE", headers: await session(h) });
    const after = await h.request(`${ORIGIN}/ws/connector`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${secret}` } });
    expect(after.status).toBe(401);
  });

  it("edificio sin connector: borra y avisa igualmente (lista vacía)", async () => {
    const h = await createHarness();
    const res = await h.request(`${ORIGIN}/api/buildings/workers-edge`, { method: "DELETE", headers: await session(h) });
    expect(res.status).toBe(204);
    expect(h.room.calls["buildingDeleting"]).toEqual([["workers-edge", []]]);
    expect(h.room.calls["reloadFromStore"]).toHaveLength(1);
  });

  it("inexistente → 404 sin tocar el DO ni la auditoría", async () => {
    const h = await createHarness();
    const headers = await session(h);
    h.room.calls = {};
    const before = rows(h, "SELECT COUNT(*) AS n FROM audit_log")[0]?.["n"];
    const res = await h.request(`${ORIGIN}/api/buildings/no-existe`, { method: "DELETE", headers });
    expect(res.status).toBe(404);
    expect(h.room.calls["buildingDeleting"]).toBeUndefined();
    expect(rows(h, "SELECT COUNT(*) AS n FROM audit_log")[0]?.["n"]).toBe(before);
  });

  it("sin sesión → 401 y no se borra nada", async () => {
    const h = await createHarness();
    const res = await h.request(`${ORIGIN}/api/buildings/dokploy-01`, { method: "DELETE", headers: { "X-AC-Client": "web", Origin: ORIGIN } });
    expect(res.status).toBe(401);
    expect(rows(h, "SELECT id FROM buildings")).toHaveLength(3);
    expect(h.room.calls).toEqual({});
  });
});
