// Protocolo Worker ⇄ connector (IMPLEMENTATION §7). Documento compartido con
// connector/protocol.go: si cambias un mensaje aquí, cámbialo allí también.
//
// REGISTRO (HTTP, una vez): POST /api/connectors/register
//   → {"token","fingerprint":{"hostname","os","arch","version"}}
//   ← 201 {"connectorId","secret","buildingId"} · 401 token desconocido · 410 usado/caducado
// CONEXIÓN: GET /ws/connector con "Authorization: Bearer <secret>"; 401 si está revocado.
// El Worker cierra con 4001 al revocar (el connector reintenta, recibe 401 y se detiene).
//
// Connector → Worker:
//   hello       {version, hostname, os, arch, allowPty}
//   heartbeat   {metrics: {cpu, ram, disk, load, uptimeSec, measuredAt} | null, hermes?}   cada 15 s
//   agents      {hermes}                                                  al cambiar (sondeo 4 s)
//   exec.output {sessionId, b64} · exec.exit {sessionId, code, reason}
//   pty.opened  {sessionId} · pty.data {sessionId, b64} · pty.exit {sessionId, code, reason}
//   error       {sessionId?, message}
// Worker → connector:
//   exec {sessionId, command ∈ READONLY_COMMANDS} · pty.open {sessionId, cols, rows}
//   pty.data {sessionId, b64} · pty.resize {sessionId, cols, rows} · session.close {sessionId}
//
// HermesSnapshot: {available, gatewayRunning, codeVersion, agents: HermesAgentReport[]}.
// Módulo PURO: validación de todo lo que llega del connector (nunca se confía en su forma).
import { AGENT_STATES, type AgentState } from "../../src/lib/types";
import type { ReadonlyCommand } from "../../src/lib/protocol";
import { redactKnownSecrets, redactSecrets, stripInvisible } from "./text-safety";
import { validIsoTimestamp } from "./validation";

export interface ConnectorMetrics {
  cpu: number;
  ram: number;
  disk: number;
  load: number;
  uptimeSec: number;
  measuredAt: string;
}

export type HermesAgentKind = "profile" | "subagent";

export interface HermesAgentReport {
  key: string;
  kind: HermesAgentKind;
  name: string;
  profile: string;
  state: AgentState;
  model: string;
  task: string | null;
  tool: string | null;
  tokensToday: number;
  lastSeenAt: string;
}

export interface HermesSnapshot {
  available: boolean;
  gatewayRunning: boolean;
  codeVersion: string | null;
  agents: HermesAgentReport[];
}

export type ConnectorInbound =
  | { type: "hello"; version: string; hostname: string; os: string; arch: string; allowPty: boolean }
  | { type: "heartbeat"; metrics: ConnectorMetrics | null; hermes: HermesSnapshot | null }
  | { type: "agents"; hermes: HermesSnapshot }
  | { type: "exec.output"; sessionId: string; b64: string }
  | { type: "exec.exit"; sessionId: string; code: number | null; reason: string }
  | { type: "pty.opened"; sessionId: string }
  | { type: "pty.data"; sessionId: string; b64: string }
  | { type: "pty.exit"; sessionId: string; code: number | null; reason: string }
  | { type: "error"; sessionId: string | null; message: string };

export type ConnectorOutbound =
  | { type: "exec"; sessionId: string; command: ReadonlyCommand }
  | { type: "pty.open"; sessionId: string; cols: number; rows: number }
  | { type: "pty.data"; sessionId: string; b64: string }
  | { type: "pty.resize"; sessionId: string; cols: number; rows: number }
  | { type: "session.close"; sessionId: string };

/** Mensajes del connector más largos que esto se descartan. */
export const MAX_CONNECTOR_MESSAGE = 1024 * 1024;
export const MAX_HERMES_AGENTS = 40;

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Texto limpio: sin controles bidi ni anchura cero (A9), sin caracteres de control, espacios
 * colapsados y cortado a `max`.
 */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // Se eliminan justamente los caracteres de control (C0 y C1).
  const cleaned = stripInvisible(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return Array.from(cleaned).slice(0, max).join("");
}

/**
 * Texto que se muestra en la ciudad, limpio y sin secretos (A3). Se redacta ANTES de cortar (un
 * secreto partido no se reconocería). Tareas: todos los patrones; nombres y modelos: solo los de
 * prefijo conocido y hex (la heurística base64 confundiría ids de modelo largos).
 */
function publicText(value: unknown, max: number, redact: (text: string) => string): string {
  return cleanText(redact(typeof value === "string" ? stripInvisible(value) : ""), max);
}

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const TOOL_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

function sessionId(value: unknown): string | null {
  return typeof value === "string" && SESSION_ID.test(value) ? value : null;
}

function b64(value: unknown): string | null {
  return typeof value === "string" && value.length <= 200_000 && /^[A-Za-z0-9+/]*={0,2}$/.test(value) ? value : null;
}

function exitCode(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255 ? value : null;
}

