#!/usr/bin/env node
// Prueba en vivo (S4): contra un `wrangler dev` en marcha, cambia el estado de un agente por
// POST /api/ingest/agent-state y mide cuánto tarda en llegar el agent.state por /ws/world.
// Requisitos: Node ≥ 22 (WebSocket y fetch globales) y DEV_AUTH_BYPASS=true en worker/.dev.vars.
//
// Uso: node tests/live/ws-latency.mjs [baseUrl] [--expect-auth]
//   baseUrl        por defecto http://localhost:8787
//   --expect-auth  solo comprueba que /api/world y /ws/world respondan 401 sin sesión.
// Imprime una línea JSON con el resultado y sale con código ≠ 0 si algo falla.

import { request } from "node:http";

const LIMIT_MS = 2000;
const TIMEOUT_MS = 10_000;
const args = process.argv.slice(2);
const expectAuth = args.includes("--expect-auth");
const base = (args.find((a) => !a.startsWith("--")) ?? "http://localhost:8787").replace(/\/+$/, "");
const wsUrl = base.replace(/^http/, "ws") + "/ws/world";

function finish(result) {
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exit(result.pass ? 0 : 1);
}

function fail(reason, extra = {}) {
  finish({ pass: false, reason, ...extra });
}

function assert(condition, reason, extra) {
  if (!condition) fail(reason, extra);
}

/**
 * Handshake WebSocket a mano (sin cabeceras de sesión) para leer el código HTTP de la respuesta.
 * fetch() no permite cabeceras Upgrade/Connection, así que se usa node:http.
 */
function wsUpgradeStatus() {
  return new Promise((resolve, reject) => {
    const req = request(base + "/ws/world", {
      headers: { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" },
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("upgrade", (_res, sock) => {
      sock.destroy();
      resolve(101);
    });
    req.on("error", reject);
    req.end();
  });
}

async function checkAuth() {
  const world = await fetch(base + "/api/world");
  const ingest = await fetch(base + "/api/ingest/agent-state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: "disk-watch", state: "working" }),
  });
  const ws = await wsUpgradeStatus();
  const health = await fetch(base + "/api/health");
  const pass = world.status === 401 && ingest.status === 401 && ws === 401 && health.status === 200;
  finish({ pass, mode: "expect-auth", apiWorld: world.status, ingest: ingest.status, wsWorld: ws, health: health.status });
}

/** Abre el socket y devuelve una cola de mensajes con espera por predicado. */
function openSocket() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages = [];
    const waiters = [];
    const timer = setTimeout(() => reject(new Error("timeout abriendo WebSocket")), TIMEOUT_MS);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve({
        ws,
        next(predicate, timeoutMs = TIMEOUT_MS) {
          const found = messages.find(predicate);
          if (found) return Promise.resolve(found);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timeout esperando mensaje")), timeoutMs);
            waiters.push({ predicate, resolve: (m) => (clearTimeout(t), res(m)) });
          });
        },
      });
    });
    ws.addEventListener("message", (event) => {
      const msg = { ...JSON.parse(String(event.data)), receivedAt: performance.now() };
      messages.push(msg);
      for (const w of waiters.splice(0)) {
        if (w.predicate(msg)) w.resolve(msg);
        else waiters.push(w);
      }
    });
    ws.addEventListener("error", () => reject(new Error("error de WebSocket")));
  });
}

function allAgents(world) {
  return world.buildings.flatMap((b) => b.floors.flatMap((f) => f.agents));
}

async function main() {
  if (expectAuth) return checkAuth();

  const health = await fetch(base + "/api/health");
  assert(health.ok, "health no responde", { status: health.status });

  const socket = await openSocket();
  const snapshotMsg = await socket.next((m) => m.type === "snapshot");
  const world = snapshotMsg.world;
  assert(Array.isArray(world?.buildings) && Array.isArray(world?.alerts), "snapshot sin forma de WorldSnapshot");

  // S3: toda métrica presente lleva measuredAt.
  const badMetrics = world.buildings.filter((b) => b.metrics !== null && typeof b.metrics?.measuredAt !== "string");
  assert(badMetrics.length === 0, "métricas sin measuredAt en el snapshot", { buildings: badMetrics.map((b) => b.id) });

  const agents = allAgents(world);
  const target = agents.find((a) => a.id === "disk-watch") ?? agents[0];
  assert(target, "el mundo no tiene agentes");
  // Alterna entre dos estados para que la prueba sirva en ejecuciones repetidas.
  const nextState = target.state === "working" ? "thinking" : "working";
  const task = `Prueba en vivo ${new Date().toISOString()}`;

  const sentAt = performance.now();
  const res = await fetch(base + "/api/ingest/agent-state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: target.id, state: nextState, task }),
  });
  assert(res.status === 202, "ingesta rechazada", { status: res.status, body: await res.text() });

  const msg = await socket.next((m) => m.type === "agent.state" && m.agentId === target.id && m.task === task, LIMIT_MS * 2);
  const latencyMs = Math.round((msg.receivedAt - sentAt) * 10) / 10;
  assert(msg.state === nextState, "agent.state con estado inesperado", { got: msg.state });
  assert(latencyMs < LIMIT_MS, "latencia por encima de 2 s", { latencyMs });

  // GET /api/world refleja el cambio (estado en vivo del WorldRoom).
  const after = await (await fetch(base + "/api/world")).json();
  const updated = allAgents(after).find((a) => a.id === target.id);
  assert(updated?.state === nextState && updated?.task === task, "GET /api/world no refleja el cambio", { updated });
  const badAfter = after.buildings.filter((b) => b.metrics !== null && typeof b.metrics?.measuredAt !== "string");
  assert(badAfter.length === 0, "métricas sin measuredAt en GET /api/world");

  // Ping → pong (único mensaje de cliente permitido).
  socket.ws.send(JSON.stringify({ type: "ping" }));
  await socket.next((m) => m.type === "pong", 3000);
  socket.ws.close(1000, "fin");

  finish({
    pass: true,
    agentId: target.id,
    from: target.state,
    to: nextState,
    latencyMs,
    limitMs: LIMIT_MS,
    buildings: after.buildings.length,
    floors: after.buildings.reduce((n, b) => n + b.floors.length, 0),
    agents: allAgents(after).length,
    openAlerts: after.alerts.length,
    metricsWithMeasuredAt: after.buildings.filter((b) => b.metrics !== null).length,
    metricsNull: after.buildings.filter((b) => b.metrics === null).length,
  });
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
