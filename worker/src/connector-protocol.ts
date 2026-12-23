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
//   hello       {version, hostname, os, arch, allowPty, allowActions?, packageManager?, clamav?,
//                managed?, fileRoots?, filesWrite?}
//   capabilities {allowActions, packageManager, clamav, managed?, allowPty?, fileRoots?, filesWrite?}   (Fase 7: el connector vuelve a anunciarse sin reconectar)
//   state       {kind: "updates"|"security"|"processes"|"crowdsec", data}  (Fase 5; forma en src/lib/admin-protocol.ts)
//   action.result {actionId, status: ok|failed|rejected, summary, data?}   (data: canal de almacenamiento)
//   heartbeat   {metrics: {cpu, ram, disk, load, uptimeSec, measuredAt, gpu?, net?} | null, hermes?}   cada 30 s
//   agents      {hermes}                                                  al cambiar (sondeo 4 s)
//   exec.output {sessionId, b64} · exec.exit {sessionId, code, reason}
//   pty.opened  {sessionId} · pty.data {sessionId, b64} · pty.exit {sessionId, code, reason}
//   error       {sessionId?, message}
//   task.update {taskId, status, kanbanId?, result?, error?, at}   (parte A; solo al cambiar)
// Worker → connector:
//   exec {sessionId, command ∈ READONLY_COMMANDS} · pty.open {sessionId, cols, rows}
//   pty.data {sessionId, b64} · pty.resize {sessionId, cols, rows} · session.close {sessionId}
//   permissions.set {actionId, permissions}   (solo connectors con `managed`; responde capabilities y action.result)
//   connector.reinstall {actionId}            (solo connectors SIN `managed`; responde action.result y se reinicia)
//   action {actionId, action, args} · settings {autoUpdate, autoUpdateHour}      (Fase 5)
//   task.create {taskId, profile, title, body} · task.cancel {taskId}   (parte A; src/lib/tasks-protocol.ts)
//
// HermesSnapshot: {available, gatewayRunning, codeVersion, agents: HermesAgentReport[]}.
// Módulo PURO: validación de todo lo que llega del connector (nunca se confía en su forma).
import { isAgentRuntime, parseTaskUpdate, type AgentRuntime, type TaskUpdate, type WorkerTaskMessage } from "../../src/lib/tasks-protocol";
import { AGENT_STATES, type AgentState, type GpuUsage, type MonitoredMetrics, type NetInterfaceUsage } from "../../src/lib/types";
import type { ReadonlyCommand } from "../../src/lib/protocol";
import { CROWDSEC_MAX_ALERTS, CROWDSEC_MAX_DECISIONS } from "../../src/lib/admin-protocol";
import type {
  ConnectorActionMessage,
  CrowdSecAlert,
  CrowdSecDecision,
  CrowdSecState,
  HelloActionsFields,
  InfectedFile,
  PackageManager,
  PendingUpdate,
  ProcessInfo,
  ProcessesState,
  ScanResult,
  SecurityState,
  StorageResponse,
  UpdatesState,
  WorkerActionMessage,
} from "../../src/lib/admin-protocol";
import { checkPermissions } from "../../src/lib/permissions";
import { redactKnownSecrets, redactSecrets, stripInvisible } from "./text-safety";
import { validIsoTimestamp } from "./validation";

export interface ConnectorMetrics {
  cpu: number;
  ram: number;
  disk: number;
  load: number;
  uptimeSec: number;
  measuredAt: string;
  /** Connector v0.11.0: opcionales; un latido sin ellos (connector antiguo) vale igual. */
  gpu?: GpuUsage[];
  net?: NetInterfaceUsage[];
}

/** `profile`/`subagent` son de Hermes; `app` (programa instalado) y `session` (sesión viva), de los demás. */
export type HermesAgentKind = "profile" | "subagent" | "app" | "session";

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
  /** Programa del agente. Un connector anterior no lo envía: todo lo suyo es de Hermes. */
  runtime: AgentRuntime;
}

export interface HermesSnapshot {
  available: boolean;
  gatewayRunning: boolean;
  codeVersion: string | null;
  agents: HermesAgentReport[];
}

