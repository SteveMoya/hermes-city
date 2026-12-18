// Tareas a agentes desde la pestaña «Agentes» (parte A). Contrato en src/lib/tasks-protocol.ts.
//
//   GET  /api/buildings/:id/tasks                → {tasks}, las más recientes primero, descifradas
//   POST /api/buildings/:id/tasks                → 201 {task}
//   POST /api/buildings/:id/tasks/:taskId/cancel → 200 {task}
//
// Defensas, en este orden y todas ANTES de enviar nada al connector:
//   1. solo una persona: una clave de agente nunca llega aquí (403), tenga el alcance que tenga;
//   2. forma (400), servidor (404) y `AES_KEY` (503: sin cifrado ni auditoría no hay tareas);
//   3. connector en línea, permiso «Tareas», versión mínima y tope de tareas vivas (409);
//   4. auditoría (si falla: 500 y no se guarda ni se envía nada); después la fila y el envío.
// Las instrucciones nunca van al detalle de auditoría ni quedan en claro en D1.
import { Hono, type Context } from "hono";
import { versionAtLeast } from "../../src/lib/permissions";
import {
  checkTaskRequest,
  isTaskId,
  isTerminalTask,
  TASK_LIMITS,
  TASK_LIST_LIMIT,
  TASKS_MIN_VERSION,
  type TaskListResponse,
  type TaskResponse,
} from "../../src/lib/tasks-protocol";
import { D1AdminRepository } from "./admin-db";
import { writeAuditEntry } from "./audit-log";
import { denyAgentKey, type AuthVariables } from "./auth";
import { auditKeyErrorMessage, importAuditKey } from "./crypto";
import type { Env } from "./env";
import { D1TaskRepository } from "./tasks-db";
import { isValidId } from "./validation";

type AppEnv = { Bindings: Env; Variables: AuthVariables };
type Ctx = Context<AppEnv>;

export const tasksRoutes = new Hono<AppEnv>();

export const TASKS_PERMISSION_OFF = "Activa el permiso «Tareas» en la pestaña «Permisos»";
const OFFLINE = "El connector de este servidor no está en línea.";

/** Solo JSON explícito, igual que index.ts. */
async function readJson(c: Ctx): Promise<unknown> {
  const type = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return undefined;
  try {
    return await c.req.json<unknown>();
  } catch {
    return undefined;
  }
}

/** Comprobaciones comunes: persona, id, servidor y clave. Devuelve la respuesta de error o el repositorio. */
async function prepare(c: Ctx, buildingId: string): Promise<Response | { tasks: D1TaskRepository; admin: D1AdminRepository }> {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const admin = new D1AdminRepository(c.env.DB);
  if ((await admin.buildingName(c.env.WORLD_ID, buildingId)) === null) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  const key = await importAuditKey(c.env.AES_KEY);
  if (!key.ok) return c.json({ error: auditKeyErrorMessage(key.reason) }, 503);
  return { tasks: new D1TaskRepository(c.env.DB, key.key), admin };
}

const room = (c: Ctx) => c.env.WORLD_ROOM.get(c.env.WORLD_ROOM.idFromName(c.env.WORLD_ID));

tasksRoutes.get("/api/buildings/:id/tasks", async (c) => {
  const ready = await prepare(c, c.req.param("id"));
  if (ready instanceof Response) return ready;
  return c.json({ tasks: await ready.tasks.list(c.req.param("id"), TASK_LIST_LIMIT) } satisfies TaskListResponse);
});

tasksRoutes.post("/api/buildings/:id/tasks", async (c) => {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const checked = checkTaskRequest(await readJson(c));
  if (!checked.ok) return c.json({ error: checked.error }, 400);
  const ready = await prepare(c, buildingId);
  if (ready instanceof Response) return ready;

  const [online, capabilities, version, live] = await Promise.all([
    ready.admin.connectorOnline(buildingId),
    ready.admin.getCapabilities(buildingId),
    ready.admin.connectorVersion(buildingId),
    ready.tasks.countLive(buildingId),
  ]);
  if (!online) return c.json({ error: OFFLINE }, 409);
  if (!capabilities.allowTasks) return c.json({ error: TASKS_PERMISSION_OFF }, 409);
  if (!versionAtLeast(version, TASKS_MIN_VERSION)) return c.json({ error: `Actualiza el connector a ${TASKS_MIN_VERSION} o posterior para enviarle tareas.` }, 409);
  if (live >= TASK_LIMITS.liveMax) {
    return c.json({ error: `Este servidor ya tiene ${TASK_LIMITS.liveMax} tareas sin terminar. Espera a que acabe alguna o cancélala.` }, 409);
  }

  const { profile, title, body } = checked.value;
  const id = crypto.randomUUID();
  const actor = c.get("actor") ?? "desconocido";
  // Si la auditoría falla se lanza aquí (500): no queda fila que reenviar ni llega nada al connector.
  await writeAuditEntry(c.env, { buildingId, sessionId: null, actor, kind: "task.create", mode: null, detail: `tarea=${id} perfil=${profile} título=${JSON.stringify(title)}` });
  const task = await ready.tasks.insert({ id, buildingId, profile, title, body, createdBy: actor, at: new Date().toISOString() });
  // Si no llega (el socket cayó entre medias), sigue «Enviando» y se reenvía al reconectar.
  await room(c).sendTask(buildingId, { type: "task.create", taskId: id, profile, title, body });
  return c.json({ task } satisfies TaskResponse, 201);
});

tasksRoutes.post("/api/buildings/:id/tasks/:taskId/cancel", async (c) => {
  const buildingId = c.req.param("id");
  const ready = await prepare(c, buildingId);
  if (ready instanceof Response) return ready;
  const taskId = c.req.param("taskId");
  const row = isTaskId(taskId) ? await ready.tasks.row(buildingId, taskId) : null;
  if (!row) return c.json({ error: `No existe la tarea ${taskId} en este servidor` }, 404);
  if (isTerminalTask(row.status)) return c.json({ error: "La tarea ya terminó." }, 409);
  if (!(await ready.admin.connectorOnline(buildingId))) return c.json({ error: OFFLINE }, 409);

  await writeAuditEntry(c.env, { buildingId, sessionId: null, actor: c.get("actor") ?? "desconocido", kind: "task.cancel", mode: null, detail: `tarea=${taskId} perfil=${row.profile} estado=${row.status}` });
  // Sin confirmar por el connector no hay nada que esperar: se da por cancelada. Si ya la había creado,
  // el `task.cancel` la archiva igualmente (y su aviso posterior se ignora: la tarea ya terminó).
  const at = new Date().toISOString();
  if (row.status !== "cancelling") {
    const status = row.status === "sending" ? "cancelled" : "cancelling";
    if (!(await ready.tasks.change(row, { status, at }))) return c.json({ error: "La tarea cambió mientras tanto. Recarga y vuelve a intentarlo." }, 409);
    if (status === "cancelled") await ready.tasks.prune(buildingId);
  }
  await room(c).sendTask(buildingId, { type: "task.cancel", taskId });
  const task = await ready.tasks.get(buildingId, taskId);
  if (!task) return c.json({ error: `No existe la tarea ${taskId} en este servidor` }, 404);
  return c.json({ task } satisfies TaskResponse);
});
