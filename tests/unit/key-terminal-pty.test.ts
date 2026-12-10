// T33 (entrega 3): terminal COMPLETA para claves de agente (S2, S3), contra la app real y el WorldRoom
// real. El arnés (connector falso incluido) vive en key-terminal-readonly.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEY_PTY_MAX_INPUT_BYTES, KEY_PTY_MAX_SESSIONS_PER_KEY, KEY_PTY_OPEN_TIMEOUT_MS } from "../../src/lib/key-terminal-protocol";
import { AGENT_KEY_SCOPES, type AgentKeyScope } from "../../src/lib/keys-protocol";
import { A, auditOf, B, connectConnector, createTerminalHarness, fromB64, ORIGIN, resetLimiters, seedKey, sessionsPath, withKey, type FakeConnector, type TerminalHarness } from "./key-terminal-readonly.test";

const T0 = "2026-12-10T12:00:00.000Z";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => {
  resetLimiters();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(T0));
});
afterEach(() => {
  vi.useRealTimers();
});

/** Concesión humana de la terminal completa, tal como la deja `PUT /api/keys/:id/pty/:buildingId`. */
export function grantPty(h: TerminalHarness, keyId: string, building: string): void {
  h.d1.sql.prepare("INSERT INTO agent_key_pty_grants (key_id, building_id, granted_by, granted_at) VALUES (?, ?, 'steve', ?)").run(keyId, building, T0);
}

export const inputPath = (building: string, sessionId: string): string => `${sessionsPath(building)}/${sessionId}/input`;
export const outputPath = (building: string, sessionId: string, cursor = 0, waitMs = 0): string => `${sessionsPath(building)}/${sessionId}/output?cursor=${cursor}&waitMs=${waitMs}`;
export const closePath = (building: string, sessionId: string): string => `${sessionsPath(building)}/${sessionId}/close`;

export interface Ready {
  h: TerminalHarness;
  conn: FakeConnector;
  key: { id: string; secret: string };
}

/** Servidor B con la terminal completa habilitada, connector con --allow-pty y clave con concesión. */
export async function ready(scopes: AgentKeyScope[] = ["terminal:pty"], days = 7): Promise<Ready> {
  const h = await createTerminalHarness();
  const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
  const key = await seedKey(h, scopes, { days });
  grantPty(h, key.id, B);
  return { h, conn, key };
}

export async function openSession(r: Ready, body: unknown = {}): Promise<string> {
  const res = await withKey(r.h, r.key.secret, "POST", sessionsPath(B), body);
  expect(res.status).toBe(201);
  return String(res.body["sessionId"]);
}

const types = (conn: FakeConnector): unknown[] => conn.received().map((m) => m["type"]);
const ptyAudit = async (h: TerminalHarness): Promise<Array<[string, string, string | null, string | null]>> => (await auditOf(h, B)).map((a) => [a.actor, a.kind, a.mode, a.detail]);