export type ConnectorInbound =
  | ({ type: "hello"; version: string; hostname: string; os: string; arch: string; allowPty: boolean } & HelloActionsFields)
  /** Fase 7: el connector vuelve a anunciar sus capacidades (p. ej. tras instalar ClamAV) sin reconectar. */
  | { type: "capabilities"; data: HelloActionsFields }
  | { type: "heartbeat"; metrics: ConnectorMetrics | null; hermes: HermesSnapshot | null }
  | { type: "agents"; hermes: HermesSnapshot }
  | { type: "exec.output"; sessionId: string; b64: string }
  | { type: "exec.exit"; sessionId: string; code: number | null; reason: string }
  | { type: "pty.opened"; sessionId: string }
  | { type: "pty.data"; sessionId: string; b64: string }
  | { type: "pty.exit"; sessionId: string; code: number | null; reason: string }
  | { type: "error"; sessionId: string | null; message: string }
  /** Parte A: cambio de una tarea a agentes. El Worker la busca por id Y por el servidor de ESTE connector. */
  | { type: "task.update"; update: TaskUpdate }
  | ConnectorActionMessage;

export type ConnectorOutbound =
  | WorkerActionMessage
  | WorkerTaskMessage
  | { type: "exec"; sessionId: string; command: ReadonlyCommand }
  | { type: "pty.open"; sessionId: string; cols: number; rows: number }
  | { type: "pty.data"; sessionId: string; b64: string }
  | { type: "pty.resize"; sessionId: string; cols: number; rows: number }
  | { type: "session.close"; sessionId: string };

/** Mensajes del connector más largos que esto se descartan. */
export const MAX_CONNECTOR_MESSAGE = 1024 * 1024;
/**
 * Excepción del canal de almacenamiento: `action.result` devuelve ficheros en base64 (hasta 4 MiB,
 * ~5,6 MB), así que solo ese mensaje puede pasar del tope normal. El resto sigue limitado arriba.
 */
export const MAX_CONNECTOR_RESULT_MESSAGE = 8 * 1024 * 1024;
export const MAX_HERMES_AGENTS = 40;
/** Límites del estado de administración (Fase 5): listas y cadenas se recortan, lo demás se rechaza. */
export const MAX_PENDING_UPDATES = 500;
export const MAX_INFECTED_FILES = 100;
export const MAX_SCAN_PATHS = 20;
export const MAX_PROCESSES = 100;
export const MAX_CROWDSEC_ALERTS = CROWDSEC_MAX_ALERTS;
export const MAX_CROWDSEC_DECISIONS = CROWDSEC_MAX_DECISIONS;
export const MAX_COUNT = 1_000_000;
const PACKAGE_MANAGERS: readonly PackageManager[] = ["apt", "dnf", "pacman"];
export const ACTION_RESULT_STATUSES = ["ok", "failed", "rejected"] as const;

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
  const metrics: ConnectorMetrics = { cpu, ram, disk, load, uptimeSec, measuredAt };
  // Campo a campo: una GPU o una interfaz inválida se descarta sin rechazar el latido.
  const gpu = parseGpuList(value["gpu"]);
  if (gpu) metrics.gpu = gpu;
  const net = parseNetList(value["net"]);
  if (net) metrics.net = net;
  return metrics;
}

export const MAX_GPUS = 8;
export const MAX_NET_IFACES = 16;
const GPU_NAME_MAX = 64;
/** 1 PB: cualquier memoria de GPU mayor es una lectura absurda. */
const GPU_MEM_MAX = 1e15;
/** 1 TB/s por interfaz: por encima, lectura absurda (o un contador reiniciado mal restado). */
const NET_RATE_MAX = 1e12;
/** Nombres de interfaz de Linux (IFNAMSIZ = 16) y algo de holgura; sin espacios ni controles. */
const IFACE_NAME = /^[A-Za-z0-9_.:@-]{1,32}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

function gpuName(value: unknown): string | null {
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) return null;
  const name = value.trim();
  return name.length > 0 && name.length <= GPU_NAME_MAX ? name : null;
}

