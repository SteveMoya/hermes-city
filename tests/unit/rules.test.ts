// Reglas de alerta del Worker (worker/src/rules.ts): disparo, resolución y umbrales exactos.
import { describe, expect, it } from "vitest";
import type { Alert } from "../../src/lib/protocol";
import type { Agent, Building, BuildingMetrics, World } from "../../src/lib/types";
import {
  AGENT_ERROR_MAX_MS,
  HEARTBEAT_MAX_MS,
  alertKey,
  buildingStateChanges,
  deriveBuildingState,
  desiredAlerts,
  evaluateRules,
  type NewAlert,
} from "../../worker/src/rules";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

function metrics(partial: Partial<BuildingMetrics> = {}): BuildingMetrics {
  return { cpu: 10, ram: 40, disk: 50, load: 0.5, uptimeDays: 3, measuredAt: iso(30_000), ...partial };
}

function agent(partial: Partial<Agent> = {}): Agent {
  return {
    id: "a1",
    name: "Agente",
    role: "rol",
    state: "working",
    model: "m",
    task: null,
    sprite: { pack: "core", palette: "cobalt" },
    tokensToday: 0,
    lastSeenAt: iso(0),
    ...partial,
  };
}

function building(partial: Partial<Building> = {}, agents: Agent[] = []): Building {
  return {
    id: "b1",
    name: "srv",
    host: "h",
    provider: "p",
    region: "r",
    os: "o",
    state: "healthy",
    skin: { facadeColor: "#000000", accentColor: "#ffffff", timeOfDay: "night" },
    position: { x: 0, z: 0 },
    metrics: metrics(),
    floors: [{ id: "f1", name: "piso", kind: "infra", position: 0, capacity: 3, agents }],
    ...partial,
  };
}

function world(...buildings: Building[]): World {
  return { id: "w", name: "Mundo", ownerId: "o", buildings };
}

function open(candidate: NewAlert, id = "al-1"): Alert {
  return { ...candidate, id, createdAt: iso(60_000), resolvedAt: null };
}

const ctx = (errorSince: Record<string, string> = {}) => ({ now: NOW, errorSince });
const rules = (w: World, errorSince: Record<string, string> = {}) => desiredAlerts(w, ctx(errorSince)).map((a) => a.rule);

describe("disk_high", () => {
  it("no dispara con 90 % exacto (umbral estricto)", () => {
    expect(rules(world(building({ metrics: metrics({ disk: 90 }) })))).not.toContain("disk_high");
  });
  it("dispara como critical por encima del 90 %", () => {
    const [alert] = desiredAlerts(world(building({ metrics: metrics({ disk: 90.1 }) })), ctx());
    expect(alert).toMatchObject({ rule: "disk_high", severity: "critical", buildingId: "b1", agentId: null });
    expect(alert?.message).toContain("90.1 %");
  });
  it("se resuelve cuando el disco baja", () => {
    const high = world(building({ metrics: metrics({ disk: 95 }) }));
    const created = evaluateRules(high, [], ctx()).create;
    expect(created).toHaveLength(1);
    const alert = open(created[0] as NewAlert);
    const low = world(building({ metrics: metrics({ disk: 70 }) }));
    expect(evaluateRules(low, [alert], ctx())).toEqual({ create: [], resolve: ["al-1"] });
  });
  it("no duplica una alerta ya abierta", () => {
    const high = world(building({ metrics: metrics({ disk: 95 }) }));
    const alert = open(evaluateRules(high, [], ctx()).create[0] as NewAlert);
    expect(evaluateRules(high, [alert], ctx())).toEqual({ create: [], resolve: [] });
  });
});

describe("ram_high", () => {
  it("no dispara con 90 % exacto", () => {
    expect(rules(world(building({ metrics: metrics({ ram: 90 }) })))).not.toContain("ram_high");
  });
  it("dispara como warning por encima del 90 % y se resuelve al bajar", () => {
    const [alert] = desiredAlerts(world(building({ metrics: metrics({ ram: 91 }) })), ctx());
    expect(alert).toMatchObject({ rule: "ram_high", severity: "warning" });
    const resolved = evaluateRules(world(building({ metrics: metrics({ ram: 50 }) })), [open(alert as NewAlert)], ctx());
    expect(resolved.resolve).toEqual(["al-1"]);
  });
});

describe("agent_error", () => {
  const erroring = (since: string) => world(building({}, [agent({ state: "error", lastSeenAt: since })]));

  it("no dispara con 15 min exactos", () => {
    expect(rules(erroring(iso(AGENT_ERROR_MAX_MS)))).not.toContain("agent_error");
  });
  it("dispara como warning pasado el minuto 15", () => {
    const [alert] = desiredAlerts(erroring(iso(AGENT_ERROR_MAX_MS + 1)), ctx());
    expect(alert).toMatchObject({ rule: "agent_error", severity: "warning", agentId: "a1", buildingId: "b1" });
  });
  it("usa errorSince antes que lastSeenAt", () => {
    const w = erroring(iso(0)); // visto ahora mismo…
    expect(rules(w, { a1: iso(20 * 60_000) })).toContain("agent_error"); // …pero en error desde hace 20 min
    expect(rules(world(building({}, [agent({ state: "error", lastSeenAt: iso(60 * 60_000) })])), { a1: iso(60_000) })).not.toContain(
      "agent_error",
    );
  });
  it("se resuelve cuando el agente sale de error", () => {
    const alert = open(desiredAlerts(erroring(iso(AGENT_ERROR_MAX_MS + 60_000)), ctx())[0] as NewAlert);
    const recovered = world(building({}, [agent({ state: "working" })]));
    expect(evaluateRules(recovered, [alert], ctx()).resolve).toEqual(["al-1"]);
  });
});

