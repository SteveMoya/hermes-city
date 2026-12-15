// T33 (entrega 3): terminal de SOLO LECTURA para claves de agente, contra la app REAL y el WorldRoom
// REAL (D1 sobre SQLite real). El connector es un socket falso que responde como el binario de Go.
// Este fichero exporta además el arnés que usan las demás pruebas key-terminal-*.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentKeyKind, AgentKeyScope } from "../../src/lib/keys-protocol";
import { KEY_EXEC_MAX_OUTPUT_BYTES, KEY_EXEC_TIMEOUT_MS } from "../../src/lib/key-terminal-protocol";
import { READONLY_COMMANDS } from "../../src/lib/protocol";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { openAuditRecord, type AuditRecord } from "../../worker/src/audit";
import { importAuditKey } from "../../worker/src/crypto";
import type { Env } from "../../worker/src/env";
import { keyRejectAuditLimiter, keyRequestLimiter, unknownKeyRejectAuditLimiter } from "../../worker/src/key-rate-limit";
import { ADMIN, AES_KEY, createTestD1, openSqlite, type SqliteDb, type TestD1 } from "./auth-d1.test";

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

export interface FakeSocket {
  sent: string[];
  closed: { code: number; reason: string } | null;
  attachment: unknown;
  tags: string[];
  readyState: number;
  onSend: ((data: string) => void) | null;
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
    onSend: null,
    send: (data) => {
      if (socket.closed) throw new Error("cerrado");
      socket.sent.push(data);
      socket.onSend?.(data);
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
  alarm(): Promise<void>;
}

export interface TerminalHarness {
  env: Env;
  d1: TestD1;
  room: Room;
  sockets: FakeSocket[];
  storage: SqliteDb;
  request(path: string, init?: RequestInit): Promise<Response>;
}

export const ORIGIN = "https://agents.test";
export const A = "hermes-local";
export const B = "dokploy-01";
const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade" };

/** App real + WorldRoom real compartiendo la misma D1. `vars` sustituye el entorno (p. ej. sin AES_KEY). */
export async function createTerminalHarness(vars: Record<string, string | undefined> = ADMIN): Promise<TerminalHarness> {
  const d1 = createTestD1();
  const storage = openSqlite();
  const sockets: FakeSocket[] = [];
  let alarm: number | null = null;
  const ctx = {
    storage: {
      sql: {
        exec: (sqlText: string, ...params: unknown[]) => {
          const statement = storage.prepare(sqlText);
          if (/^\s*SELECT/i.test(sqlText)) return { toArray: () => statement.all(...(params as Array<string | number>)) };
          statement.run(...(params as Array<string | number>));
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
  (env as unknown as { WORLD_ROOM: unknown }).WORLD_ROOM = { idFromName: () => "room-id", get: () => room };
  const app = (await import("../../worker/src/index")).default;
  return { env, d1, room, sockets, storage, request: async (path, init = {}) => app.request(path, init, env) };
}

export interface ConnectorOptions {
  allowPty?: boolean;
  terminalEnabled?: boolean;
  /** false: el connector no contesta a nada (para los tiempos máximos). */
  respond?: boolean;
}

export interface FakeConnector {
  ws: FakeSocket;
  /** Mensajes Worker → connector recibidos desde la última limpieza. */
  received(): Array<Record<string, unknown>>;
  clear(): void;
  /** El connector emite un mensaje (salida del shell, fin de sesión…). */
  emit(message: Record<string, unknown>): Promise<void>;
}

const b64 = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
export const fromB64 = (value: string): string => new TextDecoder().decode(Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0)));

/**
 * Registra un connector en línea para `building` y lo hace responder como el binario real:
 * `exec` → salida + exec.exit; `pty.open` → pty.opened (o error sin --allow-pty); `pty.data` → eco.
 */
export async function connectConnector(h: TerminalHarness, building: string, options: ConnectorOptions = {}): Promise<FakeConnector> {
  const id = `conn-${building}`;
  h.d1.sql
    .prepare("INSERT INTO connectors (id, building_id, token_hash, status, secret_hash, terminal_enabled, created_at) VALUES (?, ?, ?, 'pending', ?, ?, '2026-11-27T10:00:00.000Z')")
    .run(id, building, `th-${building}`, `sh-${building}`, options.terminalEnabled === true ? 1 : 0);
  const res = await h.room.fetch(new Request(`${ORIGIN}/ws/connector`, { headers: { ...UPGRADE, "X-AC-Route": "connector", "X-AC-Connector-Id": id, "X-AC-Building-Id": building } }));
  expect(res.status).toBe(101);
  const ws = h.sockets[h.sockets.length - 1] as FakeSocket;
  const emit = (message: Record<string, unknown>): Promise<void> => h.room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(message));
  await emit({ type: "hello", version: "1.0.0", hostname: "vps-demo.example", os: "linux", arch: "amd64", allowPty: options.allowPty === true, allowActions: true, packageManager: "apt", clamav: true });
  ws.sent.length = 0;
  ws.onSend = (data) => {
    if (options.respond === false) return;
    const message = JSON.parse(data) as Record<string, unknown>;
    const sessionId = message["sessionId"];
    const reply = (m: Record<string, unknown>): void => queueMicrotask(() => void emit({ sessionId, ...m }));
    if (message["type"] === "exec") {
      reply({ type: "exec.output", b64: b64(`salida de ${String(message["command"])}\n`) });
      reply({ type: "exec.exit", code: 0, reason: "" });
    } else if (message["type"] === "pty.open") {
      if (options.allowPty === true) reply({ type: "pty.opened" });
      else reply({ type: "error", message: "terminal completa deshabilitada en este servidor: arranca el connector con --allow-pty" });
    } else if (message["type"] === "pty.data") {
      reply({ type: "pty.data", b64: message["b64"] });
    }
  };
  return { ws, received: () => ws.sent.map((m) => JSON.parse(m) as Record<string, unknown>), clear: () => void (ws.sent.length = 0), emit };
}

export async function seedKey(h: TerminalHarness, scopes: AgentKeyScope[], opts: { kind?: AgentKeyKind; buildingIds?: string[] | null; days?: number } = {}): Promise<{ id: string; secret: string }> {
  const minted = await mintAgentKey({ worldId: "demo", name: "agente", kind: opts.kind ?? "api", scopes, buildingIds: opts.buildingIds ?? null, expiresInDays: opts.days ?? 30, createdBy: "steve" }, Date.now());
  expect(await new D1AgentKeyRepository(h.env.DB).insertIfBelowLimit(minted.row, new Date(0).toISOString(), 1000)).toBe(true);
  return { id: minted.row.id, secret: minted.secret };
}

export async function login(h: TerminalHarness): Promise<string> {
  const res = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  expect(res.status).toBe(200);
  return /ac_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
}

/** Petición de una persona (cookie + X-AC-Client + Origin propio). */
export function human(h: TerminalHarness, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  return h.request(`${ORIGIN}${path}`, {
    method,
    headers: { Cookie: `ac_session=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

/** Petición REST con una clave de agente (solo Bearer: ni cookie, ni X-AC-Client, ni Origin). */
export async function withKey(h: TerminalHarness, secret: string, method: string, path: string, body?: unknown): Promise<Reply> {
  const res = await h.request(`${ORIGIN}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return { status: res.status, body: parsed };
}

export interface AuditLine {
  actor: string;
  kind: string;
  mode: string | null;
  detail: string | null;
  sessionId: string | null;
}

/** Auditoría de un servidor en orden de escritura, con el detalle ya descifrado. */
export async function auditOf(h: TerminalHarness, building: string): Promise<AuditLine[]> {
  const key = await importAuditKey(AES_KEY);
  if (!key.ok) throw new Error("AES_KEY de prueba no válida");
  const rows = h.d1.sql.prepare("SELECT * FROM audit_log WHERE building_id = ? ORDER BY rowid").all(building) as Array<Record<string, unknown>>;
  const out: AuditLine[] = [];
  for (const r of rows) {
    const record = {
      id: r["id"],
      buildingId: r["building_id"],
      sessionId: r["session_id"],
      actor: r["actor"],
      kind: r["kind"],
      mode: r["mode"],
      detailCiphertext: r["detail_ciphertext"],
      detailIv: r["detail_iv"],
      createdAt: r["created_at"],
      aadVersion: r["aad_version"],
    } as unknown as AuditRecord;
    const entry = await openAuditRecord(key.key, record);
    out.push({ actor: entry.actor, kind: entry.kind, mode: entry.mode ?? null, detail: entry.detail ?? null, sessionId: entry.sessionId ?? null });
  }
  return out;
}

export const execPath = (building: string): string => `/api/buildings/${building}/terminal/exec`;
export const sessionsPath = (building: string): string => `/api/buildings/${building}/terminal/sessions`;

export function resetLimiters(): void {
  keyRequestLimiter.reset();
  keyRejectAuditLimiter.reset();
  unknownKeyRejectAuditLimiter.reset();
}

const T0 = "2026-12-10T12:00:00.000Z";

beforeEach(() => {
  resetLimiters();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(T0));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("S1: terminal de solo lectura con clave (terminal:readonly)", () => {
  it("ejecuta un comando de la lista y devuelve su salida; audita apertura, comando y cierre con actor key:<id>", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B);
    const key = await seedKey(h, ["terminal:readonly"]);
    const res = await withKey(h, key.secret, "POST", execPath(B), { command: "uptime" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ command: "uptime", output: "salida de uptime\n", truncated: false, exitCode: 0 });
    const received = conn.received();
    expect(received.map((m) => m["type"])).toEqual(["exec", "session.close"]);
    expect(received[0]).toMatchObject({ type: "exec", command: "uptime" });
    const audit = await auditOf(h, B);
    const actor = `key:${key.id}`;
    expect(audit.map((a) => [a.actor, a.kind, a.mode, a.detail])).toEqual([
      [actor, "terminal.open", "readonly", "solo lectura"],
      [actor, "command", "readonly", "uptime"],
      [actor, "terminal.close", "readonly", "comando finalizado"],
    ]);
    // Las tres filas son de la misma sesión, la que recibió el connector.
    expect(new Set(audit.map((a) => a.sessionId))).toEqual(new Set([received[0]?.["sessionId"]]));
    // El secreto de la clave no aparece en ninguna fila.
    expect(JSON.stringify(audit)).not.toContain(key.secret);
  });

  it("no exige terminalEnabled, concesión de PTY ni --allow-pty: las mismas condiciones que la terminal web de solo lectura", async () => {
    const h = await createTerminalHarness();
    await connectConnector(h, B, { terminalEnabled: false, allowPty: false });
    const key = await seedKey(h, ["terminal:readonly"]);
    for (const command of READONLY_COMMANDS) {
      const res = await withKey(h, key.secret, "POST", execPath(B), { command });
      expect(res.status, command).toBe(200);
      expect(res.body["output"], command).toBe(`salida de ${command}\n`);
    }
  });

  it.each([
    ["fuera de la lista", "id"],
    ["sufijo", "uptime; id"],
    ["&&", "uptime && id"],
    ["espacio final", "uptime "],
    ["espacio inicial", " uptime"],
    ["salto de línea", "uptime\nid"],
    ["mayúsculas", "UPTIME"],
    ["subcomando", "docker ps -a"],
  ])("rechaza un comando %s: 422, intento auditado y el connector no recibe nada", async (_name, command) => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B);
    const key = await seedKey(h, ["terminal:readonly"]);
    const res = await withKey(h, key.secret, "POST", execPath(B), { command });
    expect(res.status).toBe(422);
    expect(conn.received()).toEqual([]);
    const audit = await auditOf(h, B);
    expect(audit.map((a) => [a.actor, a.kind, a.mode, a.detail])).toEqual([[`key:${key.id}`, "command", "readonly", `RECHAZADO: ${command}`]]);
  });

  it.each([
    ["campo extra confirm", { command: "uptime", confirm: true }],
    ["campo extra mode", { command: "uptime", mode: "pty" }],
    ["comando no textual", { command: ["uptime"] }],
    ["sin comando", {}],
    ["comando larguísimo", { command: "x".repeat(201) }],
  ])("cuerpo no válido (%s): 400 sin auditoría ni mensajes al connector", async (_name, body) => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B);
    const key = await seedKey(h, ["terminal:readonly"]);
    expect((await withKey(h, key.secret, "POST", execPath(B), body)).status).toBe(400);
    expect(conn.received()).toEqual([]);
    expect(await auditOf(h, B)).toEqual([]);
  });

  it("sin el alcance terminal:readonly (aunque tenga todos los demás, incluido terminal:pty) responde 403", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const key = await seedKey(h, ["read", "actions", "audit", "terminal:pty"]);
    expect((await withKey(h, key.secret, "POST", execPath(B), { command: "uptime" })).status).toBe(403);
    expect(conn.received()).toEqual([]);
  });

