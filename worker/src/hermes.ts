// Agentes REALES de Hermes en la ciudad (S1): el connector informa de los perfiles y
// subagentes en curso; aquí se calcula, de forma PURA, qué cambiar en el edificio:
//   - Todos los agentes con source 'hermes' viven, por defecto, en un piso propio "Hermes"
//     (kind workspace, id determinista) que se crea si no existe. Su capacidad se ajusta a
//     max(3, agentes) — SOLO la de ese piso (los pisos del usuario nunca se tocan).
//   - Ids deterministas por (edificio, clave del connector): el mismo perfil es el mismo agente.
//   - Lo que ya no se informa (perfil borrado, subagente terminado) se elimina.
//   - Cambios de estado/tarea/tokens → ruta de ingesta (difusión inmediata, D1 por lotes);
//     altas, bajas y cambios de nombre/modelo → escritura en D1 + world.changed.
import { SPRITE_PALETTES, type Agent, type AgentState, type Building, type SpritePaletteName } from "../../src/lib/types";
import type { AgentRuntime } from "../../src/lib/tasks-protocol";
import type { HermesAgentKind, HermesAgentReport } from "./connector-protocol";

export const HERMES_FLOOR_NAME = "Hermes";
export const HERMES_FLOOR_MIN_CAPACITY = 3;
const MAX_TASK = 160;

/** FNV-1a de 32 bits (determinista, sin dependencias; no es criptográfico ni lo necesita). */
function fnv1a(text: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function hash64Hex(text: string): string {
  return fnv1a(text).toString(16).padStart(8, "0") + fnv1a(text, 0x9747b28c).toString(16).padStart(8, "0");
}

export function hermesFloorId(buildingId: string): string {
  const candidate = `${buildingId}-hermes`;
  return candidate.length <= 64 ? candidate : `hermes-floor-${hash64Hex(buildingId)}`;
}

export function hermesAgentId(buildingId: string, key: string): string {
  return `hermes-${hash64Hex(`${buildingId}|${key}`)}`;
}

const RUNTIME_LABEL: Readonly<Record<AgentRuntime, string>> = {
  hermes: "Hermes",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
};

export function hermesRole(kind: HermesAgentKind, runtime: AgentRuntime = "hermes"): string {
  if (kind === "profile") return "Hermes agent";
  if (kind === "subagent") return "Hermes subagent";
  return kind === "session" ? `${RUNTIME_LABEL[runtime]} session` : RUNTIME_LABEL[runtime];
}

function palette(key: string): SpritePaletteName {
  return SPRITE_PALETTES[fnv1a(key) % SPRITE_PALETTES.length] ?? "cobalt";
}

/** Tarea visible: título de la sesión (≤ 80, lo corta el connector) + herramienta en uso. */
export function hermesTask(report: Pick<HermesAgentReport, "task" | "tool">): string | null {
  const { task, tool } = report;
  const text = task && tool ? `${task} · usando ${tool}` : tool ? `usando ${tool}` : task;
  if (text === null || text === "") return null;
  return Array.from(text).slice(0, MAX_TASK).join("");
}

export interface HermesAgentInsert {
  id: string;
  floorId: string;
  name: string;
  role: string;
  state: AgentState;
  model: string;
  task: string | null;
  tokensToday: number;
  lastSeenAt: string;
  palette: SpritePaletteName;
  runtime: AgentRuntime;
}

export interface HermesStateUpdate {
  agentId: string;
  state: AgentState;
  task: string | null;
  tokensToday: number;
  at: string;
}

export interface HermesPlan {
  buildingId: string;
  floorId: string;
  createFloor: boolean;
  inserts: HermesAgentInsert[];
  /** Nombre, rol o modelo distintos: cambio de estructura (D1 + world.changed). */
  updates: Array<{ id: string; name: string; role: string; model: string }>;
  deletes: string[];
  /** Solo estado/tarea/tokens/actividad: van por la ruta de ingesta. */
  stateUpdates: HermesStateUpdate[];
}

export function isStructural(plan: HermesPlan): boolean {
  return plan.createFloor || plan.inserts.length > 0 || plan.updates.length > 0 || plan.deletes.length > 0;
}

/** Agentes de Hermes que ya están en el edificio (en cualquier piso: el usuario puede moverlos). */
export function hermesAgentsOf(building: Building): Agent[] {
  return building.floors.flatMap((f) => f.agents.filter((a) => a.source === "hermes"));
}

export function planHermesUpsert(building: Building, reports: readonly HermesAgentReport[]): HermesPlan {
  const floorId = hermesFloorId(building.id);
  const existing = new Map(hermesAgentsOf(building).map((a) => [a.id, a]));
  const plan: HermesPlan = { buildingId: building.id, floorId, createFloor: false, inserts: [], updates: [], deletes: [], stateUpdates: [] };
  const wanted = new Set<string>();
  for (const report of reports) {
    const id = hermesAgentId(building.id, report.key);
    if (wanted.has(id)) continue;
    wanted.add(id);
    const role = hermesRole(report.kind, report.runtime);
    const task = hermesTask(report);
    const current = existing.get(id);
    if (!current) {
      plan.inserts.push({
        id,
        floorId,
        name: report.name,
        role,
        state: report.state,
        model: report.model,
        task,
        tokensToday: report.tokensToday,
        lastSeenAt: report.lastSeenAt,
        palette: palette(report.key),
        runtime: report.runtime,
      });
      continue;
    }
    if (current.name !== report.name || current.role !== role || current.model !== report.model) {
      plan.updates.push({ id, name: report.name, role, model: report.model });
    }
    if (
      current.state !== report.state ||
      current.task !== task ||
      current.tokensToday !== report.tokensToday ||
      current.lastSeenAt !== report.lastSeenAt
    ) {
      plan.stateUpdates.push({ agentId: id, state: report.state, task, tokensToday: report.tokensToday, at: report.lastSeenAt });
    }
  }
  plan.deletes = [...existing.keys()].filter((id) => !wanted.has(id));
  plan.createFloor = plan.inserts.length > 0 && !building.floors.some((f) => f.id === floorId);
  return plan;
}

/** Connector caído o revocado: no sabemos qué hacen → offline (nunca se inventa un estado). */
export function offlineUpdates(building: Building, at: string): HermesStateUpdate[] {
  return hermesAgentsOf(building)
    .filter((a) => a.state !== "offline")
    .map((a) => ({ agentId: a.id, state: "offline" as const, task: null, tokensToday: a.tokensToday, at }));
}
