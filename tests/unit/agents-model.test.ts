// Lógica pura de la pestaña «Agentes»: qué agentes se listan, su insignia, qué hacen ahora, si reciben
// tareas, por qué no se pueden enviar, etiquetas de estado y agrupación de tareas por perfil.
import { describe, expect, it } from "vitest";
import {
  AGENT_RUNTIME_LABELS,
  TASK_GROUPS,
  TASK_STATUS_LABELS,
  agentActivity,
  agentTaskBlock,
  canCancelTask,
  groupTasks,
  listedAgents,
  runtimeOf,
  taskSendBlock,
} from "../../src/components/admin/agents-model";
import { parseTask, parseTaskList } from "../../src/lib/admin-api";
import type { ServerCapabilities } from "../../src/lib/admin-protocol";
import { TASK_STATUSES, type AgentRuntime, type AgentTask, type TaskStatus } from "../../src/lib/tasks-protocol";
import type { Agent, Building, ConnectorInfo } from "../../src/lib/types";

const AT = "2026-12-18T10:00:00.000Z";

/** `runtime: undefined` quita el campo, como un connector anterior que no lo envía. */
function agent(over: Partial<Omit<Agent, "runtime">> & { runtime?: AgentRuntime | undefined } = {}): Agent {
  const { runtime, ...rest } = { runtime: "hermes" as AgentRuntime | undefined, ...over };
  const base: Agent = {
    id: "a-1",
    name: "default",
    role: "Hermes agent",
    state: "idle",
    model: "hermes-x",
    task: null,
    sprite: { pack: "office-worker", palette: "cobalt" },
    tokensToday: 0,
    lastSeenAt: AT,
    source: "hermes",
    ...rest,
  };
  return runtime === undefined ? base : { ...base, runtime };
}

function building(agents: Agent[], connector: Partial<ConnectorInfo> | null = {}): Building {
  return {
    id: "srv-1",
    name: "server-1",
    host: "vps-demo.example",
    provider: "",
    region: "",
    os: "linux",
    state: "healthy",
    skin: { facadeColor: "#000000", accentColor: "#FFFFFF", timeOfDay: "night" },
    position: { x: 0, z: 0 },
    metrics: null,
    floors: [{ id: "f0", name: "Taller", kind: "workspace", position: 0, capacity: 8, agents }],
    connector:
      connector === null
        ? null
        : { id: "c-1", status: "online", version: "v0.10.0", hostname: "vps", lastHeartbeatAt: AT, terminalEnabled: false, ...connector },
  };
}

const caps = (over: Partial<ServerCapabilities> = {}): ServerCapabilities => ({
  managed: true,
  allowActions: false,
  allowPty: false,
  allowTasks: true,
  fileRoots: [],
  filesWrite: false,
  packageManager: "apt",
  clamav: false,
  ...over,
});

function task(id: string, status: TaskStatus, over: Partial<AgentTask> = {}): AgentTask {
  return {
    id,
    buildingId: "srv-1",
    profile: "default",
    title: `tarea ${id}`,
    body: "hazlo",
    status,
    result: null,
    error: null,
    kanbanId: null,
    createdAt: AT,
    updatedAt: AT,
    finishedAt: null,
    originBuildingId: null,
    ...over,
  };
}

describe("etiquetas de estado", () => {
  it("usa los textos de la tabla «Estados» del plan para cada estado", () => {
    expect(TASK_STATUS_LABELS).toEqual({
      sending: "Enviando",
      queued: "En cola",
      running: "En curso",
      attention: "Necesita atención",
      done: "Terminada",
      cancelling: "Cancelando…",
      cancelled: "Cancelada",
      failed: "Fallida",
    });
  });

  it("los cuatro grupos cubren cada estado exactamente una vez", () => {
    expect(TASK_GROUPS.map((g) => g.label)).toEqual(["En cola", "En curso", "Necesita atención", "Terminadas"]);
    const all = TASK_GROUPS.flatMap((g) => g.statuses);
    expect([...all].sort()).toEqual([...TASK_STATUSES].sort());
  });
});

describe("runtimeOf y listedAgents", () => {
  it("solo lista los agentes descubiertos por el connector; los manuales y de demo no aparecen", () => {
    const list = listedAgents(
      building([
        agent({ id: "h", name: "default" }),
        agent({ id: "m", source: "manual", runtime: undefined, role: "ops" }),
        agent({ id: "d", source: "demo", runtime: undefined, role: "ops" }),
        agent({ id: "o", name: "OpenCode", role: "OpenCode", runtime: "opencode" }),
      ]),
    );
    expect(list.map((a) => a.id)).toEqual(["h", "o"]);
  });

  it("no inventa agentes: un servidor sin agentes de un programa no muestra ninguno de ese programa", () => {
    const list = listedAgents(building([agent({ id: "h" })]));
    expect(list.map((a) => runtimeOf(a))).toEqual(["hermes"]);
    expect(listedAgents(building([]))).toEqual([]);
  });

  it("deduce el programa por el rol si un connector antiguo no envía `runtime`; uno desconocido no se lista", () => {
    expect(runtimeOf(agent({ runtime: undefined, role: "Hermes subagent" }))).toBe("hermes");
    expect(runtimeOf(agent({ runtime: undefined, role: "OpenCode session" }))).toBe("opencode");
    expect(runtimeOf(agent({ runtime: undefined, role: "Antigravity" }))).toBe("antigravity");
    expect(runtimeOf(agent({ runtime: undefined, role: "otro" }))).toBeNull();
    expect(runtimeOf(agent({ source: "manual", role: "Hermes agent" }))).toBeNull();
    expect(listedAgents(building([agent({ runtime: undefined, role: "otro" })]))).toEqual([]);
  });

  it("insignias Hermes / OpenCode / Antigravity", () => {
    expect(AGENT_RUNTIME_LABELS).toEqual({ hermes: "Hermes", opencode: "OpenCode", antigravity: "Antigravity" });
  });
});

