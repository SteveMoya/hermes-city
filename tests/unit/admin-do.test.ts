// T22-B/T24-B: el WorldRoom REAL (D1 sobre SQLite real) recibe los mensajes nuevos del connector
// (hello ampliado, state, action.result), despacha acciones y ajustes, genera notificaciones y
// mantiene la privacidad pública. Patrón de worker-public-sockets.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorPermissions, ServerAction } from "../../src/lib/admin-protocol";
import type { PermissionsResult } from "../../worker/src/world-do";
import type { Env } from "../../worker/src/env";
import { projectPublicWorld } from "../../worker/src/public-world";
import { D1WorldRepository } from "../../worker/src/db";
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
  webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void>;
  flushPending(): Promise<void>;
  alarm(): Promise<void>;
  dispatchAction(buildingId: string, actionId: string, action: ServerAction, args: unknown): Promise<boolean>;
  applyPermissions(buildingId: string, permissions: ConnectorPermissions, passwordVerified: boolean): Promise<PermissionsResult>;
  reinstallConnector(buildingId: string): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
  settingsChanged(buildingId: string, settings: { autoUpdate: boolean; autoUpdateHour: number }): Promise<void>;
  getPublicWorld(): Promise<unknown>;
  getSnapshot(): Promise<{ buildings: Array<{ id: string; metrics?: { cpu: number } | null; connector?: { lastHeartbeatAt?: string | null } | null }> } | null>;
  reloadFromStore(): Promise<void>;
  ingestAgentState(event: { agentId: string; state: string; at: string; task?: string | null; tokensToday?: number }): Promise<unknown>;
  getProcesses(buildingId: string): Promise<{ processes: unknown[]; measuredAt: string } | null>;
  requestProcesses(buildingId: string): Promise<{ ok: true; state: { processes: unknown[]; measuredAt: string } } | { ok: false; status: number; error: string }>;
}

interface Rig {
  room: Room;
  sockets: FakeSocket[];
  sql: SqliteDb;
  env: Env;
  d1: ReturnType<typeof createTestD1>;
  storage: SqliteDb;
}

/** `shared` reutiliza la D1 y el almacenamiento del objeto (un «reinicio» del Durable Object); `db` sustituye el binding. */
async function rig(shared?: { d1: ReturnType<typeof createTestD1>; storage: SqliteDb }, db?: Env["DB"]): Promise<Rig> {
  const d1 = shared?.d1 ?? createTestD1();
  const storage = shared?.storage ?? openSqlite();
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
  const env = { DB: db ?? d1.db, WORLD_ID: "demo", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ...ADMIN } as unknown as Env;
  const { WorldRoom } = await import("../../worker/src/world-do");
  const room = new (WorldRoom as unknown as new (c: unknown, e: Env) => Room)(ctx, env);
  return { room, sockets, sql: d1.sql, env, d1, storage };
}

const BUILDING = "dokploy-01";
const OTHER = "hermes-local";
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

function addConnector(r: Rig, building = BUILDING, id = `c-${building}`): string {
  r.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, created_at) VALUES (?, ?, 'h', 'pending', '2026-11-27T10:00:00.000Z')").run(id, building);
  return id;
}

async function connect(r: Rig, building = BUILDING, id = `c-${building}`): Promise<FakeSocket> {
  const res = await r.room.fetch(new Request("https://agents.test/ws/connector", { headers: { ...UPGRADE, "X-AC-Route": "connector", "X-AC-Connector-Id": id, "X-AC-Building-Id": building } }));
  expect(res.status).toBe(101);
  const ws = r.sockets[r.sockets.length - 1] as FakeSocket;
  return ws;
}

const send = (r: Rig, ws: FakeSocket, message: unknown): Promise<void> => r.room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(message));
const sentTypes = (ws: FakeSocket): Array<Record<string, unknown>> => ws.sent.map((m) => JSON.parse(m) as Record<string, unknown>);
const hello = (extra: Record<string, unknown> = {}) => ({ type: "hello", version: "1.0.0", hostname: "vps-demo.example", os: "linux", arch: "amd64", allowPty: false, allowActions: true, packageManager: "apt", clamav: true, ...extra });
const now = (): string => new Date().toISOString();

function updatesState(count: number, extra: Record<string, unknown> = {}) {
  const pending = Array.from({ length: Math.min(count, 3) }, (_v, i) => ({ name: `pkg-${i}`, from: "1", to: "2" }));
  return { type: "state", kind: "updates", data: { manager: "apt", pending, count, securityCount: count > 0 ? 1 : 0, rebootRequired: false, measuredAt: now(), ...extra } };
}

function securityState(infected: Array<{ path: string; signature: string }>, finishedAt = now()) {
  return {
    type: "state",
    kind: "security",
    data: { engine: "clamav", available: true, lastScan: { startedAt: finishedAt, finishedAt, scannedFiles: 100, infected, paths: ["/tmp"] }, measuredAt: finishedAt },
  };
}

const notifications = (r: Rig, building = BUILDING) => all(r, "SELECT kind, severity, title, body FROM notifications WHERE building_id = ? ORDER BY rowid", building) as Array<{ kind: string; severity: string; title: string; body: string }>;
const kinds = (r: Rig, building = BUILDING): string[] => notifications(r, building).map((n) => n.kind);

describe("hello con capacidades", () => {
  it("guarda las capacidades en D1 y envía los ajustes al connector (por defecto, desactivados)", async () => {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello({ packageManager: "dnf", clamav: false }));
    expect(all(r, "SELECT allow_actions, package_manager, clamav FROM server_capabilities WHERE building_id = ?", BUILDING)).toEqual([{ allow_actions: 1, package_manager: "dnf", clamav: 0 }]);
    expect(sentTypes(ws).filter((m) => m["type"] === "settings")).toEqual([{ type: "settings", autoUpdate: false, autoUpdateHour: 4 }]);
  });

  it("envía los ajustes guardados al reconectar y refleja que se perdió allowActions", async () => {
    const r = await rig();
    addConnector(r);
    r.sql.prepare("INSERT INTO server_settings (building_id, auto_update, auto_update_hour) VALUES (?, 1, 2)").run(BUILDING);
    const ws = await connect(r);
    await send(r, ws, hello());
    expect(sentTypes(ws).filter((m) => m["type"] === "settings")).toEqual([{ type: "settings", autoUpdate: true, autoUpdateHour: 2 }]);
    await send(r, ws, hello({ allowActions: false }));
    expect(all(r, "SELECT allow_actions FROM server_capabilities")).toEqual([{ allow_actions: 0 }]);
  });
});

