// Tareas a agentes (parte A, S3–S6): el WorldRoom REAL (D1 sobre SQLite real) recibe `task.update` del
// connector, reenvía lo no confirmado al reconectar, falla lo pendiente si se apaga «Tareas» y aplica la
// retención. Mismo arnés que admin-do.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorPermissions } from "../../src/lib/admin-protocol";
import { TASK_LIMITS } from "../../src/lib/tasks-protocol";
import { openAuditRecord, type AuditRecord } from "../../worker/src/audit";
import { importAuditKey } from "../../worker/src/crypto";
import type { Env } from "../../worker/src/env";
import { D1TaskRepository } from "../../worker/src/tasks-db";
import type { PermissionsResult } from "../../worker/src/world-do";
import { ADMIN, createTestD1, openSqlite } from "./auth-d1.test";

class WsResponse extends Response {
  private readonly forcedStatus: number;
  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket | null }) {
    const status = init?.status ?? 200;
    super(status === 101 ? null : body, status === 101 ? { ...init, status: 200 } : init);
    this.forcedStatus = status;
    Object.defineProperty(this, "webSocket", { value: init?.webSocket ?? null });
  }
  override get status(): number {
    return this.forcedStatus;
  }
}
vi.stubGlobal("Response", WsResponse);

interface FakeSocket {
  sent: string[];
  closed: { code: number; reason: string } | null;
  attachment: unknown;
  tags: string[];
  readyState: number;
  send(data: string): void;
  close(code: number, reason: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

function fakeSocket(): FakeSocket {
  const socket: FakeSocket = {
    sent: [],
    closed: null,
    attachment: null,
    tags: [],
    readyState: 1,
    send: (data) => {
      if (socket.closed) throw new Error("cerrado");
      socket.sent.push(data);
    },
    close: (code, reason) => {
      socket.closed = { code, reason };
      socket.readyState = 3;
    },
    serializeAttachment: (value) => {
      socket.attachment = structuredClone(value);
    },
    deserializeAttachment: () => structuredClone(socket.attachment),
  };
  return socket;
}

class FakePair {
  0 = fakeSocket();
  1 = fakeSocket();
}
vi.stubGlobal("WebSocketPair", FakePair);

interface Room {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void>;
  applyPermissions(buildingId: string, permissions: ConnectorPermissions, passwordVerified: boolean): Promise<PermissionsResult>;
  sendTask(buildingId: string, message: unknown): Promise<boolean>;
  getPublicWorld(): Promise<unknown>;
}

interface Rig {
  room: Room;
  sockets: FakeSocket[];
  sql: ReturnType<typeof createTestD1>["sql"];
  env: Env;
}

async function rig(vars: Record<string, string | undefined> = ADMIN): Promise<Rig> {
  const d1 = createTestD1();
  const storage = openSqlite();
  const sockets: FakeSocket[] = [];
  let alarm: number | null = null;
  const ctx = {
    storage: {
      sql: {
        exec: (sqlText: string, ...params: unknown[]) => {
          const statement = storage.prepare(sqlText);
          if (/^\s*SELECT/i.test(sqlText)) return { toArray: () => statement.all(...params) };
          statement.run(...params);
          return { toArray: () => [] };
        },
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
    },
    blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
    acceptWebSocket: (ws: FakeSocket, tags: string[] = []) => {
      ws.tags = tags;
      sockets.push(ws);
    },
    getWebSockets: (tag?: string) => sockets.filter((s) => s.readyState === 1 && (tag === undefined || s.tags.includes(tag))),
  };
  const env = { DB: d1.db, WORLD_ID: "demo", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ...vars } as unknown as Env;
  const { WorldRoom } = await import("../../worker/src/world-do");
  const room = new (WorldRoom as unknown as new (c: unknown, e: Env) => Room)(ctx, env);
  return { room, sockets, sql: d1.sql, env };
}

const BUILDING = "dokploy-01";
const OTHER = "hermes-local";
const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade" };
const T0 = "2026-12-18T12:00:00.000Z";
const RESULT = "Encontré 14 errores 502 entre las 09:00 y las 09:20";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(T0));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const all = (r: Rig, text: string, ...params: Array<string | number>) => r.sql.prepare(text).all(...params) as Array<Record<string, unknown>>;

async function connect(r: Rig, building = BUILDING): Promise<FakeSocket> {
  const id = `c-${building}`;
  if (all(r, "SELECT id FROM connectors WHERE id = ?", id).length === 0) {
    r.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, created_at) VALUES (?, ?, 'h', 'pending', '2026-12-18T10:00:00.000Z')").run(id, building);
  }
  const res = await r.room.fetch(new Request("https://agents.test/ws/connector", { headers: { ...UPGRADE, "X-AC-Route": "connector", "X-AC-Connector-Id": id, "X-AC-Building-Id": building } }));
  expect(res.status).toBe(101);
  return r.sockets[r.sockets.length - 1] as FakeSocket;
}

const send = (r: Rig, ws: FakeSocket, message: unknown): Promise<void> => r.room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(message));
const sent = (ws: FakeSocket): Array<Record<string, unknown>> => ws.sent.map((m) => JSON.parse(m) as Record<string, unknown>);
const taskMessages = (ws: FakeSocket) => sent(ws).filter((m) => typeof m["type"] === "string" && (m["type"] as string).startsWith("task."));
const hello = (extra: Record<string, unknown> = {}) => ({
  type: "hello",
  version: "v0.10.0",
  hostname: "vps-demo.example",
  os: "linux",
  arch: "amd64",
  allowPty: false,
  allowActions: false,
  packageManager: "apt",
  clamav: false,
  managed: true,
  fileRoots: [],
  filesWrite: false,
  allowTasks: true,
  ...extra,
});

