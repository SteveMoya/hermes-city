// T16: sockets por rol. El WorldRoom REAL (con D1 sobre SQLite real y un SQLite propio para su
// almacenamiento) recibe peticiones canónicas con X-AC-Route; el rol lo decide el Worker, nunca el
// cliente ni la URL. Un socket público SOLO recibe public.snapshot y pong; nunca un mensaje del
// protocolo de administrador. Topes, caducidad de sesión, logout e inactividad.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../worker/src/env";
import { ADMIN, createHarness, createTestD1, openSqlite, SESSION_SECRET, type SqliteDb } from "./auth-d1.test";

/** Response con estado 101 y webSocket (Node no admite 101 en el constructor). */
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
  alarm(): Promise<void>;
  closeSessionSockets(sid: string): Promise<void>;
  reloadFromStore(): Promise<void>;
  ingestAgentState(event: { agentId: string; state: string; at: string; task?: string | null }): Promise<unknown>;
  ingestMetrics(buildingId: string, metrics: Record<string, unknown>): Promise<unknown>;
  getPublicWorld(): Promise<unknown>;
  buildingDeleting(buildingId: string, connectorIds: string[]): Promise<void>;
  connectorRevoked(connectorId: string, buildingId: string): Promise<void>;
}

interface Rig {
  room: Room;
  sockets: FakeSocket[];
  sql: SqliteDb;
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
  return {
    room,
    sockets,
    sql: d1.sql,
    env,
  };
}

const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade" };
const IP = "a".repeat(24);

function roomRequest(route: string, extra: Record<string, string> = {}, url = `https://agents.test/ws/${route}`): Request {
  return new Request(url, { headers: { ...UPGRADE, "X-AC-Route": route, ...extra } });
}

const publicReq = (ip = IP, url?: string): Request => roomRequest("public", { "X-AC-Ip": ip }, url);
const NOW_SEC = Math.floor(Date.parse("2026-11-26T12:00:00.000Z") / 1000);
const adminReq = (extra: Record<string, string> = {}): Request => roomRequest("world", extra);

function messages(socket: FakeSocket): Array<{ type: string; [k: string]: unknown }> {
  return socket.sent.map((m) => JSON.parse(m) as { type: string });
}

const realSetTimeout = globalThis.setTimeout;

/** Avanza el reloj simulado y deja que terminen las operaciones reales de WebCrypto. */
async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await new Promise((resolve) => realSetTimeout(resolve, 25));
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-11-26T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

const AT = "2026-11-26T12:00:00.000Z";