function parseGpuList(value: unknown): GpuUsage[] | null {
  if (!Array.isArray(value)) return null;
  const out: GpuUsage[] = [];
  for (const raw of value.slice(0, MAX_GPUS)) {
    if (!isObject(raw)) continue;
    const name = gpuName(raw["name"]);
    const util = finite(raw["util"], 0, 100);
    if (name === null || util === null) continue;
    const gpu: GpuUsage = { name, util };
    const used = finite(raw["memUsedBytes"], 0, GPU_MEM_MAX);
    const total = finite(raw["memTotalBytes"], 0, GPU_MEM_MAX);
    // La memoria va en pareja y coherente; si no, se quita la memoria y la GPU se conserva.
    if (used !== null && total !== null && total > 0 && used <= total) {
      gpu.memUsedBytes = used;
      gpu.memTotalBytes = total;
    }
    out.push(gpu);
  }
  return out.length > 0 ? out : null;
}

function parseNetList(value: unknown): NetInterfaceUsage[] | null {
  if (!Array.isArray(value)) return null;
  const out: NetInterfaceUsage[] = [];
  const seen = new Set<string>();
  for (const raw of value.slice(0, MAX_NET_IFACES)) {
    if (!isObject(raw)) continue;
    const iface = raw["iface"];
    const rx = finite(raw["rxBytesPerSec"], 0, NET_RATE_MAX);
    const tx = finite(raw["txBytesPerSec"], 0, NET_RATE_MAX);
    if (typeof iface !== "string" || !IFACE_NAME.test(iface) || seen.has(iface) || rx === null || tx === null) continue;
    seen.add(iface);
    out.push({ iface, rxBytesPerSec: rx, txBytesPerSec: tx });
  }
  return out.length > 0 ? out : null;
}

/**
 * Campos opcionales ya validados para añadir a MonitoredMetrics (parseMetricsEvent valida solo los
 * base y reconstruye el objeto). Solo lleva las claves presentes (exactOptionalPropertyTypes).
 */
export function metricsExtras(metrics: ConnectorMetrics): Pick<MonitoredMetrics, "gpu" | "net"> {
  const extras: Pick<MonitoredMetrics, "gpu" | "net"> = {};
  if (metrics.gpu) extras.gpu = metrics.gpu.map((g) => ({ ...g }));
  if (metrics.net) extras.net = metrics.net.map((n) => ({ ...n }));
  return extras;
}