  it("la restricción por servidor se aplica: clave de A contra B → 403", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B);
    const key = await seedKey(h, ["terminal:readonly"], { buildingIds: [A] });
    expect((await withKey(h, key.secret, "POST", execPath(B), { command: "uptime" })).status).toBe(403);
    expect(conn.received()).toEqual([]);
  });

  it("connector fuera de línea → 409; servidor inexistente → 404; sin AES_KEY → 503; nada se ejecuta", async () => {
    const h = await createTerminalHarness();
    const key = await seedKey(h, ["terminal:readonly"]);
    expect((await withKey(h, key.secret, "POST", execPath(B), { command: "uptime" })).status).toBe(409);
    expect((await withKey(h, key.secret, "POST", execPath("no-existe"), { command: "uptime" })).status).toBe(404);
    expect(await auditOf(h, B)).toEqual([]);

    const { AES_KEY: _omit, ...withoutAes } = ADMIN;
    const h2 = await createTerminalHarness(withoutAes);
    const conn = await connectConnector(h2, B);
    const key2 = await seedKey(h2, ["terminal:readonly"]);
    expect((await withKey(h2, key2.secret, "POST", execPath(B), { command: "uptime" })).status).toBe(503);
    expect(conn.received()).toEqual([]);
  });

  it("si el connector no contesta, responde 504 al agotar el tiempo máximo y cierra la sesión en el host", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { respond: false });
    const key = await seedKey(h, ["terminal:readonly"]);
    const pending = withKey(h, key.secret, "POST", execPath(B), { command: "uptime" });
    // El temporizador nace cuando el comando ya salió hacia el connector: se espera a ese punto.
    await vi.waitFor(() => expect(conn.received().map((m) => m["type"])).toEqual(["exec"]));
    await vi.advanceTimersByTimeAsync(KEY_EXEC_TIMEOUT_MS - 5_000);
    expect(conn.received().map((m) => m["type"])).toEqual(["exec"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending).status).toBe(504);
    expect(conn.received().map((m) => m["type"])).toEqual(["exec", "session.close"]);
    expect((await auditOf(h, B)).at(-1)).toMatchObject({ kind: "terminal.close", detail: "tiempo máximo agotado" });
  });

  it("la salida se recorta al tope y lo indica", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { respond: false });
    const key = await seedKey(h, ["terminal:readonly"]);
    conn.ws.onSend = (data) => {
      const message = JSON.parse(data) as Record<string, unknown>;
      if (message["type"] !== "exec") return;
      queueMicrotask(async () => {
        for (let i = 0; i < 6; i++) await conn.emit({ type: "exec.output", sessionId: message["sessionId"], b64: b64("x".repeat(60_000)) });
        await conn.emit({ type: "exec.exit", sessionId: message["sessionId"], code: 0, reason: "" });
      });
    };
    const res = await withKey(h, key.secret, "POST", execPath(B), { command: "docker ps" });
    expect(res.status).toBe(200);
    expect(res.body["truncated"]).toBe(true);
    expect(String(res.body["output"]).length).toBe(KEY_EXEC_MAX_OUTPUT_BYTES);
  });

  /** El connector contesta al `exec` con `text` y un `exec.exit` con este código y motivo (como el binario real). */
  function exitWith(conn: FakeConnector, text: string, code: number | null, reason: string): void {
    conn.ws.onSend = (data) => {
      const message = JSON.parse(data) as Record<string, unknown>;
      if (message["type"] !== "exec") return;
      queueMicrotask(async () => {
        await conn.emit({ type: "exec.output", sessionId: message["sessionId"], b64: b64(text) });
        await conn.emit({ type: "exec.exit", sessionId: message["sessionId"], code, reason });
      });
    };
  }

  it("si el connector recorta la salida (64 KB), responde 200 con truncated: true y la salida recibida", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { respond: false });
    const key = await seedKey(h, ["terminal:readonly"]);
    exitWith(conn, "contenedores…\n", null, "salida truncada a 64 KB");
    const res = await withKey(h, key.secret, "POST", execPath(B), { command: "docker ps" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ command: "docker ps", output: "contenedores…\n", truncated: true, exitCode: null });
    expect(conn.received().map((m) => m["type"])).toEqual(["exec", "session.close"]);
    expect((await auditOf(h, B)).at(-1)).toMatchObject({ kind: "terminal.close", detail: "salida truncada a 64 KB" });
  });

  it("si el comando agota el tiempo del connector, responde 504 (no un 200 con exitCode null) y audita el motivo", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { respond: false });
    const key = await seedKey(h, ["terminal:readonly"]);
    exitWith(conn, "parcial\n", null, "tiempo agotado (10 s)");
    const res = await withKey(h, key.secret, "POST", execPath(B), { command: "journalctl -n 50 --no-pager" });
    expect(res.status).toBe(504);
    expect(String(res.body["error"])).toContain("tiempo agotado (10 s)");
    expect(conn.received().map((m) => m["type"])).toEqual(["exec", "session.close"]);
    expect((await auditOf(h, B)).at(-1)).toMatchObject({ kind: "terminal.close", detail: "tiempo agotado (10 s)" });
  });

  it("si el connector termina sin código por otro motivo, responde 502 con ese motivo", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { respond: false });
    const key = await seedKey(h, ["terminal:readonly"]);
    exitWith(conn, "", null, "no se pudo ejecutar: exec: \"/bin/sh\": not found");
    const res = await withKey(h, key.secret, "POST", execPath(B), { command: "uptime" });
    expect(res.status).toBe(502);
    expect(String(res.body["error"])).toContain("no se pudo ejecutar");
  });

  it("un código de salida distinto de 0 sigue siendo una respuesta 200 con ese código", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { respond: false });
    const key = await seedKey(h, ["terminal:readonly"]);
    exitWith(conn, "1 loaded units listed.\n", 1, "comando finalizado");
    const res = await withKey(h, key.secret, "POST", execPath(B), { command: "systemctl --failed" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ output: "1 loaded units listed.\n", truncated: false, exitCode: 1 });
    expect((await auditOf(h, B)).at(-1)).toMatchObject({ kind: "terminal.close", detail: "comando finalizado" });
  });

  it("una persona (cookie) no usa estas rutas: son solo para claves", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B);
    const cookie = await login(h);
    expect((await human(h, cookie, "POST", execPath(B), { command: "uptime" })).status).toBe(403);
    expect(conn.received()).toEqual([]);
  });
});
