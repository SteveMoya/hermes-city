// T16: proyección pública (worker/src/public-world.ts). Lista blanca: el resultado se CONSTRUYE
// copiando solo los campos del contrato; un mundo lleno de centinelas no debe filtrar ninguno.
import { describe, expect, it } from "vitest";
import { PUBLIC_AGENT_STATES, type WorldSnapshot } from "../../src/lib/protocol";
import type { Agent, AgentState, Building, Floor } from "../../src/lib/types";
import { projectPublicWorld } from "../../worker/src/public-world";

const SECRET = "secreto-de-proyeccion-de-prueba";

function agent(id: string, state: AgentState, extra: Partial<Agent> = {}): Agent {
  return {
    id,
    name: "SECRET_NAME_AGENT",
    role: "SECRET_ROLE",
    state,
    model: "SECRET_MODEL",
    task: "SECRET_TASK",
    sprite: { pack: "office", palette: "cobalt" },
    tokensToday: 987654,
    lastSeenAt: "2026-11-26T10:11:12.000Z",
    source: "hermes",
    ...extra,
  };
}

function floor(id: string, position: number, agents: Agent[]): Floor {
  return { id, name: "SECRET_NAME_FLOOR", kind: "workspace", position, capacity: 4, agents };
}

function building(id: string, floors: Floor[], extra: Partial<Building> = {}): Building {
  return {
    id,
    name: "SECRET_NAME_BUILDING",
    host: "SECRET_HOST 10.1.2.3",
    provider: "SECRET_PROVIDER",
    region: "SECRET_REGION",
    os: "SECRET_OS",
    state: "healthy",
    skin: { facadeColor: "#112233", accentColor: "#445566", timeOfDay: "night", style: "neon" },
    position: { x: 31337, z: 4242 },
    metrics: { cpu: 91.5, ram: 77.7, disk: 66.6, load: 5.5, uptimeDays: 123, measuredAt: "2026-11-26T10:00:00.000Z" },
    floors,
    connector: { id: "SECRET_CONNECTOR_ID", status: "online", version: "SECRET_VERSION", hostname: "SECRET_CONNECTOR_HOST", lastHeartbeatAt: "2026-11-26T10:00:00.000Z", terminalEnabled: true },
    ...extra,
  };
}

function sentinelWorld(): WorldSnapshot {
  return {
    id: "SECRET_WORLD_ID",
    name: "SECRET_WORLD_NAME",
    ownerId: "SECRET_OWNER",
    alerts: [
      { id: "SECRET_ALERT_ID", buildingId: "real-b1", agentId: "real-a1", rule: "disk_high", severity: "critical", message: "SECRET_ALERT_MESSAGE", createdAt: "2026-11-26T09:00:00.000Z", resolvedAt: null },
    ],
    buildings: [
      building("real-b1", [
        floor("real-f1", 1, [agent("real-a2", "thinking"), agent("real-a3", "error")]),
        floor("real-f0", 0, [agent("real-a1", "working"), agent("real-a4", "offline"), agent("real-a5", "idle")]),
      ]),
      building("real-b2", [floor("real-f2", 0, [])], { state: "offline", skin: { facadeColor: "#aaaaaa", accentColor: "#bbbbbb", timeOfDay: "day" } }),
    ],
  };
}

const SENTINELS = [
  "SECRET_",
  "real-b1",
  "real-b2",
  "real-f0",
  "real-f1",
  "real-f2",
  "real-a1",
  "real-a2",
  "real-a3",
  "real-a4",
  "real-a5",
  "10.1.2.3",
  "987654",
  "91.5",
  "31337",
  "4242",
  "disk_high",
  "2026-11-26",
  "online\":\"",
  "hermes",
  "tokensToday",
  "connector",
  "metrics",
  "alerts",
  "resolvedAt",
  "lastSeenAt",
  "model",
  "task",
  "host",
  "provider",
  "position\":{",
];

describe("projectPublicWorld: ningún dato sensible sale (centinelas)", () => {
  it("JSON.stringify del resultado no contiene ningún centinela", async () => {
    const json = JSON.stringify(await projectPublicWorld(sentinelWorld(), SECRET));
    for (const sentinel of SENTINELS) expect(json, `filtra "${sentinel}"`).not.toContain(sentinel);
    // y tampoco las claves de un mundo normal que no están en el contrato
    for (const key of ["\"name\"", "\"role\"", "\"state\":\"healthy\"", "\"worldId\"", "\"ownerId\""]) expect(json).not.toContain(key);
  });

  it("es una proyección nueva: no comparte objetos con el origen ni lo muta", async () => {
    const world = sentinelWorld();
    const before = JSON.stringify(world);
    const result = await projectPublicWorld(world, SECRET);
    expect(JSON.stringify(world)).toBe(before);
    const sourceBuilding = world.buildings[0] as Building;
    const out = result.buildings[0];
    expect(out?.skin).not.toBe(sourceBuilding.skin);
    expect(out?.floors[0]?.agents[0]?.sprite).not.toBe(sourceBuilding.floors[1]?.agents[0]?.sprite);
  });

  it("un campo nuevo e inesperado en el origen (p. ej. secret) no se copia", async () => {
    const world = sentinelWorld();
    const b = world.buildings[0] as Building & Record<string, unknown>;
    b["apiToken"] = "SECRET_TOKEN_NEW";
    (b.floors[0] as Floor & Record<string, unknown>)["notes"] = "SECRET_NOTES";
    (b.floors[0]?.agents[0] as Agent & Record<string, unknown>)["email"] = "SECRET_EMAIL";
    (b.skin as unknown as Record<string, unknown>)["logoUrl"] = "SECRET_LOGO";
    ((b.floors[0]?.agents[0] as Agent).sprite as unknown as Record<string, unknown>)["owner"] = "SECRET_SPRITE_OWNER";
    expect(JSON.stringify(await projectPublicWorld(world, SECRET))).not.toContain("SECRET_");
  });
});

