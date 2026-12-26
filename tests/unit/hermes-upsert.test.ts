// Agentes reales de Hermes en la ciudad: validación de lo que manda el connector
// (worker/src/connector-protocol.ts) y plan de altas/bajas/estados (worker/src/hermes.ts).
import { describe, expect, it } from "vitest";
import type { Agent, Building } from "../../src/lib/types";
import { SPRITE_PALETTES } from "../../src/lib/types";
import { metricsEventBody, parseConnectorMessage, parseHermesSnapshot, type HermesAgentReport } from "../../worker/src/connector-protocol";
import { hermesAgentId, hermesFloorId, hermesTask, isStructural, offlineUpdates, planHermesUpsert } from "../../worker/src/hermes";
import { parseMetricsEvent } from "../../worker/src/validation";
import { D1ConnectorRepository } from "../../worker/src/connector-db";
import { D1WorldRepository } from "../../worker/src/db";
import { createTestD1 } from "./auth-d1.test";

const NOW = Date.parse("2026-11-26T22:30:00.000Z");

function demoAgent(id: string): Agent {
  return {
    id,
    name: id,
    role: "Demo",
    state: "working",
    model: "m",
    task: null,
    sprite: { pack: "core", palette: "cobalt" },
    tokensToday: 0,
    lastSeenAt: "2026-11-26T12:00:00.000Z",
    source: "demo",
  };
}

function building(extraFloors: Building["floors"] = []): Building {
  return {
    id: "hermes-local",
    name: "hermes-local",
    host: "workstation.local",
    provider: "PC",
    region: "SD",
    os: "Linux",
    state: "healthy",
    skin: { facadeColor: "#000000", accentColor: "#FFFFFF", timeOfDay: "night" },
    position: { x: 0, z: 0 },
    metrics: null,
    floors: [{ id: "hermes-local-marketing", name: "Estudio", kind: "marketing", position: 0, capacity: 3, agents: [demoAgent("video-maker")] }, ...extraFloors],
    connector: null,
  };
}

const profile: HermesAgentReport = {
  key: "profile:default",
  kind: "profile",
  name: "default",
  profile: "default",
  state: "working",
  model: "claude-opus-5-5",
  task: "Ejecutar PROMPT.md con PRD e implementación multiagente",
  tool: "delegate_task",
  tokensToday: 1000,
  lastSeenAt: "2026-11-26T22:29:50.000Z",
  runtime: "hermes",
};
const subagent: HermesAgentReport = { ...profile, key: "subagent:20261126_180625_7a30fb", kind: "subagent", name: "Subagente 7a30fb", state: "thinking", task: "CONTEXT: #7", tool: null, tokensToday: 300 };

/** El edificio tal como quedaría tras aplicar el plan en D1 (agentes con source 'hermes'). */
function applied(reports: HermesAgentReport[]): Building {
  const plan = planHermesUpsert(building(), reports);
  const agents: Agent[] = plan.inserts.map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role,
    state: a.state,
    model: a.model,
    task: a.task,
    sprite: { pack: "core", palette: a.palette },
    tokensToday: a.tokensToday,
    lastSeenAt: a.lastSeenAt,
    source: "hermes",
  }));
  return building([{ id: plan.floorId, name: "Hermes", kind: "workspace", position: 1, capacity: Math.max(3, agents.length), agents }]);
}