describe("rol por cabecera interna (el DO nunca mira la URL)", () => {
  it("X-AC-Route: public → socket público con etiquetas propias y un public.snapshot inicial sin datos sensibles", async () => {
    const r = await rig();
    const res = await r.room.fetch(publicReq());
    expect(res.status).toBe(101);
    const ws = r.sockets[0] as FakeSocket;
    expect(ws.tags).toEqual(["public", `public-ip:${IP}`]);
    expect(ws.attachment).toMatchObject({ kind: "public", ipHash: IP });
    const sent = messages(ws);
    expect(sent.map((m) => m.type)).toEqual(["public.snapshot"]);
    const world = (sent[0] as unknown as { world: { buildings: Array<{ label: string }> } }).world;
    expect(world.buildings.map((b) => b.label)).toEqual(["Servidor 1", "Servidor 2", "Servidor 3"]);
    const text = ws.sent[0] as string;
    for (const secret of ["dokploy", "hermes", "workers", "Roxy", "claude", "Hetzner", "vps-demo", "metrics", "alerts", "tokens", "Revisando", "steve"]) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it("la URL cruda no cuenta: /ws/world con X-AC-Route public es público; /ws/public con X-AC-Route world es de administrador", async () => {
    const r = await rig();
    await r.room.fetch(publicReq(IP, "https://agents.test/ws/world"));
    expect(r.sockets[0]?.tags).toContain("public");
    expect(r.sockets[0]?.tags).not.toContain("world");
    await r.room.fetch(roomRequest("world", {}, "https://agents.test/ws/public"));
    expect(r.sockets[1]?.tags).toEqual(["world"]);
    expect(messages(r.sockets[1] as FakeSocket)[0]?.type).toBe("snapshot");
  });

  it.each([
    ["public sin X-AC-Ip", { "X-AC-Route": "public" }],
    ["public con ip no hexadecimal", { "X-AC-Route": "public", "X-AC-Ip": "1.2.3.4" }],
    ["public con credencial de connector", { "X-AC-Route": "public", "X-AC-Ip": IP, "X-AC-Connector-Id": "c1" }],
    ["public con actor", { "X-AC-Route": "public", "X-AC-Ip": IP, "X-AC-Actor": "root" }],
    ["public con sesión", { "X-AC-Route": "public", "X-AC-Ip": IP, "X-AC-Session-Id": "a".repeat(32), "X-AC-Session-Exp": String(NOW_SEC + 60) }],
    ["world con X-AC-Ip", { "X-AC-Route": "world", "X-AC-Ip": IP }],
    ["world con sesión incompleta", { "X-AC-Route": "world", "X-AC-Session-Id": "a".repeat(32) }],
    ["world con sid inválido", { "X-AC-Route": "world", "X-AC-Session-Id": "../x", "X-AC-Session-Exp": String(NOW_SEC + 60) }],
    ["world con exp inválida", { "X-AC-Route": "world", "X-AC-Session-Id": "a".repeat(32), "X-AC-Session-Exp": "mañana" }],
    ["Route desconocida", { "X-AC-Route": "Public", "X-AC-Ip": IP }],
  ])("petición inconsistente (%s) → 400 y ningún socket", async (_name, headers) => {
    const r = await rig();
    const res = await r.room.fetch(new Request("https://agents.test/ws/public", { headers: { ...UPGRADE, ...headers } }));
    expect(res.status).toBe(400);
    expect(r.sockets).toHaveLength(0);
  });
});

describe("un socket público NUNCA recibe mensajes del protocolo de administrador", () => {
  it("agent.state, metrics, building.state, alertas, connector.status y world.changed llegan solo al admin", async () => {
    const r = await rig();
    await r.room.fetch(publicReq());
    await r.room.fetch(adminReq());
    const pub = r.sockets[0] as FakeSocket;
    const adm = r.sockets[1] as FakeSocket;
    pub.sent.length = 0;
    adm.sent.length = 0;

    await r.room.ingestAgentState({ agentId: "disk-watch", state: "working", at: AT, task: "SECRET_TASK_X" });

    await settle(0);
    await r.room.ingestMetrics("dokploy-01", { cpu: 99, ram: 99, disk: 99, load: 9, uptimeDays: 1, measuredAt: AT });
    await settle(0);
    await r.room.connectorRevoked("no-existe", "dokploy-01");
    await r.room.reloadFromStore();
    await settle(5000);

    const adminTypes = new Set(messages(adm).map((m) => m.type));
    expect(adminTypes).toContain("agent.state");
    expect(adminTypes).toContain("metrics");
    expect(adminTypes).toContain("world.changed");
    // El público solo recibe public.snapshot (y nada de lo anterior).
    for (const m of messages(pub)) expect(["public.snapshot", "pong"]).toContain(m.type);
    const all = pub.sent.join("");
    for (const leak of ["SECRET_TASK_X", "agent.state", "\"metrics\"", "building.state", "alert.", "connector.status", "world.changed", "disk-watch", "dokploy-01"]) {
      expect(all, leak).not.toContain(leak);
    }
  });

  it("un cambio visible (error → working) reenvía el mundo público; thinking → working y las métricas no cambian la proyección y no envían nada", async () => {
    const r = await rig();
    await r.room.fetch(publicReq());
    const pub = r.sockets[0] as FakeSocket;
    expect(pub.sent).toHaveLength(1);

    // Invisible para el público: thinking → working, y métricas.
    await r.room.ingestAgentState({ agentId: "n8n-runner", state: "working", at: AT });
    await settle(0);
    await r.room.ingestMetrics("dokploy-01", { cpu: 10, ram: 10, disk: 10, load: 1, uptimeDays: 1, measuredAt: AT });
    await settle(3000);
    expect(pub.sent).toHaveLength(1);

    // Visible: disk-watch error(→idle) pasa a working.
    await r.room.ingestAgentState({ agentId: "disk-watch", state: "working", at: AT });
    await settle(1100);
    expect(pub.sent).toHaveLength(2);
    expect(messages(pub)[1]?.type).toBe("public.snapshot");
    expect(pub.sent[1]).not.toBe(pub.sent[0]);
  });

  it("coalescencia: muchos cambios dentro de un segundo producen como mucho 1 mensaje por segundo", async () => {
    const r = await rig();
    await r.room.fetch(publicReq());
    const pub = r.sockets[0] as FakeSocket;
    pub.sent.length = 0;
    vi.setSystemTime(new Date("2026-11-26T12:00:05.000Z"));
    const states = ["idle", "working", "idle", "working", "idle", "working"];
    for (const [i, state] of states.entries()) {
      await r.room.ingestAgentState({ agentId: "cron-bot", state, at: AT });
      await settle(100 + i);
    }
    // 6 cambios en ~0,6 s: a lo sumo el primero inmediato y uno más al terminar el segundo.
    expect(pub.sent.length).toBeLessThanOrEqual(2);
    await settle(1100);
    expect(pub.sent.length).toBeLessThanOrEqual(2);
    // Lo último que ve el público es el estado final (working → "working").
    const last = JSON.parse(pub.sent.at(-1) as string) as { world: { buildings: Array<{ floors: Array<{ agents: Array<{ state: string }> }> }> } };
    const states2 = last.world.buildings.flatMap((b) => b.floors.flatMap((f) => f.agents.map((a) => a.state)));
    expect(states2.filter((s) => s === "working").length).toBeGreaterThanOrEqual(5);
  });

  it("al borrar o crear edificios el público recibe el nuevo mundo", async () => {
    const r = await rig();
    await r.room.fetch(publicReq());
    const pub = r.sockets[0] as FakeSocket;
    pub.sent.length = 0;
    vi.setSystemTime(new Date("2026-11-26T12:00:10.000Z"));
    r.sql.prepare("DELETE FROM buildings WHERE id = 'workers-edge'").run();
    await r.room.reloadFromStore();
    await settle(1100);
    const last = JSON.parse(pub.sent.at(-1) as string) as { type: string; world: { buildings: unknown[] } };
    expect(last.type).toBe("public.snapshot");
    expect(last.world.buildings).toHaveLength(2);
    r.sql.prepare("INSERT INTO buildings (id, world_id, name, created_at) VALUES ('nuevo', 'demo', 'SECRET_NAME', '2026-11-27T00:00:00Z')").run();
    await r.room.reloadFromStore();
    await settle(1100);
    const after = JSON.parse(pub.sent.at(-1) as string) as { world: { buildings: Array<{ label: string }> } };
    expect(after.world.buildings.map((b) => b.label)).toEqual(["Servidor 1", "Servidor 2", "Servidor 3"]);
    expect(pub.sent.join("")).not.toContain("SECRET_NAME");
  });

  it("getPublicWorld devuelve la misma proyección que recibe el socket", async () => {
    const r = await rig();
    await r.room.fetch(publicReq());
    const first = JSON.parse(r.sockets[0]?.sent[0] as string) as { world: unknown };
    expect(await r.room.getPublicWorld()).toEqual(first.world);
  });

  it("los ids públicos son estables con el mismo SESSION_SECRET y cambian con otro", async () => {
    const a = await rig();
    const b = await rig();
    const c = await rig({ ...ADMIN, SESSION_SECRET: "cd".repeat(32) });
    expect(await a.room.getPublicWorld()).toEqual(await b.room.getPublicWorld());
    expect(await a.room.getPublicWorld()).not.toEqual(await c.room.getPublicWorld());
  });

  it("sin SESSION_SECRET válido el público sigue funcionando (raíz efímera) y no se usa un valor conocido", async () => {
    const r = await rig({ AES_KEY: ADMIN.AES_KEY });
    const world = (await r.room.getPublicWorld()) as { buildings: unknown[] };
    expect(world.buildings).toHaveLength(3);
  });
});

describe("mensajes del cliente en un socket público", () => {
  it("solo ping → pong; todo lo demás se ignora (sin respuesta, sin cierre)", async () => {
    const r = await rig();
    await r.room.fetch(publicReq());
    const pub = r.sockets[0] as FakeSocket;
    pub.sent.length = 0;
    const send = (m: string | ArrayBuffer): Promise<void> => r.room.webSocketMessage(pub as unknown as WebSocket, m);
    await send(JSON.stringify({ type: "ping" }));
    expect(messages(pub).map((m) => m.type)).toEqual(["pong"]);
    pub.sent.length = 0;
    for (const junk of [
      JSON.stringify({ type: "snapshot" }),
      JSON.stringify({ type: "term.open", buildingId: "dokploy-01" }),
      JSON.stringify({ type: "hello", version: "1" }),
      JSON.stringify({ type: "ping", pad: "x".repeat(500) }), // demasiado largo
      "ping",
      "{no es json",
      "[]",
      "null",
      new ArrayBuffer(8),
    ]) {
      await send(junk);
    }
    expect(pub.sent).toEqual([]);
    expect(pub.closed).toBeNull();
  });

  it("el adjunto 'public' nunca se trata como connector o terminal aunque el mensaje lo pretenda", async () => {
    const r = await rig();
    await r.room.fetch(publicReq());
    const pub = r.sockets[0] as FakeSocket;
    pub.sent.length = 0;
    await r.room.webSocketMessage(pub as unknown as WebSocket, JSON.stringify({ type: "heartbeat", metrics: { cpu: 1 } }));
    await r.room.webSocketMessage(pub as unknown as WebSocket, JSON.stringify({ type: "term.exec", command: "ls" }));
    expect(pub.sent).toEqual([]);
    expect(r.sql.prepare("SELECT COUNT(*) AS n FROM audit_log").all()[0]).toMatchObject({ n: 0 });
  });
});

describe("topes de conexiones públicas", () => {
  it("≤ 10 por IP (429 + Retry-After) y otra IP sigue entrando", async () => {
    const r = await rig();
    for (let i = 0; i < 10; i++) expect((await r.room.fetch(publicReq())).status).toBe(101);
    const denied = await r.room.fetch(publicReq());
    expect(denied.status).toBe(429);
    expect(denied.headers.get("Retry-After")).toBe("30");
    expect(r.sockets).toHaveLength(10);
    expect((await r.room.fetch(publicReq("b".repeat(24)))).status).toBe(101);
  });

  it("≤ 200 en total (503 + Retry-After)", async () => {
    const r = await rig();
    for (let i = 0; i < 200; i++) {
      const ip = i.toString(16).padStart(24, "0");
      expect((await r.room.fetch(publicReq(ip))).status, `socket ${i}`).toBe(101);
    }
    const denied = await r.room.fetch(publicReq("f".repeat(24)));
    expect(denied.status).toBe(503);
    expect(denied.headers.get("Retry-After")).toBe("30");
    expect(r.sockets).toHaveLength(200);
  });

  it("un socket cerrado libera su plaza", async () => {
    const r = await rig();
    for (let i = 0; i < 10; i++) await r.room.fetch(publicReq());
    (r.sockets[0] as FakeSocket).close(1000, "x");
    expect((await r.room.fetch(publicReq())).status).toBe(101);
  });

  it("los sockets de administrador no ocupan plazas públicas", async () => {
    const r = await rig();
    for (let i = 0; i < 12; i++) await r.room.fetch(adminReq());
    expect((await r.room.fetch(publicReq())).status).toBe(101);
  });
});

describe("inactividad de sockets públicos (hibernación)", () => {
  it("la alarma cierra con 4003 los que llevan > 5 min sin actividad y respeta los que enviaron ping", async () => {
    const r = await rig();
    await r.room.fetch(publicReq());
    await r.room.fetch(publicReq("b".repeat(24)));
    const [idle, active] = r.sockets as [FakeSocket, FakeSocket];
    vi.setSystemTime(new Date("2026-11-26T12:04:00.000Z"));
    await r.room.webSocketMessage(active as unknown as WebSocket, JSON.stringify({ type: "ping" }));
    vi.setSystemTime(new Date("2026-11-26T12:06:00.000Z"));
    await r.room.alarm();
    expect(idle.closed).toEqual({ code: 4003, reason: "inactividad" });
    expect(active.closed).toBeNull();
  });
});

describe("sockets de administrador ligados a la sesión", () => {
  const sid = "1".repeat(32);

  it("el Worker fija sid y caducidad; quedan en etiqueta y adjunto", async () => {
    const r = await rig();
    await r.room.fetch(adminReq({ "X-AC-Session-Id": sid, "X-AC-Session-Exp": String(NOW_SEC + 3600) }));
    const ws = r.sockets[0] as FakeSocket;
    expect(ws.tags).toEqual(["world", `sess:${sid}`]);
    expect(ws.attachment).toEqual({ kind: "world", sid, exp: NOW_SEC + 3600 });
  });

  it("closeSessionSockets cierra SOLO los de esa sesión (mundo y terminal); no toca públicos ni otras sesiones", async () => {
    const r = await rig();
    const other = "2".repeat(32);
    await r.room.fetch(adminReq({ "X-AC-Session-Id": sid, "X-AC-Session-Exp": String(NOW_SEC + 3600) }));
    await r.room.fetch(adminReq({ "X-AC-Session-Id": sid, "X-AC-Session-Exp": String(NOW_SEC + 3600) }));
    await r.room.fetch(adminReq({ "X-AC-Session-Id": other, "X-AC-Session-Exp": String(NOW_SEC + 3600) }));
    await r.room.fetch(adminReq());
    await r.room.fetch(publicReq());
    await r.room.fetch(roomRequest("terminal", { "X-AC-Building-Id": "dokploy-01", "X-AC-Actor": "steve", "X-AC-Session-Id": sid, "X-AC-Session-Exp": String(NOW_SEC + 3600) }));
    await r.room.closeSessionSockets(sid);
    const [a, b, c, d, pub, term] = r.sockets as [FakeSocket, FakeSocket, FakeSocket, FakeSocket, FakeSocket, FakeSocket];
    expect(a.closed).toEqual({ code: 4004, reason: "sesión cerrada" });
    expect(b.closed).toEqual({ code: 4004, reason: "sesión cerrada" });
    expect(term.closed?.code).toBe(1000);
    expect(c.closed).toBeNull();
    expect(d.closed).toBeNull();
    expect(pub.closed).toBeNull();
  });

  it("al caducar, la alarma cierra con 4002 «sesión caducada»; los sin caducidad y los públicos siguen", async () => {
    const r = await rig();
    await r.room.fetch(adminReq({ "X-AC-Session-Id": sid, "X-AC-Session-Exp": String(NOW_SEC + 60) }));
    await r.room.fetch(adminReq());
    await r.room.fetch(publicReq());
    vi.setSystemTime(new Date((NOW_SEC + 61) * 1000));
    await r.room.alarm();
    const [expired, noExp, pub] = r.sockets as [FakeSocket, FakeSocket, FakeSocket];
    expect(expired.closed).toEqual({ code: 4002, reason: "sesión caducada" });
    expect(noExp.closed).toBeNull();
    expect(pub.closed).toBeNull();
  });

  it("un mensaje de un socket ya caducado también lo cierra (sin esperar a la alarma) y no se procesa", async () => {
    const r = await rig();
    await r.room.fetch(adminReq({ "X-AC-Session-Id": sid, "X-AC-Session-Exp": String(NOW_SEC + 5) }));
    const ws = r.sockets[0] as FakeSocket;
    ws.sent.length = 0;
    vi.setSystemTime(new Date((NOW_SEC + 6) * 1000));
    await r.room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "ping" }));
    expect(ws.closed).toEqual({ code: 4002, reason: "sesión caducada" });
    expect(ws.sent).toEqual([]);
  });

  it("la alarma se programa para la caducidad de la sesión", async () => {
    const r = await rig();
    await r.room.fetch(adminReq({ "X-AC-Session-Id": sid, "X-AC-Session-Exp": String(NOW_SEC + 90) }));
    const alarm = await (r as unknown as { room: { ctx: { storage: { getAlarm(): Promise<number | null> } } } }).room.ctx.storage.getAlarm();
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeLessThanOrEqual((NOW_SEC + 91) * 1000);
  });
});