async function online(r: Rig, building = BUILDING, extra: Record<string, unknown> = {}): Promise<FakeSocket> {
  const ws = await connect(r, building);
  await send(r, ws, hello(extra));
  ws.sent.length = 0;
  return ws;
}

async function repo(r: Rig): Promise<D1TaskRepository> {
  const key = await importAuditKey(ADMIN.AES_KEY);
  if (!key.ok) throw new Error("sin clave");
  return new D1TaskRepository(r.env.DB, key.key);
}

async function seed(r: Rig, status = "sending", opts: { buildingId?: string; title?: string; finishedAt?: string } = {}): Promise<string> {
  const id = crypto.randomUUID();
  await (await repo(r)).insert({ id, buildingId: opts.buildingId ?? BUILDING, profile: "default", title: opts.title ?? `T ${status}`, body: `B ${status}`, createdBy: "steve", at: new Date().toISOString() });
  if (status !== "sending") r.sql.prepare("UPDATE agent_tasks SET status = ?, finished_at = ? WHERE id = ?").run(status, opts.finishedAt ?? null, id);
  return id;
}

const update = (taskId: string, status: string, extra: Record<string, unknown> = {}) => ({ type: "task.update", taskId, status, at: new Date().toISOString(), ...extra });
const row = (r: Rig, id: string) => all(r, "SELECT status, kanban_id, finished_at, updated_at, result_ciphertext FROM agent_tasks WHERE id = ?", id)[0];

async function auditDetails(r: Rig, kind: string): Promise<Array<{ actor: string; detail: string | null }>> {
  const key = await importAuditKey(ADMIN.AES_KEY);
  if (!key.ok) throw new Error("sin clave");
  const records = all(r, "SELECT * FROM audit_log WHERE kind = ? ORDER BY rowid", kind).map(
    (x): AuditRecord => ({
      id: String(x["id"]),
      buildingId: String(x["building_id"]),
      sessionId: (x["session_id"] as string | null) ?? null,
      actor: String(x["actor"]),
      kind: x["kind"] as AuditRecord["kind"],
      mode: null,
      detailCiphertext: (x["detail_ciphertext"] as string | null) ?? null,
      detailIv: (x["detail_iv"] as string | null) ?? null,
      createdAt: String(x["created_at"]),
      aadVersion: Number(x["aad_version"]) as 1 | 2,
    }),
  );
  return Promise.all(records.map(async (rec) => ({ actor: rec.actor, detail: (await openAuditRecord(key.key, rec)).detail })));
}