describe("planHermesUpsert", () => {
  it("primera vez: crea el piso Hermes y da de alta un agente por perfil y subagente", () => {
    const plan = planHermesUpsert(building(), [profile, subagent]);
    expect(plan.createFloor).toBe(true);
    expect(plan.floorId).toBe("hermes-local-hermes");
    expect(plan.inserts.map((a) => [a.name, a.role, a.state])).toEqual([
      ["default", "Hermes agent", "working"],
      ["Subagente 7a30fb", "Hermes subagent", "thinking"],
    ]);
    expect(plan.inserts[0]?.id).toBe(hermesAgentId("hermes-local", "profile:default"));
    expect(plan.inserts[0]?.id).toMatch(/^hermes-[0-9a-f]{16}$/);
    expect(plan.inserts[0]?.task).toBe("Ejecutar PROMPT.md con PRD e implementación multiagente · usando delegate_task");
    expect(SPRITE_PALETTES).toContain(plan.inserts[0]?.palette);
    expect(plan.deletes).toEqual([]);
    expect(isStructural(plan)).toBe(true);
  });

  it("misma instantánea otra vez: nada que hacer (ni estructura ni estados)", () => {
    const plan = planHermesUpsert(applied([profile, subagent]), [profile, subagent]);
    expect(isStructural(plan)).toBe(false);
    expect(plan.stateUpdates).toEqual([]);
  });

  it("solo cambia el estado/tarea → ruta de ingesta, sin tocar la estructura", () => {
    const idle = { ...profile, state: "idle" as const, task: null, tool: null, lastSeenAt: "2026-11-26T22:29:59.000Z" };
    const plan = planHermesUpsert(applied([profile, subagent]), [idle, subagent]);
    expect(isStructural(plan)).toBe(false);
    expect(plan.stateUpdates).toEqual([
      { agentId: hermesAgentId("hermes-local", "profile:default"), state: "idle", task: null, tokensToday: 1000, at: "2026-11-26T22:29:59.000Z" },
    ]);
  });

  it("cambio de modelo → actualización estructural; subagente terminado → baja", () => {
    const plan = planHermesUpsert(applied([profile, subagent]), [{ ...profile, model: "gpt-6" }]);
    expect(plan.updates).toEqual([{ id: hermesAgentId("hermes-local", "profile:default"), name: "default", role: "Hermes agent", model: "gpt-6" }]);
    expect(plan.deletes).toEqual([hermesAgentId("hermes-local", "subagent:20261126_180625_7a30fb")]);
    expect(plan.createFloor).toBe(false);
  });

  it("un agente de Hermes que el usuario movió a otro piso se sigue reconociendo (no se duplica)", () => {
    const moved = applied([profile]);
    const hermesFloor = moved.floors[1];
    const agent = hermesFloor?.agents.pop();
    if (!agent) throw new Error("fixture");
    moved.floors[0]?.agents.push(agent);
    const plan = planHermesUpsert(moved, [profile]);
    expect(plan.inserts).toEqual([]);
    expect(plan.deletes).toEqual([]);
  });

  it("nunca toca agentes que no son de Hermes", () => {
    const plan = planHermesUpsert(applied([profile]), []);
    expect(plan.deletes).toEqual([hermesAgentId("hermes-local", "profile:default")]);
    expect(plan.deletes).not.toContain("video-maker");
  });

  it("connector caído: sus agentes de Hermes pasan a offline; los demás no", () => {
    const updates = offlineUpdates(applied([profile, subagent]), "2026-11-26T22:31:00.000Z");
    expect(updates.map((u) => u.state)).toEqual(["offline", "offline"]);
    expect(updates.every((u) => u.task === null)).toBe(true);
    expect(updates.map((u) => u.agentId)).not.toContain("video-maker");
  });

  it("ids deterministas y acotados a 64 caracteres", () => {
    expect(hermesAgentId("a", "profile:default")).toBe(hermesAgentId("a", "profile:default"));
    expect(hermesAgentId("a", "profile:default")).not.toBe(hermesAgentId("b", "profile:default"));
    expect(hermesFloorId("x".repeat(64)).length).toBeLessThanOrEqual(64);
    expect(hermesTask({ task: null, tool: "terminal" })).toBe("usando terminal");
    expect(hermesTask({ task: null, tool: null })).toBeNull();
  });
});

