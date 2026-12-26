// Lógica pura de la pestaña «Agentes» (sin React ni red): qué agentes se listan y con qué insignia, qué
// hacen ahora, cuáles se abren en una terminal, con qué comando y por qué la terminal no se puede abrir.
import type { ServerCapabilities } from "../../lib/admin-protocol";
import { isAgentRuntime, type AgentRuntime } from "../../lib/tasks-protocol";
import type { Agent, Building } from "../../lib/types";

export const AGENT_RUNTIME_LABELS: Record<AgentRuntime, string> = {
  hermes: "Hermes",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/** Rol que el Worker pone a los perfiles de Hermes: los únicos que se abren en una terminal. */
export const HERMES_PROFILE_ROLE = "Hermes agent";
const HERMES_SUBAGENT_ROLE = "Hermes subagent";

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

/**
 * Nombres de perfil que se pueden escribir en un shell tal cual: letras ASCII, dígitos, `_`, `.` y `-`, sin empezar
 * por `-` ni `.` (no es una opción ni un fichero oculto), hasta 64. El nombre lo declara el connector: cualquier
 * otro (espacios, `;`, `$()`, comillas, saltos de línea…) no produce comando y la terminal no se abre.
 */
const SAFE_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Comando que lanza el agente en su TUI en la terminal completa; null si no es un perfil de Hermes o su nombre no es seguro. */
export function agentLaunchCommand(agent: Agent): string | null {
  if (!isHermesProfile(agent) || !SAFE_PROFILE_NAME.test(agent.name)) return null;
  return `hermes -p ${agent.name} --tui`;
}

/** Por qué este agente no se abre en una terminal; null si es un perfil de Hermes con un nombre seguro. */
export function agentTerminalBlock(agent: Agent): string | null {
  const runtime = runtimeOf(agent);
  if (runtime === "opencode" || runtime === "antigravity") {
    return `${AGENT_RUNTIME_LABELS[runtime]} es solo visible por ahora: no se abre desde el panel.`;
  }
  if (runtime === "hermes" && agent.role === HERMES_SUBAGENT_ROLE) {
    return "Es un subagente: lo lanza su perfil de Hermes. Abre la terminal con el perfil.";
  }
  if (!isHermesProfile(agent)) return "Este agente no se abre desde el panel.";
  if (agentLaunchCommand(agent) === null) {
    return "El nombre de este perfil tiene caracteres que no se pueden escribir en una terminal: ábrelo a mano con hermes -p.";
  }
  return null;
}

export type TerminalBlockCode = "offline" | "permission" | "loading";

/** Por qué no se puede abrir la terminal completa de este servidor ahora; null si se puede. */
export function terminalBlock(building: Building, capabilities: ServerCapabilities | null): { code: TerminalBlockCode; text: string } | null {
  const connector = building.connector ?? null;
  if (!connector || connector.status !== "online") {
    return { code: "offline", text: "El connector de este servidor no está en línea: la terminal se podrá abrir cuando vuelva a conectarse." };
  }
  if (!connector.terminalEnabled) {
    return { code: "permission", text: "La terminal completa está apagada en este servidor: actívala en su pestaña «Permisos»." };
  }
  if (!capabilities) return { code: "loading", text: "Comprobando los permisos del servidor…" };
  if (!capabilities.allowPty) {
    return { code: "permission", text: "El connector no permite la terminal completa: actívala en su pestaña «Permisos»." };
  }
  return null;
}