function finite(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function parseMetrics(value: unknown): ConnectorMetrics | null {
  if (!isObject(value)) return null;
  const cpu = finite(value["cpu"], 0, 100);
  const ram = finite(value["ram"], 0, 100);
  const disk = finite(value["disk"], 0, 100);
  const load = finite(value["load"], 0, 10_000);
  const uptimeSec = finite(value["uptimeSec"], 0, 1e10);
  const measuredAt = value["measuredAt"];
  if (cpu === null || ram === null || disk === null || load === null || uptimeSec === null || typeof measuredAt !== "string") return null;
  return { cpu, ram, disk, load, uptimeSec, measuredAt };
}

function parseAgentReport(value: unknown, now: number): HermesAgentReport | null {
  if (!isObject(value)) return null;
  const key = cleanText(value["key"], 200);
  const kind = value["kind"];
  const name = publicText(value["name"], 64, redactKnownSecrets);
  const state = value["state"];
  if (key === "" || name === "" || (kind !== "profile" && kind !== "subagent")) return null;
  if (typeof state !== "string" || !(AGENT_STATES as readonly string[]).includes(state)) return null;
  const task = value["task"] === null || value["task"] === undefined ? null : publicText(value["task"], 200, redactSecrets) || null;
  const toolRaw = value["tool"];
  const tool = typeof toolRaw === "string" && TOOL_NAME.test(toolRaw) && redactKnownSecrets(toolRaw) === toolRaw ? toolRaw : null;
  const tokens = value["tokensToday"];
  const lastSeen = value["lastSeenAt"];
  return {
    key,
    kind,
    name,
    profile: cleanText(value["profile"], 64),
    state: state as AgentState,
    model: publicText(value["model"], 64, redactKnownSecrets),
    task,
    tool,
    tokensToday: typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : 0,
    // Una hora inválida o futura no se cree: se usa la de recepción.
    lastSeenAt: validIsoTimestamp(lastSeen, now) ? new Date(Date.parse(lastSeen)).toISOString() : new Date(now).toISOString(),
  };
}

export function parseHermesSnapshot(value: unknown, now: number): HermesSnapshot | null {
  if (!isObject(value) || !Array.isArray(value["agents"])) return null;
  const agents: HermesAgentReport[] = [];
  const seen = new Set<string>();
  for (const raw of value["agents"]) {
    if (agents.length >= MAX_HERMES_AGENTS) break;
    const agent = parseAgentReport(raw, now);
    if (!agent || seen.has(agent.key)) continue;
    seen.add(agent.key);
    agents.push(agent);
  }
  const codeVersion = cleanText(value["codeVersion"], 32);
  return {
    available: value["available"] === true,
    gatewayRunning: value["gatewayRunning"] === true,
    codeVersion: codeVersion === "" ? null : codeVersion,
    agents,
  };
}

/** Valida un mensaje del connector; null si no tiene forma conocida. */
export function parseConnectorMessage(raw: string, now: number): ConnectorInbound | null {
  if (raw.length > MAX_CONNECTOR_MESSAGE) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  const type = data["type"];
  switch (type) {
    case "hello":
      return {
        type: "hello",
        version: cleanText(data["version"], 32),
        hostname: cleanText(data["hostname"], 255),
        os: cleanText(data["os"], 64),
        arch: cleanText(data["arch"], 32),
        allowPty: data["allowPty"] === true,
      };
    case "heartbeat": {
      const hermes = data["hermes"] === undefined || data["hermes"] === null ? null : parseHermesSnapshot(data["hermes"], now);
      return { type: "heartbeat", metrics: parseMetrics(data["metrics"]), hermes };
    }
    case "agents": {
      const hermes = parseHermesSnapshot(data["hermes"], now);
      return hermes ? { type: "agents", hermes } : null;
    }
    case "exec.output":
    case "pty.data": {
      const id = sessionId(data["sessionId"]);
      const payload = b64(data["b64"]);
      if (id === null || payload === null) return null;
      return { type, sessionId: id, b64: payload };
    }
    case "exec.exit":
    case "pty.exit": {
      const id = sessionId(data["sessionId"]);
      if (id === null) return null;
      return { type, sessionId: id, code: exitCode(data["code"]), reason: cleanText(data["reason"], 120) };
    }
    case "pty.opened": {
      const id = sessionId(data["sessionId"]);
      return id === null ? null : { type: "pty.opened", sessionId: id };
    }
    case "error":
      return { type: "error", sessionId: sessionId(data["sessionId"]), message: cleanText(data["message"], 300) || "Error del connector" };
    default:
      return null;
  }
}

/** Cuerpo de ingesta de métricas (validado después por parseMetricsEvent: measuredAt obligatorio). */
export function metricsEventBody(buildingId: string, metrics: ConnectorMetrics): unknown {
  return {
    buildingId,
    metrics: {
      cpu: metrics.cpu,
      ram: metrics.ram,
      disk: metrics.disk,
      load: metrics.load,
      uptimeDays: Math.round((metrics.uptimeSec / 86_400) * 100) / 100,
      measuredAt: metrics.measuredAt,
    },
  };
}
