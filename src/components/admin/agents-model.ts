// Lógica pura de la pestaña «Agentes» (sin React ni red): qué agentes se listan y con qué insignia, qué
// hacen ahora, quién recibe tareas, por qué no se pueden enviar, etiquetas de estado y grupos de tareas.
import type { ServerCapabilities } from "../../lib/admin-protocol";
import { versionAtLeast } from "../../lib/permissions";
import { TASKS_MIN_VERSION, isAgentRuntime, isTerminalTask, type AgentRuntime, type AgentTask, type TaskStatus } from "../../lib/tasks-protocol";
import type { Agent, Building } from "../../lib/types";

export const AGENT_RUNTIME_LABELS: Record<AgentRuntime, string> = {
  hermes: "Hermes",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/** Rol que el Worker pone a los perfiles de Hermes: los únicos que reciben tareas. */
export const HERMES_PROFILE_ROLE = "Hermes agent";
const HERMES_SUBAGENT_ROLE = "Hermes subagent";

/** Textos de la tabla «Estados» del plan. */
export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  sending: "Enviando",
  queued: "En cola",
  running: "En curso",
  attention: "Necesita atención",
  done: "Terminada",
  cancelling: "Cancelando…",
  cancelled: "Cancelada",
  failed: "Fallida",
};

export type TaskGroupId = "queued" | "running" | "attention" | "finished";

/** Grupos del detalle del agente. «Enviando» espera en la cola; «Cancelando…» sigue en curso hasta que acaba. */
export const TASK_GROUPS: ReadonlyArray<{ id: TaskGroupId; label: string; statuses: readonly TaskStatus[] }> = [
  { id: "queued", label: "En cola", statuses: ["sending", "queued"] },
  { id: "running", label: "En curso", statuses: ["running", "cancelling"] },
  { id: "attention", label: "Necesita atención", statuses: ["attention"] },
  { id: "finished", label: "Terminadas", statuses: ["done", "cancelled", "failed"] },
];

/**
 * Programa del agente. Solo los que descubre el connector (`source: "hermes"`) tienen uno; si un connector
 * anterior no envía `runtime`, se deduce del rol que pone el Worker. Desconocido → null (no se lista).
 */
export function runtimeOf(agent: Agent): AgentRuntime | null {
  if (agent.source !== "hermes") return null;
  if (isAgentRuntime(agent.runtime)) return agent.runtime;
  if (agent.role.startsWith("Hermes")) return "hermes";
  if (agent.role.startsWith("OpenCode")) return "opencode";
  if (agent.role.startsWith("Antigravity")) return "antigravity";
  return null;
}

/** Agentes del servidor que muestra la pestaña: solo los descubiertos, nunca los manuales ni los de demo. */
export function listedAgents(building: Building): Agent[] {
  return building.floors.flatMap((floor) => floor.agents).filter((agent) => runtimeOf(agent) !== null);
}

export function isHermesProfile(agent: Agent): boolean {
  return runtimeOf(agent) === "hermes" && agent.role === HERMES_PROFILE_ROLE;
}

/** Qué hace ahora. Antigravity no expone su trabajo en curso: se dice así, sin inventarlo. */
export function agentActivity(agent: Agent): string {
  if (agent.task) return agent.task;
  const busy = agent.state === "working" || agent.state === "thinking";
  if (busy && runtimeOf(agent) === "antigravity") return "En ejecución, sin detalle";
  return "Sin tarea en curso";
}

/** Por qué este agente no recibe tareas; null si es un perfil de Hermes. */
export function agentTaskBlock(agent: Agent): string | null {
  const runtime = runtimeOf(agent);
  if (runtime === "opencode" || runtime === "antigravity") {
    return `${AGENT_RUNTIME_LABELS[runtime]} es solo visible por ahora: no recibe tareas desde el panel.`;
  }
  if (runtime === "hermes" && agent.role === HERMES_SUBAGENT_ROLE) {
    return "Es un subagente: lo lanza su perfil de Hermes. Envía la tarea al perfil.";
  }
  if (!isHermesProfile(agent)) return "Este agente no recibe tareas.";
  return null;
}

export type TaskSendBlockCode = "offline" | "outdated" | "permission" | "loading";

/** Por qué no se pueden enviar tareas a este servidor ahora; null si se puede. */
export function taskSendBlock(building: Building, capabilities: ServerCapabilities | null): { code: TaskSendBlockCode; text: string } | null {
  const connector = building.connector ?? null;
  if (!connector || connector.status !== "online") {
    return { code: "offline", text: "El connector de este servidor no está en línea: las tareas se podrán enviar cuando vuelva a conectarse." };
  }
  if (!versionAtLeast(connector.version, TASKS_MIN_VERSION)) {
    return { code: "outdated", text: `El connector es anterior a ${TASKS_MIN_VERSION}: actualiza el connector para enviar tareas.` };
  }
  if (!capabilities) return { code: "loading", text: "Comprobando los permisos del servidor…" };
  if (!capabilities.allowTasks) {
    return { code: "permission", text: "El permiso «Tareas» está apagado en este servidor: actívalo en su pestaña «Permisos»." };
  }
  return null;
}

/** Se cancela una tarea viva que no se esté cancelando ya. */
/** «Delegada por …» para una tarea que encargó un agente de otro servidor (parte B); null si la envió una persona. */
export function taskOrigin(task: Pick<AgentTask, "originBuildingId">, buildings: readonly Pick<Building, "id" | "name">[]): string | null {
  if (task.originBuildingId === null) return null;
  const origin = buildings.find((b) => b.id === task.originBuildingId);
  return origin ? `Delegada por ${origin.name}` : "Delegada por un servidor que ya no existe";
}

export function canCancelTask(task: AgentTask): boolean {
  return !isTerminalTask(task.status) && task.status !== "cancelling";
}

export interface TaskGroup {
  id: TaskGroupId;
  label: string;
  tasks: AgentTask[];
}

/** Tareas de un perfil, repartidas en los grupos del detalle (se conserva el orden de llegada). */
export function groupTasks(tasks: readonly AgentTask[], profile: string): TaskGroup[] {
  const own = tasks.filter((task) => task.profile === profile);
  return TASK_GROUPS.map((group) => ({ id: group.id, label: group.label, tasks: own.filter((task) => group.statuses.includes(task.status)) }));
}
