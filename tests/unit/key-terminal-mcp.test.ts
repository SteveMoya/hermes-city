// T33 (entrega 3): las herramientas MCP de terminal despachan a las rutas REST. Mismas respuestas y
// mismas filas de auditoría que una clave `api` por REST, contra la app real y el WorldRoom real.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_PROTOCOL_VERSION } from "../../worker/src/mcp";
import { grantPty, inputPath, outputPath, closePath } from "./key-terminal-pty.test";
import { auditOf, B, connectConnector, createTerminalHarness, execPath, ORIGIN, resetLimiters, seedKey, sessionsPath, withKey, type FakeConnector, type TerminalHarness } from "./key-terminal-readonly.test";

beforeEach(() => {
  resetLimiters();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

interface ToolReply {
  isError: boolean | undefined;
  text: string;
  errorCode: number | undefined;
}

async function tool(h: TerminalHarness, secret: string, name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const res = await h.request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { code: number } };
  return { isError: body.result?.isError, text: body.result?.content?.[0]?.text ?? "", errorCode: body.error?.code };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const norm = (value: unknown): string => JSON.stringify(value).replace(UUID, "<uuid>");

interface Side {
  h: TerminalHarness;
  conn: FakeConnector;
  key: { id: string; secret: string };
}

async function side(kind: "api" | "mcp"): Promise<Side> {
  const h = await createTerminalHarness();
  const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
  const key = await seedKey(h, ["terminal:readonly", "terminal:pty"], { kind });
  grantPty(h, key.id, B);
  return { h, conn, key };
}

const auditRows = async (s: Side): Promise<string> => norm((await auditOf(s.h, B)).map((a) => [a.actor.replace(s.key.id, "<clave>"), a.kind, a.mode, a.detail]));
const wire = (s: Side): string => norm(s.conn.received());

describe("MCP ↔ REST: herramientas de terminal", () => {
  it("readonly_exec devuelve lo mismo que la ruta REST y deja la misma auditoría", async () => {
    const rest = await side("api");
    const mcp = await side("mcp");
    const viaRest = await withKey(rest.h, rest.key.secret, "POST", execPath(B), { command: "uptime" });
    const viaMcp = await tool(mcp.h, mcp.key.secret, "readonly_exec", { serverId: B, command: "uptime" });
    expect(viaRest.status).toBe(200);
    expect(viaMcp.isError).toBe(false);
    expect(JSON.parse(viaMcp.text)).toEqual(viaRest.body);
    expect(await auditRows(mcp)).toBe(await auditRows(rest));
    expect(wire(mcp)).toBe(wire(rest));
    expect(JSON.parse(await auditRows(mcp))).toHaveLength(3);
  });

  it("readonly_exec no acepta nada fuera de la lista: lo corta el esquema y nada llega al servidor", async () => {
    const mcp = await side("mcp");
    for (const command of ["id", "uptime; id", "uptime ", "docker ps -a"]) {
      const reply = await tool(mcp.h, mcp.key.secret, "readonly_exec", { serverId: B, command });
      expect(reply.isError, command).toBe(true);
      expect(reply.text, command).toMatch(/^Argumentos no válidos: /);
    }
    expect((await tool(mcp.h, mcp.key.secret, "readonly_exec", { serverId: B, command: "uptime", confirm: true })).text).toMatch(/^Argumentos no válidos: /);
    expect(mcp.conn.received()).toEqual([]);
    expect(await auditOf(mcp.h, B)).toEqual([]);
  });

  it("el ciclo abrir → escribir → leer → cerrar es idéntico por MCP y por REST (respuestas, host y auditoría)", async () => {
    const rest = await side("api");
    const mcp = await side("mcp");

    const openedRest = await withKey(rest.h, rest.key.secret, "POST", sessionsPath(B), { cols: 100, rows: 30 });
    const openedMcp = await tool(mcp.h, mcp.key.secret, "pty_open", { serverId: B, cols: 100, rows: 30 });
    expect(openedRest.status).toBe(201);
    expect(openedMcp.isError).toBe(false);
    expect(norm(JSON.parse(openedMcp.text))).toBe(norm(openedRest.body));
    const restSid = String(openedRest.body["sessionId"]);
    const mcpSid = String((JSON.parse(openedMcp.text) as Record<string, unknown>)["sessionId"]);

    const wroteRest = await withKey(rest.h, rest.key.secret, "POST", inputPath(B, restSid), { input: "whoami\r" });
    const wroteMcp = await tool(mcp.h, mcp.key.secret, "pty_write", { serverId: B, sessionId: mcpSid, input: "whoami\r" });
    expect(JSON.parse(wroteMcp.text)).toEqual(wroteRest.body);

    const readRest = await withKey(rest.h, rest.key.secret, "GET", outputPath(B, restSid, 0, 2000));
    const readMcp = await tool(mcp.h, mcp.key.secret, "pty_read", { serverId: B, sessionId: mcpSid, cursor: 0, waitMs: 2000 });
    expect(readRest.body).toMatchObject({ output: "whoami\r", cursor: 7 });
    expect(JSON.parse(readMcp.text)).toEqual(readRest.body);

    const closedRest = await withKey(rest.h, rest.key.secret, "POST", closePath(B, restSid));
    const closedMcp = await tool(mcp.h, mcp.key.secret, "pty_close", { serverId: B, sessionId: mcpSid });
    expect(JSON.parse(closedMcp.text)).toEqual(closedRest.body);

    expect(await auditRows(mcp)).toBe(await auditRows(rest));
    expect(JSON.parse(await auditRows(mcp))).toEqual([
      ["key:<clave>", "terminal.open", "pty", "terminal completa 100x30"],
      ["key:<clave>", "command", "pty", "whoami"],
      ["key:<clave>", "terminal.close", "pty", "sesión cerrada"],
    ]);
    expect(wire(mcp)).toBe(wire(rest));
    expect(mcp.conn.received().map((m) => m["type"])).toEqual(["pty.open", "pty.data", "session.close"]);
  });

  it("por MCP rigen las mismas condiciones: sin concesión no se abre, y `confirm` no existe en el esquema", async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { terminalEnabled: true, allowPty: true });
    const key = await seedKey(h, ["terminal:pty"], { kind: "mcp" });
    const denied = await tool(h, key.secret, "pty_open", { serverId: B });
    expect(denied.isError).toBe(true);
    expect(denied.text).toBe("Error 403: Una persona debe permitir antes la terminal completa de esta clave en este servidor");
    grantPty(h, key.id, B);
    for (const args of [{ serverId: B, confirm: true }, { serverId: B, cols: 80, rows: 24, confirm: true }, { serverId: B, mode: "pty" }]) {
      expect((await tool(h, key.secret, "pty_open", args)).text, JSON.stringify(args)).toMatch(/^Argumentos no válidos: /);
    }
    expect(conn.received()).toEqual([]);
    // Una clave solo con terminal:readonly no ve las herramientas PTY (ni existen para ella).
    const readonly = await seedKey(h, ["terminal:readonly"], { kind: "mcp" });
    grantPty(h, readonly.id, B);
    expect((await tool(h, readonly.secret, "pty_open", { serverId: B })).errorCode).toBe(-32602);
    expect(conn.received()).toEqual([]);
  });

  it("la sesión abierta por una clave MCP no la usa otra clave MCP, ni una clave de API por REST", async () => {
    const mcp = await side("mcp");
    const opened = await tool(mcp.h, mcp.key.secret, "pty_open", { serverId: B });
    const sid = String((JSON.parse(opened.text) as Record<string, unknown>)["sessionId"]);
    mcp.conn.clear();
    const otherMcp = await seedKey(mcp.h, ["terminal:pty"], { kind: "mcp" });
    const otherApi = await seedKey(mcp.h, ["terminal:pty"], { kind: "api" });
    grantPty(mcp.h, otherMcp.id, B);
    grantPty(mcp.h, otherApi.id, B);
    for (const name of ["pty_write", "pty_read", "pty_close"]) {
      const reply = await tool(mcp.h, otherMcp.secret, name, { serverId: B, sessionId: sid, ...(name === "pty_write" ? { input: "id\r" } : {}) });
      expect(reply.text, name).toBe("Error 404: No existe la sesión de terminal");
    }
    expect((await withKey(mcp.h, otherApi.secret, "POST", inputPath(B, sid), { input: "id\r" })).status).toBe(404);
    // Ni la propia clave MCP puede usarla por REST: su tipo solo vale en /mcp.
    expect((await withKey(mcp.h, mcp.key.secret, "POST", inputPath(B, sid), { input: "id\r" })).status).toBe(403);
    expect(mcp.conn.received()).toEqual([]);
  });
});