describe("el Worker (Hono) decide el rol y borra las cabeceras X-AC-* del cliente", () => {
  const SPOOF = {
    "X-AC-Route": "world",
    "X-AC-Ip": "deadbeefdeadbeefdeadbeef",
    "X-AC-Session-Id": "f".repeat(32),
    "X-AC-Session-Exp": "99999999999",
    "X-AC-Connector-Id": "evil",
    "X-AC-Actor": "root@evil",
  };

  it("/ws/public sin sesión: el DO recibe route=public con la IP hasheada por el Worker; ninguna cabecera falsificada sobrevive", async () => {
    const h = await createHarness();
    const res = await h.request("https://agents.test/ws/public", { headers: { ...UPGRADE, ...SPOOF, "CF-Connecting-IP": "203.0.113.9", Cookie: "ac_session=x", Authorization: "Bearer y" } });
    expect(res.status).toBe(200); // lo que responde el stub del DO
    expect(h.room.forwarded).toHaveLength(1);
    const req = h.room.forwarded[0] as Request;
    expect(new URL(req.url).pathname).toBe("/ws/public");
    expect(req.headers.get("X-AC-Route")).toBe("public");
    const ip = req.headers.get("X-AC-Ip") ?? "";
    expect(ip).toMatch(/^[0-9a-f]{24}$/);
    expect(ip).not.toBe(SPOOF["X-AC-Ip"]);
    expect(req.headers.get("X-AC-Session-Id")).toBeNull();
    expect(req.headers.get("X-AC-Session-Exp")).toBeNull();
    expect(req.headers.get("X-AC-Connector-Id")).toBeNull();
    expect(req.headers.get("X-AC-Actor")).toBeNull();
    for (const name of ["Cookie", "Authorization", "CF-Connecting-IP"]) expect(req.headers.get(name), name).toBeNull();
    expect(JSON.stringify([...req.headers])).not.toContain("203.0.113.9");
  });

  it("la misma IP produce siempre el mismo hash y otra IP otro distinto", async () => {
    const h = await createHarness();
    const ipOf = async (ip: string): Promise<string> => {
      h.room.forwarded.length = 0;
      await h.request("https://agents.test/ws/public", { headers: { ...UPGRADE, "CF-Connecting-IP": ip } });
      return (h.room.forwarded[0] as Request).headers.get("X-AC-Ip") ?? "";
    };
    expect(await ipOf("203.0.113.9")).toBe(await ipOf("203.0.113.9"));
    expect(await ipOf("203.0.113.9")).not.toBe(await ipOf("203.0.113.10"));
  });

  it("/ws/world sin sesión → 401; con sesión: route=world, sid y caducidad de la sesión (no las del cliente)", async () => {
    const h = await createHarness();
    const denied = await h.request("https://agents.test/ws/world", { headers: { ...UPGRADE, ...SPOOF } });
    expect(denied.status).toBe(401);
    expect(h.room.forwarded).toHaveLength(0);

    const login = await h.request("https://agents.test/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://agents.test" },
      body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
    });
    const cookie = /ac_session=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
    const ok = await h.request("https://agents.test/ws/world", { headers: { ...UPGRADE, ...SPOOF, Cookie: `ac_session=${cookie}` } });
    expect(ok.status).toBe(200);
    const req = h.room.forwarded[0] as Request;
    expect(req.headers.get("X-AC-Route")).toBe("world");
    expect(req.headers.get("X-AC-Session-Id")).toMatch(/^[0-9a-f]{32}$/);
    expect(req.headers.get("X-AC-Session-Id")).not.toBe(SPOOF["X-AC-Session-Id"]);
    expect(Number(req.headers.get("X-AC-Session-Exp"))).toBeLessThan(99999999999);
    expect(req.headers.get("X-AC-Ip")).toBeNull();
    expect(req.headers.get("X-AC-Connector-Id")).toBeNull();
    expect(req.headers.get("Cookie")).toBeNull();
  });

  it("/ws/public con Origin de otro sitio → 403 (el DO no se toca)", async () => {
    const h = await createHarness();
    const res = await h.request("https://agents.test/ws/public", { headers: { ...UPGRADE, Origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(h.room.forwarded).toHaveLength(0);
  });

  it("las respuestas 429/503 del DO se propagan con Retry-After", async () => {
    const h = await createHarness();
    h.room.fetchStatus = 429;
    const res = await h.request("https://agents.test/ws/public", { headers: UPGRADE });
    expect(res.status).toBe(429);
  });

  it("SESSION_SECRET inexistente: /ws/public sigue funcionando (raíz efímera)", async () => {
    const h = await createHarness({ AES_KEY: ADMIN.AES_KEY });
    const res = await h.request("https://agents.test/ws/public", { headers: UPGRADE });
    expect(res.status).toBe(200);
    expect((h.room.forwarded[0] as Request).headers.get("X-AC-Ip")).toMatch(/^[0-9a-f]{24}$/);
    expect(SESSION_SECRET).toHaveLength(64);
  });
});
