// Reglas puras de la terminal (worker/src/terminal.ts): reconstrucción de líneas para la
// auditoría de la PTY, validación de mensajes del navegador y compuertas de modo.
import { describe, expect, it } from "vitest";
import {
  EMPTY_LINE_MARKER,
  feedLine,
  flushLine,
  isReadonlyCommand,
  MAX_AUDIT_LINE,
  MAX_INPUT_BYTES,
  newLineState,
  parseTerminalClientMessage,
  ptyOpenError,
  UNRELIABLE_LINE_MARKER,
} from "../../worker/src/terminal";
import { bytesToBase64 } from "../../worker/src/crypto";

const enc = new TextEncoder();
const bytes = (text: string): Uint8Array => enc.encode(text);

/** Teclea varios trozos (como llegan por el WebSocket) y devuelve todas las líneas. */
function type(...chunks: Array<string | Uint8Array>): { lines: string[]; pending: string | null } {
  const state = newLineState();
  const lines: string[] = [];
  for (const chunk of chunks) lines.push(...feedLine(state, typeof chunk === "string" ? bytes(chunk) : chunk));
  return { lines, pending: flushLine(state) };
}

describe("reconstrucción de líneas (auditoría de la PTY)", () => {
  it("Enter (\\r) cierra la línea; \\r\\n cuenta una vez; las líneas vacías TAMBIÉN se auditan (T10)", () => {
    expect(type("uptime\r").lines).toEqual(["uptime"]);
    expect(type("ls\r\n", "\r", "   \r", "pwd\n").lines).toEqual(["ls", `${EMPTY_LINE_MARKER} teclas: "\\r"`, `${EMPTY_LINE_MARKER} teclas: "   \\r"`, "pwd"]);
  });
  it("une trozos partidos y separa un pegado de varias líneas", () => {
    expect(type("ech", "o agents-", "city-ok\r").lines).toEqual(["echo agents-city-ok"]);
    expect(type("a\rb\rc").lines).toEqual(["a", "b"]);
  });
  it("aplica retroceso (DEL y BS); Ctrl-U y Ctrl-W se reconstruyen pero quedan marcados con sus teclas (T10)", () => {
    expect(type("lss\x7f -la\r").lines).toEqual(["ls -la"]);
    expect(type("cat\x08\x08\x08pwd\r").lines).toEqual(["pwd"]);
    expect(type("rm -rf /\x15echo seguro\r").lines).toEqual([`${UNRELIABLE_LINE_MARKER} texto≈"echo seguro" teclas: "rm -rf /\\x15echo seguro\\r"`]);
    expect(type("git push --force\x17--dry-run\r").lines).toEqual([`${UNRELIABLE_LINE_MARKER} texto≈"git push --dry-run" teclas: "git push --force\\x17--dry-run\\r"`]);
  });
  it("Ctrl-C y Ctrl-D quedan registrados", () => {
    expect(type("rm -rf /tmp/x\x03").lines).toEqual(["rm -rf /tmp/x^C"]);
    expect(type("\x04").lines).toEqual(["^D"]);
  });
  it("las secuencias de escape no entran en el texto, pero marcan la línea y dejan sus teclas (T10)", () => {
    expect(type("\x1b[A\x1b[B\x1bOA", "docker ps\r").lines).toEqual([`${UNRELIABLE_LINE_MARKER} texto≈"docker ps" teclas: "\\e[A\\e[B\\eOAdocker ps\\r"`]);
    expect(type("\x1b[200~echo hola\x1b[201~\r").lines).toEqual([`${UNRELIABLE_LINE_MARKER} texto≈"echo hola" teclas: "\\e[200~echo hola\\e[201~\\r"`]);
    expect(type("\x1b]0;titulo\x07df -h\r").lines).toEqual([`${UNRELIABLE_LINE_MARKER} texto≈"df -h" teclas: "\\e]0;titulo\\x07df -h\\r"`]);
    expect(type("\x1b[1;5", "Cfree -m\r").lines).toEqual([`${UNRELIABLE_LINE_MARKER} texto≈"free -m" teclas: "\\e[1;5Cfree -m\\r"`]);
  });
  it("UTF-8 partido entre mensajes se recompone; el retroceso borra un carácter entero", () => {
    const n = bytes("ñ"); // 2 bytes
    expect(type(bytes("echo "), n.slice(0, 1), n.slice(1), bytes("\r")).lines).toEqual(["echo ñ"]);
    expect(type("echo ñ🚀\x7f\r").lines).toEqual(["echo ñ"]);
  });
  it("limita la longitud (cabeza + … + cola, teclas por trozos) y lo pendiente sin Enter se recupera al cerrar", () => {
    const lines = type("x".repeat(MAX_AUDIT_LINE + 50) + "\r").lines;
    const last = lines[lines.length - 1] ?? "";
    expect(lines.length).toBeGreaterThan(1); // un trozo de teclas crudas antes del Enter
    expect(last).toContain(UNRELIABLE_LINE_MARKER);
    expect(last).toContain(`texto≈"${"x".repeat(200)}…${"x".repeat(100)}"`);
    expect(type("sudo reboot").pending).toBe("sudo reboot");
    expect(type("uptime\r").pending).toBeNull();
  });
  it("el estado cabe holgado en el adjunto del socket (máx. 2 KB)", () => {
    const state = newLineState();
    feedLine(state, bytes("\"\\".repeat(MAX_AUDIT_LINE)));
    expect(JSON.stringify(state).length).toBeLessThan(1500);
  });
});