describe("despacho Worker → connector", () => {
  async function ready(): Promise<{ r: Rig; ws: FakeSocket }> {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    ws.sent.length = 0;
    return { r, ws };
  }
  const insertAction = (r: Rig, id: string, action = "updates.check", building = BUILDING): void => {
    r.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES (?, ?, ?, 'pending', ?)").run(id, building, action, now());
  };

  it("action llega al connector conectado con allowActions, y la acción pasa a running", async () => {
    const { r, ws } = await ready();
    insertAction(r, "act-1");
    expect(await r.room.dispatchAction(BUILDING, "act-1", "updates.check", null)).toBe(true);
    expect(sentTypes(ws)).toEqual([{ type: "action", actionId: "act-1", action: "updates.check", args: null }]);
    expect(all(r, "SELECT status FROM server_actions WHERE id = 'act-1'")).toEqual([{ status: "running" }]);
  });

  it("lleva los args tal cual", async () => {
    const { r, ws } = await ready();
    insertAction(r, "act-2", "proc.signal");
    await r.room.dispatchAction(BUILDING, "act-2", "proc.signal", { pid: 77, signal: "HUP" });
    expect(sentTypes(ws)[0]).toMatchObject({ type: "action", args: { pid: 77, signal: "HUP" } });
  });

  it("sin allowActions en las capacidades NO se envía (devuelve false)", async () => {
    const { r, ws } = await ready();
    r.sql.prepare("UPDATE server_capabilities SET allow_actions = 0").run();
    insertAction(r, "act-3");
    expect(await r.room.dispatchAction(BUILDING, "act-3", "updates.check", null)).toBe(false);
    expect(ws.sent).toEqual([]);
    expect(all(r, "SELECT status FROM server_actions WHERE id = 'act-3'")).toEqual([{ status: "pending" }]);
  });

  it("sin connector conectado devuelve false y no envía a otro servidor", async () => {
    const { r, ws } = await ready();
    addConnector(r, OTHER);
    insertAction(r, "act-4", "updates.check", OTHER);
    expect(await r.room.dispatchAction(OTHER, "act-4", "updates.check", null)).toBe(false);
    expect(ws.sent).toEqual([]);
  });

  it("settingsChanged envía settings solo al connector de ese servidor", async () => {
    const { r, ws } = await ready();
    const otherId = addConnector(r, OTHER);
    const wsOther = await connect(r, OTHER, otherId);
    await r.room.settingsChanged(BUILDING, { autoUpdate: true, autoUpdateHour: 6 });
    expect(sentTypes(ws)).toEqual([{ type: "settings", autoUpdate: true, autoUpdateHour: 6 }]);
    expect(wsOther.sent).toEqual([]);
  });
});

describe("state del connector", () => {
  async function ready(): Promise<{ r: Rig; ws: FakeSocket }> {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    return { r, ws };
  }

  it("guarda el último estado por tipo (upsert) con su measuredAt", async () => {
    const { r, ws } = await ready();
    await send(r, ws, updatesState(2));
    vi.setSystemTime(new Date("2026-11-27T12:05:00.000Z"));
    await send(r, ws, updatesState(2));
    const rows = all(r, "SELECT kind, measured_at, data FROM server_state WHERE building_id = ?", BUILDING) as Array<{ kind: string; measured_at: string; data: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.measured_at).toBe("2026-11-27T12:05:00.000Z");
    expect(JSON.parse(rows[0]?.data ?? "{}")).toMatchObject({ manager: "apt", count: 2 });
  });

  it("un state malformado se ignora sin tocar nada", async () => {
    const { r, ws } = await ready();
    await send(r, ws, { type: "state", kind: "updates", data: { manager: "yum" } });
    await send(r, ws, { type: "state", kind: "processes", data: { processes: "x" } });
    expect(all(r, "SELECT * FROM server_state")).toEqual([]);
    expect(notifications(r)).toEqual([]);
  });

  it("state de un servidor no escribe en otro (el edificio sale del socket, no del mensaje)", async () => {
    const { r, ws } = await ready();
    await send(r, ws, { ...updatesState(1), buildingId: OTHER });
    expect(all(r, "SELECT building_id FROM server_state")).toEqual([{ building_id: BUILDING }]);
  });

  describe("updates.available", () => {
    it("notifica con count>0; no duplica si no cambia; notifica si aumenta; no si baja", async () => {
      const { r, ws } = await ready();
      await send(r, ws, updatesState(0));
      expect(kinds(r)).toEqual([]);
      await send(r, ws, updatesState(3));
      expect(kinds(r)).toEqual(["updates.available"]);
      expect(notifications(r)[0]).toMatchObject({ severity: "info" });
      expect(notifications(r)[0]?.body).toContain("3");
      await send(r, ws, updatesState(3));
      expect(kinds(r)).toEqual(["updates.available"]);
      await send(r, ws, updatesState(5));
      expect(kinds(r)).toEqual(["updates.available", "updates.available"]);
      await send(r, ws, updatesState(4));
      expect(kinds(r)).toEqual(["updates.available", "updates.available"]);
    });

    it("tras llegar a 0 y volver a subir se notifica de nuevo (si el aviso previo ya se leyó)", async () => {
      const { r, ws } = await ready();
      await send(r, ws, updatesState(2));
      await send(r, ws, updatesState(0));
      // Con el aviso anterior aún sin leer, el idéntico no se repite; leído, vuelve a avisar.
      await send(r, ws, updatesState(2));
      expect(kinds(r).filter((k) => k === "updates.available")).toHaveLength(1);
      await send(r, ws, updatesState(0));
      r.sql.prepare("UPDATE notifications SET read_at = ?").run(T0);
      await send(r, ws, updatesState(2));
      expect(kinds(r).filter((k) => k === "updates.available")).toHaveLength(2);
    });

    it("de 2 a 0 sin acción registrada (actualización automática) → updates.applied una vez", async () => {
      const { r, ws } = await ready();
      await send(r, ws, updatesState(2));
      await send(r, ws, updatesState(0));
      await send(r, ws, updatesState(0));
      expect(kinds(r)).toEqual(["updates.available", "updates.applied"]);
    });
  });

  it("rebootRequired pasa a true → server.reboot_required (una vez, warn)", async () => {
    const { r, ws } = await ready();
    await send(r, ws, updatesState(0, { rebootRequired: false }));
    await send(r, ws, updatesState(0, { rebootRequired: true }));
    await send(r, ws, updatesState(0, { rebootRequired: true }));
    expect(notifications(r)).toEqual([expect.objectContaining({ kind: "server.reboot_required", severity: "warn" })]);
    // Mientras la anterior siga sin leer no se duplica; leída, un nuevo reinicio pendiente sí avisa.
    r.sql.prepare("UPDATE notifications SET read_at = ?").run(T0);
    await send(r, ws, updatesState(0, { rebootRequired: false }));
    await send(r, ws, updatesState(0, { rebootRequired: true }));
    expect(kinds(r)).toEqual(["server.reboot_required", "server.reboot_required"]);
  });

  describe("security.infected", () => {
    it("un escaneo nuevo con infectados → critical, con recuento y firmas; el mismo escaneo no se repite", async () => {
      const { r, ws } = await ready();
      await send(r, ws, securityState([{ path: "/tmp/eicar", signature: "Eicar-Test-Signature" }]));
      const list = notifications(r);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ kind: "security.infected", severity: "critical" });
      expect(`${list[0]?.title} ${list[0]?.body}`).toContain("Eicar-Test-Signature");
      await send(r, ws, securityState([{ path: "/tmp/eicar", signature: "Eicar-Test-Signature" }], T0));
      expect(kinds(r)).toEqual(["security.infected"]);
      vi.setSystemTime(new Date("2026-11-27T13:00:00.000Z"));
      r.sql.prepare("UPDATE notifications SET read_at = ?").run(T0);
      await send(r, ws, securityState([{ path: "/tmp/eicar", signature: "Eicar-Test-Signature" }]));
      expect(kinds(r)).toEqual(["security.infected", "security.infected"]);
    });

    it("un escaneo limpio no notifica", async () => {
      const { r, ws } = await ready();
      await send(r, ws, securityState([]));
      expect(kinds(r)).toEqual([]);
    });
  });
});

