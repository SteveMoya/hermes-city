// Contrato de las tareas a agentes (pestaña «Agentes»), compartido por la UI, el Worker y, en su forma de
// cable, el connector (connector/tasks.go). Las tareas las ejecuta `hermes kanban` en el host: aquí solo se
// valida la petición, se traducen los estados del tablero y se decide qué cambio de estado es válido.

/** Programas de agentes que el connector sabe leer. Solo `hermes` recibe tareas. */
export const AGENT_RUNTIMES = ["hermes", "opencode", "antigravity", "claude", "codex"] as const;
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];

export function isAgentRuntime(value: unknown): value is AgentRuntime {
  return typeof value === "string" && (AGENT_RUNTIMES as readonly string[]).includes(value);
}

/** Primera versión del connector que entiende `task.*` y el permiso `allowTasks`. */
export const TASKS_MIN_VERSION = "v0.10.0";

/**
 * Estados del panel. `sending` y `cancelling` los pone el Worker (aún sin confirmar por el connector);
 * el resto llega del connector, traducido desde el tablero de kanban.
 */
export const TASK_STATUSES = ["sending", "queued", "running", "attention", "done", "cancelling", "cancelled", "failed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Estados que el connector puede comunicar. */
export const CONNECTOR_TASK_STATUSES = ["queued", "running", "attention", "done", "cancelled", "failed"] as const;
export type ConnectorTaskStatus = (typeof CONNECTOR_TASK_STATUSES)[number];

const TERMINAL: readonly TaskStatus[] = ["done", "cancelled", "failed"];

export function isTerminalTask(status: TaskStatus): boolean {
  return TERMINAL.includes(status);
}

export const TASK_LIMITS = {
  titleMax: 200,
  bodyMax: 8000,
  resultMax: 16000,
  errorMax: 500,
  kanbanIdMax: 128,
  /** Tareas no terminadas a la vez por servidor. */
  liveMax: 20,
  /** Tareas terminadas que se conservan por servidor. */
  keepFinished: 200,
} as const;

const KANBAN_TO_PANEL: Readonly<Record<string, ConnectorTaskStatus>> = {
  triage: "queued",
  todo: "queued",
  scheduled: "queued",
  ready: "queued",
  running: "running",
  blocked: "attention",
  review: "attention",
  done: "done",
  archived: "cancelled",
};

/** Estado de `hermes kanban` → estado del panel; `null` si el tablero trae uno desconocido. */
export function statusFromKanban(kanban: string): ConnectorTaskStatus | null {
  return Object.hasOwn(KANBAN_TO_PANEL, kanban) ? (KANBAN_TO_PANEL[kanban] ?? null) : null;
}

/**
 * Estado resultante al recibir `incoming`, o `null` si se ignora: una tarea terminada no cambia, una que se
 * está cancelando solo pasa a un estado final y repetir el estado actual no es un cambio.
 */
export function nextTaskStatus(current: TaskStatus, incoming: TaskStatus): TaskStatus | null {
  if (isTerminalTask(current) || incoming === current) return null;
  if (current === "cancelling" && !isTerminalTask(incoming)) return null;
  return incoming;
}

/* ------------------------------------------------------------------ */
/* REST (solo sesión humana; una clave de agente recibe 403)            */
/*   GET  /api/buildings/:id/tasks               → 200 TaskListResponse  */
/*   POST /api/buildings/:id/tasks               → 201 TaskResponse      */
/*        400 cuerpo · 404 · 409 sin conexión, «Tareas» apagado,         */
/*        connector anterior a TASKS_MIN_VERSION o tope de vivas ·       */
/*        503 sin AES_KEY                                                */
/*   POST /api/buildings/:id/tasks/:taskId/cancel → 200 TaskResponse     */
/*        409 si ya terminó o sin conexión                               */
/* ------------------------------------------------------------------ */

/** Tareas que devuelve el listado, las más recientes primero. */
export const TASK_LIST_LIMIT = 50;

export interface TaskCreateRequest {
  /** Perfil de Hermes que recibe la tarea (`default` es el HERMES_HOME raíz). */
  profile: string;
  title: string;
  /** Instrucciones. Llegan al host por stdin, nunca como argumento. */
  body: string;
}

export type TaskRequestCheck = { ok: true; value: TaskCreateRequest } | { ok: false; error: string };

/** Empieza por letra o número: nunca puede leerse como una opción de la línea de órdenes. */
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Controles salvo tabulador, salto de línea y retorno de carro (estos solo valen en las instrucciones).
const TITLE_BAD = /\p{Cc}/u;
const BODY_BAD = /[^\P{Cc}\t\n\r]/u;

export function checkTaskRequest(input: unknown): TaskRequestCheck {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, error: "El cuerpo debe ser un objeto" };
  const { profile, title, body, ...extra } = input as Record<string, unknown>;
  const unknown = Object.keys(extra)[0];
  if (unknown !== undefined) return { ok: false, error: `Campo no admitido: ${unknown}` };
  if (typeof profile !== "string" || !PROFILE_RE.test(profile)) {
    return { ok: false, error: "El perfil debe empezar por letra o número y usar solo letras, números, «.», «_» o «-» (máximo 64)" };
  }
  if (typeof title !== "string" || typeof body !== "string") return { ok: false, error: "title y body son obligatorios" };
  const cleanTitle = title.trim();
  if (cleanTitle === "" || cleanTitle.length > TASK_LIMITS.titleMax || TITLE_BAD.test(cleanTitle)) {
    return { ok: false, error: `El título es obligatorio, de una línea y de ${TASK_LIMITS.titleMax} caracteres como mucho` };
  }
  if (body.trim() === "" || body.length > TASK_LIMITS.bodyMax || BODY_BAD.test(body)) {
    return { ok: false, error: `Las instrucciones son obligatorias, sin caracteres de control y de ${TASK_LIMITS.bodyMax} caracteres como mucho` };
  }
  return { ok: true, value: { profile, title: cleanTitle, body } };
}

