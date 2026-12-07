// Pruebas de la terminal web (Fase 3, S1): base64/UTF-8, allowlist, validación de mensajes,
// cliente de sesión con un WebSocket falso y errores de la API REST en español.
import { describe, expect, it } from "vitest";
import { READONLY_COMMANDS, type TerminalClientMessage } from "../../src/lib/protocol";
import {
  ApiError,
  SESSION_INVALID_MESSAGE,
  describeHttpError,
  fetchAuditLog,
  parseAuditList,
  parseConnectorTokenResponse,
  requestConnectorToken,
  setTerminalEnabled,
} from "../../src/lib/api-client";
import {
  base64ToBytes,
  bytesToBase64,
  clampTerminalSize,
  decodeUtf8Base64,
  describeIdleTimeout,
  encodeUtf8Base64,
  matchReadonlyCommand,
  normalizeCommand,
  openTerminalSession,
  parseTerminalFrame,
  parseTerminalServerMessage,
  terminalSocketUrl,
  type SocketLike,
  type TerminalSessionStatus,
} from "../../src/lib/terminal-client";

const AT = "2026-11-26T12:00:00.000Z";

describe("base64 + UTF-8", () => {
  it("ida y vuelta con acentos, eñes, emoji y caracteres de control", () => {
    for (const text of ["uptime\r", "día · señal ñ", "load 0,42 🚀", "\u001b[31mrojo\u001b[0m", ""]) {
      expect(decodeUtf8Base64(encodeUtf8Base64(text))).toBe(text);
    }
  });

  it("codifica UTF-8 real (no Latin-1)", () => {
    expect(encodeUtf8Base64("ñ")).toBe("w7E=");
    expect(encodeUtf8Base64("€")).toBe("4oKs");
    expect(Array.from(base64ToBytes("4oKs") ?? [])).toEqual([0xe2, 0x82, 0xac]);
  });

  it("bytes arbitrarios (binario) sobreviven", () => {
    const bytes = new Uint8Array(256).map((_, i) => i);
    expect(Array.from(base64ToBytes(bytesToBase64(bytes)) ?? [])).toEqual(Array.from(bytes));
  });

  it("rechaza base64 inválido sin lanzar", () => {
    expect(base64ToBytes("no es base64!")).toBeNull();
    expect(base64ToBytes("abcde")).toBeNull();
    expect(decodeUtf8Base64("%%%")).toBeNull();
    expect(base64ToBytes("")).toEqual(new Uint8Array(0));
  });
});

describe("allowlist de solo lectura", () => {
  it("acepta exactamente los comandos de READONLY_COMMANDS", () => {
    for (const cmd of READONLY_COMMANDS) expect(matchReadonlyCommand(cmd)).toBe(cmd);
  });

  it("normaliza espacios pero no reescribe el comando", () => {
    expect(normalizeCommand("  df    -h ")).toBe("df -h");
    expect(matchReadonlyCommand("  df    -h ")).toBe("df -h");
    expect(matchReadonlyCommand("ps aux  --sort=-%cpu |  head -n 15")).toBe("ps aux --sort=-%cpu | head -n 15");
  });

  it("rechaza todo lo demás: variantes, encadenados e inyección", () => {
    for (const cmd of [
      "rm -rf /",
      "uptime; rm -rf /",
      "uptime && whoami",
      "UPTIME",
      "df -h /",
      "docker ps -a",
      "uptime\nwhoami",
      "$(uptime)",
      "",
    ]) {
      expect(matchReadonlyCommand(cmd)).toBeNull();
    }
  });

  it("si el servidor anuncia su allowlist, el comando debe estar en las dos", () => {
    expect(matchReadonlyCommand("uptime", ["uptime", "df -h"])).toBe("uptime");
    expect(matchReadonlyCommand("docker ps", ["uptime"])).toBeNull();
    // Un servidor que amplíe la lista no habilita comandos fuera de READONLY_COMMANDS.
    expect(matchReadonlyCommand("bash", ["bash", "uptime"])).toBeNull();
  });
});

