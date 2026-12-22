// Colaboración entre servidores (parte B). Contrato en src/lib/delegation-protocol.ts.
//
// Interruptor «Colaboración» (solo una persona; una clave recibe 403 tenga los alcances que tenga):
//   GET/PUT /api/buildings/:id/collaboration
// Delegación (solo una clave con `tasks:delegate`; la tabla de key-scopes.ts ya la exigió):
//   GET  /api/delegation/targets · POST /api/delegation/tasks · GET /api/delegation/tasks/:taskId
//
// Defensas de `POST /api/delegation/tasks`, en este orden y todas ANTES de enviar nada:
//   1. clave con origen: el origen es el servidor vinculado a la clave, nunca un campo del cuerpo (400 si viene);
//   2. forma (400) y `AES_KEY` (503);
//   3. «Colaboración» en el origen y límites del origen: vivas y diarias (409);
//   4. destino: existe (404), no es el origen, tiene «Colaboración», en línea, «Tareas», versión, perfil y
//      tope por destino (409). Con `auto` además estado sano y métricas recientes;
//   5. auditoría en el destino (si falla: 500 y nada se guarda ni se envía); después la fila y el envío,
//      por el mismo camino que una tarea enviada desde el panel.
// Los límites se cuentan antes de insertar: dos delegaciones simultáneas pueden pasarse por una. El tope por
// minuto de la clave lo acota; un bucle entre dos servidores lo frenan los límites, no una comprobación de
// profundidad (el Worker no puede saber si quien delega está resolviendo a su vez una tarea delegada).
import { Hono, type Context } from "hono";
import {
  AUTO_TARGET,
  DEFAULT_PROFILE,
  DELEGATION_LIMITS,
  markDelegatedBody,
  pickTarget,
  unavailableReason,
  type CollaborationResponse,
  type DelegatedTask,
  type DelegatedTaskResponse,
  type DelegationTargetsResponse,
} from "../../src/lib/delegation-protocol";
import { checkTaskRequest, isTaskId, type AgentTask } from "../../src/lib/tasks-protocol";
import { D1AdminRepository } from "./admin-db";
import { D1AgentKeyRepository } from "./agent-keys-db";
import { writeAuditEntry } from "./audit-log";
import { denyAgentKey, type AuthVariables } from "./auth";
import { auditKeyErrorMessage, importAuditKey } from "./crypto";
import { D1DelegationRepository } from "./delegation-db";
import type { Env } from "./env";
import { D1TaskRepository } from "./tasks-db";
import { isValidId } from "./validation";

type AppEnv = { Bindings: Env; Variables: AuthVariables };
type Ctx = Context<AppEnv>;

export const delegationRoutes = new Hono<AppEnv>();

const DAY_MS = 86_400_000;
const ALLOWED_FIELDS = new Set(["target", "profile", "title", "body"]);
const ORPHAN_KEY = "Esta clave ya no tiene servidor de origen: se borró. Crea otra clave.";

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

const room = (c: Ctx) => c.env.WORLD_ROOM.get(c.env.WORLD_ROOM.idFromName(c.env.WORLD_ID));

async function taskRepository(c: Ctx): Promise<D1TaskRepository | Response> {
  const key = await importAuditKey(c.env.AES_KEY);
  return key.ok ? new D1TaskRepository(c.env.DB, key.key) : c.json({ error: auditKeyErrorMessage(key.reason) }, 503);
}

/* ------------------------------------------------------------------ */
/* Interruptor                                                         */
/* ------------------------------------------------------------------ */

async function collaborationTarget(c: Ctx): Promise<Response | string> {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const buildingId = c.req.param("id") ?? "";
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  if ((await new D1AdminRepository(c.env.DB).buildingName(c.env.WORLD_ID, buildingId)) === null) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  return buildingId;
}

delegationRoutes.get("/api/buildings/:id/collaboration", async (c) => {
  const buildingId = await collaborationTarget(c);
  if (buildingId instanceof Response) return buildingId;
  return c.json({ serverId: buildingId, enabled: await new D1DelegationRepository(c.env.DB).collaboration(buildingId) } satisfies CollaborationResponse);
});