describe("projectPublicWorld: conjunto exacto de claves en cada nivel (lista blanca)", () => {
  it("si alguien añade un campo al contrato, esta prueba falla", async () => {
    const result = await projectPublicWorld(sentinelWorld(), SECRET);
    expect(Object.keys(result).sort()).toEqual(["buildings"]);
    for (const b of result.buildings) {
      expect(Object.keys(b).sort()).toEqual(["floors", "id", "label", "online", "skin"]);
      expect(Object.keys(b.skin).sort()).toEqual(b.skin.style === undefined ? ["accentColor", "facadeColor", "timeOfDay"] : ["accentColor", "facadeColor", "style", "timeOfDay"]);
      for (const f of b.floors) {
        expect(Object.keys(f).sort()).toEqual(["agents", "capacity", "id", "kind", "position"]);
        for (const a of f.agents) {
          expect(Object.keys(a).sort()).toEqual(["id", "sprite", "state"]);
          expect(Object.keys(a.sprite).sort()).toEqual(["pack", "palette"]);
        }
      }
    }
    expect(result.buildings[0] && Object.keys(result.buildings[0].skin).sort()).toEqual(["accentColor", "facadeColor", "style", "timeOfDay"]);
    expect(result.buildings[1] && Object.keys(result.buildings[1].skin).sort()).toEqual(["accentColor", "facadeColor", "timeOfDay"]);
  });
});

describe("projectPublicWorld: valores", () => {
  it("estados: thinking→working, error→idle, offline→offline, idle→idle, working→working", async () => {
    const result = await projectPublicWorld(sentinelWorld(), SECRET);
    const floors = result.buildings[0]?.floors ?? [];
    // pisos ordenados por posición (el origen venía 1, 0)
    expect(floors.map((f) => f.position)).toEqual([0, 1]);
    expect(floors[0]?.agents.map((a) => a.state)).toEqual(["working", "offline", "idle"]);
    expect(floors[1]?.agents.map((a) => a.state)).toEqual(["working", "idle"]);
    for (const a of floors.flatMap((f) => f.agents)) expect(PUBLIC_AGENT_STATES).toContain(a.state);
  });

  it("sprite {pack, palette}, kind/position/capacity y skin tal cual", async () => {
    const result = await projectPublicWorld(sentinelWorld(), SECRET);
    const b = result.buildings[0];
    expect(b?.skin).toEqual({ facadeColor: "#112233", accentColor: "#445566", timeOfDay: "night", style: "neon" });
    expect(b?.floors[0]).toMatchObject({ kind: "workspace", position: 0, capacity: 4 });
    expect(b?.floors[0]?.agents[0]?.sprite).toEqual({ pack: "office", palette: "cobalt" });
  });

  it("online = el servidor no está offline; etiquetas Servidor N por orden de creación (orden del origen)", async () => {
    const result = await projectPublicWorld(sentinelWorld(), SECRET);
    expect(result.buildings.map((b) => b.label)).toEqual(["Servidor 1", "Servidor 2"]);
    expect(result.buildings.map((b) => b.online)).toEqual([true, false]);
    for (const state of ["healthy", "warning", "critical"] as const) {
      const w = sentinelWorld();
      (w.buildings[0] as Building).state = state;
      expect((await projectPublicWorld(w, SECRET)).buildings[0]?.online).toBe(true);
    }
  });

  it("las etiquetas no dependen del nombre ni del id (no revelan nada)", async () => {
    const w = sentinelWorld();
    (w.buildings[0] as Building).name = "Servidor de Steve";
    const result = await projectPublicWorld(w, SECRET);
    expect(JSON.stringify(result)).not.toContain("Steve");
  });

  it("mundo vacío → {buildings: []}", async () => {
    const w = sentinelWorld();
    w.buildings = [];
    expect(await projectPublicWorld(w, SECRET)).toEqual({ buildings: [] });
  });
});

describe("projectPublicWorld: ids opacos", () => {
  const HEX16 = /^[0-9a-f]{16}$/;

  it("16 hex, estables entre llamadas y distintos entre tipos (edificio/piso/agente)", async () => {
    const a = await projectPublicWorld(sentinelWorld(), SECRET);
    const b = await projectPublicWorld(sentinelWorld(), SECRET);
    expect(a).toEqual(b);
    const ids = a.buildings.flatMap((x) => [x.id, ...x.floors.flatMap((f) => [f.id, ...f.agents.map((g) => g.id)])]);
    for (const id of ids) expect(id).toMatch(HEX16);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("un mismo id real con tipos distintos no colisiona", async () => {
    const w: WorldSnapshot = {
      ...sentinelWorld(),
      buildings: [building("same", [floor("same", 0, [agent("same", "idle")])])],
    };
    const r = await projectPublicWorld(w, SECRET);
    const b = r.buildings[0];
    const f = b?.floors[0];
    const g = f?.agents[0];
    expect(new Set([b?.id, f?.id, g?.id]).size).toBe(3);
  });

  it("dependen del secreto: otro secreto, otros ids", async () => {
    const a = await projectPublicWorld(sentinelWorld(), SECRET);
    const b = await projectPublicWorld(sentinelWorld(), `${SECRET}-otro`);
    expect(a.buildings[0]?.id).not.toBe(b.buildings[0]?.id);
  });

  it("no son derivables sin el secreto: no coinciden con un hash simple del id real", async () => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("building:real-b1")));
    const naive = [...digest].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 16);
    const result = await projectPublicWorld(sentinelWorld(), SECRET);
    expect(result.buildings[0]?.id).not.toBe(naive);
  });
});