describe("heartbeat_missing", () => {
  it("no dispara con 2 min exactos desde la última medición", () => {
    expect(rules(world(building({ metrics: metrics({ measuredAt: iso(HEARTBEAT_MAX_MS) }) })))).not.toContain("heartbeat_missing");
  });
  it("dispara como critical pasados 2 min", () => {
    const [alert] = desiredAlerts(world(building({ metrics: metrics({ measuredAt: iso(HEARTBEAT_MAX_MS + 1) }) })), ctx());
    expect(alert).toMatchObject({ rule: "heartbeat_missing", severity: "critical" });
  });
  it("no aplica a servidores que nunca tuvieron métricas (sin telemetría)", () => {
    expect(rules(world(building({ metrics: null })))).toEqual([]);
  });
  it("se resuelve con una métrica nueva", () => {
    const stale = world(building({ metrics: metrics({ measuredAt: iso(10 * 60_000) }) }));
    const alert = open(desiredAlerts(stale, ctx())[0] as NewAlert);
    expect(evaluateRules(world(building()), [alert], ctx()).resolve).toEqual(["al-1"]);
  });
});

describe("estado derivado del servidor", () => {
  it("healthy sin alertas", () => {
    expect(deriveBuildingState(building({ state: "warning" }), [])).toBe("healthy");
  });
  it("prioridad offline > critical > warning", () => {
    const b = building();
    const mk = (rule: Alert["rule"], severity: Alert["severity"], id: string): Alert =>
      open({ rule, severity, buildingId: "b1", agentId: null, message: "x" }, id);
    expect(deriveBuildingState(b, [mk("ram_high", "warning", "1")])).toBe("warning");
    expect(deriveBuildingState(b, [mk("ram_high", "warning", "1"), mk("disk_high", "critical", "2")])).toBe("critical");
    expect(deriveBuildingState(b, [mk("disk_high", "critical", "2"), mk("heartbeat_missing", "critical", "3")])).toBe("offline");
  });
  it("sin telemetría conserva el estado guardado", () => {
    expect(deriveBuildingState(building({ metrics: null, state: "warning" }), [])).toBe("warning");
  });
  it("connector offline => offline aunque no haya métricas (p. ej. tras reiniciar el Durable Object)", () => {
    const connector = { id: "c1", status: "offline" as const, version: null, hostname: null, lastHeartbeatAt: null, terminalEnabled: false };
    expect(deriveBuildingState(building({ metrics: null, state: "healthy", connector }), [])).toBe("offline");
  });
  it("connector offline => offline aunque la última métrica sea reciente", () => {
    const connector = { id: "c1", status: "offline" as const, version: null, hostname: null, lastHeartbeatAt: null, terminalEnabled: false };
    expect(deriveBuildingState(building({ state: "healthy", connector }), [])).toBe("offline");
  });
  it("connector online sin métricas conserva el estado guardado", () => {
    const connector = { id: "c1", status: "online" as const, version: null, hostname: null, lastHeartbeatAt: iso(1_000), terminalEnabled: false };
    expect(deriveBuildingState(building({ metrics: null, state: "warning", connector }), [])).toBe("warning");
  });
  it("ignora alertas resueltas o de otros servidores", () => {
    const other = open({ rule: "disk_high", severity: "critical", buildingId: "b2", agentId: null, message: "x" });
    const resolved = { ...open({ rule: "disk_high", severity: "critical", buildingId: "b1", agentId: null, message: "x" }, "r"), resolvedAt: iso(0) };
    expect(deriveBuildingState(building(), [other, resolved])).toBe("healthy");
  });
  it("buildingStateChanges solo devuelve diferencias", () => {
    const w = world(building({ state: "healthy" }), building({ id: "b2", state: "healthy", metrics: metrics({ disk: 99 }) }));
    const alerts = evaluateRules(w, [], ctx()).create.map((a, i) => open(a, `n${i}`));
    expect(buildingStateChanges(w, alerts)).toEqual([{ buildingId: "b2", state: "critical" }]);
  });
});

describe("determinismo", () => {
  it("mismo mundo y mismo now → mismo resultado", () => {
    const w = world(building({ metrics: metrics({ disk: 95, ram: 95, measuredAt: iso(5 * 60_000) }) }, [agent({ state: "error", lastSeenAt: iso(3_600_000) })]));
    expect(desiredAlerts(w, ctx())).toEqual(desiredAlerts(w, ctx()));
    expect(desiredAlerts(w, ctx()).map(alertKey).sort()).toEqual(
      ["agent_error|b1|a1", "disk_high|b1|", "heartbeat_missing|b1|", "ram_high|b1|"].sort(),
    );
  });
});