describe("parseTerminalClientMessage", () => {
  it("acepta los cinco mensajes del protocolo", () => {
    expect(parseTerminalClientMessage('{"type":"term.open","mode":"readonly","cols":80,"rows":24}')).toEqual({ type: "term.open", mode: "readonly", cols: 80, rows: 24 });
    expect(parseTerminalClientMessage('{"type":"term.open","mode":"pty","cols":120,"rows":40,"confirm":true}')).toEqual({
      type: "term.open",
      mode: "pty",
      cols: 120,
      rows: 40,
      confirm: true,
    });
    expect(parseTerminalClientMessage('{"type":"term.exec","command":"uptime"}')).toEqual({ type: "term.exec", command: "uptime" });
    expect(parseTerminalClientMessage(JSON.stringify({ type: "term.input", b64: bytesToBase64(bytes("ls\r")) }))?.type).toBe("term.input");
    expect(parseTerminalClientMessage('{"type":"term.resize","cols":100,"rows":30}')).toEqual({ type: "term.resize", cols: 100, rows: 30 });
    expect(parseTerminalClientMessage('{"type":"term.close"}')).toEqual({ type: "term.close" });
  });
  it.each([
    ["no es JSON", "{"],
    ["tipo desconocido", '{"type":"term.sudo"}'],
    ["modo inválido", '{"type":"term.open","mode":"root","cols":80,"rows":24}'],
    ["columnas 0", '{"type":"term.open","mode":"readonly","cols":0,"rows":24}'],
    ["filas > 500", '{"type":"term.open","mode":"readonly","cols":80,"rows":501}'],
    ["confirm no booleano", '{"type":"term.open","mode":"pty","cols":80,"rows":24,"confirm":"yes"}'],
    ["comando no texto", '{"type":"term.exec","command":["uptime"]}'],
    ["base64 inválido", '{"type":"term.input","b64":"%%%"}'],
    ["entrada vacía", '{"type":"term.input","b64":""}'],
    ["entrada enorme", JSON.stringify({ type: "term.input", b64: bytesToBase64(new Uint8Array(MAX_INPUT_BYTES + 1)) })],
  ])("rechaza %s", (_name, raw) => {
    expect(parseTerminalClientMessage(raw)).toBeNull();
  });
});

describe("compuertas de modo", () => {
  it("PTY exige terminal habilitada Y confirmación explícita", () => {
    expect(ptyOpenError(false, true)).toContain("deshabilitada");
    expect(ptyOpenError(true, undefined)).toContain("confirmación");
    expect(ptyOpenError(true, false)).toContain("confirmación");
    expect(ptyOpenError(true, true)).toBeNull();
  });
  it("solo lectura: comparación EXACTA con la allowlist", () => {
    expect(isReadonlyCommand("uptime")).toBe(true);
    expect(isReadonlyCommand("ps aux --sort=-%cpu | head -n 15")).toBe(true);
    for (const bad of ["uptime ", "uptime; id", "UPTIME", "df -h && rm -rf /", "", 42, null]) {
      expect(isReadonlyCommand(bad)).toBe(false);
    }
  });
});