/** Apagarlo cancela las delegaciones aún no confirmadas desde y hacia el servidor; las que ya corren terminan. */
delegationRoutes.put("/api/buildings/:id/collaboration", async (c) => {
  const buildingId = await collaborationTarget(c);
  if (buildingId instanceof Response) return buildingId;
  const body = await readJson(c);
  const enabled = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>)["enabled"] : undefined;
  if (typeof enabled !== "boolean") return c.json({ error: "enabled es obligatorio y debe ser true o false" }, 400);
  const tasks = await taskRepository(c);
  if (tasks instanceof Response) return tasks;

  const actor = c.get("actor") ?? "desconocido";
  await writeAuditEntry(c.env, { buildingId, sessionId: null, actor, kind: "permission.update", mode: null, detail: `colaboración=${enabled ? "sí" : "no"}` });
  const at = new Date().toISOString();
  await new D1DelegationRepository(c.env.DB).setCollaboration(buildingId, enabled, actor, at);
  if (!enabled) {
    const touched = new Set<string>();
    for (const row of await tasks.unsentDelegations(buildingId)) {
      if (!(await tasks.change(row, { status: "cancelled", at, error: "La colaboración se desactivó antes de enviarla" }))) continue;
      touched.add(row.building_id);
      // Pudo llegar al connector sin que confirmara: el cancel la archiva igualmente.
      await room(c).sendTask(row.building_id, { type: "task.cancel", taskId: row.id });
    }
    for (const id of touched) await tasks.prune(id);
  }
  return c.json({ serverId: buildingId, enabled } satisfies CollaborationResponse);
});

/* ------------------------------------------------------------------ */
/* Delegación                                                          */
/* ------------------------------------------------------------------ */

/** Servidor de origen de la clave que llama. Una persona no delega: no tiene origen. */
async function keyOrigin(c: Ctx): Promise<Response | { keyId: string; originId: string }> {
  const keyId = c.get("keyId");
  if (c.get("authKind") !== "key" || keyId === undefined) return c.json({ error: "Solo una clave con el alcance tasks:delegate puede delegar tareas" }, 403);
  const record = await new D1AgentKeyRepository(c.env.DB).get(c.env.WORLD_ID, keyId);
  if (!record?.scopes.includes("tasks:delegate")) return c.json({ error: "La clave no tiene el alcance necesario (tasks:delegate)" }, 403);
  if (record.originBuildingId === null) return c.json({ error: ORPHAN_KEY }, 409);
  return { keyId, originId: record.originBuildingId };
}

function toDelegated(task: AgentTask, serverName: string | null): DelegatedTask {
  return {
    id: task.id,
    serverId: task.buildingId,
    serverName,
    profile: task.profile,
    title: task.title,
    status: task.status,
    result: task.result,
    error: task.error,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    finishedAt: task.finishedAt,
  };
}

delegationRoutes.get("/api/delegation/targets", async (c) => {
  const caller = await keyOrigin(c);
  if (caller instanceof Response) return caller;
  const repo = new D1DelegationRepository(c.env.DB);
  const origin = await repo.origin(c.env.WORLD_ID, caller.originId);
  if (!origin) return c.json({ error: ORPHAN_KEY }, 409);
  const requested = c.req.query("profile");
  const profile = requested === undefined || requested === "" ? DEFAULT_PROFILE : requested;
  const checked = checkTaskRequest({ profile, title: "-", body: "-" });
  if (!checked.ok) return c.json({ error: checked.error }, 400);
  const now = Date.now();
  const targets = (await repo.candidates(c.env.WORLD_ID, await room(c).latestMetrics()))
    .filter((t) => t.serverId !== caller.originId)
    .map((t) => {
      const reason = unavailableReason(t, profile, now, false);
      return { serverId: t.serverId, name: t.name, available: reason === null, reason, profiles: [...t.profiles], liveTasks: t.liveTasks, cpu: t.cpu, ram: t.ram, measuredAt: t.measuredAt };
    });
  return c.json({ origin: { serverId: caller.originId, name: origin.name, collaboration: origin.collaboration }, profile, targets } satisfies DelegationTargetsResponse);
});

type Parsed = { ok: true; target: string; profile: string; title: string; body: string } | { ok: false; error: string };

function parseDelegation(raw: unknown): Parsed {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, error: "El cuerpo debe ser un objeto JSON" };
  const body = raw as Record<string, unknown>;
  const extra = Object.keys(body).find((k) => !ALLOWED_FIELDS.has(k));
  if (extra !== undefined) return { ok: false, error: `Campo no admitido: ${extra}` };
  const target = body["target"];
  if (typeof target !== "string" || (target !== AUTO_TARGET && !isValidId(target))) return { ok: false, error: `target debe ser el id de un servidor o ${AUTO_TARGET}` };
  const checked = checkTaskRequest({ profile: body["profile"] ?? DEFAULT_PROFILE, title: body["title"], body: body["body"] });
  if (!checked.ok) return checked;
  if (checked.value.body.length > DELEGATION_LIMITS.bodyMax) return { ok: false, error: `Las instrucciones de una delegación tienen ${DELEGATION_LIMITS.bodyMax} caracteres como mucho` };
  return { ok: true, target, ...checked.value };
}