describe("parseTerminalServerMessage", () => {
  it("acepta los cuatro mensajes del contrato", () => {
    expect(
      parseTerminalServerMessage({ type: "term.ready", sessionId: "s1", mode: "readonly", allowlist: ["uptime"], idleTimeoutSec: 600 }),
    ).toEqual({ type: "term.ready", sessionId: "s1", mode: "readonly", allowlist: ["uptime"], idleTimeoutSec: 600 });
    expect(parseTerminalServerMessage({ type: "term.output", b64: "aG9sYQ==" })).toEqual({ type: "term.output", b64: "aG9sYQ==" });
    expect(parseTerminalServerMessage({ type: "term.exit", code: 0, reason: "cerrada" })).toEqual({
      type: "term.exit",
      code: 0,
      reason: "cerrada",
    });
    expect(parseTerminalServerMessage({ type: "term.exit", code: null, reason: "inactividad" })).toMatchObject({ code: null });
    expect(parseTerminalServerMessage({ type: "term.error", message: "no permitido" })).toEqual({
      type: "term.error",
      message: "no permitido",
    });
  });

  it("descarta formas inválidas", () => {
    const invalid: unknown[] = [
      null,
      "texto",
      [],
      { type: "term.ready", sessionId: "", mode: "readonly", allowlist: [], idleTimeoutSec: 600 },
      { type: "term.ready", sessionId: "s", mode: "root", allowlist: [], idleTimeoutSec: 600 },
      { type: "term.ready", sessionId: "s", mode: "pty", allowlist: [1], idleTimeoutSec: 600 },
      { type: "term.ready", sessionId: "s", mode: "pty", allowlist: [], idleTimeoutSec: -1 },
      { type: "term.output", b64: "no base64!" },
      { type: "term.output" },
      { type: "term.exit", code: 1.5, reason: "x" },
      { type: "term.exit", code: 0 },
      { type: "term.error", message: 42 },
      { type: "term.input", b64: "aG9sYQ==" },
    ];
    for (const value of invalid) expect(parseTerminalServerMessage(value)).toBeNull();
  });

  it("parseTerminalFrame: JSON roto o binario → null", () => {
    expect(parseTerminalFrame("{roto")).toBeNull();
    expect(parseTerminalFrame(new Uint8Array([1, 2]))).toBeNull();
    expect(parseTerminalFrame(JSON.stringify({ type: "term.error", message: "x" }))).toEqual({ type: "term.error", message: "x" });
  });
});

describe("utilidades", () => {
  it("terminalSocketUrl hereda ws/wss y codifica el id", () => {
    expect(terminalSocketUrl("hermes-local", { protocol: "https:", host: "agents.example" })).toBe(
      "wss://agents.example/ws/terminal?buildingId=hermes-local",
    );
    expect(terminalSocketUrl("a b&c", { protocol: "http:", host: "localhost:4321" })).toBe(
      "ws://localhost:4321/ws/terminal?buildingId=a%20b%26c",
    );
    expect(terminalSocketUrl("x", { protocol: "https:", host: "h" }, "http://localhost:8787/")).toBe(
      "ws://localhost:8787/ws/terminal?buildingId=x",
    );
  });

  it("clampTerminalSize acota y redondea", () => {
    expect(clampTerminalSize(0, 0)).toEqual({ cols: 2, rows: 1 });
    expect(clampTerminalSize(Number.NaN, Number.POSITIVE_INFINITY)).toEqual({ cols: 80, rows: 24 });
    expect(clampTerminalSize(120.4, 33.6)).toEqual({ cols: 120, rows: 34 });
    expect(clampTerminalSize(9999, 9999)).toEqual({ cols: 500, rows: 200 });
  });

  it("describeIdleTimeout en español", () => {
    expect(describeIdleTimeout(600)).toBe("10 min");
    expect(describeIdleTimeout(45)).toBe("45 s");
    expect(describeIdleTimeout(5400)).toBe("1 h 30 min");
    expect(describeIdleTimeout(0)).toBe("sin límite");
  });
});

/* ------------------------------------------------------------------ */
/* Cliente con WebSocket falso                                          */
/* ------------------------------------------------------------------ */

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: TerminalClientMessage[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as TerminalClientMessage);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

