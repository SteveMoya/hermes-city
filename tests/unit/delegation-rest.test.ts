// Parte B (S1–S7): interruptor «Colaboración» y rutas de delegación contra D1 sobre SQLite real con las
// migraciones reales. El WorldRoom es de mentira y registra lo que se le pide enviar a cada connector.
import { describe, expect, it } from "vitest";
import { AUTO_TARGET, DELEGATION_LIMITS, DELEGATION_ROUTES, type DelegatedTask, type DelegationTargetsResponse } from "../../src/lib/delegation-protocol";
import { AGENT_KEY_SCOPES, type AgentKeyKind, type AgentKeyScope } from "../../src/lib/keys-protocol";
import type { WorkerTaskMessage } from "../../src/lib/tasks-protocol";
import type { BuildingMetrics } from "../../src/lib/types";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import type { Env } from "../../worker/src/env";
import { SESSION_COOKIE } from "../../worker/src/session";
import { createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const O = "dokploy-01";
const T1 = "hermes-local";
const T2 = "workers-edge";
const ALL = [O, T1, T2];
const REQUEST = { target: T1, title: "Informe nocturno", body: "Resume los errores 502 de hoy" };

interface Rig {
  h: Harness;
  human: Record<string, string>;
  sent: Array<{ buildingId: string; message: WorkerTaskMessage }>;
  /** Última medida que el WorldRoom tiene en memoria de cada servidor. */
  metrics: Record<string, BuildingMetrics>;
}

const rows = (h: Harness, text: string, ...params: Array<string | number>) => h.d1.sql.prepare(text).all(...params) as Array<Record<string, unknown>>;
const exec = (h: Harness, text: string, ...params: Array<string | number | null>) => h.d1.sql.prepare(text).run(...params);

/** Tres servidores listos para colaborar: en línea, «Tareas», perfil default, sanos y con métricas recientes. */
async function rig(opts: { collaboration?: boolean } = {}): Promise<Rig> {
  const h = await createHarness();
  const login = await h.request(`${ORIGIN}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }) });
  const cookie = /ac_session=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  const sent: Rig["sent"] = [];
  const metrics: Rig["metrics"] = {};
  const base = (h.env.WORLD_ROOM as unknown as { get(): Record<string, unknown> }).get();
  const stub = {
    ...base,
    sendTask: async (buildingId: string, message: WorkerTaskMessage) => (sent.push({ buildingId, message }), true),
    latestMetrics: async () => structuredClone(metrics),
  };
  h.env.WORLD_ROOM = { idFromName: () => "room-id", get: () => stub } as unknown as Env["WORLD_ROOM"];
  const now = new Date().toISOString();
  for (const [i, id] of ALL.entries()) {
    exec(h, "INSERT INTO connectors (id, building_id, token_hash, status, created_at, version) VALUES (?, ?, 'h', 'online', '2026-12-17T10:00:00.000Z', 'v0.10.0')", `conn-${i}`, id);
    exec(h, "INSERT INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at, managed, allow_tasks) VALUES (?, 0, 'apt', 0, ?, 1, 1)", id, now);
    exec(h, "UPDATE buildings SET state = 'healthy' WHERE id = ?", id);
    metrics[id] = { cpu: 20, ram: 30, disk: 40, load: 0.5, uptimeDays: 3, measuredAt: now };
    const floor = rows(h, "SELECT id FROM floors WHERE building_id = ? ORDER BY position LIMIT 1", id)[0]?.["id"] as string;
    exec(h, "INSERT INTO agents (id, floor_id, name, role, state) VALUES (?, ?, 'default', 'Hermes agent', 'idle')", `hermes-${id}`, floor);
    if (opts.collaboration !== false) exec(h, "INSERT INTO building_collaboration (building_id, enabled, updated_by, updated_at) VALUES (?, 1, 'steve', ?)", id, now);
  }
  return { h, human: { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" }, sent, metrics };
}

async function key(r: Rig, opts: { scopes?: AgentKeyScope[]; origin?: string | null; kind?: AgentKeyKind } = {}): Promise<{ id: string; secret: string; headers: Record<string, string> }> {
  const minted = await mintAgentKey(
    { worldId: "demo", name: "cron", kind: opts.kind ?? "api", scopes: opts.scopes ?? ["tasks:delegate"], buildingIds: null, originBuildingId: opts.origin === undefined ? O : opts.origin, expiresInDays: 30, createdBy: "steve" },
    Date.now(),
  );
  await new D1AgentKeyRepository(r.h.env.DB).insertIfBelowLimit(minted.row, new Date().toISOString(), 50);
  return { id: minted.row.id, secret: minted.secret, headers: { Authorization: `Bearer ${minted.secret}`, "Content-Type": "application/json" } };
}

const call = (r: Rig, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> =>
  r.h.request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const delegate = (r: Rig, headers: Record<string, string>, body: unknown = REQUEST) => call(r, "POST", DELEGATION_ROUTES.tasks, headers, body);
const errorOf = async (res: Response): Promise<string> => ((await res.json()) as { error: string }).error;

/** Tarea viva en un servidor, opcionalmente delegada desde `origin` (sin pasar por la ruta). */
function seedLive(r: Rig, buildingId: string, origin: string | null = null, status = "running", createdAt = new Date().toISOString()): void {
  exec(
    r.h,
    "INSERT INTO agent_tasks (id, building_id, profile, status, spec_ciphertext, spec_iv, created_by, created_at, updated_at, origin_building_id) VALUES (?, ?, 'default', ?, 'x', 'y', 'steve', ?, ?, ?)",
    crypto.randomUUID(),
    buildingId,
    status,
    createdAt,
    createdAt,
    origin,
  );
}

describe("interruptor «Colaboración»", () => {
  it("apagado por defecto; una persona lo enciende y apaga; queda guardado y auditado", async () => {
    const r = await rig({ collaboration: false });
    const read = await call(r, "GET", DELEGATION_ROUTES.collaboration(T1), r.human);
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ serverId: T1, enabled: false });
    const on = await call(r, "PUT", DELEGATION_ROUTES.collaboration(T1), r.human, { enabled: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ serverId: T1, enabled: true });
    expect(rows(r.h, "SELECT enabled, updated_by FROM building_collaboration WHERE building_id = ?", T1)).toEqual([{ enabled: 1, updated_by: "steve" }]);
    const off = await call(r, "PUT", DELEGATION_ROUTES.collaboration(T1), r.human, { enabled: false });
    expect(await off.json()).toEqual({ serverId: T1, enabled: false });
    const audit = await (await call(r, "GET", `/api/audit?buildingId=${T1}`, r.human)).json() as Array<{ kind: string; actor: string; detail: string | null }>;
    const details = audit.filter((e) => e.kind === "permission.update").map((e) => e.detail);
    expect(details).toEqual(expect.arrayContaining(["colaboración=sí", "colaboración=no"]));
  });

  it("ataque: una clave, aunque tenga todos los alcances, no puede leerlo ni cambiarlo", async () => {
    const r = await rig({ collaboration: false });
    const k = await key(r, { scopes: [...AGENT_KEY_SCOPES] });
    expect((await call(r, "PUT", DELEGATION_ROUTES.collaboration(T1), k.headers, { enabled: true })).status).toBe(403);
    expect((await call(r, "GET", DELEGATION_ROUTES.collaboration(T1), k.headers)).status).toBe(403);
    expect(rows(r.h, "SELECT * FROM building_collaboration")).toEqual([]);
  });

  it("400 con un cuerpo que no es {enabled: boolean}; 404 si el servidor no existe; 503 sin AES_KEY", async () => {
    const r = await rig({ collaboration: false });
    expect((await call(r, "PUT", DELEGATION_ROUTES.collaboration(T1), r.human, { enabled: "sí" })).status).toBe(400);
    expect((await call(r, "PUT", DELEGATION_ROUTES.collaboration("no-existe"), r.human, { enabled: true })).status).toBe(404);
    (r.h.env as unknown as Record<string, unknown>)["AES_KEY"] = undefined;
    expect((await call(r, "PUT", DELEGATION_ROUTES.collaboration(T1), r.human, { enabled: true })).status).toBe(503);
    expect(rows(r.h, "SELECT * FROM building_collaboration")).toEqual([]);
  });

  it("apagarlo cancela las delegaciones no enviadas desde y hacia ese servidor; lo demás sigue", async () => {
    const r = await rig();
    const k = await key(r);
    const toT1 = ((await (await delegate(r, k.headers)).json()) as { task: DelegatedTask }).task.id;
    const kT1 = await key(r, { origin: T1 });
    const fromT1 = ((await (await delegate(r, kT1.headers, { ...REQUEST, target: T2 })).json()) as { task: DelegatedTask }).task.id;
    const fromOtoT2 = ((await (await delegate(r, k.headers, { ...REQUEST, target: T2 })).json()) as { task: DelegatedTask }).task.id;
    seedLive(r, T1, O, "running");
    seedLive(r, T1, null, "sending");
    r.sent.length = 0;
    expect((await call(r, "PUT", DELEGATION_ROUTES.collaboration(T1), r.human, { enabled: false })).status).toBe(200);
    const status = (id: string) => rows(r.h, "SELECT status FROM agent_tasks WHERE id = ?", id)[0]?.["status"];
    expect(status(toT1)).toBe("cancelled");
    expect(status(fromT1)).toBe("cancelled");
    expect(status(fromOtoT2)).toBe("sending");
    expect(rows(r.h, "SELECT status FROM agent_tasks WHERE building_id = ? AND origin_building_id IS NOT NULL AND id NOT IN (?, ?)", T1, toT1, fromT1)).toEqual([{ status: "running" }]);
    expect(rows(r.h, "SELECT status FROM agent_tasks WHERE building_id = ? AND origin_building_id IS NULL", T1)).toEqual([{ status: "sending" }]);
    expect(r.sent).toEqual(expect.arrayContaining([{ buildingId: T1, message: { type: "task.cancel", taskId: toT1 } }, { buildingId: T2, message: { type: "task.cancel", taskId: fromT1 } }]));
    expect(r.sent).toHaveLength(2);
  });
});

describe("POST /api/delegation/tasks", () => {
  it("201: la tarea va al destino con el origen de la clave, marcada como de terceros, cifrada y auditada", async () => {
    const r = await rig();
    const k = await key(r);
    const res = await delegate(r, k.headers);
    expect(res.status).toBe(201);
    const { task } = (await res.json()) as { task: DelegatedTask };
    expect(task).toMatchObject({ serverId: T1, profile: "default", title: "Informe nocturno", status: "sending", result: null });
    expect(rows(r.h, "SELECT building_id, origin_building_id, origin_key_id, created_by FROM agent_tasks WHERE id = ?", task.id)).toEqual([
      { building_id: T1, origin_building_id: O, origin_key_id: k.id, created_by: `key:${k.id}` },
    ]);
    expect(JSON.stringify(rows(r.h, "SELECT * FROM agent_tasks"))).not.toContain("errores 502");
    const message = r.sent[0]?.message;
    expect(r.sent[0]?.buildingId).toBe(T1);
    expect(message?.type === "task.create" && message.body.startsWith(`[Tarea delegada desde el servidor «`)).toBe(true);
    expect(message?.type === "task.create" && message.body.includes(`(${O})`) && message.body.endsWith("\n\nResume los errores 502 de hoy")).toBe(true);
    const audit = rows(r.h, "SELECT actor, building_id FROM audit_log WHERE kind = 'task.create'");
    expect(audit).toEqual([{ actor: `key:${k.id}`, building_id: T1 }]);
  });

  it("ataque: el origen sale de la clave; un campo de origen en el cuerpo se rechaza", async () => {
    const r = await rig();
    const k = await key(r);
    for (const field of ["originBuildingId", "origin", "from"]) {
      const res = await delegate(r, k.headers, { ...REQUEST, target: T2, [field]: T1 });
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe(`Campo no admitido: ${field}`);
    }
    expect(rows(r.h, "SELECT * FROM agent_tasks")).toEqual([]);
  });

  it("auto: menos tareas vivas; empate, menor max(cpu, ram); nunca el origen", async () => {
    const r = await rig();
    const k = await key(r);
    seedLive(r, T1);
    const first = ((await (await delegate(r, k.headers, { ...REQUEST, target: AUTO_TARGET })).json()) as { task: DelegatedTask }).task;
    expect(first.serverId).toBe(T2);
    // Ahora empatan a 1 tarea viva: gana el de menos carga.
    r.metrics[T2] = { ...r.metrics[T2]!, cpu: 80 };
    const second = ((await (await delegate(r, k.headers, { ...REQUEST, target: AUTO_TARGET })).json()) as { task: DelegatedTask }).task;
    expect(second.serverId).toBe(T1);
    expect(rows(r.h, "SELECT COUNT(*) AS n FROM agent_tasks WHERE building_id = ?", O)).toEqual([{ n: 0 }]);
  });

  it("auto sin candidatos → 409 con el motivo de cada servidor", async () => {
    const r = await rig();
    const k = await key(r);
    exec(r.h, "UPDATE connectors SET status = 'offline' WHERE building_id = ?", T1);
    exec(r.h, "UPDATE buildings SET state = 'warning' WHERE id = ?", T2);
    const res = await delegate(r, k.headers, { ...REQUEST, target: AUTO_TARGET });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe(`Ningún servidor puede recibir la tarea ahora. ${T1}: El connector no está en línea. ${T2}: No está en estado sano.`);
  });

  it("interruptor apagado en el destino o en el origen → 409; nada se guarda ni se envía", async () => {
    const r = await rig();
    const k = await key(r);
    exec(r.h, "UPDATE building_collaboration SET enabled = 0 WHERE building_id = ?", T1);
    const toOff = await delegate(r, k.headers);
    expect(toOff.status).toBe(409);
    expect(await errorOf(toOff)).toBe(`La colaboración está desactivada en ${T1}`);
    exec(r.h, "UPDATE building_collaboration SET enabled = 1 WHERE building_id = ?", T1);
    exec(r.h, "DELETE FROM building_collaboration WHERE building_id = ?", O);
    const fromOff = await delegate(r, k.headers);
    expect(fromOff.status).toBe(409);
    expect(await errorOf(fromOff)).toBe("La colaboración está desactivada en el servidor de origen");
    expect(rows(r.h, "SELECT * FROM agent_tasks")).toEqual([]);
    expect(r.sent).toEqual([]);
  });

  it("409 al delegar en el propio origen, en un perfil que el destino no tiene o sin «Tareas»; 404 si no existe", async () => {
    const r = await rig();
    const k = await key(r);
    expect(await errorOf(await delegate(r, k.headers, { ...REQUEST, target: O }))).toBe("No se puede delegar en el propio servidor de origen");
    const noProfile = await delegate(r, k.headers, { ...REQUEST, profile: "revisor" });
    expect(noProfile.status).toBe(409);
    expect(await errorOf(noProfile)).toBe(`${T1}: No tiene el perfil revisor`);
    exec(r.h, "UPDATE server_capabilities SET allow_tasks = 0 WHERE building_id = ?", T1);
    expect(await errorOf(await delegate(r, k.headers))).toBe(`${T1}: El permiso «Tareas» está desactivado`);
    expect((await delegate(r, k.headers, { ...REQUEST, target: "no-existe" })).status).toBe(404);
  });

  it(`límites: ${DELEGATION_LIMITS.livePerTarget} vivas por destino, ${DELEGATION_LIMITS.livePerOrigin} por origen y ${DELEGATION_LIMITS.dailyPerOrigin} al día por origen`, async () => {
    const r = await rig();
    const k = await key(r);
    for (let i = 0; i < DELEGATION_LIMITS.livePerTarget; i++) seedLive(r, T1, T2);
    expect(await errorOf(await delegate(r, k.headers))).toBe(`${T1}: Ya tiene ${DELEGATION_LIMITS.livePerTarget} tareas delegadas sin terminar`);

    const r2 = await rig();
    const k2 = await key(r2);
    for (let i = 0; i < DELEGATION_LIMITS.livePerOrigin; i++) seedLive(r2, i % 2 === 0 ? T1 : T2, O, "queued");
    exec(r2.h, "UPDATE agent_tasks SET building_id = 'workers-edge' WHERE rowid IN (SELECT rowid FROM agent_tasks LIMIT 1)");
    const live = await delegate(r2, k2.headers);
    expect(live.status).toBe(409);
    expect(await errorOf(live)).toBe(`Este servidor ya tiene ${DELEGATION_LIMITS.livePerOrigin} tareas delegadas sin terminar`);

    const r3 = await rig();
    const k3 = await key(r3);
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    for (let i = 0; i < DELEGATION_LIMITS.dailyPerOrigin; i++) seedLive(r3, T2, O, "done", recent);
    seedLive(r3, T2, O, "done", new Date(Date.now() - 25 * 3_600_000).toISOString());
    const daily = await delegate(r3, k3.headers);
    expect(daily.status).toBe(409);
    expect(await errorOf(daily)).toBe(`Este servidor ya delegó ${DELEGATION_LIMITS.dailyPerOrigin} tareas en las últimas 24 h`);
  });

  it("400 con instrucciones de más de " + DELEGATION_LIMITS.bodyMax + " caracteres o sin destino", async () => {
    const r = await rig();
    const k = await key(r);
    expect((await delegate(r, k.headers, { ...REQUEST, body: "x".repeat(DELEGATION_LIMITS.bodyMax + 1) })).status).toBe(400);
    expect((await delegate(r, k.headers, { title: "t", body: "b" })).status).toBe(400);
    expect((await delegate(r, k.headers, { ...REQUEST, target: "--yolo" })).status).toBe(400);
  });
});

describe("quién puede delegar", () => {
  it("ataque: una persona, una clave sin tasks:delegate o una clave sin origen no delegan", async () => {
    const r = await rig();
    expect((await delegate(r, r.human)).status).toBe(403);
    const reader = await key(r, { scopes: ["read", "actions", "files:write", "terminal:readonly", "terminal:pty", "audit"], origin: null });
    expect((await delegate(r, reader.headers)).status).toBe(403);
    expect((await call(r, "GET", DELEGATION_ROUTES.targets, reader.headers)).status).toBe(403);
    const orphan = await key(r);
    exec(r.h, "DELETE FROM buildings WHERE id = ?", O);
    const res = await delegate(r, orphan.headers);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("Esta clave ya no tiene servidor de origen: se borró. Crea otra clave.");
    expect(rows(r.h, "SELECT * FROM agent_tasks")).toEqual([]);
  });

  it("una clave con tasks:delegate no alcanza ninguna otra ruta", async () => {
    const r = await rig();
    const k = await key(r);
    for (const [method, path] of [["GET", "/api/world"], ["GET", `/api/buildings/${T1}/tasks`], ["POST", `/api/buildings/${T1}/tasks`], ["GET", `/api/buildings/${T1}/admin`]] as const) {
      expect((await call(r, method, path, k.headers, method === "POST" ? { profile: "default", title: "t", body: "b" } : undefined)).status, `${method} ${path}`).toBe(403);
    }
  });
});

describe("GET /api/delegation/targets y /api/delegation/tasks/:taskId", () => {
  it("lista los servidores con colaboración activa salvo el origen, con disponibilidad, perfiles y carga", async () => {
    const r = await rig();
    const k = await key(r);
    exec(r.h, "DELETE FROM building_collaboration WHERE building_id = ?", T2);
    seedLive(r, T1);
    const res = await call(r, "GET", `${DELEGATION_ROUTES.targets}?profile=revisor`, k.headers);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DelegationTargetsResponse;
    expect(body.origin).toMatchObject({ serverId: O, collaboration: true });
    expect(body.profile).toBe("revisor");
    expect(body.targets).toEqual([
      expect.objectContaining({ serverId: T1, available: false, reason: "No tiene el perfil revisor", profiles: ["default"], liveTasks: 1, cpu: 20, ram: 30 }),
    ]);
  });

  it("el origen consulta estado y resultado; otra clave de otro origen no ve la tarea", async () => {
    const r = await rig();
    const k = await key(r);
    const { task } = (await (await delegate(r, k.headers)).json()) as { task: DelegatedTask };
    const got = await call(r, "GET", DELEGATION_ROUTES.task(task.id), k.headers);
    expect(got.status).toBe(200);
    expect(((await got.json()) as { task: DelegatedTask }).task).toMatchObject({ id: task.id, serverId: T1, title: "Informe nocturno", status: "sending" });
    const other = await key(r, { origin: T2 });
    expect((await call(r, "GET", DELEGATION_ROUTES.task(task.id), other.headers)).status).toBe(404);
    expect((await call(r, "GET", DELEGATION_ROUTES.task(task.id), r.human)).status).toBe(403);
    expect((await call(r, "GET", DELEGATION_ROUTES.task("no-es-uuid"), k.headers)).status).toBe(404);
  });
});

describe("herramientas MCP (S1)", () => {
  async function tool(r: Rig, secret: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const res = await r.h.request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    const result = ((await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } }).result;
    return { isError: result.isError, text: result.content[0]?.text ?? "" };
  }

  it("una clave MCP con tasks:delegate lista destinos, delega con auto y consulta el resultado", async () => {
    const r = await rig();
    const k = await key(r, { kind: "mcp" });
    const targets = await tool(r, k.secret, "list_delegation_targets", {});
    expect(targets.isError).toBe(false);
    expect((JSON.parse(targets.text) as DelegationTargetsResponse).targets.map((t) => t.serverId)).toEqual([T1, T2]);

    const sent = await tool(r, k.secret, "delegate_task", { target: "auto", title: "Informe nocturno", instructions: "Resume los errores 502 de hoy" });
    expect(sent.isError).toBe(false);
    const task = (JSON.parse(sent.text) as { task: DelegatedTask }).task;
    expect([T1, T2]).toContain(task.serverId);
    expect(rows(r.h, "SELECT origin_building_id, origin_key_id FROM agent_tasks WHERE id = ?", task.id)).toEqual([{ origin_building_id: O, origin_key_id: k.id }]);

    const got = await tool(r, k.secret, "get_delegated_task", { taskId: task.id });
    expect(got.isError).toBe(false);
    expect((JSON.parse(got.text) as { task: DelegatedTask }).task).toMatchObject({ id: task.id, status: "sending" });
  });

  it("ataque: delegate_task no admite elegir el origen ni campos extra; el rechazo no crea nada", async () => {
    const r = await rig();
    const k = await key(r, { kind: "mcp" });
    const forged = await tool(r, k.secret, "delegate_task", { target: T2, title: "t", instructions: "b", originBuildingId: T1 });
    expect(forged.isError).toBe(true);
    const off = await tool(r, k.secret, "delegate_task", { target: T1, profile: "revisor", title: "t", instructions: "b" });
    expect(off).toEqual({ isError: true, text: `Error 409: ${T1}: No tiene el perfil revisor` });
    expect(rows(r.h, "SELECT * FROM agent_tasks")).toEqual([]);
  });
});
