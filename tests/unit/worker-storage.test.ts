// Fase 7: canal síncrono de almacenamiento en el WorldRoom REAL (D1 sobre SQLite real).
// El Worker manda `{type:"action", action:"storage.<op>", args}` al socket del connector y espera su
// `action.result` con `data`; el resultado vuelve a quien lo pidió y NO se guarda en D1 (ni acción
// registrada ni auditoría). Patrón de admin-do.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorageRequest } from "../../src/lib/admin-protocol";
import type { Env } from "../../worker/src/env";
import { ADMIN, createTestD1, openSqlite, type SqliteDb } from "./auth-d1.test";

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
  requestStorage(buildingId: string, request: StorageRequest): Promise<{ ok: true; response: unknown } | { ok: false; status: number; error: string }>;
}

interface Rig {
  room: Room;
  sockets: FakeSocket[];
  sql: SqliteDb;
  env: Env;
  d1: ReturnType<typeof createTestD1>;
  statements: string[];
}

async function rig(): Promise<Rig> {
  const d1 = createTestD1();
  const storage = openSqlite();
  const sockets: FakeSocket[] = [];
  const statements: string[] = [];
  let alarm: number | null = null;
  const prepare = d1.db.prepare.bind(d1.db);
  d1.db.prepare = ((text: string) => {
    statements.push(text);
    return prepare(text);
  }) as typeof d1.db.prepare;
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
  const env = { DB: d1.db, WORLD_ID: "demo", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ...ADMIN } as unknown as Env;
  const { WorldRoom } = await import("../../worker/src/world-do");
  const room = new (WorldRoom as unknown as new (c: unknown, e: Env) => Room)(ctx, env);
  return { room, sockets, sql: d1.sql, env, d1, statements };
}

const BUILDING = "dokploy-01";
const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade" };
const T0 = "2026-11-27T12:00:00.000Z";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(T0));
});
afterEach(() => {
  vi.useRealTimers();
});

const all = (r: Rig, text: string, ...params: Array<string | number>) => r.sql.prepare(text).all(...params);
const isWrite = (text: string): boolean => /^\s*(INSERT|UPDATE|DELETE|REPLACE|DROP|CREATE|ALTER)\b/i.test(text);

function addConnector(r: Rig, building = BUILDING, id = `c-${building}`): string {
  r.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, created_at) VALUES (?, ?, 'h', 'pending', '2026-11-27T10:00:00.000Z')").run(id, building);
  return id;
}

async function connect(r: Rig, building = BUILDING, id = `c-${building}`): Promise<FakeSocket> {
  const res = await r.room.fetch(new Request("https://agents.test/ws/connector", { headers: { ...UPGRADE, "X-AC-Route": "connector", "X-AC-Connector-Id": id, "X-AC-Building-Id": building } }));
  expect(res.status).toBe(101);
  return r.sockets[r.sockets.length - 1] as FakeSocket;
}

const send = (r: Rig, ws: FakeSocket, message: unknown): Promise<void> => r.room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(message));
const sent = (ws: FakeSocket): Array<Record<string, unknown>> => ws.sent.map((m) => JSON.parse(m) as Record<string, unknown>);
const hello = (extra: Record<string, unknown> = {}) => ({ type: "hello", version: "1.0.0", hostname: "vps-demo.example", os: "linux", arch: "amd64", allowPty: false, allowActions: true, packageManager: "apt", clamav: true, ...extra });
const now = (): string => new Date().toISOString();

/** Deja un connector conectado, con hello hecho y el socket vacío de mensajes previos. */
async function online(extra: Record<string, unknown> = {}): Promise<{ r: Rig; ws: FakeSocket }> {
  const r = await rig();
  addConnector(r);
  const ws = await connect(r);
  await send(r, ws, hello(extra));
  ws.sent.length = 0;
  return { r, ws };
}

/** Espera a que el objeto haya enviado la acción al connector (sin tocar los temporizadores falsos). */
const settle = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