delegationRoutes.post("/api/delegation/tasks", async (c) => {
  const caller = await keyOrigin(c);
  if (caller instanceof Response) return caller;
  const parsed = parseDelegation(await readJson(c));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const tasks = await taskRepository(c);
  if (tasks instanceof Response) return tasks;

  const repo = new D1DelegationRepository(c.env.DB);
  const origin = await repo.origin(c.env.WORLD_ID, caller.originId);
  if (!origin) return c.json({ error: ORPHAN_KEY }, 409);
  if (!origin.collaboration) return c.json({ error: "La colaboración está desactivada en el servidor de origen" }, 409);
  const now = Date.now();
  const [liveFromOrigin, today] = await Promise.all([tasks.countLiveFromOrigin(caller.originId), tasks.countFromOriginSince(caller.originId, new Date(now - DAY_MS).toISOString())]);
  if (liveFromOrigin >= DELEGATION_LIMITS.livePerOrigin) return c.json({ error: `Este servidor ya tiene ${DELEGATION_LIMITS.livePerOrigin} tareas delegadas sin terminar` }, 409);
  if (today >= DELEGATION_LIMITS.dailyPerOrigin) return c.json({ error: `Este servidor ya delegó ${DELEGATION_LIMITS.dailyPerOrigin} tareas en las últimas 24 h` }, 409);

  const candidates = await repo.candidates(c.env.WORLD_ID, await room(c).latestMetrics());
  let target;
  if (parsed.target === AUTO_TARGET) {
    target = pickTarget(candidates, caller.originId, parsed.profile, now);
    if (!target) {
      const others = candidates.filter((t) => t.serverId !== caller.originId);
      const reasons = others.map((t) => ` ${t.serverId}: ${unavailableReason(t, parsed.profile, now, true) ?? "No disponible"}.`).join("");
      return c.json({ error: others.length === 0 ? "Ningún otro servidor tiene la colaboración activa." : `Ningún servidor puede recibir la tarea ahora.${reasons}` }, 409);
    }
  } else {
    if (parsed.target === caller.originId) return c.json({ error: "No se puede delegar en el propio servidor de origen" }, 409);
    target = candidates.find((t) => t.serverId === parsed.target);
    if (!target) {
      const exists = (await new D1AdminRepository(c.env.DB).buildingName(c.env.WORLD_ID, parsed.target)) !== null;
      return exists ? c.json({ error: `La colaboración está desactivada en ${parsed.target}` }, 409) : c.json({ error: `No existe el servidor ${parsed.target}` }, 404);
    }
    const reason = unavailableReason(target, parsed.profile, now, false);
    if (reason !== null) return c.json({ error: `${target.serverId}: ${reason}` }, 409);
  }

  const id = crypto.randomUUID();
  const actor = c.get("actor") ?? `key:${caller.keyId}`;
  await writeAuditEntry(c.env, {
    buildingId: target.serverId,
    sessionId: null,
    actor,
    kind: "task.create",
    mode: null,
    detail: `tarea=${id} perfil=${parsed.profile} origen=${caller.originId} título=${JSON.stringify(parsed.title)}`,
  });
  const body = markDelegatedBody(origin.name, caller.originId, parsed.body);
  const task = await tasks.insert({ id, buildingId: target.serverId, profile: parsed.profile, title: parsed.title, body, createdBy: actor, at: new Date(now).toISOString(), origin: { buildingId: caller.originId, keyId: caller.keyId } });
  await room(c).sendTask(target.serverId, { type: "task.create", taskId: id, profile: parsed.profile, title: parsed.title, body });
  return c.json({ task: toDelegated(task, target.name) } satisfies DelegatedTaskResponse, 201);
});

delegationRoutes.get("/api/delegation/tasks/:taskId", async (c) => {
  const caller = await keyOrigin(c);
  if (caller instanceof Response) return caller;
  const taskId = c.req.param("taskId");
  const tasks = await taskRepository(c);
  if (tasks instanceof Response) return tasks;
  const row = isTaskId(taskId) ? await tasks.rowFromOrigin(caller.originId, taskId) : null;
  if (!row) return c.json({ error: `No existe la tarea ${taskId} delegada desde este servidor` }, 404);
  const name = await new D1AdminRepository(c.env.DB).buildingName(c.env.WORLD_ID, row.building_id);
  return c.json({ task: toDelegated(await tasks.open(row), name) } satisfies DelegatedTaskResponse);
});