describe("action.result", () => {
  async function ready(action: ServerAction = "updates.check"): Promise<{ r: Rig; ws: FakeSocket }> {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    r.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('act-1', ?, ?, 'running', ?)").run(BUILDING, action, now());
    return { r, ws };
  }
  const result = (status: string, summary = "hecho", actionId = "act-1") => ({ type: "action.result", actionId, status, summary });
  const action = (r: Rig) => all(r, "SELECT status, summary, finished_at FROM server_actions WHERE id = 'act-1'")[0] as { status: string; summary: string | null; finished_at: string | null };

  it("reboot: un failed posterior al ok del helper corrige el estado y avisa (no queda en «Reiniciando»)", async () => {
    const { r, ws } = await ready("reboot");
    await send(r, ws, result("ok", "Reiniciando"));
    expect(action(r).status).toBe("ok");
    await send(r, ws, result("failed", "El helper no pudo reiniciar"));
    expect(action(r).status).toBe("failed");
    expect(action(r).summary).toContain("helper");
    expect(all(r, "SELECT kind FROM notifications WHERE kind = 'action.failed'")).toHaveLength(1);
  });

  it("shutdown: un failed posterior al ok del helper corrige el estado y avisa (no queda en «Apagando»)", async () => {
    const { r, ws } = await ready("shutdown");
    await send(r, ws, result("ok", "Apagando"));
    expect(action(r).status).toBe("ok");
    await send(r, ws, result("failed", "El helper no pudo apagar"));
    expect(action(r).status).toBe("failed");
    expect(all(r, "SELECT kind FROM notifications WHERE kind = 'action.failed'")).toHaveLength(1);
  });

  it("shutdown: el ok inicial cierra la acción; la desconexión posterior del connector no la cambia", async () => {
    const { r, ws } = await ready("shutdown");
    await send(r, ws, result("ok", "Apagando"));
    await r.room.webSocketClose(ws as unknown as WebSocket, 1006, "");
    expect(action(r).status).toBe("ok");
    expect(all(r, "SELECT kind FROM notifications WHERE kind = 'action.failed'")).toHaveLength(0);
  });

  it("solo reboot y shutdown admiten corregir ok→failed: en otras acciones el primer resultado manda", async () => {
    const { r, ws } = await ready("updates.check");
    await send(r, ws, result("ok", "hecho"));
    await send(r, ws, result("failed", "tarde"));
    expect(action(r).status).toBe("ok");
  });

  it("ok: cierra la acción con resumen y hora, y audita action.result", async () => {
    const { r, ws } = await ready();
    await send(r, ws, result("ok", "2 paquetes pendientes"));
    expect(action(r)).toEqual({ status: "ok", summary: "2 paquetes pendientes", finished_at: T0 });
    expect(all(r, "SELECT actor, kind FROM audit_log WHERE kind = 'action.result'")).toEqual([{ actor: `connector:c-${BUILDING}`, kind: "action.result" }]);
    expect(kinds(r)).toEqual([]);
  });

  it("updates.apply ok → updates.applied (info)", async () => {
    const { r, ws } = await ready("updates.apply");
    await send(r, ws, result("ok", "5 paquetes actualizados"));
    expect(notifications(r)).toEqual([expect.objectContaining({ kind: "updates.applied", severity: "info" })]);
  });

  it("av.scan failed → security.scan_failed (y no action.failed duplicada)", async () => {
    const { r, ws } = await ready("av.scan");
    await send(r, ws, result("failed", "clamscan no está instalado"));
    expect(kinds(r)).toEqual(["security.scan_failed"]);
  });

  it.each([["failed"], ["rejected"]])("%s en otra acción → action.failed (warn)", async (status) => {
    const { r, ws } = await ready("reboot");
    await send(r, ws, result(status, "no permitido"));
    expect(action(r).status).toBe(status);
    expect(notifications(r)).toEqual([expect.objectContaining({ kind: "action.failed", severity: "warn" })]);
  });

  it("un resultado repetido o tardío no reabre ni cambia una acción ya cerrada", async () => {
    const { r, ws } = await ready();
    await send(r, ws, result("ok", "primero"));
    await send(r, ws, result("failed", "segundo"));
    expect(action(r)).toMatchObject({ status: "ok", summary: "primero" });
    expect(kinds(r)).toEqual([]);
    r.sql.prepare("UPDATE server_actions SET status = 'timeout'").run();
    await send(r, ws, result("ok", "tarde"));
    expect(action(r).status).toBe("timeout");
  });

  it("un connector no puede cerrar la acción de OTRO servidor", async () => {
    const { r, ws } = await ready();
    r.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('act-ajena', ?, 'reboot', 'running', ?)").run(OTHER, now());
    await send(r, ws, result("ok", "ajena", "act-ajena"));
    expect(all(r, "SELECT status FROM server_actions WHERE id = 'act-ajena'")).toEqual([{ status: "running" }]);
  });

  it("id desconocido o resultado malformado: se ignora", async () => {
    const { r, ws } = await ready();
    await send(r, ws, result("ok", "x", "no-existe"));
    await send(r, ws, result("timeout"));
    expect(action(r).status).toBe("running");
    expect(all(r, "SELECT id FROM audit_log WHERE kind = 'action.result'")).toEqual([]);
  });

  it("el resumen no deja pasar secretos", async () => {
    const { r, ws } = await ready();
    await send(r, ws, result("failed", "token sk-abcdefghijklmnopqrstuvwxyz0123 inválido"));
    expect(action(r).summary).not.toContain("sk-abcdefghij");
  });

  it("si la auditoría del resultado falla, el resultado se guarda igual", async () => {
    const { r, ws } = await ready();
    // El DO usa el D1 del entorno con el que se construyó: se hace fallar solo la inserción de auditoría.
    const original = r.d1.db.prepare.bind(r.d1.db);
    const spy = vi.spyOn(r.d1.db, "prepare").mockImplementation((text: string) => {
      if (/INSERT INTO audit_log/.test(text)) throw new Error("D1 caído");
      return original(text);
    });
    await send(r, ws, result("ok", "listo"));
    spy.mockRestore();
    expect(action(r).status).toBe("ok");
  });
});

describe("timeout por alarma", () => {
  it("la alarma marca timeout las acciones vencidas y notifica action.failed", async () => {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    r.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('lenta', ?, 'proc.list', 'running', ?)").run(BUILDING, now());
    vi.setSystemTime(new Date(Date.parse(T0) + 14_000));
    await send(r, ws, { type: "heartbeat", metrics: null });
    await r.room.alarm();
    expect(all(r, "SELECT status FROM server_actions WHERE id = 'lenta'")).toEqual([{ status: "running" }]);
    vi.setSystemTime(new Date(Date.parse(T0) + 16_000));
    await send(r, ws, { type: "heartbeat", metrics: null });
    await r.room.alarm();
    expect(all(r, "SELECT status FROM server_actions WHERE id = 'lenta'")).toEqual([{ status: "timeout" }]);
    expect(kinds(r)).toEqual(["action.failed"]);
    await r.room.alarm();
    expect(kinds(r)).toEqual(["action.failed"]);
  });
});