/** Tarea tal como la ve el panel (GET /api/buildings/:id/tasks). */
export interface AgentTask {
  id: string;
  buildingId: string;
  profile: string;
  title: string;
  body: string;
  status: TaskStatus;
  /** Respuesta del agente, con los secretos redactados en el host. Se muestra siempre, también si falló. */
  result: string | null;
  error: string | null;
  /** Id de la tarea en el tablero de kanban, cuando el connector la confirma. */
  kanbanId: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /** Servidor desde el que la delegó un agente (parte B); null si la envió una persona. */
  originBuildingId: string | null;
}

/* ------------------------------------------------------------------ */
/* Cable connector ↔ Worker                                              */
/* ------------------------------------------------------------------ */

/** Worker → connector. Reenviar `task.create` es seguro: el id es la clave de idempotencia de kanban. */
export type WorkerTaskMessage =
  | { type: "task.create"; taskId: string; profile: string; title: string; body: string }
  | { type: "task.cancel"; taskId: string };

/** connector → Worker, solo cuando algo cambia. */
export interface TaskUpdate {
  taskId: string;
  status: ConnectorTaskStatus;
  kanbanId?: string;
  result?: string;
  error?: string;
  /** Hora del host en que se observó el cambio. */
  at: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isTaskId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function optionalText(value: unknown, max: number): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value.slice(0, max) : null;
}

/** Valida un `task.update` ya decodificado. `null` si algo no cuadra: el mensaje se descarta entero. */
export function parseTaskUpdate(data: Record<string, unknown>): TaskUpdate | null {
  const { taskId, status, kanbanId, result, error, at } = data;
  if (!isTaskId(taskId)) return null;
  if (typeof status !== "string" || !(CONNECTOR_TASK_STATUSES as readonly string[]).includes(status)) return null;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  if (kanbanId !== undefined && (typeof kanbanId !== "string" || kanbanId === "" || kanbanId.length > TASK_LIMITS.kanbanIdMax)) return null;
  const cleanResult = optionalText(result, TASK_LIMITS.resultMax);
  const cleanError = optionalText(error, TASK_LIMITS.errorMax);
  if (cleanResult === null || cleanError === null) return null;
  return {
    taskId,
    status: status as ConnectorTaskStatus,
    ...(kanbanId !== undefined ? { kanbanId } : {}),
    ...(cleanResult !== undefined ? { result: cleanResult } : {}),
    ...(cleanError !== undefined ? { error: cleanError } : {}),
    at,
  };
}

export interface TaskListResponse {
  tasks: AgentTask[];
}

export interface TaskResponse {
  task: AgentTask;
}