describe("parseHermesSnapshot / parseConnectorMessage", () => {
  it("descarta entradas inválidas o repetidas, limpia texto y no cree horas futuras", () => {
    const snap = parseHermesSnapshot(
      {
        available: true,
        gatewayRunning: true,
        codeVersion: "0.23.4",
        agents: [
          { ...profile, task: "línea\u0000con\ncontrol", lastSeenAt: "2099-01-01T00:00:00.000Z" },
          { ...profile }, // clave repetida
          { ...subagent, state: "dancing" },
          { ...subagent, key: "" },
          { ...subagent, tool: "rm -rf" },
        ],
      },
      NOW,
    );
    expect(snap?.agents).toHaveLength(2);
    expect(snap?.agents[0]?.task).toBe("línea con control");
    expect(snap?.agents[0]?.lastSeenAt).toBe(new Date(NOW).toISOString());
    expect(snap?.agents[1]?.tool).toBeNull();
    expect(parseHermesSnapshot({ agents: "no" }, NOW)).toBeNull();
  });

  it("runtime: falta → hermes (connector anterior); OpenCode y Antigravity solo como app o sesión", () => {
    const { runtime: _r, ...legacy } = profile;
    const session = { ...profile, key: "opencode:session:ses_1", kind: "session", name: "OpenCode", runtime: "opencode", task: "Arreglar CI" };
    const snap = parseHermesSnapshot(
      {
        available: true,
        agents: [
          legacy,
          session,
          { ...session, key: "antigravity:app", kind: "app", runtime: "antigravity", task: null },
          { ...session, key: "x1", runtime: "otro" },
          { ...session, key: "x2", runtime: "hermes" }, // una sesión no es de Hermes
          { ...session, key: "x3", kind: "profile" }, // ni OpenCode tiene perfiles
          { ...session, key: "x4", runtime: 7 },
        ],
      },
      NOW,
    );
    expect(snap?.agents.map((a) => [a.key, a.kind, a.runtime])).toEqual([
      ["profile:default", "profile", "hermes"],
      ["opencode:session:ses_1", "session", "opencode"],
      ["antigravity:app", "app", "antigravity"],
    ]);
    const plan = planHermesUpsert(building(), snap?.agents ?? []);
    expect(plan.inserts.map((a) => [a.role, a.runtime])).toEqual([
      ["Hermes agent", "hermes"],
      ["OpenCode session", "opencode"],
      ["Antigravity", "antigravity"],
    ]);
  });

  it("runtime: Claude Code y Codex se aceptan como app o sesión; un runtime desconocido o un tipo de Hermes no", () => {
    const app = { ...profile, key: "claude:app", kind: "app", name: "Claude Code", runtime: "claude", task: null };
    const snap = parseHermesSnapshot(
      {
        available: true,
        agents: [
          app,
          { ...app, key: "claude:session:s1", kind: "session" },
          { ...app, key: "codex:app", name: "Codex", runtime: "codex" },
          { ...app, key: "codex:session:s1", kind: "session", name: "Codex", runtime: "codex" },
          { ...app, key: "y1", kind: "profile" }, // Claude no tiene perfiles de Hermes
          { ...app, key: "y2", runtime: "codex", kind: "subagent" },
          { ...app, key: "y3", runtime: "gemini" },
          { ...app, key: "y4", runtime: "Claude" },
        ],
      },
      NOW,
    );
    expect(snap?.agents.map((a) => [a.key, a.kind, a.runtime])).toEqual([
      ["claude:app", "app", "claude"],
      ["claude:session:s1", "session", "claude"],
      ["codex:app", "app", "codex"],
      ["codex:session:s1", "session", "codex"],
    ]);
    const plan = planHermesUpsert(building(), snap?.agents ?? []);
    expect(plan.inserts.map((a) => [a.role, a.runtime])).toEqual([
      ["Claude Code", "claude"],
      ["Claude Code session", "claude"],
      ["Codex", "codex"],
      ["Codex session", "codex"],
    ]);
  });

  it("D1 guarda los runtimes claude y codex y el mundo los devuelve", async () => {
    const d1 = createTestD1();
    const worlds = new D1WorldRepository(d1.db);
    const before = (await worlds.getWorld("demo"))?.buildings.find((b) => b.id === "hermes-local");
    if (!before) throw new Error("falta el edificio del seed");
    const claude: HermesAgentReport = { ...profile, key: "claude:app", kind: "app", name: "Claude Code", runtime: "claude" };
    const codex: HermesAgentReport = { ...profile, key: "codex:app", kind: "app", name: "Codex", runtime: "codex" };
    await new D1ConnectorRepository(d1.db).applyHermesPlan(planHermesUpsert(before, [claude, codex]));
    const after = (await worlds.getWorld("demo"))?.buildings.find((b) => b.id === "hermes-local");
    const agents = after?.floors.flatMap((f) => f.agents) ?? [];
    expect(agents.filter((a) => a.source === "hermes").map((a) => [a.name, a.role, a.runtime])).toEqual([
      ["Claude Code", "Claude Code", "claude"],
      ["Codex", "Codex", "codex"],
    ]);
  });

  it("D1 guarda el runtime y el mundo lo devuelve solo en los agentes descubiertos por el connector", async () => {
    const d1 = createTestD1();
    const worlds = new D1WorldRepository(d1.db);
    const before = (await worlds.getWorld("demo"))?.buildings.find((b) => b.id === "hermes-local");
    if (!before) throw new Error("falta el edificio del seed");
    const session: HermesAgentReport = { ...profile, key: "opencode:session:ses_1", kind: "session", name: "OpenCode", runtime: "opencode" };
    await new D1ConnectorRepository(d1.db).applyHermesPlan(planHermesUpsert(before, [profile, session]));
    const after = (await worlds.getWorld("demo"))?.buildings.find((b) => b.id === "hermes-local");
    const agents = after?.floors.flatMap((f) => f.agents) ?? [];
    expect(agents.filter((a) => a.source === "hermes").map((a) => [a.name, a.runtime])).toEqual([
      ["default", "hermes"],
      ["OpenCode", "opencode"],
    ]);
    expect(agents.filter((a) => a.source !== "hermes").every((a) => a.runtime === undefined)).toBe(true);
  });

  it("limita el número de agentes por instantánea", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ ...subagent, key: `subagent:${i}` }));
    expect(parseHermesSnapshot({ agents: many }, NOW)?.agents).toHaveLength(40);
  });

  it("heartbeat → métricas con measuredAt que pasan la misma validación que la ingesta", () => {
    const raw = JSON.stringify({
      type: "heartbeat",
      metrics: { cpu: 12.5, ram: 47.1, disk: 54, load: 0.86, uptimeSec: 259200, measuredAt: "2026-11-26T22:29:55.000Z" },
      hermes: { available: true, gatewayRunning: true, codeVersion: null, agents: [profile] },
    });
    const msg = parseConnectorMessage(raw, NOW);
    if (msg?.type !== "heartbeat" || !msg.metrics) throw new Error("heartbeat no reconocido");
    const event = parseMetricsEvent(metricsEventBody("hermes-local", msg.metrics), NOW);
    expect(event).toEqual({
      ok: true,
      value: { buildingId: "hermes-local", metrics: { cpu: 12.5, ram: 47.1, disk: 54, load: 0.86, uptimeDays: 3, measuredAt: "2026-11-26T22:29:55.000Z" } },
    });
    expect(msg.hermes?.agents).toHaveLength(1);
  });

  it("métricas sin measuredAt o fuera de rango no se aceptan", () => {
    const noTime = parseConnectorMessage(JSON.stringify({ type: "heartbeat", metrics: { cpu: 1, ram: 1, disk: 1, load: 0, uptimeSec: 1 } }), NOW);
    expect(noTime?.type === "heartbeat" ? noTime.metrics : "x").toBeNull();
    const wrong = parseConnectorMessage(JSON.stringify({ type: "heartbeat", metrics: { cpu: 101, ram: 1, disk: 1, load: 0, uptimeSec: 1, measuredAt: "2026-11-26T22:29:55.000Z" } }), NOW);
    expect(wrong?.type === "heartbeat" ? wrong.metrics : "x").toBeNull();
  });

  it("mensajes de sesión: sessionId y base64 válidos; lo demás se ignora", () => {
    expect(parseConnectorMessage('{"type":"exec.output","sessionId":"s-1","b64":"aGk="}', NOW)).toEqual({ type: "exec.output", sessionId: "s-1", b64: "aGk=" });
    expect(parseConnectorMessage('{"type":"exec.exit","sessionId":"s-1","code":0,"reason":"comando finalizado"}', NOW)).toEqual({
      type: "exec.exit",
      sessionId: "s-1",
      code: 0,
      reason: "comando finalizado",
    });
    expect(parseConnectorMessage('{"type":"pty.data","sessionId":"../x","b64":"aGk="}', NOW)).toBeNull();
    expect(parseConnectorMessage('{"type":"pty.data","sessionId":"s","b64":"no base64!"}', NOW)).toBeNull();
    expect(parseConnectorMessage('{"type":"rm"}', NOW)).toBeNull();
  });
});
