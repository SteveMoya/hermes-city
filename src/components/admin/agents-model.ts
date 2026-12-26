// Lógica pura de la pestaña «Agentes» (sin React ni red): qué agentes se listan y con qué insignia, qué
// hacen ahora, cuáles se abren en una terminal, con qué comando y por qué la terminal no se puede abrir.
import type { ServerCapabilities } from "../../lib/admin-protocol";
import { AGENT_RUNTIMES, isAgentRuntime, type AgentRuntime } from "../../lib/tasks-protocol";
import type { Agent, Building } from "../../lib/types";

export const AGENT_RUNTIME_LABELS: Record<AgentRuntime, string> = {
  hermes: "Hermes",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
};

/** Rol que el Worker pone a los perfiles de Hermes (los únicos de Hermes que se abren en una terminal). */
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
  // El rol es la etiqueta del programa (+ « session»): mismo texto que AGENT_RUNTIME_LABELS y el Worker.
  for (const runtime of AGENT_RUNTIMES) {
    if (runtime !== "hermes" && agent.role.startsWith(AGENT_RUNTIME_LABELS[runtime])) return runtime;
  }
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

/**
 * Binario que abre la TUI de cada programa que no es Hermes. Es una constante: el comando nunca se construye con
 * datos del agente (nombre, modelo, tarea…), que los declara el connector y no son de fiar.
 */
const RUNTIME_BINARY: Readonly<Record<Exclude<AgentRuntime, "hermes">, string>> = {
  opencode: "opencode",
  antigravity: "agy",
  claude: "claude",
  codex: "codex",
};

/**
 * Comando que lanza el agente en su TUI en la terminal completa. Un perfil de Hermes → `hermes -p <perfil> --tui`
 * (null si su nombre no es seguro); OpenCode, Antigravity, Claude Code y Codex → su binario fijo; null en el resto.
 */
export function agentLaunchCommand(agent: Agent): string | null {
  const runtime = runtimeOf(agent);
  if (runtime === null) return null;
  if (runtime !== "hermes") return RUNTIME_BINARY[runtime];
  if (!isHermesProfile(agent) || !SAFE_PROFILE_NAME.test(agent.name)) return null;
  return `hermes -p ${agent.name} --tui`;
}

/** Por qué este agente no se abre en una terminal; null si se abre (tiene comando). */
export function agentTerminalBlock(agent: Agent): string | null {
  const runtime = runtimeOf(agent);
  if (runtime !== null && runtime !== "hermes") return null;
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
