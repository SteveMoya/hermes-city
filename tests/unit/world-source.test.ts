// Pruebas del reductor y la validación de la capa worldSource (S2, S3).
import { describe, expect, it } from "vitest";
import { countAlerts, demoWorld } from "../../src/data/demo-world";
import type { Alert, ServerMessage, WorldSnapshot } from "../../src/lib/protocol";
import type { ConnectorInfo } from "../../src/lib/types";
import {
  applyServerMessage,
  backoffDelay,
  createDemoSource,
  deriveDemoAlerts,
  openAlerts,
  parseConnectorInfo,
  parseServerMessage,
  parseWorldSnapshot,
  resolveSourceKind,
  websocketUrl,
} from "../../src/lib/world-source";

const AT = "2026-11-26T12:00:00.000Z";

/** Connector público de prueba (Fase 3): sin secretos, como lo sirve el Worker. */
const CONNECTOR = {
  id: "conn-1",
  status: "online",
  version: "0.3.0",
  hostname: "workstation",
  lastHeartbeatAt: AT,
  terminalEnabled: false,
} as const satisfies ConnectorInfo;

/** Copia profunda congelada: cualquier mutación del reductor lanza en modo estricto. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function baseWorld(): WorldSnapshot {
  const alert: Alert = {
    id: "a-1",
    buildingId: "dokploy-01",
    agentId: null,
    rule: "disk_high",
    severity: "warning",
    message: "disco al 91 %",
    createdAt: AT,
    resolvedAt: null,
  };
  const copy: WorldSnapshot = { ...structuredClone(demoWorld), alerts: [alert] };
  return deepFreeze(copy);
}

function findAgent(world: WorldSnapshot, agentId: string) {
  for (const b of world.buildings) for (const f of b.floors) for (const a of f.agents) if (a.id === agentId) return a;
  return undefined;
}

describe("applyServerMessage", () => {
  it("snapshot sustituye el mundo completo", () => {
    const world = baseWorld();
    const next: WorldSnapshot = { ...structuredClone(demoWorld), name: "Otra", alerts: [] };
    expect(applyServerMessage(world, { type: "snapshot", world: next })).toBe(next);
  });

  it("agent.state actualiza estado, tarea y lastSeenAt sin mutar", () => {
    const world = baseWorld();
    const before = JSON.stringify(world);
    const out = applyServerMessage(world, { type: "agent.state", agentId: "roxy", state: "error", task: null, at: AT });
    expect(out).not.toBe(world);
    expect(findAgent(out, "roxy")).toMatchObject({ state: "error", task: null, lastSeenAt: AT });
    expect(JSON.stringify(world)).toBe(before);
    // Se comparten las ramas no tocadas (otro edificio).
    const untouched = world.buildings.find((b) => !b.floors.some((f) => f.agents.some((a) => a.id === "roxy")));
    expect(untouched && out.buildings.includes(untouched)).toBe(true);
    expect(out.alerts).toBe(world.alerts);
  });

  it("agent.state con id desconocido devuelve la misma referencia", () => {
    const world = baseWorld();
    expect(applyServerMessage(world, { type: "agent.state", agentId: "nadie", state: "idle", task: null, at: AT })).toBe(world);
  });

  it("metrics sustituye las métricas del edificio", () => {
    const world = baseWorld();
    const metrics = { cpu: 12, ram: 34, disk: 56, load: 0.5, uptimeDays: 3, measuredAt: AT };
    const out = applyServerMessage(world, { type: "metrics", buildingId: "dokploy-01", metrics, at: AT });
    const building = out.buildings.find((b) => b.id === "dokploy-01");
    expect(building?.metrics).toEqual(metrics);
    expect(world.buildings.find((b) => b.id === "dokploy-01")?.metrics?.cpu).toBe(38);
  });

  it("metrics sin measuredAt se ignora (S3: nada de métricas inventadas)", () => {
    const world = baseWorld();
    // Mensaje mal formado que se salta el tipo: simula un servidor que no cumple el contrato.
    const raw: unknown = { type: "metrics", buildingId: "dokploy-01", metrics: { cpu: 1, ram: 2, disk: 3, load: 0, uptimeDays: 1 }, at: AT };
    expect(parseServerMessage(raw)).toBeNull();
    const forced = raw as ServerMessage;
    expect(applyServerMessage(world, forced)).toBe(world);
  });

  it("building.state cambia el estado del servidor", () => {
    const world = baseWorld();
    const out = applyServerMessage(world, { type: "building.state", buildingId: "dokploy-01", state: "critical", at: AT });
    expect(out.buildings.find((b) => b.id === "dokploy-01")?.state).toBe("critical");
    expect(world.buildings.find((b) => b.id === "dokploy-01")?.state).toBe("warning");
  });

  it("alert.created añade o reemplaza por id", () => {
    const world = baseWorld();
    const created: Alert = { ...structuredClone(world.alerts[0]!), id: "a-2", rule: "ram_high", message: "RAM al 95 %" };
    const out = applyServerMessage(world, { type: "alert.created", alert: created });
    expect(out.alerts.map((a) => a.id)).toEqual(["a-1", "a-2"]);
    expect(world.alerts).toHaveLength(1);
    const replaced = applyServerMessage(out, { type: "alert.created", alert: { ...created, severity: "critical" } });
    expect(replaced.alerts).toHaveLength(2);
    expect(replaced.alerts[1]?.severity).toBe("critical");
  });

  it("alert.resolved quita la alerta abierta", () => {
    const world = baseWorld();
    const out = applyServerMessage(world, { type: "alert.resolved", alertId: "a-1" });
    expect(out.alerts).toEqual([]);
    expect(world.alerts).toHaveLength(1);
    expect(applyServerMessage(world, { type: "alert.resolved", alertId: "no-existe" })).toBe(world);
  });

  it("world.changed y pong no cambian el mundo (la fuente vuelve a pedir /api/world)", () => {
    const world = baseWorld();
    expect(applyServerMessage(world, { type: "world.changed", at: AT })).toBe(world);
    expect(applyServerMessage(world, { type: "pong", at: AT })).toBe(world);
  });

  it("connector.status pone, actualiza y quita el connector sin mutar (Fase 3)", () => {
    const world = baseWorld();
    const before = JSON.stringify(world);
    const out = applyServerMessage(world, { type: "connector.status", buildingId: "hermes-local", connector: CONNECTOR, at: AT });
    const building = out.buildings.find((b) => b.id === "hermes-local");
    expect(building?.connector).toEqual(CONNECTOR);
    // Copia: el mundo no comparte el objeto del mensaje.
    expect(building?.connector).not.toBe(CONNECTOR);
    expect(JSON.stringify(world)).toBe(before);
    // Los demás edificios se comparten.
    expect(out.buildings.find((b) => b.id === "dokploy-01")).toBe(world.buildings.find((b) => b.id === "dokploy-01"));

    const revoked = applyServerMessage(out, {
      type: "connector.status",
      buildingId: "hermes-local",
      connector: { ...CONNECTOR, status: "revoked", terminalEnabled: false },
      at: AT,
    });
    expect(revoked.buildings.find((b) => b.id === "hermes-local")?.connector).toMatchObject({ status: "revoked", terminalEnabled: false });

    const removed = applyServerMessage(revoked, { type: "connector.status", buildingId: "hermes-local", connector: null, at: AT });
    expect(removed.buildings.find((b) => b.id === "hermes-local")?.connector).toBeNull();
  });

  it("connector.status idéntico o de un edificio desconocido devuelve la misma referencia", () => {
    const world = applyServerMessage(baseWorld(), { type: "connector.status", buildingId: "hermes-local", connector: CONNECTOR, at: AT });
    expect(applyServerMessage(world, { type: "connector.status", buildingId: "hermes-local", connector: { ...CONNECTOR }, at: AT })).toBe(world);
    expect(applyServerMessage(world, { type: "connector.status", buildingId: "nadie", connector: CONNECTOR, at: AT })).toBe(world);
    // Sin connector y mensaje null: nada que cambiar.
    const plain = baseWorld();
    expect(applyServerMessage(plain, { type: "connector.status", buildingId: "dokploy-01", connector: null, at: AT })).toBe(plain);
  });
});

describe("parseWorldSnapshot conserva el estilo del edificio", () => {
  it("skin.style válido se conserva y uno desconocido se descarta (la escena elige uno estable)", () => {
    const base = JSON.parse(JSON.stringify({ ...demoWorld, alerts: [] })) as { buildings: Array<{ skin: Record<string, unknown> }> };
    const first = base.buildings[0];
    if (!first) throw new Error("demo sin edificios");
    first.skin["style"] = "neon";
    expect(parseWorldSnapshot(base)?.buildings[0]?.skin.style).toBe("neon");
    first.skin["style"] = "estilo-del-futuro";
    const parsed = parseWorldSnapshot(base);
    expect(parsed?.buildings[0]?.skin).not.toHaveProperty("style");
  });
});

describe("parseServerMessage / parseWorldSnapshot", () => {
  it("ignora tipos desconocidos y formas inválidas", () => {
    expect(parseServerMessage({ type: "hola" })).toBeNull();
    expect(parseServerMessage("texto")).toBeNull();
    expect(parseServerMessage({ type: "agent.state", agentId: "roxy", state: "bailando", task: null, at: AT })).toBeNull();
    expect(parseServerMessage({ type: "alert.resolved", alertId: "a-1" })).toEqual({ type: "alert.resolved", alertId: "a-1" });
  });

  it("acepta el mundo demo y descarta métricas sin measuredAt", () => {
    const raw = JSON.parse(JSON.stringify({ ...demoWorld, alerts: [] })) as { buildings: { metrics: unknown }[] };
    const first = raw.buildings[0];
    if (first) first.metrics = { cpu: 1, ram: 2, disk: 3, load: 0, uptimeDays: 1 };
    const parsed = parseWorldSnapshot(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.buildings[0]?.metrics).toBeNull();
    expect(parsed?.buildings).toHaveLength(demoWorld.buildings.length);
  });

  it("rechaza un mundo con un piso de tipo desconocido", () => {
    const raw = JSON.parse(JSON.stringify(demoWorld)) as { buildings: { floors: { kind: string }[] }[] };
    const floor = raw.buildings[0]?.floors[0];
    if (floor) floor.kind = "sotano";
    expect(parseWorldSnapshot(raw)).toBeNull();
  });

  it("connector.status: valida el connector y acepta null", () => {
    expect(parseServerMessage({ type: "connector.status", buildingId: "b1", connector: CONNECTOR, at: AT })).toEqual({
      type: "connector.status",
      buildingId: "b1",
      connector: CONNECTOR,
      at: AT,
    });
    expect(parseServerMessage({ type: "connector.status", buildingId: "b1", connector: null, at: AT })).toEqual({
      type: "connector.status",
      buildingId: "b1",
      connector: null,
      at: AT,
    });
    // Estado desconocido, terminalEnabled no booleano, fecha inválida o sin buildingId → se ignora.
    expect(parseServerMessage({ type: "connector.status", buildingId: "b1", connector: { ...CONNECTOR, status: "hackeado" }, at: AT })).toBeNull();
    expect(parseServerMessage({ type: "connector.status", buildingId: "b1", connector: { ...CONNECTOR, terminalEnabled: "sí" }, at: AT })).toBeNull();
    expect(parseServerMessage({ type: "connector.status", buildingId: "b1", connector: { ...CONNECTOR, lastHeartbeatAt: "ayer" }, at: AT })).toBeNull();
    expect(parseServerMessage({ type: "connector.status", connector: null, at: AT })).toBeNull();
    expect(parseServerMessage({ type: "connector.status", buildingId: "b1", connector: CONNECTOR, at: "no-fecha" })).toBeNull();
  });

  it("parseConnectorInfo nunca deja pasar campos extra (p. ej. secretos)", () => {
    const parsed = parseConnectorInfo({ ...CONNECTOR, secretHash: "abc", token: "t" });
    expect(parsed).toEqual(CONNECTOR);
    expect(Object.keys(parsed ?? {})).not.toContain("secretHash");
  });

  it("el snapshot conserva connector y source de los agentes (Fase 3)", () => {
    const raw = JSON.parse(JSON.stringify({ ...demoWorld, alerts: [] })) as {
      buildings: { id: string; connector?: unknown; floors: { agents: { source?: unknown }[] }[] }[];
    };
    const [first, second, third] = raw.buildings;
    if (!first || !second || !third) throw new Error("el demo debe tener 3 edificios");
    first.connector = { ...CONNECTOR, extra: "x" };
    second.connector = { id: 3 }; // mal formado → sin connector
    const firstAgent = first.floors[0]?.agents[0];
    const secondAgent = first.floors[0]?.agents[1];
    if (firstAgent) firstAgent.source = "hermes";
    if (secondAgent) secondAgent.source = "marciano"; // origen desconocido → se descarta, el mundo sigue
    const parsed = parseWorldSnapshot(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.buildings[0]?.connector).toEqual(CONNECTOR);
    expect(parsed?.buildings[1]?.connector).toBeNull();
    expect(parsed?.buildings[2] && "connector" in parsed.buildings[2]).toBe(false);
    expect(parsed?.buildings[0]?.floors[0]?.agents[0]?.source).toBe("hermes");
    expect(parsed?.buildings[0]?.floors[0]?.agents[1] && "source" in parsed.buildings[0].floors[0].agents[1]).toBe(false);
  });
});

describe("fuente demo y utilidades", () => {
  it("las alertas derivadas coinciden con countAlerts", () => {
    expect(deriveDemoAlerts(demoWorld)).toHaveLength(countAlerts(demoWorld));
  });

  it("createDemoSource emite una vez con estado demo", () => {
    const calls: string[] = [];
    let alerts = -1;
    const stop = createDemoSource().subscribe((world, status) => {
      calls.push(status);
      alerts = openAlerts(world).length;
    });
    stop();
    expect(calls).toEqual(["demo"]);
    expect(alerts).toBe(countAlerts(demoWorld));
  });

  it("resolveSourceKind: en una build de API la query no puede forzar el demo; en otras, query > env > demo", () => {
    expect(resolveSourceKind(undefined, "")).toBe("demo");
    expect(resolveSourceKind("api", "")).toBe("api");
    // Producción (PUBLIC_WORLD_SOURCE=api): ?source=demo se ignora (T18-4).
    expect(resolveSourceKind("api", "?source=demo")).toBe("api");
    expect(resolveSourceKind("api", "?source=x")).toBe("api");
    // Desarrollo: la query sigue pudiendo elegir la fuente.
    expect(resolveSourceKind("demo", "?source=api")).toBe("api");
    expect(resolveSourceKind("otro", "?source=api")).toBe("api");
    expect(resolveSourceKind(undefined, "?source=api")).toBe("api");
    expect(resolveSourceKind("otro", "?source=x")).toBe("demo");
  });

  it("websocketUrl deriva ws/wss de la página", () => {
    expect(websocketUrl("", { protocol: "https:", host: "agents.example" })).toBe("wss://agents.example/ws/world");
    expect(websocketUrl("", { protocol: "http:", host: "localhost:4321" })).toBe("ws://localhost:4321/ws/world");
    expect(websocketUrl("http://localhost:8787/", { protocol: "https:", host: "x" })).toBe("ws://localhost:8787/ws/world");
  });

  it("backoffDelay crece y tiene tope", () => {
    expect(backoffDelay(0, 0.5)).toBe(1000);
    expect(backoffDelay(3, 0.5)).toBe(8000);
    expect(backoffDelay(20, 0.5)).toBe(30000);
  });
});

describe("parseWorldSnapshot conserva el aviso de modo limitado", () => {
  it("storageLimited: true se conserva; ausente o con otro valor se descarta", () => {
    const base = JSON.parse(JSON.stringify({ ...demoWorld, alerts: [] })) as Record<string, unknown>;
    expect(parseWorldSnapshot(base)).not.toHaveProperty("storageLimited");
    expect(parseWorldSnapshot({ ...base, storageLimited: true })?.storageLimited).toBe(true);
    expect(parseWorldSnapshot({ ...base, storageLimited: "sí" })).not.toHaveProperty("storageLimited");
  });
});