describe("server.offline / server.online con histéresis", () => {
  it("offline solo tras ≥ 2 min sin latido; online solo si se había avisado offline", async () => {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    await send(r, ws, { type: "heartbeat", metrics: null });
    // 100 s sin latido (tope 90 s): el DO lo marca offline (como siempre), pero aún no hay notificación.
    vi.setSystemTime(new Date(Date.parse(T0) + 100_000));
    await r.room.alarm();
    expect(all(r, "SELECT status FROM connectors")).toEqual([{ status: "offline" }]);
    expect(kinds(r)).toEqual([]);
    // Un parpadeo: vuelve antes de 2 min → ni offline ni online.
    vi.setSystemTime(new Date(Date.parse(T0) + 110_000));
    const ws2 = await connect(r);
    await send(r, ws2, hello());
    expect(kinds(r)).toEqual([]);
    // Cae de verdad.
    await r.room.webSocketClose(ws2 as unknown as WebSocket, 1006, "");
    vi.setSystemTime(new Date(Date.parse(T0) + 110_000 + 119_000));
    await r.room.alarm();
    expect(kinds(r)).toEqual([]);
    vi.setSystemTime(new Date(Date.parse(T0) + 110_000 + 121_000));
    await r.room.alarm();
    expect(notifications(r)).toEqual([expect.objectContaining({ kind: "server.offline", severity: "warn" })]);
    // Más alarmas no duplican.
    vi.setSystemTime(new Date(Date.parse(T0) + 110_000 + 400_000));
    await r.room.alarm();
    expect(kinds(r)).toEqual(["server.offline"]);
    // Vuelve.
    const ws3 = await connect(r);
    await send(r, ws3, hello());
    expect(kinds(r)).toEqual(["server.offline", "server.online"]);
    await send(r, ws3, { type: "heartbeat", metrics: null });
    expect(kinds(r)).toEqual(["server.offline", "server.online"]);
  });
});

describe("deduplicación y retención", () => {
  it("una notificación idéntica no leída no se duplica; leída, sí puede volver", async () => {
    const r = await rig();
    const { insertNotification } = await import("../../worker/src/admin-db").then((m) => ({ insertNotification: (n: Parameters<InstanceType<typeof m.D1AdminRepository>["insertNotification"]>[0]) => new m.D1AdminRepository(r.d1.db).insertNotification(n) }));
    const draft = { buildingId: BUILDING, kind: "action.failed" as const, severity: "warn" as const, title: "t", body: "b", at: T0 };
    expect(await insertNotification(draft)).toBe(true);
    expect(await insertNotification(draft)).toBe(false);
    r.sql.prepare("UPDATE notifications SET read_at = ?").run(T0);
    expect(await insertNotification(draft)).toBe(true);
    expect(all(r, "SELECT id FROM notifications")).toHaveLength(2);
  });

  it("máximo 500 por servidor: se borran primero las leídas más antiguas, luego las más antiguas", async () => {
    const r = await rig();
    const { D1AdminRepository } = await import("../../worker/src/admin-db");
    const repo = new D1AdminRepository(r.d1.db);
    const ins = r.sql.prepare("INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at, read_at) VALUES (?, ?, 'action.failed', 'warn', 't', ?, ?, ?)");
    for (let i = 0; i < 500; i++) ins.run(`n${String(i).padStart(4, "0")}`, BUILDING, `b${i}`, new Date(Date.parse(T0) - 10_000_000 + i * 1000).toISOString(), i < 100 ? T0 : null);
    ins.run("otro-servidor", OTHER, "x", T0, null);
    await repo.insertNotification({ buildingId: BUILDING, kind: "action.failed", severity: "warn", title: "nueva", body: "nueva", at: T0 });
    const ids = (all(r, "SELECT id FROM notifications WHERE building_id = ?", BUILDING) as Array<{ id: string }>).map((x) => x.id);
    expect(ids).toHaveLength(500);
    expect(ids).not.toContain("n0000"); // la leída más antigua se fue
    expect(ids).toContain("n0100"); // las no leídas siguen
    expect(all(r, "SELECT id FROM notifications WHERE building_id = ?", OTHER)).toHaveLength(1);
    // Todo sin leer: se aplica el tope duro y cae la más antigua.
    r.sql.prepare("UPDATE notifications SET read_at = NULL").run();
    await repo.insertNotification({ buildingId: BUILDING, kind: "action.failed", severity: "warn", title: "otra", body: "otra", at: T0 });
    const after = all(r, "SELECT id FROM notifications WHERE building_id = ?", BUILDING) as Array<{ id: string }>;
    expect(after).toHaveLength(500);
    expect(after.map((x) => x.id)).not.toContain("n0001");
  });
});

describe("privacidad: nada de esto llega a la vista pública", () => {
  const MARKERS = ["MARCA-PAQUETE", "MARCA-PROCESO", "MARCA-FIRMA", "MARCA-RESUMEN", "MARCA-NOTIF"];

  async function seeded(): Promise<Rig> {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    await send(r, ws, updatesState(2, { pending: [{ name: "MARCA-PAQUETE", from: "1", to: "2" }] }));
    await send(r, ws, { type: "state", kind: "processes", data: { processes: [{ pid: 99, name: "MARCA-PROCESO", user: "u", cpuPercent: 1, memBytes: 1, cmd: "MARCA-PROCESO" }], measuredAt: now() } });
    await send(r, ws, securityState([{ path: "/tmp/x", signature: "MARCA-FIRMA" }]));
    r.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at, summary) VALUES ('a', ?, 'reboot', 'ok', ?, 'MARCA-RESUMEN')").run(BUILDING, now());
    r.sql.prepare("INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at) VALUES ('n', ?, 'server.offline', 'warn', 'MARCA-NOTIF', 'MARCA-NOTIF', ?)").run(BUILDING, now());
    return r;
  }
  const FORBIDDEN_KEYS = ["updates", "processes", "security", "notifications", "allowActions", "packageManager", "clamav", "autoUpdate", "signature", "pending", "rebootRequired", "server_state", "action"];

  it("la proyección pública del mundo no contiene ni las marcas ni los nombres de campo nuevos", async () => {
    const r = await seeded();
    const world = await new D1WorldRepository(r.d1.db).getWorld("demo");
    if (!world) throw new Error("sin mundo");
    const projected = JSON.stringify(await projectPublicWorld({ ...world, alerts: [] }, "secreto-de-prueba"));
    for (const marker of MARKERS) expect(projected, marker).not.toContain(marker);
    for (const key of FORBIDDEN_KEYS) expect(projected, key).not.toContain(`"${key}"`);
  });

  it("el WorldRoom real: ni el socket público ni getPublicWorld exponen nada de esto, y no recibe mensajes nuevos", async () => {
    const r = await seeded();
    const pub = await r.room.fetch(new Request("https://agents.test/ws/public", { headers: { ...UPGRADE, "X-AC-Route": "public", "X-AC-Ip": "a".repeat(24) } }));
    expect(pub.status).toBe(101);
    const wsPub = r.sockets[r.sockets.length - 1] as FakeSocket;
    const ws = r.sockets[0] as FakeSocket;
    await send(r, ws, updatesState(9, { pending: [{ name: "MARCA-PAQUETE", from: "1", to: "2" }] }));
    await r.room.settingsChanged(BUILDING, { autoUpdate: true, autoUpdateHour: 1 });
    const text = JSON.stringify(await r.room.getPublicWorld()) + wsPub.sent.join("");
    for (const marker of MARKERS) expect(text, marker).not.toContain(marker);
    for (const key of FORBIDDEN_KEYS) expect(text, key).not.toContain(`"${key}"`);
    expect(wsPub.sent.map((m) => (JSON.parse(m) as { type: string }).type).every((t) => t === "public.snapshot")).toBe(true);
  });

  it("el REST público no sirve las rutas de administración", async () => {
    const { createHarness } = await import("./auth-d1.test");
    const h = await createHarness();
    for (const path of ["/api/notifications", `/api/buildings/${BUILDING}/admin`, "/api/public/notifications", `/api/public/world/admin`]) {
      const res = await h.request(`https://agents.test${path}`);
      expect([401, 404], path).toContain(res.status);
    }
    const pub = await h.request("https://agents.test/api/public/world");
    expect(JSON.stringify(await pub.json())).not.toContain("MARCA");
  });
});

