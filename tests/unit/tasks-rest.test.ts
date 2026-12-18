// Tareas a agentes (parte A, S3–S6): rutas REST del Worker contra D1 sobre SQLite real con las migraciones
// reales. El WorldRoom es de mentira y registra lo que se le pide enviar al connector.
import { describe, expect, it } from "vitest";
import { AGENT_KEY_SCOPES } from "../../src/lib/keys-protocol";
import { TASK_LIMITS, TASK_LIST_LIMIT, type AgentTask, type WorkerTaskMessage } from "../../src/lib/tasks-protocol";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { importAuditKey } from "../../worker/src/crypto";
import type { Env } from "../../worker/src/env";
import { SESSION_COOKIE } from "../../worker/src/session";
import { D1TaskRepository } from "../../worker/src/tasks-db";
import { createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const BUILDING = "dokploy-01";
const OTHER = "hermes-local";
const PASSWORD = "una-clave-larga-1";
const BODY = "Revisa los registros de nginx y resume los errores 502 de hoy";
const REQUEST = { profile: "default", title: "Errores 502", body: BODY };

interface Rig {
  h: Harness;
  headers: Record<string, string>;
  sent: Array<{ buildingId: string; message: WorkerTaskMessage; auditedBefore: number }>;
}

const rows = (h: Harness, text: string, ...params: string[]) => h.d1.sql.prepare(text).all(...params) as Array<Record<string, unknown>>;
const count = (h: Harness, kind: string) => rows(h, "SELECT id FROM audit_log WHERE kind = ?", kind).length;

async function rig(state: { online?: boolean; version?: string; allowTasks?: boolean } = {}): Promise<Rig> {
  const h = await createHarness();
  const login = await h.request(`${ORIGIN}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ username: "steve", password: PASSWORD }) });
  const cookie = /ac_session=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  const sent: Rig["sent"] = [];
  const base = (h.env.WORLD_ROOM as unknown as { get(): Record<string, unknown> }).get();
  const stub = {
    ...base,
    sendTask: async (buildingId: string, message: WorkerTaskMessage) => {
      sent.push({ buildingId, message, auditedBefore: count(h, message.type) });
      return true;
    },
  };
  h.env.WORLD_ROOM = { idFromName: () => "room-id", get: () => stub } as unknown as Env["WORLD_ROOM"];
  h.d1.sql
    .prepare("INSERT INTO connectors (id, building_id, token_hash, status, created_at, version) VALUES ('conn-1', ?, 'h', ?, '2026-12-17T10:00:00.000Z', ?)")
    .run(BUILDING, state.online === false ? "offline" : "online", state.version ?? "v0.10.0");
  h.d1.sql
    .prepare("INSERT INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at, managed, allow_tasks) VALUES (?, 0, 'apt', 0, '2026-12-17T10:00:00.000Z', 1, ?)")
    .run(BUILDING, state.allowTasks === false ? 0 : 1);
  return { h, headers: { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" }, sent };
}

const create = (r: Rig, body: unknown = REQUEST, headers = r.headers, id = BUILDING): Promise<Response> =>
  r.h.request(`${ORIGIN}/api/buildings/${id}/tasks`, { method: "POST", headers, body: JSON.stringify(body) });
const list = (r: Rig, headers = r.headers, id = BUILDING): Promise<Response> => r.h.request(`${ORIGIN}/api/buildings/${id}/tasks`, { headers });
const cancel = (r: Rig, taskId: string, headers = r.headers, id = BUILDING): Promise<Response> =>
  r.h.request(`${ORIGIN}/api/buildings/${id}/tasks/${taskId}/cancel`, { method: "POST", headers, body: "{}" });

async function created(r: Rig, body: unknown = REQUEST): Promise<AgentTask> {
  const res = await create(r, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { task: AgentTask }).task;
}

/** Inserta una tarea cifrada con el repositorio real (sin pasar por la ruta). */
async function seedTask(r: Rig, opts: { buildingId?: string; status?: string; createdAt?: string; finishedAt?: string | null } = {}): Promise<string> {
  const key = await importAuditKey(r.h.env.AES_KEY);
  if (!key.ok) throw new Error("sin clave");
  const id = crypto.randomUUID();
  const at = opts.createdAt ?? new Date().toISOString();
  await new D1TaskRepository(r.h.env.DB, key.key).insert({ id, buildingId: opts.buildingId ?? BUILDING, profile: "default", title: "T", body: "B", createdBy: "steve", at });
  if (opts.status !== undefined) {
    r.h.d1.sql.prepare("UPDATE agent_tasks SET status = ?, finished_at = ? WHERE id = ?").run(opts.status, opts.finishedAt ?? null, id);
  }
  return id;
}

const statusOf = (r: Rig, id: string): unknown => rows(r.h, "SELECT status FROM agent_tasks WHERE id = ?", id)[0]?.["status"];

describe("POST /api/buildings/:id/tasks", () => {
  it("crea: 201, guarda la fila cifrada, audita sin las instrucciones y ANTES de enviar", async () => {
    const r = await rig();
    const res = await create(r);
    expect(res.status).toBe(201);
    const { task } = (await res.json()) as { task: AgentTask };
    expect(task).toMatchObject({ buildingId: BUILDING, profile: "default", title: "Errores 502", body: BODY, status: "sending", result: null, error: null, kanbanId: null, finishedAt: null });
    const stored = rows(r.h, "SELECT * FROM agent_tasks");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: task.id, building_id: BUILDING, profile: "default", status: "sending", created_by: "steve", result_ciphertext: null, finished_at: null });
    // Ni el título ni las instrucciones quedan en claro en D1.
    expect(JSON.stringify(stored)).not.toContain(BODY);
    expect(JSON.stringify(stored)).not.toContain("Errores 502");
    const audit = rows(r.h, "SELECT actor, kind, building_id FROM audit_log WHERE kind = 'task.create'");
    expect(audit).toEqual([{ actor: "steve", kind: "task.create", building_id: BUILDING }]);
    expect(JSON.stringify(rows(r.h, "SELECT * FROM audit_log"))).not.toContain(BODY);
    expect(r.sent).toEqual([{ buildingId: BUILDING, message: { type: "task.create", taskId: task.id, profile: "default", title: "Errores 502", body: BODY }, auditedBefore: 1 }]);
  });

  it("el detalle de auditoría lleva perfil y título, nunca las instrucciones", async () => {
    const r = await rig();
    await created(r);
    const res = await r.h.request(`${ORIGIN}/api/audit?buildingId=${BUILDING}`, { headers: r.headers });
    const entries = ((await res.json()) as Array<{ kind: string; detail: string | null }>).filter((e) => e.kind === "task.create");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.detail).toContain("default");
    expect(entries[0]?.detail).toContain("Errores 502");
    expect(entries[0]?.detail).not.toContain(BODY);
  });

  it("400 con el mensaje del contrato; no guarda, no audita ni envía", async () => {
    const r = await rig();
    const bad = await create(r, { ...REQUEST, profile: "--help" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: expect.stringContaining("El perfil debe empezar") });
    for (const body of [null, {}, { ...REQUEST, extra: 1 }, { ...REQUEST, title: "" }, { ...REQUEST, body: "x".repeat(TASK_LIMITS.bodyMax + 1) }]) {
      expect((await create(r, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(rows(r.h, "SELECT id FROM agent_tasks")).toEqual([]);
    expect(count(r.h, "task.create")).toBe(0);
    expect(r.sent).toEqual([]);
  });

  it("404 si el servidor no existe", async () => {
    const r = await rig();
    const res = await create(r, REQUEST, r.headers, "no-existe");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: expect.stringContaining("no-existe") });
    expect(rows(r.h, "SELECT id FROM agent_tasks")).toEqual([]);
  });

  it("503 sin AES_KEY: sin cifrado no hay tareas", async () => {
    const r = await rig();
    (r.h.env as unknown as Record<string, unknown>)["AES_KEY"] = undefined;
    const res = await create(r);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: expect.any(String) });
    expect(rows(r.h, "SELECT id FROM agent_tasks")).toEqual([]);
    expect(count(r.h, "task.create")).toBe(0);
    expect(r.sent).toEqual([]);
  });

  it("409 sin conexión, con «Tareas» apagado, con un connector anterior o con el tope de vivas", async () => {
    const offline = await rig({ online: false });
    const off = await create(offline);
    expect(off.status).toBe(409);
    expect(await off.json()).toEqual({ error: expect.stringContaining("no está en línea") });

    const noPerm = await rig({ allowTasks: false });
    const perm = await create(noPerm);
    expect(perm.status).toBe(409);
    expect(await perm.json()).toEqual({ error: "Activa el permiso «Tareas» en la pestaña «Permisos»" });

    const old = await rig({ version: "v0.9.3" });
    const oldRes = await create(old);
    expect(oldRes.status).toBe(409);
    expect(await oldRes.json()).toEqual({ error: expect.stringContaining("v0.10.0") });

    const full = await rig();
    for (let i = 0; i < TASK_LIMITS.liveMax; i++) await seedTask(full, { status: i % 2 === 0 ? "running" : "cancelling" });
    // Las terminadas no cuentan para el tope.
    await seedTask(full, { status: "done", finishedAt: new Date().toISOString() });
    const fullRes = await create(full);
    expect(fullRes.status).toBe(409);
    expect(await fullRes.json()).toEqual({ error: expect.stringContaining(String(TASK_LIMITS.liveMax)) });
    expect(rows(full.h, "SELECT id FROM agent_tasks").length).toBe(TASK_LIMITS.liveMax + 1);

    for (const r of [offline, noPerm, old, full]) {
      expect(count(r.h, "task.create")).toBe(0);
      expect(r.sent).toEqual([]);
    }
    expect([offline, noPerm, old].map((r) => rows(r.h, "SELECT id FROM agent_tasks").length)).toEqual([0, 0, 0]);
  });

  it("si la auditoría falla (500) no se guarda ni se envía nada", async () => {
    const r = await rig();
    r.h.d1.sql.exec("DROP TABLE audit_log");
    expect((await create(r)).status).toBe(500);
    expect(rows(r.h, "SELECT id FROM agent_tasks")).toEqual([]);
    expect(r.sent).toEqual([]);
  });
});

describe("GET /api/buildings/:id/tasks", () => {
  it("devuelve las tareas descifradas, las más recientes primero, como mucho TASK_LIST_LIMIT y solo de ese servidor", async () => {
    const r = await rig();
    for (let i = 0; i < TASK_LIST_LIMIT + 2; i++) await seedTask(r, { createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString() });
    await seedTask(r, { buildingId: OTHER, createdAt: new Date(Date.UTC(2026, 11, 30)).toISOString() });
    const res = await list(r);
    expect(res.status).toBe(200);
    const { tasks } = (await res.json()) as { tasks: AgentTask[] };
    expect(tasks).toHaveLength(TASK_LIST_LIMIT);
    expect(tasks.every((t) => t.buildingId === BUILDING && t.title === "T" && t.body === "B")).toBe(true);
    const times = tasks.map((t) => t.createdAt);
    expect(times).toEqual([...times].sort().reverse());
    expect(times[0]).toBe(new Date(Date.UTC(2026, 11, 1, 0, TASK_LIST_LIMIT + 1)).toISOString());
  });

  it("404 si el servidor no existe y 503 sin AES_KEY", async () => {
    const r = await rig();
    expect((await list(r, r.headers, "no-existe")).status).toBe(404);
    (r.h.env as unknown as Record<string, unknown>)["AES_KEY"] = undefined;
    expect((await list(r)).status).toBe(503);
  });
});

describe("POST /api/buildings/:id/tasks/:taskId/cancel", () => {
  it("una tarea confirmada pasa a «Cancelando», se audita y se envía task.cancel", async () => {
    const r = await rig();
    const id = await seedTask(r, { status: "running" });
    const res = await cancel(r, id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { task: AgentTask }).task).toMatchObject({ id, status: "cancelling", finishedAt: null });
    expect(statusOf(r, id)).toBe("cancelling");
    expect(rows(r.h, "SELECT actor FROM audit_log WHERE kind = 'task.cancel'")).toEqual([{ actor: "steve" }]);
    expect(r.sent).toEqual([{ buildingId: BUILDING, message: { type: "task.cancel", taskId: id }, auditedBefore: 1 }]);
  });

  it("una tarea aún sin confirmar se da por cancelada al momento", async () => {
    const r = await rig();
    const task = await created(r);
    r.sent.length = 0;
    const res = await cancel(r, task.id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { task: AgentTask }).task).toMatchObject({ id: task.id, status: "cancelled", finishedAt: expect.any(String) });
    expect(rows(r.h, "SELECT status, finished_at IS NOT NULL AS finished FROM agent_tasks")).toEqual([{ status: "cancelled", finished: 1 }]);
    expect(count(r.h, "task.cancel")).toBe(1);
    // Por si el connector la llegó a crear: archivarla es idempotente.
    expect(r.sent.map((s) => s.message)).toEqual([{ type: "task.cancel", taskId: task.id }]);
  });

  it("409 si ya terminó o sin conexión", async () => {
    const r = await rig();
    for (const status of ["done", "cancelled", "failed"]) {
      const id = await seedTask(r, { status, finishedAt: new Date().toISOString() });
      const res = await cancel(r, id);
      expect(res.status, status).toBe(409);
      expect(await res.json()).toEqual({ error: expect.any(String) });
      expect(statusOf(r, id)).toBe(status);
    }
    const offline = await rig({ online: false });
    const id = await seedTask(offline, { status: "running" });
    expect((await cancel(offline, id)).status).toBe(409);
    expect(statusOf(offline, id)).toBe("running");
    for (const x of [r, offline]) {
      expect(count(x.h, "task.cancel")).toBe(0);
      expect(x.sent).toEqual([]);
    }
  });

  it("404 para una tarea desconocida, mal formada o de otro servidor", async () => {
    const r = await rig();
    const foreign = await seedTask(r, { buildingId: OTHER, status: "running" });
    for (const id of [crypto.randomUUID(), "no-es-uuid", foreign]) {
      const res = await cancel(r, id);
      expect(res.status, id).toBe(404);
      expect(await res.json()).toEqual({ error: expect.any(String) });
    }
    expect(statusOf(r, foreign)).toBe("running");
    expect(count(r.h, "task.cancel")).toBe(0);
    expect(r.sent).toEqual([]);
  });
});

describe("solo una persona", () => {
  it("ataque: una clave de agente con todos los alcances recibe 403 en las tres rutas y no toca nada", async () => {
    const r = await rig();
    const id = await seedTask(r, { status: "running" });
    const minted = await mintAgentKey({ worldId: "demo", name: "k", kind: "api", scopes: [...AGENT_KEY_SCOPES], buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
    await new D1AgentKeyRepository(r.h.env.DB).insertIfBelowLimit(minted.row, new Date().toISOString(), 50);
    const headers = { Authorization: `Bearer ${minted.secret}`, "Content-Type": "application/json" };
    expect((await list(r, headers)).status).toBe(403);
    expect((await create(r, REQUEST, headers)).status).toBe(403);
    expect((await cancel(r, id, headers)).status).toBe(403);
    expect(rows(r.h, "SELECT id, status FROM agent_tasks")).toEqual([{ id, status: "running" }]);
    expect(count(r.h, "task.create") + count(r.h, "task.cancel")).toBe(0);
    expect(r.sent).toEqual([]);
  });

  it("401 sin sesión; 403 con Origin ajeno o sin X-AC-Client", async () => {
    const r = await rig();
    expect((await create(r, REQUEST, { "Content-Type": "application/json" })).status).toBe(401);
    expect((await list(r, {})).status).toBe(401);
    expect((await create(r, REQUEST, { ...r.headers, Origin: "https://evil.example" })).status).toBe(403);
    const { "X-AC-Client": _client, ...rest } = r.headers;
    expect((await create(r, REQUEST, rest)).status).toBe(403);
    expect(rows(r.h, "SELECT id FROM agent_tasks")).toEqual([]);
    expect(r.sent).toEqual([]);
  });
});

describe("cifrado", () => {
  it("ataque: un cifrado movido a otra fila o a otra columna no se abre", async () => {
    const r = await rig();
    const a = await seedTask(r);
    const b = await seedTask(r);
    const key = await importAuditKey(r.h.env.AES_KEY);
    if (!key.ok) throw new Error("sin clave");
    const repo = new D1TaskRepository(r.h.env.DB, key.key);
    expect((await repo.get(BUILDING, a))?.title).toBe("T");
    // Fila: el spec de A copiado sobre B.
    r.h.d1.sql.prepare("UPDATE agent_tasks SET spec_ciphertext = (SELECT spec_ciphertext FROM agent_tasks WHERE id = ?), spec_iv = (SELECT spec_iv FROM agent_tasks WHERE id = ?) WHERE id = ?").run(a, a, b);
    const moved = await repo.get(BUILDING, b);
    expect(moved?.title).not.toBe("T");
    expect(moved?.body).toBe("");
    // Columna: el spec de A puesto como resultado de A.
    r.h.d1.sql.prepare("UPDATE agent_tasks SET result_ciphertext = spec_ciphertext, result_iv = spec_iv WHERE id = ?").run(a);
    const swapped = await repo.get(BUILDING, a);
    expect(swapped?.result).toBeNull();
    expect(swapped?.error).toContain("ilegible");
    // Edificio: la fila de A movida a otro servidor.
    r.h.d1.sql.prepare("UPDATE agent_tasks SET building_id = ? WHERE id = ?").run(OTHER, a);
    expect((await repo.get(OTHER, a))?.title).not.toBe("T");
  });
});
