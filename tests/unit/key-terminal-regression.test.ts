// T33 (entrega 3), S7: lo que NO cambia al dar terminal a las claves. Una prueba de regresión por punto,
// contra la app real y el WorldRoom real.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_KEY_SCOPES } from "../../src/lib/keys-protocol";
import { grantPty, inputPath, openSession, outputPath, ready } from "./key-terminal-pty.test";
import { auditOf, B, connectConnector, createTerminalHarness, fromB64, human, login, ORIGIN, resetLimiters, seedKey, sessionsPath, withKey, type FakeSocket, type TerminalHarness } from "./key-terminal-readonly.test";

beforeEach(() => {
  resetLimiters();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade" };

/** Terminal web de una persona: socket real del WorldRoom abierto a través de la app (cookie + Origin). */
async function humanTerminal(h: TerminalHarness, cookie: string): Promise<{ ws: FakeSocket; send(message: unknown): Promise<void>; got(): Array<Record<string, unknown>> }> {
  const res = await h.request(`${ORIGIN}/ws/terminal?buildingId=${B}`, { headers: { ...UPGRADE, Cookie: `ac_session=${cookie}`, Origin: ORIGIN } });
  expect(res.status).toBe(101);
  const ws = h.sockets[h.sockets.length - 1] as FakeSocket;
  return {
    ws,
    send: (message) => h.room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(message)),
    got: () => ws.sent.map((m) => JSON.parse(m) as Record<string, unknown>),
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await vi.waitFor(() => undefined);
};

describe("S7: lo que no cambia", () => {
  it("/ws/terminal y /ws/world siguen cerrados a cualquier clave (API o MCP, con todos los alcances y concesión)", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const socketsBefore = h.sockets.length;
    for (const kind of ["api", "mcp"] as const) {
      const key = await seedKey(h, [...AGENT_KEY_SCOPES], { kind });
      grantPty(h, key.id, B);
      for (const path of [`/ws/terminal?buildingId=${B}`, "/ws/terminal", "/ws/world"]) {
        const res = await h.request(`${ORIGIN}${path}`, { headers: { ...UPGRADE, Authorization: `Bearer ${key.secret}` } });
        expect(res.status, `${kind} ${path}`).toBe(403);
      }
    }
    expect(h.sockets.length).toBe(socketsBefore);
    expect(conn.received()).toEqual([]);
    expect((await auditOf(h, B)).filter((a) => a.kind === "terminal.open")).toEqual([]);
  });

  it("una clave sigue sin poder habilitar la terminal del servidor, concederse PTY ni gestionar claves", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: false, allowPty: true });
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const attempts: Array<[string, string, unknown]> = [
      ["PATCH", `/api/buildings/${B}/terminal`, { enabled: true }],
      ["PUT", `/api/keys/${key.id}/pty/${B}`, { enabled: true }],
      ["GET", "/api/keys", undefined],
      ["POST", "/api/keys", { name: "otra", kind: "api", scopes: ["terminal:pty"], buildingIds: null }],
      ["POST", `/api/keys/${key.id}/revoke`, {}],
    ];
    for (const [method, path, body] of attempts) expect((await withKey(h, key.secret, method, path, body)).status, `${method} ${path}`).toBe(403);
    expect(h.d1.sql.prepare("SELECT terminal_enabled FROM connectors WHERE building_id = ?").all(B)).toEqual([{ terminal_enabled: 0 }]);
    expect(h.d1.sql.prepare("SELECT COUNT(*) AS n FROM agent_key_pty_grants").all()).toEqual([{ n: 0 }]);
    expect(h.d1.sql.prepare("SELECT COUNT(*) AS n FROM agent_keys").all()).toEqual([{ n: 1 }]);
    // Y por tanto no abre una PTY: ni la terminal está habilitada ni tiene concesión.
    expect((await withKey(h, key.secret, "POST", sessionsPath(B), {})).status).toBe(403);
    expect(conn.received()).toEqual([]);
  });

  it("la terminal web de una persona (solo lectura y PTY con su confirm) se comporta igual, también con una sesión de clave abierta al lado", async () => {
    const r = await ready();
    const keySid = await openSession(r);
    r.conn.clear();
    const cookie = await login(r.h);

    // Solo lectura.
    const ro = await humanTerminal(r.h, cookie);
    await ro.send({ type: "term.open", mode: "readonly", cols: 80, rows: 24 });
    expect(ro.got().map((m) => m["type"])).toEqual(["term.ready"]);
    await ro.send({ type: "term.exec", command: "uptime; id" });
    expect(ro.got().at(-1)).toEqual({ type: "term.error", message: "Comando no permitido en modo solo lectura." });
    expect(r.conn.received()).toEqual([]);
    await ro.send({ type: "term.exec", command: "uptime" });
    await flush();
    expect(r.conn.received().map((m) => m["type"])).toEqual(["exec"]);
    expect(ro.got().slice(-2).map((m) => m["type"])).toEqual(["term.output", "term.exit"]);
    await ro.send({ type: "term.close" });
    r.conn.clear();

    // PTY: sin confirm no se abre; con confirm, sí.
    const pty = await humanTerminal(r.h, cookie);
    await pty.send({ type: "term.open", mode: "pty", cols: 80, rows: 24 });
    expect(pty.got()).toEqual([{ type: "term.error", message: "La terminal completa exige confirmación explícita en esta sesión." }]);
    expect(r.conn.received()).toEqual([]);
    await pty.send({ type: "term.open", mode: "pty", cols: 80, rows: 24, confirm: true });
    await flush();
    expect(r.conn.received().map((m) => m["type"])).toEqual(["pty.open"]);
    const humanSid = String(r.conn.received()[0]?.["sessionId"]);
    expect(pty.got().at(-1)).toMatchObject({ type: "term.ready", mode: "pty", sessionId: humanSid });
    await pty.send({ type: "term.input", b64: btoa("whoami\r") });
    await flush();
    // El eco de la persona le llega a ella y NO a la sesión de la clave, y al revés.
    const echoed = pty.got().filter((m) => m["type"] === "term.output");
    expect(echoed.map((m) => fromB64(String(m["b64"])))).toEqual(["whoami\r"]);
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, keySid))).body).toMatchObject({ output: "", cursor: 0 });
    await withKey(r.h, r.key.secret, "POST", inputPath(B, keySid), { input: "id\r" });
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, keySid, 0, 2000))).body).toMatchObject({ output: "id\r" });
    expect(pty.got().filter((m) => m["type"] === "term.output")).toHaveLength(1);
    await pty.send({ type: "term.close" });
    expect(pty.got().at(-1)).toEqual({ type: "term.exit", code: null, reason: "sesión cerrada" });
    expect(r.conn.received().at(-1)).toEqual({ type: "session.close", sessionId: humanSid });
    // Auditoría de la persona: su actor, sus tres filas de PTY; la de la clave sigue aparte.
    const audit = await auditOf(r.h, B);
    expect(audit.filter((a) => a.sessionId === humanSid).map((a) => [a.actor, a.kind, a.mode, a.detail])).toEqual([
      ["steve", "terminal.open", "pty", "terminal completa 80x24"],
      ["steve", "command", "pty", "whoami"],
      ["steve", "terminal.close", "pty", "sesión cerrada"],
    ]);
    expect(audit.filter((a) => a.sessionId === keySid).map((a) => [a.actor, a.kind, a.detail])).toEqual([
      [`key:${r.key.id}`, "terminal.open", "terminal completa 120x32"],
      [`key:${r.key.id}`, "command", "id"],
    ]);
    // Cerrar la de la persona no cerró la de la clave.
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, keySid))).body).toMatchObject({ closed: false });
  });

  it("sin --allow-pty en el host no hay PTY para nadie: ni para una persona con confirm ni para una clave con concesión", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: false });
    const cookie = await login(h);
    const pty = await humanTerminal(h, cookie);
    await pty.send({ type: "term.open", mode: "pty", cols: 80, rows: 24, confirm: true });
    await vi.waitFor(() => expect(pty.got().map((m) => m["type"])).toEqual(["term.error", "term.exit"]));
    expect(conn.received().map((m) => m["type"])).toEqual(["pty.open"]);
    expect(pty.got()[0]?.["message"]).toMatch(/--allow-pty/);
    expect(pty.ws.closed).not.toBeNull();
    conn.clear();

    const key = await seedKey(h, ["terminal:pty"]);
    grantPty(h, key.id, B);
    const res = await withKey(h, key.secret, "POST", sessionsPath(B), {});
    expect(res.status).toBe(409);
    expect(String(res.body["error"])).toMatch(/--allow-pty/);
    expect(conn.received()).toEqual([]);
    // Y una persona tampoco usa las rutas de las claves para saltárselo.
    expect((await human(h, cookie, "POST", sessionsPath(B), {})).status).toBe(403);
  });
});