// --- Fase 6: presupuesto del plan gratuito de Cloudflare ---------------------------------------
// Las métricas viven solo en memoria del objeto; el régimen estable (latidos, procesos, estados de
// agentes sin cambios) no debe tocar D1; y si D1 se agota, el objeto sigue sirviendo el mundo.

/** Cuenta las sentencias que llegan a D1 desde este momento. */
function countD1(r: Rig): { reads: () => number; writes: () => number; statements: () => string[] } {
  const seen: string[] = [];
  const prepare = r.d1.db.prepare.bind(r.d1.db);
  r.d1.db.prepare = ((text: string) => {
    seen.push(text);
    return prepare(text);
  }) as typeof r.d1.db.prepare;
  const isWrite = (t: string): boolean => /^\s*(INSERT|UPDATE|DELETE|REPLACE|DROP|CREATE|ALTER)\b/i.test(t);
  return { reads: () => seen.filter((t) => !isWrite(t)).length, writes: () => seen.filter(isWrite).length, statements: () => seen };
}

const metricsAt = (at: number, cpu: number) => ({ cpu, ram: 40, disk: 50, load: 0.5, uptimeSec: 86_400 * 3, measuredAt: new Date(at).toISOString() });
const heartbeat = (at: number, cpu = 12) => ({ type: "heartbeat", metrics: metricsAt(at, cpu), hermes: null });

// Límite de frecuencia del connector (mismos valores que worker/src/world-do.ts).
const CONNECTOR_CONTROL_LIMIT = 30;
const CONNECTOR_FLOOD_CLOSE = 90;
const CONNECTOR_RATE_WINDOW_MS = 10_000;

describe("presupuesto del plan gratuito", () => {
  async function online(): Promise<{ r: Rig; ws: FakeSocket }> {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    await r.room.getSnapshot();
    return { r, ws };
  }

  it("las métricas viven en memoria: se ven en el mundo y no se guardan en D1", async () => {
    const { r, ws } = await online();
    const d1 = countD1(r);
    await send(r, ws, heartbeat(Date.now(), 73));
    const snapshot = await r.room.getSnapshot();
    expect(snapshot?.buildings.find((b) => b.id === BUILDING)?.metrics?.cpu).toBe(73);
    expect(d1.statements().filter((t) => /building_metrics/i.test(t))).toEqual([]);
    expect(all(r, "SELECT name FROM sqlite_master WHERE name = 'building_metrics'")).toEqual([]);
  });

  it("1000 latidos seguidos hacen 0 lecturas y muy pocas escrituras en D1", async () => {
    const { r, ws } = await online();
    await send(r, ws, heartbeat(Date.now()));
    const d1 = countD1(r);
    for (let i = 1; i <= 1000; i += 1) {
      vi.setSystemTime(new Date(Date.parse(T0) + i * 30_000));
      await send(r, ws, heartbeat(Date.now(), i % 100));
    }
    expect(d1.reads(), d1.statements().slice(0, 5).join(" | ")).toBe(0);
    // ≈8,3 h simuladas: como mucho una persistencia del latido cada 5 min (~100) y nada más.
    expect(d1.writes(), d1.statements().slice(0, 5).join(" | ")).toBeLessThanOrEqual(110);
  });

  it("las métricas sobreviven a una recarga desde D1 (CRUD) y no se pisan con una medición más antigua", async () => {
    const { r, ws } = await online();
    await send(r, ws, heartbeat(Date.now(), 55));
    await r.room.reloadFromStore();
    expect((await r.room.getSnapshot())?.buildings.find((b) => b.id === BUILDING)?.metrics?.cpu).toBe(55);
    await send(r, ws, heartbeat(Date.now() - 600_000, 99));
    expect((await r.room.getSnapshot())?.buildings.find((b) => b.id === BUILDING)?.metrics?.cpu).toBe(55);
  });

  it("un estado de agente sin cambios (solo lastSeen/tokens) no se persiste más de una vez cada 5 min", async () => {
    const r = await rig();
    const agentId = (all(r, "SELECT a.id FROM agents a JOIN floors f ON f.id = a.floor_id WHERE f.building_id = ? LIMIT 1", BUILDING)[0] as { id: string }).id;
    await r.room.getSnapshot();
    const pendingRows = (): number => (r.storage.prepare("SELECT count(*) AS n FROM pending").all()[0] as { n: number }).n;
    await r.room.ingestAgentState({ agentId, state: "working", at: now(), task: "tarea", tokensToday: 1 });
    const first = pendingRows();
    for (let i = 1; i <= 20; i += 1) {
      vi.setSystemTime(new Date(Date.now() + 4_000));
      await r.room.ingestAgentState({ agentId, state: "working", at: now(), task: "tarea", tokensToday: 1 + i });
    }
    expect(pendingRows()).toBe(first);
    await r.room.ingestAgentState({ agentId, state: "idle", at: now(), task: null });
    expect(pendingRows()).toBe(first + 1);
  });

  it("tras despertar el objeto, un agente sin cambios con lastSeen reciente en D1 no se vuelve a escribir", async () => {
    const first = await rig();
    const agentId = (all(first, "SELECT a.id FROM agents a JOIN floors f ON f.id = a.floor_id WHERE f.building_id = ? LIMIT 1", BUILDING)[0] as { id: string }).id;
    await first.room.getSnapshot();
    await first.room.ingestAgentState({ agentId, state: "working", at: now(), task: "tarea", tokensToday: 1 });
    await first.room.flushPending();
    // Despertar: objeto nuevo sobre el mismo almacenamiento (la memoria del anterior se pierde).
    const woken = await rig({ d1: first.d1, storage: first.storage });
    await woken.room.getSnapshot();
    const pendingRows = (): number => (woken.storage.prepare("SELECT count(*) AS n FROM pending").all()[0] as { n: number }).n;
    vi.setSystemTime(new Date(Date.now() + 30_000));
    await woken.room.ingestAgentState({ agentId, state: "working", at: now(), task: "tarea", tokensToday: 2 });
    expect(pendingRows()).toBe(0);
    // Un cambio real se sigue escribiendo siempre.
    await woken.room.ingestAgentState({ agentId, state: "idle", at: now(), task: null });
    expect(pendingRows()).toBe(1);
  });

  it("la limpieza de `pending` al despertar usa un índice por kind (no recorre toda la cola)", async () => {
    const r = await rig();
    await r.room.getSnapshot();
    const plan = r.storage.prepare("EXPLAIN QUERY PLAN DELETE FROM pending WHERE kind = 'metrics'").all() as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(" | ")).toMatch(/USING (COVERING )?INDEX/);
  });

  it("proc.list es efímero: no crea acción, ni auditoría, ni estado en D1; los procesos quedan en memoria", async () => {
    const { r, ws } = await online();
    ws.sent.length = 0;
    const d1 = countD1(r);
    const pending = r.room.requestProcesses(BUILDING);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = sentTypes(ws).find((m) => m["type"] === "action");
    expect(request?.["action"]).toBe("proc.list");
    await send(r, ws, { type: "state", kind: "processes", data: { processes: [{ pid: 7, name: "demo", user: "u", cpuPercent: 1, memBytes: 10, cmd: "demo" }], measuredAt: now() } });
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(((await r.room.getProcesses(BUILDING))?.processes ?? []).length).toBe(1);
    // El resultado del connector para esa petición efímera tampoco toca D1.
    await send(r, ws, { type: "action.result", actionId: String(request?.["actionId"]), status: "ok", summary: "listo" });
    expect(all(r, "SELECT id FROM server_actions")).toEqual([]);
    expect(all(r, "SELECT kind FROM audit_log WHERE kind LIKE 'action.%'")).toEqual([]);
    expect(all(r, "SELECT kind FROM server_state WHERE kind = 'processes'")).toEqual([]);
    expect(d1.writes(), d1.statements().join(" | ")).toBe(0);
  });

  it("proc.list sin connector en línea o sin acciones habilitadas responde 409 sin tocar D1", async () => {
    const r = await rig();
    addConnector(r);
    await r.room.getSnapshot();
    const d1 = countD1(r);
    const result = await r.room.requestProcesses(BUILDING);
    expect(result.ok).toBe(false);
    expect(d1.writes()).toBe(0);
  });

  it("si D1 se agota, un objeto reiniciado sirve el último mundo desde su copia local (la vista pública no da 500)", async () => {
    const first = await rig();
    expect(await first.room.getSnapshot()).not.toBeNull();
    const broken = {
      prepare: () => {
        throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.");
      },
      batch: async () => {
        throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.");
      },
    } as unknown as Env["DB"];
    const restarted = await rig({ d1: first.d1, storage: first.storage }, broken);
    const snapshot = await restarted.room.getSnapshot();
    expect(snapshot?.buildings.map((b) => b.id).sort()).toEqual(["dokploy-01", "hermes-local", "workers-edge"]);
    expect(await restarted.room.getPublicWorld()).not.toBeNull();
  });

  it("un connector que inunda el socket: los mensajes de control se descartan por encima del límite y, si insiste, se le corta", async () => {
    const { r, ws } = await online();
    const d1 = countD1(r);
    for (let i = 0; i < 40; i += 1) await send(r, ws, heartbeat(Date.now(), i % 100));
    // Dentro de la misma ventana solo se procesan CONNECTOR_CONTROL_LIMIT mensajes de control (el hello cuenta uno).
    expect((await r.room.getSnapshot())?.buildings.find((b) => b.id === BUILDING)?.metrics?.cpu).toBe(CONNECTOR_CONTROL_LIMIT - 2);
    expect(ws.closed).toBeNull();
    for (let i = 0; i < CONNECTOR_FLOOD_CLOSE; i += 1) await send(r, ws, heartbeat(Date.now(), 1));
    expect(ws.closed?.code).toBe(4008);
    expect(d1.reads()).toBe(0);
  });

  it("pasada la ventana el connector vuelve a ser atendido", async () => {
    const { r, ws } = await online();
    for (let i = 0; i < 40; i += 1) await send(r, ws, heartbeat(Date.now(), 5));
    vi.setSystemTime(new Date(Date.now() + CONNECTOR_RATE_WINDOW_MS + 1));
    await send(r, ws, heartbeat(Date.now(), 88));
    expect((await r.room.getSnapshot())?.buildings.find((b) => b.id === BUILDING)?.metrics?.cpu).toBe(88);
  });
});