describe("S2: terminal completa con clave (terminal:pty)", () => {
  it("abrir, escribir, leer con cursor y cerrar; auditoría exacta con actor key:<id>", async () => {
    const r = await ready();
    const opened = await withKey(r.h, r.key.secret, "POST", sessionsPath(B), {});
    expect(opened.status).toBe(201);
    expect(opened.body).toEqual({ sessionId: expect.stringMatching(UUID), cols: 120, rows: 32, cursor: 0, idleTimeoutSec: 600, maxSessionSec: 3600 });
    const sid = String(opened.body["sessionId"]);
    expect(r.conn.received()).toEqual([{ type: "pty.open", sessionId: sid, cols: 120, rows: 32 }]);

    const wrote = await withKey(r.h, r.key.secret, "POST", inputPath(B, sid), { input: "ls -la\r" });
    expect(wrote).toEqual({ status: 200, body: { accepted: 7 } });
    const sent = r.conn.received()[1];
    expect(sent).toMatchObject({ type: "pty.data", sessionId: sid });
    expect(fromB64(String(sent?.["b64"]))).toBe("ls -la\r");

    // El connector falso hace eco: la lectura espera a que llegue y devuelve el cursor siguiente.
    const first = await withKey(r.h, r.key.secret, "GET", outputPath(B, sid, 0, 2000));
    expect(first).toEqual({ status: 200, body: { output: "ls -la\r", cursor: 7, dropped: false, closed: false, exitCode: null, reason: null } });
    const again = await withKey(r.h, r.key.secret, "GET", outputPath(B, sid, 3));
    expect(again.body).toMatchObject({ output: "-la\r", cursor: 7 });
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, sid, 7))).body).toMatchObject({ output: "", cursor: 7, closed: false });

    const closed = await withKey(r.h, r.key.secret, "POST", closePath(B, sid));
    expect(closed).toEqual({ status: 200, body: { closed: true } });
    expect(types(r.conn)).toEqual(["pty.open", "pty.data", "session.close"]);
    const actor = `key:${r.key.id}`;
    expect(await ptyAudit(r.h)).toEqual([
      [actor, "terminal.open", "pty", "terminal completa 120x32"],
      [actor, "command", "pty", "ls -la"],
      [actor, "terminal.close", "pty", "sesión cerrada"],
    ]);
    const audit = await auditOf(r.h, B);
    expect(new Set(audit.map((a) => a.sessionId))).toEqual(new Set([sid]));
    expect(JSON.stringify(audit)).not.toContain(r.key.secret);
    // Cerrada: ya no admite entrada, y la lectura lo dice.
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, sid), { input: "id\r" })).status).toBe(409);
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, sid, 7))).body).toMatchObject({ closed: true, reason: "sesión cerrada" });
    expect(types(r.conn)).toEqual(["pty.open", "pty.data", "session.close"]);
  });

  it("la auditoría de la entrada va ANTES de reenviarla: sin teclear Enter no hay fila, y al cerrar queda lo pendiente", async () => {
    const r = await ready();
    const sid = await openSession(r, { cols: 80, rows: 24 });
    expect(r.conn.received()[0]).toMatchObject({ cols: 80, rows: 24 });
    await withKey(r.h, r.key.secret, "POST", inputPath(B, sid), { input: "rm -rf /tmp/x" });
    expect((await ptyAudit(r.h)).map((a) => a[1])).toEqual(["terminal.open"]);
    await withKey(r.h, r.key.secret, "POST", closePath(B, sid));
    expect((await ptyAudit(r.h)).slice(1).map((a) => [a[1], a[3]])).toEqual([["command", "rm -rf /tmp/x (sin Enter)"], ["terminal.close", "sesión cerrada"]]);
  });

  it("una lectura que espera se resuelve al llegar salida, y el shell que termina cierra la sesión", async () => {
    const r = await ready();
    const sid = await openSession(r);
    const waiting = withKey(r.h, r.key.secret, "GET", outputPath(B, sid, 0, 5000));
    await r.conn.emit({ type: "pty.data", sessionId: sid, b64: btoa("hola\n") });
    expect((await waiting).body).toMatchObject({ output: "hola\n", cursor: 5, closed: false });
    await r.conn.emit({ type: "pty.exit", sessionId: sid, code: 0, reason: "" });
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, sid, 5))).body).toEqual({ output: "", cursor: 5, dropped: false, closed: true, exitCode: 0, reason: "el shell terminó" });
    expect((await ptyAudit(r.h)).at(-1)).toEqual([`key:${r.key.id}`, "terminal.close", "pty", "el shell terminó"]);
    // El host ya la cerró: no se le envía otro cierre.
    expect(types(r.conn)).toEqual(["pty.open"]);
  });

  it("sin AES_KEY no se abre nada (503)", async () => {
    const { ADMIN } = await import("./auth-d1.test");
    const { AES_KEY: _omit, ...withoutAes } = ADMIN;
    const h = await createTerminalHarness(withoutAes);
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const key = await seedKey(h, ["terminal:pty"]);
    grantPty(h, key.id, B);
    expect((await withKey(h, key.secret, "POST", sessionsPath(B), {})).status).toBe(503);
    expect(conn.received()).toEqual([]);
  });
});