function setup(mode: "readonly" | "pty", confirm?: boolean) {
  const socket = new FakeSocket();
  const statuses: TerminalSessionStatus[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const exits: [number | null, string][] = [];
  const client = openTerminalSession({
    url: "ws://test/ws/terminal?buildingId=b1",
    mode,
    cols: 100,
    rows: 30,
    ...(confirm === undefined ? {} : { confirm }),
    createSocket: () => socket,
    onStatus: (s) => statuses.push(s),
    onOutput: (bytes) => output.push(new TextDecoder().decode(bytes)),
    onError: (m) => errors.push(m),
    onExit: (code, reason) => exits.push([code, reason]),
  });
  return { socket, client, statuses, output, errors, exits };
}

describe("openTerminalSession", () => {
  it("readonly: term.open sin confirm, exec solo de la allowlist, salida decodificada y cierre", () => {
    const { socket, client, statuses, output } = setup("readonly");
    socket.open();
    expect(socket.sent[0]).toEqual({ type: "term.open", mode: "readonly", cols: 100, rows: 30 });

    // Antes de term.ready no se envía nada.
    expect(client.exec("uptime")).toMatchObject({ ok: false, reason: "not-ready" });
    socket.receive({ type: "term.ready", sessionId: "s-1", mode: "readonly", allowlist: [...READONLY_COMMANDS], idleTimeoutSec: 600 });
    expect(client.getStatus()).toBe("ready");
    expect(client.getSession()?.sessionId).toBe("s-1");

    expect(client.exec("rm -rf /")).toMatchObject({ ok: false, reason: "not-allowed" });
    expect(client.exec(" uptime ")).toEqual({ ok: true, command: "uptime" });
    expect(socket.sent.filter((m) => m.type === "term.exec")).toEqual([{ type: "term.exec", command: "uptime" }]);
    // En solo lectura no hay input crudo.
    expect(client.input("ls\r")).toBe(false);

    socket.receive({ type: "term.output", b64: encodeUtf8Base64(" 12:00:01 up 3 días\n") });
    expect(output).toEqual([" 12:00:01 up 3 días\n"]);

    client.close();
    expect(socket.sent.at(-1)).toEqual({ type: "term.close" });
    expect(socket.closed).toBe(true);
    expect(statuses).toEqual(["opening", "ready", "closed"]);
    // Idempotente.
    client.close();
    expect(socket.sent.filter((m) => m.type === "term.close")).toHaveLength(1);
  });

  it("pty sin confirmación explícita: no abre ningún socket", async () => {
    let created = 0;
    const errors: string[] = [];
    const client = openTerminalSession({
      url: "ws://test",
      mode: "pty",
      cols: 80,
      rows: 24,
      createSocket: () => {
        created += 1;
        return new FakeSocket();
      },
      onError: (m) => errors.push(m),
    });
    await Promise.resolve();
    expect(created).toBe(0);
    expect(client.getStatus()).toBe("closed");
    expect(errors[0]).toMatch(/confirmación/);
  });

  it("pty confirmado: confirm=true, teclas en base64 UTF-8 y resize tras ready", () => {
    const { socket, client } = setup("pty", true);
    socket.open();
    expect(socket.sent[0]).toEqual({ type: "term.open", mode: "pty", cols: 100, rows: 30, confirm: true });
    client.resize(120, 40); // durante la apertura: se guarda
    expect(socket.sent).toHaveLength(1);
    socket.receive({ type: "term.ready", sessionId: "p-1", mode: "pty", allowlist: [], idleTimeoutSec: 600 });
    expect(socket.sent[1]).toEqual({ type: "term.resize", cols: 120, rows: 40 });
    expect(client.input("ls ñ\r")).toBe(true);
    const input = socket.sent[2];
    expect(input?.type).toBe("term.input");
    if (input?.type === "term.input") expect(decodeUtf8Base64(input.b64)).toBe("ls ñ\r");
    // exec no existe en el PTY.
    expect(client.exec("uptime")).toMatchObject({ ok: false, reason: "wrong-mode" });
    // Mismo tamaño → no se reenvía.
    client.resize(120, 40);
    expect(socket.sent.filter((m) => m.type === "term.resize")).toHaveLength(1);
  });

  it("un term.ready con otro modo se rechaza y cierra la sesión", () => {
    const { socket, client, errors } = setup("readonly");
    socket.open();
    socket.receive({ type: "term.ready", sessionId: "x", mode: "pty", allowlist: [], idleTimeoutSec: 600 });
    expect(client.getStatus()).toBe("closed");
    expect(errors[0]).toMatch(/modo/);
    expect(socket.sent.at(-1)).toEqual({ type: "term.close" });
  });

  it("term.exit y term.error llegan a los callbacks; cierre de red antes de ready → error", () => {
    const a = setup("readonly");
    a.socket.open();
    a.socket.receive({ type: "term.ready", sessionId: "s", mode: "readonly", allowlist: ["uptime"], idleTimeoutSec: 60 });
    a.socket.receive({ type: "term.error", message: "Comando no permitido" });
    a.socket.receive({ type: "term.exit", code: null, reason: "inactividad" });
    expect(a.errors).toEqual(["Comando no permitido"]);
    expect(a.exits).toEqual([[null, "inactividad"]]);
    expect(a.client.getStatus()).toBe("closed");

    const b = setup("readonly");
    b.socket.onclose?.({ code: 1006, reason: "" });
    expect(b.errors[0]).toMatch(/1006/);
    expect(b.client.getStatus()).toBe("closed");
  });

  it("ignora mensajes mal formados", () => {
    const { socket, client, output } = setup("readonly");
    socket.open();
    socket.onmessage?.({ data: "{roto" });
    socket.receive({ type: "term.output", b64: "%%%" });
    expect(output).toEqual([]);
    expect(client.getStatus()).toBe("opening");
  });
});

/* ------------------------------------------------------------------ */
/* api-client: validación y errores en español                          */
/* ------------------------------------------------------------------ */

function fakeFetch(status: number, body: unknown, seen: { url: string; init: RequestInit | undefined }[] = []): typeof fetch {
  return async (input, init) => {
    seen.push({ url: String(input), init });
    return new Response(body === undefined ? "" : JSON.stringify(body), { status });
  };
}

describe("api-client", () => {
  it("401 siempre es 'Sesión no válida (Cloudflare Access)'", async () => {
    expect(describeHttpError(401, "otra cosa")).toBe(SESSION_INVALID_MESSAGE);
    await expect(requestConnectorToken("b1", { fetchImpl: fakeFetch(401, { error: "x" }) })).rejects.toThrow(
      SESSION_INVALID_MESSAGE,
    );
  });

  it("usa el texto del Worker en 4xx y en 502/503; un 500 se queda genérico", () => {
    expect(describeHttpError(409, "Ya hay un connector activo")).toBe("Ya hay un connector activo");
    expect(describeHttpError(500, "stack interno")).toBe("Error del servidor (500)");
    expect(describeHttpError(503, "terminal deshabilitada: falta AES_KEY")).toBe("terminal deshabilitada: falta AES_KEY");
    expect(describeHttpError(0)).toBe("Sin conexión con el servidor");
  });

  it("token: POST JSON con credenciales y respuesta validada", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const body = { token: "t0k", expiresAt: AT, installCommand: "curl … | sh -s -- --token t0k" };
    const out = await requestConnectorToken("hermes-local", { fetchImpl: fakeFetch(200, body, seen) });
    expect(out).toEqual(body);
    expect(seen[0]?.url).toBe("/api/connectors/token");
    expect(seen[0]?.init?.method).toBe("POST");
    expect(seen[0]?.init?.credentials).toBe("same-origin");
    expect(seen[0]?.init?.body).toBe(JSON.stringify({ buildingId: "hermes-local" }));
    await expect(requestConnectorToken("b", { fetchImpl: fakeFetch(200, { token: "x" }) })).rejects.toBeInstanceOf(ApiError);
    expect(parseConnectorTokenResponse({ token: "t", expiresAt: "ayer", installCommand: "x" })).toBeNull();
  });

  it("terminal: PATCH con { enabled } y connector devuelto (directo o envuelto)", async () => {
    const connector = { id: "c1", status: "online", version: "0.3.0", hostname: "h", lastHeartbeatAt: AT, terminalEnabled: true };
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    expect(await setTerminalEnabled("b 1", true, { fetchImpl: fakeFetch(200, { connector }, seen) })).toEqual(connector);
    expect(seen[0]?.url).toBe("/api/buildings/b%201/terminal");
    expect(seen[0]?.init?.method).toBe("PATCH");
    expect(await setTerminalEnabled("b", false, { fetchImpl: fakeFetch(200, { ok: true }) })).toBeNull();
  });

  it("auditoría: filtra entradas inválidas y acepta { entries }", async () => {
    const good = {
      id: "a1",
      buildingId: "b1",
      sessionId: "s1",
      actor: "dev",
      kind: "command",
      mode: "readonly",
      detail: "uptime",
      createdAt: AT,
    };
    const bad = { ...good, id: "a2", kind: "hack" };
    expect(parseAuditList([good, bad])).toEqual([good]);
    expect(parseAuditList({ entries: [good] })).toEqual([good]);
    expect(parseAuditList({ nope: true })).toBeNull();
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    expect(await fetchAuditLog("b1", 20, { fetchImpl: fakeFetch(200, [good], seen) })).toEqual([good]);
    expect(seen[0]?.url).toBe("/api/audit?buildingId=b1&limit=20");
  });

  it("fallo de red → ApiError status 0", async () => {
    const failing: typeof fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    await expect(fetchAuditLog("b1", 20, { fetchImpl: failing })).rejects.toMatchObject({ status: 0, message: "Sin conexión con el servidor" });
  });
});