describe("reinstalar desde el panel", () => {
  async function asked(ws: FakeSocket): Promise<string> {
    for (let i = 0; i < 200; i++) {
      const found = sentTypes(ws).find((m) => m["type"] === "connector.reinstall");
      if (found) return found["actionId"] as string;
      await Promise.resolve();
    }
    throw new Error("no se envió connector.reinstall");
  }
  const notices = (r: Rig): unknown[] => all(r, "SELECT severity FROM notifications WHERE kind = 'permission.changed'");
  const old = async (): Promise<{ r: Rig; ws: FakeSocket }> => {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    ws.sent.length = 0;
    return { r, ws };
  };

  it("avisa solo cuando el servidor lo acepta, y no cruza dos peticiones", async () => {
    const { r, ws } = await old();
    const pending = r.room.reinstallConnector(BUILDING);
    const actionId = await asked(ws);
    expect(await r.room.reinstallConnector(BUILDING)).toMatchObject({ ok: false, status: 429 });
    expect(notices(r)).toEqual([]);
    await send(r, ws, { type: "action.result", actionId, status: "ok", summary: "listo", data: null });
    expect(await pending).toEqual({ ok: true });
    expect(notices(r)).toEqual([{ severity: "warn" }]);
  });

  it("un servidor bloqueado con --locked lo rechaza: llega su motivo y no hay aviso", async () => {
    const { r, ws } = await old();
    const pending = r.room.reinstallConnector(BUILDING);
    await send(r, ws, { type: "action.result", actionId: await asked(ws), status: "failed", summary: "se instaló con --locked", data: null });
    expect(await pending).toEqual({ ok: false, status: 502, error: "se instaló con --locked" });
    expect(notices(r)).toEqual([]);
  });
});