describe("S2: las cinco condiciones para abrir, cada una por separado", () => {
  async function expectDenied(h: TerminalHarness, conn: FakeConnector | null, secret: string, status: number): Promise<void> {
    const res = await withKey(h, secret, "POST", sessionsPath(B), {});
    expect(res.status).toBe(status);
    expect(Object.keys(res.body)).toEqual(["error"]);
    if (conn) expect(conn.received()).toEqual([]);
    expect((await auditOf(h, B)).filter((a) => a.kind === "terminal.open")).toEqual([]);
  }

  it("(a) sin el alcance terminal:pty, aunque tenga todos los demás y la concesión → 403", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const key = await seedKey(h, AGENT_KEY_SCOPES.filter((s) => s !== "terminal:pty"));
    grantPty(h, key.id, B);
    await expectDenied(h, conn, key.secret, 403);
  });

  it("(b) sin concesión humana, aunque el servidor tenga la terminal habilitada → 403", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    await expectDenied(h, conn, key.secret, 403);
  });

  it("(c) servidor fuera de los buildingIds de la clave, aunque exista una fila de concesión → 403", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const key = await seedKey(h, ["terminal:pty"], { buildingIds: [A] });
    grantPty(h, key.id, B);
    await expectDenied(h, conn, key.secret, 403);
  });

  it("(d) terminal completa deshabilitada en el servidor → 409", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: false, allowPty: true });
    const key = await seedKey(h, ["terminal:pty"]);
    grantPty(h, key.id, B);
    await expectDenied(h, conn, key.secret, 409);
  });

  it("(e) connector fuera de línea → 409", async () => {
    const h = await createTerminalHarness();
    const key = await seedKey(h, ["terminal:pty"]);
    grantPty(h, key.id, B);
    await expectDenied(h, null, key.secret, 409);
  });

  it("(e) connector sin --allow-pty → 409 y no recibe nada", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: false });
    const key = await seedKey(h, ["terminal:pty"]);
    grantPty(h, key.id, B);
    await expectDenied(h, conn, key.secret, 409);
  });

  it("(e) el host tiene la última palabra: si rechaza pty.open, no hay sesión y queda auditado", async () => {
    const r = await ready();
    r.conn.ws.onSend = (data) => {
      const message = JSON.parse(data) as Record<string, unknown>;
      if (message["type"] === "pty.open") queueMicrotask(() => void r.conn.emit({ type: "error", sessionId: message["sessionId"], message: "terminal completa deshabilitada en este servidor: arranca el connector con --allow-pty" }));
    };
    const res = await withKey(r.h, r.key.secret, "POST", sessionsPath(B), {});
    expect(res.status).toBe(409);
    expect((await ptyAudit(r.h)).map((a) => [a[1], a[3]])).toEqual([
      ["terminal.open", "terminal completa 120x32"],
      ["terminal.close", "no se abrió: terminal completa deshabilitada en este servidor: arranca el connector con --allow-pty"],
    ]);
    // No quedó ninguna sesión viva: puede volver a intentar las dos que le corresponden.
    r.conn.ws.onSend = null;
  });

  it("si el host no contesta a pty.open: 504, cierre enviado al host y sesión inexistente", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true, respond: false });
    const key = await seedKey(h, ["terminal:pty"]);
    grantPty(h, key.id, B);
    const pending = withKey(h, key.secret, "POST", sessionsPath(B), {});
    await vi.waitFor(() => expect(types(conn)).toEqual(["pty.open"]));
    await vi.advanceTimersByTimeAsync(KEY_PTY_OPEN_TIMEOUT_MS + 1000);
    expect((await pending).status).toBe(504);
    expect(types(conn)).toEqual(["pty.open", "session.close"]);
    expect((await ptyAudit(h)).at(-1)?.[3]).toBe("no se abrió: el servidor no respondió a tiempo");
  });
});