describe("agentActivity", () => {
  it("Antigravity trabajando sin tarea: «En ejecución, sin detalle»", () => {
    expect(agentActivity(agent({ runtime: "antigravity", role: "Antigravity", state: "working", task: null }))).toBe("En ejecución, sin detalle");
  });

  it("muestra la tarea en vivo si la hay, y si no, que no tiene ninguna", () => {
    expect(agentActivity(agent({ state: "working", task: "revisar discos" }))).toBe("revisar discos");
    expect(agentActivity(agent({ state: "idle", task: null }))).toBe("Sin tarea en curso");
    expect(agentActivity(agent({ runtime: "antigravity", role: "Antigravity", state: "idle", task: null }))).toBe("Sin tarea en curso");
  });
});

describe("agentTaskBlock: quién recibe tareas", () => {
  it("solo los perfiles de Hermes reciben tareas", () => {
    expect(agentTaskBlock(agent())).toBeNull();
  });

  it("OpenCode y Antigravity son solo visibles por ahora", () => {
    expect(agentTaskBlock(agent({ runtime: "opencode", role: "OpenCode session" }))).toContain("solo visible por ahora");
    expect(agentTaskBlock(agent({ runtime: "antigravity", role: "Antigravity" }))).toContain("solo visible por ahora");
  });

  it("los subagentes tienen su propio motivo", () => {
    const reason = agentTaskBlock(agent({ role: "Hermes subagent" }));
    expect(reason).toContain("subagente");
    expect(reason).not.toContain("solo visible");
  });
});

describe("taskSendBlock: por qué no se pueden enviar tareas", () => {
  it("sin connector o con el connector caído", () => {
    expect(taskSendBlock(building([], null), caps())?.code).toBe("offline");
    expect(taskSendBlock(building([], { status: "offline" }), caps())?.code).toBe("offline");
  });

  it("connector anterior a v0.10.0: pide actualizarlo", () => {
    const block = taskSendBlock(building([], { version: "v0.9.3" }), caps());
    expect(block?.code).toBe("outdated");
    expect(block?.text).toContain("actualiza el connector");
  });

  it("permiso «Tareas» apagado", () => {
    const block = taskSendBlock(building([]), caps({ allowTasks: false }));
    expect(block?.code).toBe("permission");
    expect(block?.text).toContain("«Tareas»");
  });

  it("sin capacidades todavía, se están comprobando", () => {
    expect(taskSendBlock(building([]), null)?.code).toBe("loading");
  });

  it("todo en orden: se pueden enviar", () => {
    expect(taskSendBlock(building([]), caps())).toBeNull();
    expect(taskSendBlock(building([], { version: "v0.11.2" }), caps())).toBeNull();
  });
});

describe("groupTasks y canCancelTask", () => {
  it("agrupa solo las tareas del perfil, en el orden de los grupos", () => {
    const tasks = [
      task("1", "sending"),
      task("2", "queued"),
      task("3", "running"),
      task("4", "cancelling"),
      task("5", "attention"),
      task("6", "done", { result: "hecho" }),
      task("7", "failed", { result: "a medias", error: "falló" }),
      task("8", "cancelled"),
      task("9", "queued", { profile: "otro" }),
    ];
    const groups = groupTasks(tasks, "default");
    expect(groups.map((g) => [g.id, g.tasks.map((t) => t.id)])).toEqual([
      ["queued", ["1", "2"]],
      ["running", ["3", "4"]],
      ["attention", ["5"]],
      ["finished", ["6", "7", "8"]],
    ]);
  });

  it("solo se cancelan las tareas vivas que no se están cancelando ya", () => {
    expect(canCancelTask(task("1", "sending"))).toBe(true);
    expect(canCancelTask(task("1", "queued"))).toBe(true);
    expect(canCancelTask(task("1", "running"))).toBe(true);
    expect(canCancelTask(task("1", "attention"))).toBe(true);
    expect(canCancelTask(task("1", "cancelling"))).toBe(false);
    expect(canCancelTask(task("1", "done"))).toBe(false);
    expect(canCancelTask(task("1", "failed"))).toBe(false);
    expect(canCancelTask(task("1", "cancelled"))).toBe(false);
  });
});

describe("parseTask / parseTaskList (admin-api)", () => {
  it("acepta una tarea bien formada", () => {
    const t = task("1", "done", { result: "ok", finishedAt: AT });
    expect(parseTask(t)).toEqual(t);
    expect(parseTaskList({ tasks: [t] })).toEqual([t]);
  });

  it("rechaza un estado desconocido o campos con otro tipo", () => {
    expect(parseTask({ ...task("1", "done"), status: "archived" })).toBeNull();
    expect(parseTask({ ...task("1", "done"), result: 3 })).toBeNull();
    expect(parseTask({ ...task("1", "done"), createdAt: "ayer" })).toBeNull();
    expect(parseTask(null)).toBeNull();
  });

  it("una lista sin array es inválida; las filas malas se descartan", () => {
    expect(parseTaskList({ tasks: "x" })).toBeNull();
    expect(parseTaskList({ tasks: [task("1", "queued"), { id: 1 }] })?.map((t) => t.id)).toEqual(["1"]);
  });
});