describe("permisos gestionados desde el panel", () => {
  const OFF: ConnectorPermissions = { allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false };
  const OPEN: ConnectorPermissions = { allowActions: true, allowPty: true, allowTasks: false, fileRoots: ["/srv/app"], filesWrite: true };
  const managedHello = (extra: Record<string, unknown> = {}) => hello({ managed: true, allowActions: false, fileRoots: [], filesWrite: false, ...extra });

  async function ready(message = managedHello()): Promise<{ r: Rig; ws: FakeSocket }> {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, message);
    ws.sent.length = 0;
    return { r, ws };
  }
  const terminalEnabled = (r: Rig): unknown => (all(r, "SELECT terminal_enabled FROM connectors")[0] as { terminal_enabled: number }).terminal_enabled;
  const storedCaps = (r: Rig): unknown => all(r, "SELECT managed, allow_actions, allow_pty, file_roots, files_write FROM server_capabilities")[0];
  /** Espera a que el objeto envíe `permissions.set` y devuelve el mensaje. */
  async function permissionsSet(ws: FakeSocket): Promise<{ actionId: string; permissions: ConnectorPermissions }> {
    for (let i = 0; i < 200; i++) {
      const found = sentTypes(ws).find((m) => m["type"] === "permissions.set");
      if (found) return found as unknown as { actionId: string; permissions: ConnectorPermissions };
      await Promise.resolve();
    }
    throw new Error("no se envió permissions.set");
  }
  /** Responde como el connector real: capacidades nuevas y después el resultado. */
  async function confirm(r: Rig, ws: FakeSocket, status = "ok", summary = ""): Promise<void> {
    const { actionId, permissions } = await permissionsSet(ws);
    if (status === "ok") await send(r, ws, { type: "capabilities", data: { managed: true, packageManager: "apt", clamav: true, ...permissions } });
    await send(r, ws, { type: "action.result", actionId, status, summary, data: null });
    ws.sent.length = 0;
  }

  it("activa: envía, espera la confirmación y solo entonces abre la terminal, guarda y avisa", async () => {
    const { r, ws } = await ready();
    const pending = r.room.applyPermissions(BUILDING, OPEN, true);
    expect((await permissionsSet(ws)).permissions).toEqual(OPEN);
    expect(terminalEnabled(r)).toBe(0);
    await confirm(r, ws);
    const result = await pending;
    expect(result).toMatchObject({ ok: true, capabilities: { ...OPEN, managed: true, packageManager: "apt" } });
    expect(terminalEnabled(r)).toBe(1);
    expect(storedCaps(r)).toEqual({ managed: 1, allow_actions: 1, allow_pty: 1, file_roots: '["/srv/app"]', files_write: 1 });
    // Sobrevive a la hibernación del objeto: la memoria se pierde, el hello guardado no.
    expect(JSON.parse((all(r, "SELECT fingerprint FROM connectors")[0] as { fingerprint: string }).fingerprint)).toMatchObject({ allowPty: true });
    expect(notifications(r).map((n) => [n.kind, n.severity])).toEqual([["permission.changed", "warn"]]);
    expect(notifications(r)[0]?.body).toContain("/srv/app");
  });

  it("«Tareas»: el hello la declara, se guarda y activarla viaja al connector y se confirma", async () => {
    const { r, ws } = await ready(managedHello({ allowTasks: true }));
    expect(all(r, "SELECT allow_tasks FROM server_capabilities")).toEqual([{ allow_tasks: 1 }]);
    const pending = r.room.applyPermissions(BUILDING, { ...OFF, allowTasks: false }, false);
    expect((await permissionsSet(ws)).permissions).toEqual(OFF);
    await confirm(r, ws);
    expect(await pending).toMatchObject({ ok: true, capabilities: { allowTasks: false } });
    expect(all(r, "SELECT allow_tasks FROM server_capabilities")).toEqual([{ allow_tasks: 0 }]);
    const again = r.room.applyPermissions(BUILDING, { ...OFF, allowTasks: true }, true);
    expect((await permissionsSet(ws)).permissions).toEqual({ ...OFF, allowTasks: true });
    await confirm(r, ws);
    expect(await again).toMatchObject({ ok: true, capabilities: { allowTasks: true } });
    expect(notifications(r).at(-1)?.body).toContain("Tareas: sí");
  });

  it("un connector anterior a v0.10.0 no puede activar «Tareas» y nunca recibe el campo (lo rechazaría)", async () => {
    const { r, ws } = await ready(managedHello({ version: "v0.9.0" }));
    expect(await r.room.applyPermissions(BUILDING, { ...OFF, allowTasks: true }, true)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("v0.10.0") });
    expect(ws.sent).toEqual([]);
    const pending = r.room.applyPermissions(BUILDING, OPEN, true);
    const sent = await permissionsSet(ws);
    expect(sent.permissions).not.toHaveProperty("allowTasks");
    await confirm(r, ws);
    expect(await pending).toMatchObject({ ok: true, capabilities: { allowTasks: false } });
  });

  it("desactivar cierra la terminal ANTES de esperar al connector, y queda cerrada aunque no responda", async () => {
    const { r, ws } = await ready(managedHello({ allowActions: true, allowPty: true }));
    r.sql.prepare("UPDATE connectors SET terminal_enabled = 1").run();
    await r.room.reloadFromStore();
    const pending = r.room.applyPermissions(BUILDING, OFF, false);
    await permissionsSet(ws);
    expect(terminalEnabled(r)).toBe(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toMatchObject({ ok: false, status: 504 });
    expect(terminalEnabled(r)).toBe(0);
    expect(kinds(r)).not.toContain("permission.changed");
  });

  it.each([
    ["rejected", 409],
    ["failed", 502],
  ])("si el connector responde %s no se guarda ni se abre nada", async (status, code) => {
    const { r, ws } = await ready();
    const pending = r.room.applyPermissions(BUILDING, OPEN, true);
    await confirm(r, ws, status, "motivo");
    expect(await pending).toEqual({ ok: false, status: code, error: "motivo" });
    expect(terminalEnabled(r)).toBe(0);
    expect(storedCaps(r)).toMatchObject({ allow_actions: 0, allow_pty: 0 });
  });

  it("un servidor no gestionado, sin conexión o con otro cambio en curso no recibe nada", async () => {
    const plain = await ready(hello());
    expect(await plain.r.room.applyPermissions(BUILDING, OPEN, true)).toMatchObject({ ok: false, status: 409 });
    expect(plain.ws.sent).toEqual([]);
    expect(await plain.r.room.applyPermissions(OTHER, OPEN, true)).toMatchObject({ ok: false, status: 409 });

    const { r, ws } = await ready();
    const first = r.room.applyPermissions(BUILDING, OPEN, true);
    expect(await r.room.applyPermissions(BUILDING, OFF, false)).toMatchObject({ ok: false, status: 429 });
    await confirm(r, ws);
    expect(await first).toMatchObject({ ok: true });
    const next = r.room.applyPermissions(BUILDING, OFF, false);
    await confirm(r, ws);
    expect(await next).toMatchObject({ ok: true });
  });

  it("ataque: sin contraseña verificada no se abre nada aunque la ruta decidiera con un estado viejo", async () => {
    const { r, ws } = await ready();
    expect(await r.room.applyPermissions(BUILDING, OPEN, false)).toMatchObject({ ok: false, status: 409 });
    expect(ws.sent).toEqual([]);
    // Tampoco la terminal sola: el connector la permite, pero está cerrada en el panel.
    const pty = await ready(managedHello({ allowPty: true }));
    expect(await pty.r.room.applyPermissions(BUILDING, { ...OFF, allowPty: true }, false)).toMatchObject({ ok: false, status: 409 });
    expect(terminalEnabled(pty.r)).toBe(0);
  });

  it("ataque: al reconectar no acepta cambios hasta que el connector declara sus permisos", async () => {
    const { r } = await ready(managedHello({ allowActions: true, fileRoots: ["/"], filesWrite: true }));
    const stale: ConnectorPermissions = { allowActions: true, allowPty: false, allowTasks: false, fileRoots: ["/"], filesWrite: true };
    const ws = await connect(r); // reinstalado con todo apagado; su hello aún no ha llegado
    expect(await r.room.applyPermissions(BUILDING, stale, false)).toMatchObject({ ok: false, status: 409 });
    await send(r, ws, { type: "heartbeat", metrics: null, hermes: null });
    expect(await r.room.applyPermissions(BUILDING, stale, false)).toMatchObject({ ok: false, status: 409 });
    await send(r, ws, managedHello());
    expect(await r.room.applyPermissions(BUILDING, stale, false)).toMatchObject({ ok: false, status: 409 });
    expect(sentTypes(ws).filter((m) => m["type"] === "permissions.set")).toEqual([]);
  });

  it("repetir lo que ya hay no ocupa al connector, pero apagarlo todo se envía siempre", async () => {
    const actions = { ...OFF, allowActions: true };
    const { r, ws } = await ready(managedHello({ allowActions: true }));
    expect(await r.room.applyPermissions(BUILDING, actions, false)).toMatchObject({ ok: true, capabilities: actions });
    expect(ws.sent).toEqual([]);
    const off = await ready();
    const pending = off.r.room.applyPermissions(BUILDING, OFF, false);
    await confirm(off.r, off.ws);
    expect(await pending).toMatchObject({ ok: true });
  });

  it("un connector anterior sigue funcionando: no gestionado, y `capabilities` sin allowPty no lo cambia", async () => {
    const { r, ws } = await ready(hello({ allowPty: true }));
    await send(r, ws, { type: "capabilities", data: { allowActions: true, packageManager: "apt", clamav: true } });
    expect(storedCaps(r)).toEqual({ managed: 0, allow_actions: 1, allow_pty: 1, file_roots: "[]", files_write: 0 });
  });
});