describe("S2/S3: ataques", () => {
  it.each([
    ["confirm: true", { confirm: true }],
    ["confirm con tamaño", { cols: 80, rows: 24, confirm: true }],
    ["mode", { mode: "pty" }],
    ["granted", { granted: true }],
    ["cols fuera de rango", { cols: 0, rows: 24 }],
    ["rows no entero", { cols: 80, rows: "24" }],
    ["lista", []],
  ])("abrir con %s → 400: ningún campo de la petición suple la concesión", async (_name, body) => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const key = await seedKey(h, ["terminal:pty"]);
    expect((await withKey(h, key.secret, "POST", sessionsPath(B), body)).status).toBe(400);
    expect(conn.received()).toEqual([]);
    expect(await auditOf(h, B)).toEqual([]);
  });

  it("la concesión del servidor A no vale contra B", async () => {
    const h = await createTerminalHarness();
    await connectConnector(h, A, { terminalEnabled: true, allowPty: true });
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const key = await seedKey(h, ["terminal:pty"]);
    grantPty(h, key.id, A);
    expect((await withKey(h, key.secret, "POST", sessionsPath(B), {})).status).toBe(403);
    expect(conn.received()).toEqual([]);
    expect((await withKey(h, key.secret, "POST", sessionsPath(A), {})).status).toBe(201);
  });

  it("una clave con terminal:readonly no abre ni usa sesiones PTY", async () => {
    const r = await ready();
    const sid = await openSession(r);
    r.conn.clear();
    const other = await seedKey(r.h, ["terminal:readonly", "read", "actions", "files:write", "audit"]);
    grantPty(r.h, other.id, B);
    expect((await withKey(r.h, other.secret, "POST", sessionsPath(B), {})).status).toBe(403);
    expect((await withKey(r.h, other.secret, "POST", inputPath(B, sid), { input: "id\r" })).status).toBe(403);
    expect((await withKey(r.h, other.secret, "GET", outputPath(B, sid))).status).toBe(403);
    expect((await withKey(r.h, other.secret, "POST", closePath(B, sid))).status).toBe(403);
    expect(r.conn.received()).toEqual([]);
  });

  it("la sesión de otra clave no se puede escribir, leer ni cerrar, y es indistinguible de una inexistente", async () => {
    const r = await ready();
    const sid = await openSession(r);
    await withKey(r.h, r.key.secret, "POST", inputPath(B, sid), { input: "secreto\r" });
    await withKey(r.h, r.key.secret, "GET", outputPath(B, sid, 0, 2000));
    r.conn.clear();
    const before = await ptyAudit(r.h);
    // Otra clave con los MISMOS permisos y concesión (p. ej. la misma clave recreada).
    const other = await seedKey(r.h, ["terminal:pty"]);
    grantPty(r.h, other.id, B);
    const ghost = "00000000-0000-4000-8000-000000000000";
    for (const target of [sid, ghost]) {
      const write = await withKey(r.h, other.secret, "POST", inputPath(B, target), { input: "id\r" });
      const read = await withKey(r.h, other.secret, "GET", outputPath(B, target));
      const close = await withKey(r.h, other.secret, "POST", closePath(B, target));
      for (const res of [write, read, close]) expect(res, target).toEqual({ status: 404, body: { error: "No existe la sesión de terminal" } });
    }
    // Tampoco por otro servidor, ni con un id que no es un UUID.
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(A, sid))).status).toBe(404);
    expect((await withKey(r.h, other.secret, "GET", outputPath(B, "..%2F..%2Fkeys"))).status).toBe(403);
    expect(r.conn.received()).toEqual([]);
    expect(await ptyAudit(r.h)).toEqual(before);
    // No existe ninguna ruta que enumere sesiones.
    expect((await withKey(r.h, other.secret, "GET", sessionsPath(B))).status).toBe(403);
    // La dueña sigue pudiendo usarla.
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, sid))).body).toMatchObject({ output: "secreto\r", closed: false });
  });

  it(`una clave tiene como mucho ${KEY_PTY_MAX_SESSIONS_PER_KEY} sesiones vivas; al cerrar una puede abrir otra`, async () => {
    const r = await ready();
    const first = await openSession(r);
    const second = await openSession(r);
    expect(second).not.toBe(first);
    r.conn.clear();
    const third = await withKey(r.h, r.key.secret, "POST", sessionsPath(B), {});
    expect(third.status).toBe(409);
    expect(r.conn.received()).toEqual([]);
    expect((await ptyAudit(r.h)).filter((a) => a[1] === "terminal.open")).toHaveLength(2);
    await withKey(r.h, r.key.secret, "POST", closePath(B, first));
    await openSession(r);
  });

  it("entrada de más de 16 KB → 413; cuerpo con otros campos o vacío → 400; nada llega al shell ni a la auditoría", async () => {
    const r = await ready();
    const sid = await openSession(r);
    r.conn.clear();
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, sid), { input: "x".repeat(KEY_PTY_MAX_INPUT_BYTES + 1) })).status).toBe(413);
    // El tope es en bytes: 6 000 caracteres de 3 bytes lo superan.
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, sid), { input: "€".repeat(6000) })).status).toBe(413);
    for (const body of [{ input: "id\r", confirm: true }, { input: "" }, { input: ["id"] }, { b64: "aWQK" }, {}]) {
      expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, sid), body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(r.conn.received()).toEqual([]);
    expect((await ptyAudit(r.h)).map((a) => a[1])).toEqual(["terminal.open"]);
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, sid), { input: "x".repeat(KEY_PTY_MAX_INPUT_BYTES) })).status).toBe(200);
  });

  it("una persona (cookie) no usa las rutas de sesión de las claves", async () => {
    const r = await ready();
    const sid = await openSession(r);
    r.conn.clear();
    const { login, human } = await import("./key-terminal-readonly.test");
    const cookie = await login(r.h);
    expect((await human(r.h, cookie, "POST", sessionsPath(B), {})).status).toBe(403);
    expect((await human(r.h, cookie, "POST", inputPath(B, sid), { input: "id\r" })).status).toBe(403);
    expect((await human(r.h, cookie, "POST", closePath(B, sid))).status).toBe(403);
    expect(r.conn.received()).toEqual([]);
  });

  it("clave con TODOS los alcances y concesión contra /ws/terminal y /ws/world → 403", async () => {
    const r = await ready([...AGENT_KEY_SCOPES]);
    for (const path of [`/ws/terminal?buildingId=${B}`, "/ws/world"]) {
      const res = await r.h.request(`${ORIGIN}${path}`, { headers: { Authorization: `Bearer ${r.key.secret}`, Upgrade: "websocket", Connection: "Upgrade" } });
      expect(res.status, path).toBe(403);
    }
    expect(r.conn.received()).toEqual([]);
  });

  it("los límites existentes siguen: inactividad (10 min) y duración máxima (60 min) cierran la sesión en el host", async () => {
    const r = await ready();
    const idle = await openSession(r);
    vi.setSystemTime(new Date(Date.parse(T0) + 601_000));
    await r.conn.emit({ type: "heartbeat" });
    await r.h.room.alarm();
    expect(r.conn.received().at(-1)).toEqual({ type: "session.close", sessionId: idle });
    expect((await ptyAudit(r.h)).at(-1)?.[3]).toBe("inactividad (10 min)");

    const long = await openSession(r);
    for (let minute = 9; minute <= 54; minute += 9) {
      vi.setSystemTime(new Date(Date.parse(T0) + 601_000 + minute * 60_000));
      expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, long), { input: "x" })).status).toBe(200);
    }
    vi.setSystemTime(new Date(Date.parse(T0) + 601_000 + 61 * 60_000));
    await r.conn.emit({ type: "heartbeat" });
    await r.h.room.alarm();
    expect(r.conn.received().at(-1)).toEqual({ type: "session.close", sessionId: long });
    expect((await ptyAudit(r.h)).at(-1)?.[3]).toBe("duración máxima (60 min)");
  });
});