describe("requestStorage: ida y vuelta por el canal síncrono", () => {
  it("manda storage.<op> con la petición como args y devuelve el `data` del connector", async () => {
    const { r, ws } = await online();
    const listing = { path: "/srv", parent: null, entries: [{ name: "a.txt", path: "/srv/a.txt", dir: false, sizeBytes: 3, modifiedAt: now() }], measuredAt: now() };
    const pending = r.room.requestStorage(BUILDING, { op: "list", path: "/srv" });
    await settle();
    const request = sent(ws).find((m) => m["type"] === "action");
    expect(request).toMatchObject({ action: "storage.list", args: { op: "list", path: "/srv" } });
    await send(r, ws, { type: "action.result", actionId: String(request?.["actionId"]), status: "ok", summary: "ok", data: { op: "list", listing } });
    const result = await pending;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.response).toEqual({ op: "list", listing });
  });

  it.each([
    ["audit", { op: "audit" }],
    ["read", { op: "read", path: "/srv/a.bin" }],
    ["text", { op: "text", path: "/srv/a.conf" }],
    ["write", { op: "write", path: "/srv/a.txt", base64: "aG9sYQ==", backup: true }],
  ] as const)("el cable usa la acción storage.%s y no toca D1", async (op, request) => {
    const { r, ws } = await online();
    const before = r.statements.length;
    const pending = r.room.requestStorage(BUILDING, request as StorageRequest);
    await settle();
    const sentAction = sent(ws).find((m) => m["type"] === "action");
    expect(sentAction?.["action"]).toBe(`storage.${op}`);
    await send(r, ws, { type: "action.result", actionId: String(sentAction?.["actionId"]), status: "ok", summary: "", data: { op, ...(op === "audit" ? { audit: {} } : op === "read" ? { file: {} } : op === "text" ? { text: {} } : { written: {} }) } });
    const result = await pending;
    expect(result.ok).toBe(true);
    // El canal es efímero: ni acciones registradas, ni auditoría, ni ninguna escritura en D1.
    expect(all(r, "SELECT id FROM server_actions")).toEqual([]);
    expect(all(r, "SELECT kind FROM audit_log WHERE kind LIKE 'action.%'")).toEqual([]);
    expect(r.statements.slice(before).filter(isWrite)).toEqual([]);
  });

  it("sin respuesta a tiempo: 504 con el plazo de la op y sin dejar nada colgado en D1", async () => {
    const { r } = await online();
    const pending = r.room.requestStorage(BUILDING, { op: "list", path: "/srv" });
    await settle();
    vi.advanceTimersByTime(30_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toContain("almacenamiento");
    }
    expect(all(r, "SELECT id FROM server_actions")).toEqual([]);
  });

  it("una negativa del connector (rejected) llega como 409 con su resumen; un fallo, como 502", async () => {
    const { r, ws } = await online();
    const rejected = r.room.requestStorage(BUILDING, { op: "read", path: "/etc/shadow" });
    await settle();
    const first = sent(ws).find((m) => m["type"] === "action");
    await send(r, ws, { type: "action.result", actionId: String(first?.["actionId"]), status: "rejected", summary: "ruta fuera de las raíces declaradas" });
    const denied = await rejected;
    expect(denied).toEqual({ ok: false, status: 409, error: "ruta fuera de las raíces declaradas" });

    const failing = r.room.requestStorage(BUILDING, { op: "text", path: "/srv/a.conf" });
    await settle();
    const second = sent(ws).filter((m) => m["type"] === "action").at(-1);
    await send(r, ws, { type: "action.result", actionId: String(second?.["actionId"]), status: "failed", summary: "" });
    const failed = await failing;
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.status).toBe(502);
  });

  it("un `data` de otra op no se sirve como si fuera la pedida (502)", async () => {
    const { r, ws } = await online();
    const pending = r.room.requestStorage(BUILDING, { op: "list", path: "/srv" });
    await settle();
    const request = sent(ws).find((m) => m["type"] === "action");
    await send(r, ws, { type: "action.result", actionId: String(request?.["actionId"]), status: "ok", summary: "", data: { op: "read", file: { path: "/srv/a", base64: "", sizeBytes: 0 } } });
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(502);
  });

  it("409 sin connector en línea, sin --allow-actions o si el socket se cerró al enviar", async () => {
    const r = await rig();
    addConnector(r);
    await r.room.fetch(new Request("https://agents.test/ws/connector", { headers: { ...UPGRADE, "X-AC-Route": "connector", "X-AC-Connector-Id": "c-x", "X-AC-Building-Id": "workers-edge" } }));

    // Servidor inexistente → 404.
    expect(await r.room.requestStorage("no-existe", { op: "audit" })).toMatchObject({ ok: false, status: 404 });
    // Connector que nunca envió hello: en línea, pero sin --allow-actions → 409.
    expect(await r.room.requestStorage(BUILDING, { op: "audit" })).toMatchObject({ ok: false, status: 409 });

    const ws = await connect(r);
    await send(r, ws, hello({ allowActions: false }));
    expect(await r.room.requestStorage(BUILDING, { op: "audit" })).toMatchObject({ ok: false, status: 409 });
    ws.closed = { code: 1006, reason: "cerrado" };
    ws.readyState = 3;
    expect(await r.room.requestStorage(BUILDING, { op: "audit" })).toMatchObject({ ok: false, status: 409 });
  });
});

describe("capabilities: el connector se anuncia otra vez sin reconectar", () => {
  it("actualiza las capacidades guardadas (ClamAV recién instalado) y reenvía los ajustes", async () => {
    const { r, ws } = await online({ clamav: false });
    expect(all(r, "SELECT clamav FROM server_capabilities WHERE building_id = ?", BUILDING)).toEqual([{ clamav: 0 }]);
    ws.sent.length = 0;
    await send(r, ws, { type: "capabilities", data: { allowActions: true, packageManager: "apt", clamav: true } });
    expect(all(r, "SELECT allow_actions, package_manager, clamav FROM server_capabilities WHERE building_id = ?", BUILDING)).toEqual([{ allow_actions: 1, package_manager: "apt", clamav: 1 }]);
    // Mismo camino que el hello: los ajustes guardados se empujan al connector.
    expect(sent(ws).filter((m) => m["type"] === "settings")).toEqual([{ type: "settings", autoUpdate: false, autoUpdateHour: 4 }]);
    // Y el canal de almacenamiento ya está habilitado sin reconectar.
    const pending = r.room.requestStorage(BUILDING, { op: "audit" });
    await settle();
    expect(sent(ws).some((m) => m["type"] === "action")).toBe(true);
    const request = sent(ws).filter((m) => m["type"] === "action").at(-1);
    await send(r, ws, { type: "action.result", actionId: String(request?.["actionId"]), status: "ok", summary: "", data: { op: "audit", audit: { usage: { mount: "/", totalBytes: 10, usedBytes: 5, freeBytes: 5, measuredAt: now() }, topDirs: [], biggestFiles: [], roots: ["/srv"], measuredAt: now() } } });
    expect((await pending).ok).toBe(true);
  });

  it("un `capabilities` sin data válida se descarta y no cambia nada", async () => {
    const { r, ws } = await online({ clamav: true });
    await send(r, ws, { type: "capabilities", data: "todo" });
    await send(r, ws, { type: "capabilities" });
    expect(all(r, "SELECT clamav FROM server_capabilities WHERE building_id = ?", BUILDING)).toEqual([{ clamav: 1 }]);
  });
});