describe("task.update del connector", () => {
  it("cambia el estado solo según nextTaskStatus y guarda kanbanId y resultado cifrado", async () => {
    const r = await rig();
    const ws = await online(r);
    const id = await seed(r);

    await send(r, ws, update(id, "queued", { kanbanId: "t_42" }));
    expect(row(r, id)).toMatchObject({ status: "queued", kanban_id: "t_42", finished_at: null });

    // Repetir el estado no es un cambio: ni siquiera toca updated_at.
    const before = row(r, id)?.["updated_at"];
    vi.setSystemTime(new Date(Date.parse(T0) + 60_000));
    await send(r, ws, update(id, "queued"));
    expect(row(r, id)?.["updated_at"]).toBe(before);

    await send(r, ws, update(id, "running"));
    expect(row(r, id)?.["status"]).toBe("running");
    await send(r, ws, update(id, "done", { result: RESULT }));
    expect(row(r, id)).toMatchObject({ status: "done", finished_at: new Date(Date.parse(T0) + 60_000).toISOString() });
    expect(JSON.stringify(all(r, "SELECT * FROM agent_tasks"))).not.toContain("14 errores");
    expect(await (await repo(r)).get(BUILDING, id)).toMatchObject({ status: "done", result: RESULT, error: null, kanbanId: "t_42" });

    // Terminada no cambia más.
    await send(r, ws, update(id, "running"));
    expect(row(r, id)?.["status"]).toBe("done");

    const audits = await auditDetails(r, "task.result");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor).toBe(`connector:c-${BUILDING}`);
    expect(audits[0]?.detail).toContain("done");
    expect(audits[0]?.detail).toContain("default");
    expect(audits[0]?.detail).not.toContain("14 errores");
  });

  it("una tarea que se está cancelando solo acepta un estado final", async () => {
    const r = await rig();
    const ws = await online(r);
    const id = await seed(r, "cancelling");
    await send(r, ws, update(id, "running"));
    expect(row(r, id)?.["status"]).toBe("cancelling");
    await send(r, ws, update(id, "cancelled"));
    expect(row(r, id)).toMatchObject({ status: "cancelled", finished_at: T0 });
    expect(await auditDetails(r, "task.result")).toHaveLength(1);
  });

  it("fallida: guarda el error y el resultado parcial juntos", async () => {
    const r = await rig();
    const ws = await online(r);
    const id = await seed(r);
    await send(r, ws, update(id, "failed", { error: "el perfil no existe", result: "parcial" }));
    expect(await (await repo(r)).get(BUILDING, id)).toMatchObject({ status: "failed", result: "parcial", error: "el perfil no existe" });
  });

  it("ataque: el connector de otro servidor no puede tocar las tareas de este", async () => {
    const r = await rig();
    await online(r);
    const foreign = await online(r, OTHER);
    const id = await seed(r, "running");
    const snapshot = JSON.stringify(all(r, "SELECT * FROM agent_tasks"));
    await send(r, foreign, update(id, "done", { result: "inyectado" }));
    await send(r, foreign, update(id, "cancelled"));
    expect(JSON.stringify(all(r, "SELECT * FROM agent_tasks"))).toBe(snapshot);
    expect(all(r, "SELECT id FROM audit_log WHERE kind = 'task.result'")).toEqual([]);
  });

  it("un task.update mal formado o de una tarea desconocida se descarta", async () => {
    const r = await rig();
    const ws = await online(r);
    const id = await seed(r);
    await send(r, ws, update(id, "sending"));
    await send(r, ws, update("no-uuid", "done"));
    await send(r, ws, update(crypto.randomUUID(), "done"));
    expect(row(r, id)?.["status"]).toBe("sending");
    expect(all(r, "SELECT id FROM audit_log WHERE kind = 'task.result'")).toEqual([]);
  });

  it("sin AES_KEY no guarda nada, lo registra y no se rompe", async () => {
    const r = await rig({ ...ADMIN, AES_KEY: undefined });
    const ws = await online(r);
    const id = crypto.randomUUID();
    const key = await importAuditKey(ADMIN.AES_KEY);
    if (!key.ok) throw new Error("sin clave");
    await new D1TaskRepository(r.env.DB, key.key).insert({ id, buildingId: BUILDING, profile: "default", title: "T", body: "B", createdBy: "steve", at: T0 });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(send(r, ws, update(id, "done", { result: RESULT }))).resolves.toBeUndefined();
    expect(row(r, id)).toMatchObject({ status: "sending", result_ciphertext: null });
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("AES_KEY"));
  });

  it("retención: tras terminar una, quedan las 200 terminadas más recientes del servidor", async () => {
    const r = await rig();
    const ws = await online(r);
    const old: string[] = [];
    for (let i = 0; i < TASK_LIMITS.keepFinished; i++) old.push(await seed(r, "done", { finishedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString() }));
    const live = await seed(r, "queued");
    const foreign = await seed(r, "done", { buildingId: OTHER, finishedAt: "2026-01-01T00:00:00.000Z" });
    const id = await seed(r, "running");
    await send(r, ws, update(id, "done", { result: "ok" }));
    const finished = all(r, "SELECT id FROM agent_tasks WHERE building_id = ? AND finished_at IS NOT NULL", BUILDING).map((x) => x["id"]);
    expect(finished).toHaveLength(TASK_LIMITS.keepFinished);
    expect(finished).toContain(id);
    expect(finished).not.toContain(old[0]);
    expect(finished).toContain(old[1]);
    expect(row(r, live)?.["status"]).toBe("queued");
    expect(row(r, foreign)?.["status"]).toBe("done");
  });

  it("la vista pública no cambia: ni títulos ni resultados", async () => {
    const r = await rig();
    const ws = await online(r);
    const id = await seed(r, "sending", { title: "Título secreto" });
    await send(r, ws, update(id, "done", { result: RESULT }));
    const publicWorld = JSON.stringify(await r.room.getPublicWorld());
    expect(publicWorld).not.toContain("Título secreto");
    expect(publicWorld).not.toContain("14 errores");
    expect(publicWorld).not.toContain(id);
  });
});