// --- Connector v0.11.0: GPU y red en el latido -------------------------------------------------
// Llegan al administrador (snapshot y mensaje `metrics`) y NUNCA a la vista pública.

describe("métricas de GPU y red", () => {
  const GPU_MARK = "MARCA-GPU-RTX";
  const IFACE_MARK = "marcaif0";
  const extras = {
    gpu: [{ name: GPU_MARK, util: 64, memUsedBytes: 2_000, memTotalBytes: 8_000 }],
    net: [{ iface: IFACE_MARK, rxBytesPerSec: 1_200_000, txBytesPerSec: 300_000 }],
  };
  type FullMetrics = { cpu: number; gpu?: unknown; net?: unknown };
  const metricsOf = async (r: Rig): Promise<FullMetrics | null | undefined> =>
    (await r.room.getSnapshot())?.buildings.find((b) => b.id === BUILDING)?.metrics as FullMetrics | null | undefined;

  async function online(): Promise<{ r: Rig; ws: FakeSocket }> {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    return { r, ws };
  }

  it("un latido con gpu y net los deja en el mundo del administrador", async () => {
    const { r, ws } = await online();
    await send(r, ws, { type: "heartbeat", metrics: { ...metricsAt(Date.now(), 33), ...extras }, hermes: null });
    const m = await metricsOf(r);
    expect(m?.cpu).toBe(33);
    expect(m?.gpu).toEqual(extras.gpu);
    expect(m?.net).toEqual(extras.net);
  });

  it("un latido antiguo (sin los campos) sigue funcionando y no deja gpu ni net", async () => {
    const { r, ws } = await online();
    await send(r, ws, heartbeat(Date.now(), 21));
    const m = await metricsOf(r);
    expect(m?.cpu).toBe(21);
    expect(m && "gpu" in m).toBe(false);
    expect(m && "net" in m).toBe(false);
  });

  it("ni getPublicWorld, ni el socket público, ni la proyección pública exponen gpu o net", async () => {
    const { r, ws } = await online();
    const pub = await r.room.fetch(new Request("https://agents.test/ws/public", { headers: { ...UPGRADE, "X-AC-Route": "public", "X-AC-Ip": "b".repeat(24) } }));
    expect(pub.status).toBe(101);
    const wsPub = r.sockets[r.sockets.length - 1] as FakeSocket;
    await send(r, ws, { type: "heartbeat", metrics: { ...metricsAt(Date.now(), 44), ...extras }, hermes: null });
    expect((await metricsOf(r))?.gpu).toEqual(extras.gpu);
    const snapshot = await r.room.getSnapshot();
    if (!snapshot) throw new Error("sin mundo");
    const projected = await projectPublicWorld({ ...(snapshot as unknown as Parameters<typeof projectPublicWorld>[0]), alerts: [] }, "secreto-de-prueba");
    const text = JSON.stringify(await r.room.getPublicWorld()) + wsPub.sent.join("") + JSON.stringify(projected);
    for (const leak of [GPU_MARK, IFACE_MARK, '"gpu"', '"net"', "rxBytesPerSec", "memTotalBytes"]) expect(text, leak).not.toContain(leak);
  });
});

// --- CrowdSec (S6): capacidad y estado `crowdsec` en el objeto -----------------------------------
describe("CrowdSec en el objeto", () => {
  const crowdsecState = (measuredAt: string, scenario = "crowdsecurity/ssh-bf") => ({
    type: "state",
    kind: "crowdsec",
    data: {
      installed: true,
      version: "v1.6.4",
      alerts: [{ id: 1, scenario, sourceIp: "192.0.2.10", sourceCountry: "DO", createdAt: measuredAt, eventsCount: 6 }],
      decisions: [{ id: 2, value: "198.51.100.7", type: "ban", scope: "Ip", duration: "3h", origin: "crowdsec", scenario }],
      measuredAt,
    },
  });

  it("guarda la capacidad del hello (un connector anterior no la envía: 0)", async () => {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    expect(all(r, "SELECT crowdsec FROM server_capabilities WHERE building_id = ?", BUILDING)).toEqual([{ crowdsec: 0 }]);
    await send(r, ws, { type: "capabilities", data: { allowActions: true, packageManager: "apt", clamav: true, crowdsec: true } });
    expect(all(r, "SELECT crowdsec FROM server_capabilities WHERE building_id = ?", BUILDING)).toEqual([{ crowdsec: 1 }]);
  });

  it("guarda el último estado crowdsec y descarta uno que llega desordenado", async () => {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello());
    await send(r, ws, crowdsecState("2026-11-27T12:00:00.000Z"));
    await send(r, ws, crowdsecState("2026-11-27T11:00:00.000Z", "viejo/escenario"));
    const rows = all(r, "SELECT kind, measured_at, data FROM server_state WHERE building_id = ?", BUILDING) as Array<{ kind: string; measured_at: string; data: string }>;
    expect(rows.map((x) => [x.kind, x.measured_at])).toEqual([["crowdsec", "2026-11-27T12:00:00.000Z"]]);
    expect(JSON.parse(rows[0]?.data ?? "{}")).toMatchObject({ installed: true, alerts: [{ scenario: "crowdsecurity/ssh-bf" }] });
  });

  it("nada de CrowdSec llega a la proyección pública ni al socket público", async () => {
    const r = await rig();
    addConnector(r);
    const ws = await connect(r);
    await send(r, ws, hello({ crowdsec: true }));
    await send(r, ws, crowdsecState(now(), "MARCA-ESCENARIO"));
    const world = await new D1WorldRepository(r.d1.db).getWorld("demo");
    if (!world) throw new Error("sin mundo");
    const text = JSON.stringify(await projectPublicWorld({ ...world, alerts: [] }, "secreto-de-prueba")) + JSON.stringify(await r.room.getPublicWorld());
    for (const forbidden of ["MARCA-ESCENARIO", "198.51.100.7", "192.0.2.10", '"crowdsec"', '"decisions"']) expect(text, forbidden).not.toContain(forbidden);
  });
});