function parseAgentReport(value: unknown, now: number): HermesAgentReport | null {
  if (!isObject(value)) return null;
  const key = cleanText(value["key"], 200);
  const kind = value["kind"];
  const name = publicText(value["name"], 64, redactKnownSecrets);
  const state = value["state"];
  const runtime = value["runtime"] === undefined ? "hermes" : value["runtime"];
  if (key === "" || name === "" || !isAgentRuntime(runtime)) return null;
  const hermesKind = kind === "profile" || kind === "subagent";
  if (runtime === "hermes" ? !hermesKind : kind !== "app" && kind !== "session") return null;
  if (typeof state !== "string" || !(AGENT_STATES as readonly string[]).includes(state)) return null;
  const task = value["task"] === null || value["task"] === undefined ? null : publicText(value["task"], 200, redactSecrets) || null;
  const toolRaw = value["tool"];
  const tool = typeof toolRaw === "string" && TOOL_NAME.test(toolRaw) && redactKnownSecrets(toolRaw) === toolRaw ? toolRaw : null;
  const tokens = value["tokensToday"];
  const lastSeen = value["lastSeenAt"];
  return {
    key,
    kind: kind as HermesAgentKind,
    name,
    profile: cleanText(value["profile"], 64),
    state: state as AgentState,
    model: publicText(value["model"], 64, redactKnownSecrets),
    task,
    tool,
    tokensToday: typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : 0,
    // Una hora inválida o futura no se cree: se usa la de recepción.
    lastSeenAt: validIsoTimestamp(lastSeen, now) ? new Date(Date.parse(lastSeen)).toISOString() : new Date(now).toISOString(),
    runtime,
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


// --- Fase 5: estado de administración y resultado de acciones ---

function packageManager(value: unknown): PackageManager | null {
  return typeof value === "string" && (PACKAGE_MANAGERS as readonly string[]).includes(value) ? (value as PackageManager) : null;
}

function nonNegInt(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

/** Marca de tiempo ISO válida y no futura (si no, se rechaza todo el estado: nunca se inventa una hora). */
function measuredAt(value: unknown, now: number): string | null {
  return validIsoTimestamp(value, now) ? new Date(Date.parse(value)).toISOString() : null;
}

/** Texto de administración: sin controles, sin secretos (se redacta ANTES de cortar), cortado a `max`. */
function adminText(value: unknown, max: number): string {
  return publicText(value, max, redactSecrets);
}

function parseUpdatesState(data: Obj, now: number): UpdatesState | null {
  const manager = packageManager(data["manager"]);
  const count = nonNegInt(data["count"], MAX_COUNT);
  const at = measuredAt(data["measuredAt"], now);
  const securityRaw = data["securityCount"];
  const securityCount = securityRaw === null || securityRaw === undefined ? null : nonNegInt(securityRaw, MAX_COUNT);
  if (manager === null || count === null || at === null || typeof data["rebootRequired"] !== "boolean") return null;
  if (securityRaw !== null && securityRaw !== undefined && securityCount === null) return null;
  if (!Array.isArray(data["pending"])) return null;
  const pending: PendingUpdate[] = [];
  for (const raw of data["pending"]) {
    if (!isObject(raw)) return null;
    const name = adminText(raw["name"], 128);
    const to = adminText(raw["to"], 64);
    const fromRaw = raw["from"];
    if (name === "" || to === "" || (fromRaw !== null && fromRaw !== undefined && typeof fromRaw !== "string")) return null;
    if (pending.length < MAX_PENDING_UPDATES) pending.push({ name, from: typeof fromRaw === "string" && fromRaw !== "" ? adminText(fromRaw, 64) : null, to });
  }
  return { manager, pending, count, securityCount, rebootRequired: data["rebootRequired"], measuredAt: at };
}

function parseScanResult(value: unknown, now: number): ScanResult | null {
  if (!isObject(value)) return null;
  const startedAt = measuredAt(value["startedAt"], now);
  const finishedAt = measuredAt(value["finishedAt"], now);
  const scannedFiles = nonNegInt(value["scannedFiles"], 1e12);
  if (startedAt === null || finishedAt === null || scannedFiles === null) return null;
  if (!Array.isArray(value["infected"]) || !Array.isArray(value["paths"])) return null;
  const infected: InfectedFile[] = [];
  for (const raw of value["infected"]) {
    if (!isObject(raw)) return null;
    const path = adminText(raw["path"], 500);
    const signature = adminText(raw["signature"], 128);
    if (path === "" || signature === "") return null;
    if (infected.length < MAX_INFECTED_FILES) infected.push({ path, signature });
  }
  const paths: string[] = [];
  for (const raw of value["paths"]) {
    if (typeof raw !== "string") return null;
    const path = adminText(raw, 500);
    if (path !== "" && paths.length < MAX_SCAN_PATHS) paths.push(path);
  }
  return { startedAt, finishedAt, scannedFiles, infected, paths };
}

function parseSecurityState(data: Obj, now: number): SecurityState | null {
  const at = measuredAt(data["measuredAt"], now);
  if (data["engine"] !== "clamav" || typeof data["available"] !== "boolean" || at === null) return null;
  const raw = data["lastScan"];
  let lastScan: ScanResult | null = null;
  if (raw !== null && raw !== undefined) {
    lastScan = parseScanResult(raw, now);
    if (lastScan === null) return null;
  }
  return { engine: "clamav", available: data["available"], lastScan, measuredAt: at };
}

function parseProcess(raw: unknown): ProcessInfo | null {
  if (!isObject(raw)) return null;
  const pid = raw["pid"];
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2 ** 32) return null;
  const name = adminText(raw["name"], 64);
  const memBytes = nonNegInt(raw["memBytes"], Number.MAX_SAFE_INTEGER);
  const cpuRaw = raw["cpuPercent"];
  const cpuPercent = cpuRaw === null || cpuRaw === undefined ? null : finite(cpuRaw, 0, 100_000);
  if (name === "" || memBytes === null || (cpuRaw !== null && cpuRaw !== undefined && cpuPercent === null)) return null;
  return { pid, name, user: adminText(raw["user"], 64), cpuPercent, memBytes, cmd: adminText(raw["cmd"], 200) };
}

function parseProcessesState(data: Obj, now: number): ProcessesState | null {
  const at = measuredAt(data["measuredAt"], now);
  if (at === null || !Array.isArray(data["processes"])) return null;
  const processes: ProcessInfo[] = [];
  for (const raw of data["processes"]) {
    // Un proceso malformado se descarta (los procesos cambian de un instante a otro); el estado sigue.
    const proc = parseProcess(raw);
    if (proc !== null && processes.length < MAX_PROCESSES) processes.push(proc);
  }
  return { processes, measuredAt: at };
}

/** Texto de CrowdSec: escenarios, IPs, países, duraciones. Sin controles y acotado; solo se redactan prefijos conocidos. */
function crowdText(value: unknown, max: number): string {
  return publicText(value, max, redactKnownSecrets);
}

function crowdId(value: unknown): number | null {
  return nonNegInt(value, Number.MAX_SAFE_INTEGER);
}

function parseCrowdSecAlert(raw: unknown, now: number): CrowdSecAlert | null {
  if (!isObject(raw)) return null;
  const id = crowdId(raw["id"]);
  const createdAt = measuredAt(raw["createdAt"], now);
  const scenario = crowdText(raw["scenario"], 128);
  const sourceIp = crowdText(raw["sourceIp"], 64);
  if (id === null || createdAt === null || scenario === "" || sourceIp === "") return null;
  const country = crowdText(raw["sourceCountry"], 8);
  const eventsRaw = raw["eventsCount"];
  return { id, scenario, sourceIp, sourceCountry: country === "" ? null : country, createdAt, eventsCount: eventsRaw === null || eventsRaw === undefined ? null : nonNegInt(eventsRaw, MAX_COUNT) };
}

function parseCrowdSecDecision(raw: unknown): CrowdSecDecision | null {
  if (!isObject(raw)) return null;
  const id = crowdId(raw["id"]);
  const value = crowdText(raw["value"], 64);
  const type = crowdText(raw["type"], 32);
  const scope = crowdText(raw["scope"], 32);
  const duration = crowdText(raw["duration"], 32);
  const origin = crowdText(raw["origin"], 32);
  if (id === null || value === "" || type === "" || scope === "" || duration === "" || origin === "") return null;
  const scenario = crowdText(raw["scenario"], 128);
  return { id, value, type, scope, duration, origin, scenario: scenario === "" ? null : scenario };
}

/**
 * Estado de CrowdSec. Sin `installed` booleano, sin listas o sin una hora válida se rechaza entero;
 * una alerta o decisión malformada se descarta y el resto sigue. Listas acotadas a 50 y 100.
 */
function parseCrowdSecState(data: Obj, now: number): CrowdSecState | null {
  const at = measuredAt(data["measuredAt"], now);
  if (at === null || typeof data["installed"] !== "boolean" || !Array.isArray(data["alerts"]) || !Array.isArray(data["decisions"])) return null;
  const versionRaw = data["version"];
  if (versionRaw !== null && versionRaw !== undefined && typeof versionRaw !== "string") return null;
  const version = crowdText(versionRaw, 64);
  const alerts: CrowdSecAlert[] = [];
  for (const raw of data["alerts"]) {
    if (alerts.length >= MAX_CROWDSEC_ALERTS) break;
    const alert = parseCrowdSecAlert(raw, now);
    if (alert) alerts.push(alert);
  }
  const decisions: CrowdSecDecision[] = [];
  for (const raw of data["decisions"]) {
    if (decisions.length >= MAX_CROWDSEC_DECISIONS) break;
    const decision = parseCrowdSecDecision(raw);
    if (decision) decisions.push(decision);
  }
  return { installed: data["installed"], version: version === "" ? null : version, alerts, decisions, measuredAt: at };
}

function parseState(data: Obj, now: number): ConnectorActionMessage | null {
  const body = data["data"];
  if (!isObject(body)) return null;
  switch (data["kind"]) {
    case "updates": {
      const parsed = parseUpdatesState(body, now);
      return parsed ? { type: "state", kind: "updates", data: parsed } : null;
    }
    case "security": {
      const parsed = parseSecurityState(body, now);
      return parsed ? { type: "state", kind: "security", data: parsed } : null;
    }
    case "processes": {
      const parsed = parseProcessesState(body, now);
      return parsed ? { type: "state", kind: "processes", data: parsed } : null;
    }
    case "crowdsec": {
      const parsed = parseCrowdSecState(body, now);
      return parsed ? { type: "state", kind: "crowdsec", data: parsed } : null;
    }
    default:
      return null;
  }
}

function parseActionResult(data: Obj): ConnectorActionMessage | null {
  const actionId = data["actionId"];
  const status = data["status"];
  if (typeof actionId !== "string" || !SESSION_ID.test(actionId)) return null;
  if (typeof status !== "string" || !(ACTION_RESULT_STATUSES as readonly string[]).includes(status)) return null;
  // Fase 7: el canal de almacenamiento devuelve su carga útil aquí. Solo se exige que sea un objeto
  // (la forma fina de cada `op` la comprueba quien la consume); un `data` de otro tipo invalida el mensaje.
  // `null` cuenta como «sin carga útil»: el connector manda `"data":null` cuando la operación falla
  // (un puntero nulo tipado se serializa como null), y tratarlo como mensaje inválido hacía que el
  // Durable Object lo descartara y la petición muriese con un 504 en vez de con su error.
  const payload = data["data"];
  if (payload !== undefined && payload !== null && !isObject(payload)) return null;
  const base = {
    type: "action.result" as const,
    actionId,
    status: status as (typeof ACTION_RESULT_STATUSES)[number],
    summary: adminText(data["summary"], 300),
  };
  return payload === undefined || payload === null ? base : { ...base, data: payload as unknown as StorageResponse };
}

/**
 * Campos del modo gestionado. Un connector anterior no los envía y se omiten. `managed` solo con `true`
 * estricto; si las carpetas no tienen forma válida se anuncian como ninguna (nunca se muestra lo ilegible).
 */
function permissionFields(data: Obj): Pick<HelloActionsFields, "managed" | "fileRoots" | "filesWrite" | "allowTasks"> {
  if (data["managed"] === undefined) return {};
  const checked = checkPermissions({ allowActions: true, allowPty: false, allowTasks: false, fileRoots: data["fileRoots"], filesWrite: false });
  return {
    managed: data["managed"] === true,
    fileRoots: checked.ok ? checked.value.fileRoots : [],
    filesWrite: data["filesWrite"] === true,
    // Solo connector >= TASKS_MIN_VERSION lo envía; si falta, «Tareas» está apagado.
    allowTasks: data["allowTasks"] === true,
  };
}

/** Valida un mensaje del connector; null si no tiene forma conocida. */
export function parseConnectorMessage(raw: string, now: number): ConnectorInbound | null {
  if (raw.length > MAX_CONNECTOR_RESULT_MESSAGE) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  // El tope normal sigue valiendo para todo salvo el resultado del canal de almacenamiento.
  if (raw.length > MAX_CONNECTOR_MESSAGE && data["type"] !== "action.result") return null;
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
        // Fase 5: un connector antiguo no declara nada → todo desactivado. Solo `true` estricto cuenta.
        ...permissionFields(data),
        allowActions: data["allowActions"] === true,
        packageManager: packageManager(data["packageManager"]),
        clamav: data["clamav"] === true,
        crowdsec: data["crowdsec"] === true,
      };
    case "capabilities": {
      // Fase 7: mismas reglas que el hello; sin `data` válido no hay nada que anunciar.
      const body = data["data"];
      if (!isObject(body)) return null;
      return {
        type: "capabilities",
        data: { ...permissionFields(body), ...(typeof body["allowPty"] === "boolean" ? { allowPty: body["allowPty"] } : {}), allowActions: body["allowActions"] === true, packageManager: packageManager(body["packageManager"]), clamav: body["clamav"] === true, crowdsec: body["crowdsec"] === true },
      };
    }
    case "state":
      return parseState(data, now);
    case "action.result":
      return parseActionResult(data);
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
    case "task.update": {
      const update = parseTaskUpdate(data);
      return update ? { type: "task.update", update } : null;
    }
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