describe("envío y reenvío", () => {
  it("sendTask entrega el mensaje al connector del servidor", async () => {
    const r = await rig();
    const ws = await online(r);
    const other = await online(r, OTHER);
    const message = { type: "task.create", taskId: crypto.randomUUID(), profile: "default", title: "T", body: "B" };
    expect(await r.room.sendTask(BUILDING, message)).toBe(true);
    expect(taskMessages(ws)).toEqual([message]);
    expect(taskMessages(other)).toEqual([]);
  });

  it("sendTask sin connector conectado devuelve false", async () => {
    const r = await rig();
    expect(await r.room.sendTask(BUILDING, { type: "task.cancel", taskId: crypto.randomUUID() })).toBe(false);
  });

  it("al reconectar reenvía lo no terminado (task.create) y las cancelaciones pendientes (task.cancel)", async () => {
    const r = await rig();
    const ids: Record<string, string> = {};
    for (const status of ["sending", "queued", "running", "attention", "cancelling"]) ids[status] = await seed(r, status);
    await seed(r, "done", { finishedAt: T0 });
    await seed(r, "sending", { buildingId: OTHER });
    const ws = await connect(r);
    await send(r, ws, hello());
    const messages = taskMessages(ws);
    const creates = messages.filter((m) => m["type"] === "task.create");
    expect(creates.map((m) => m["taskId"]).sort()).toEqual([ids["sending"], ids["queued"], ids["running"], ids["attention"]].sort());
    expect(creates.find((m) => m["taskId"] === ids["running"])).toEqual({ type: "task.create", taskId: ids["running"], profile: "default", title: "T running", body: "B running" });
    expect(messages.filter((m) => m["type"] === "task.cancel")).toEqual([{ type: "task.cancel", taskId: ids["cancelling"] }]);
  });

  it("un connector anterior a v0.10.0 no recibe nada", async () => {
    const r = await rig();
    await seed(r, "sending");
    await seed(r, "cancelling");
    const ws = await connect(r);
    await send(r, ws, hello({ version: "v0.9.0" }));
    expect(taskMessages(ws)).toEqual([]);
  });
});

describe("«Tareas» apagado", () => {
  /** Espera a que el objeto envíe `permissions.set` y responde como el connector real. */
  async function confirm(r: Rig, ws: FakeSocket): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const found = sent(ws).find((m) => m["type"] === "permissions.set");
      if (found) {
        await send(r, ws, { type: "capabilities", data: { managed: true, packageManager: "apt", clamav: false, ...(found["permissions"] as object) } });
        await send(r, ws, { type: "action.result", actionId: found["actionId"], status: "ok", summary: "", data: null });
        return;
      }
      await Promise.resolve();
    }
    throw new Error("no se envió permissions.set");
  }

  it("las tareas aún sin enviar pasan a fallidas con el motivo; las confirmadas no cambian", async () => {
    const r = await rig();
    const ws = await online(r);
    const sending = await seed(r, "sending");
    const running = await seed(r, "running");
    const foreign = await seed(r, "sending", { buildingId: OTHER });
    const pending = r.room.applyPermissions(BUILDING, { allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false }, false);
    await confirm(r, ws);
    expect(await pending).toMatchObject({ ok: true });
    expect(row(r, sending)).toMatchObject({ status: "failed", finished_at: T0 });
    expect((await (await repo(r)).get(BUILDING, sending))?.error).toBe("El permiso «Tareas» se desactivó antes de enviarla");
    expect(row(r, running)?.["status"]).toBe("running");
    expect(row(r, foreign)?.["status"]).toBe("sending");
  });

  it("si el connector se anuncia sin «Tareas», tampoco se reenvían y las no enviadas fallan", async () => {
    const r = await rig();
    const sending = await seed(r, "sending");
    const ws = await connect(r);
    await send(r, ws, hello({ allowTasks: false }));
    expect(taskMessages(ws).filter((m) => m["type"] === "task.create")).toEqual([]);
    expect(row(r, sending)?.["status"]).toBe("failed");
  });
});
