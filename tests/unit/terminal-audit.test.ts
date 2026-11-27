// B2 y A5 (T10): CADA Enter de la PTY queda auditado. Si la línea no se puede reconstruir con
// fiabilidad (historial, Ctrl-U/Y/W/R, Tab, escapes, pegado entre corchetes) o está vacía, la
// entrada lleva una marca y las TECLAS CRUDAS desde el Enter anterior. El parser de escapes
// termina en CR/LF y tras un límite de bytes. Secuencias reales del verificador (T9).
import { describe, expect, it } from "vitest";
import * as terminal from "../../worker/src/terminal";
import { feedLine, flushLine, newLineState, type LineState } from "../../worker/src/terminal";

const UNRELIABLE = "[línea no reconstruible]";
const EMPTY = "[línea vacía]";
const enc = new TextEncoder();

function type(...chunks: string[]): { lines: string[]; pending: string | null; state: LineState } {
  const state = newLineState();
  const lines: string[] = [];
  for (const chunk of chunks) lines.push(...feedLine(state, enc.encode(chunk)));
  return { lines, pending: flushLine(state), state };
}

describe("B2: cada Enter se audita; lo no reconstruible lleva marca + teclas crudas", () => {
  it("un \\n suelto que llega en otro mensaje tras un \\r es otro Enter (recheck aviso 1)", () => {
    // Ctrl-V cita el \r (bash no acepta la línea) y el \n del mensaje siguiente la ejecuta.
    const { lines } = type("touch /tmp/r10 #\x16\r", "\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(String.raw`\n`);
  });
  it("ESC + \\r + \\n en el mismo mensaje: el \\r no acepta la línea y el \\n se audita", () => {
    const { lines } = type("touch /tmp/r11\x1b\r\n");
    expect(lines).toHaveLength(2);
  });
  it("\\r\\n normal en el mismo mensaje sigue contando como un solo Enter", () => {
    const { lines } = type("echo hola\r\n");
    expect(lines).toEqual(["echo hola"]);
  });
  it("↑ + Enter (historial): entrada marcada con las teclas \\e[A\\r", () => {
    const { lines } = type("\x1b[A", "\r");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(UNRELIABLE);
    expect(lines[0]).toContain(String.raw`\e[A\r`);
  });

  it("touch X ^U ^Y Enter (cortar y pegar): marca + 'touch X' en las teclas", () => {
    const { lines } = type("touch /tmp/no-audit-1\x15\x19\r");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(UNRELIABLE);
    expect(lines[0]).toContain(String.raw`touch /tmp/no-audit-1\x15\x19\r`);
  });

  it("ESC ] en un mensaje y 'touch Y⏎' en el siguiente: el OSC termina en el Enter y se audita", () => {
    const { lines, state } = type("\x1b]", "touch /tmp/no-audit-2\r");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(UNRELIABLE);
    expect(lines[0]).toContain("touch /tmp/no-audit-2");
    expect(state.esc).toBe(0);
  });

  it("ESC ] seguido de varios comandos: el estado de escape no se arrastra (uno por Enter)", () => {
    const { lines } = type("\x1b]", "id\r", "whoami\r", "uname -a\r");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe("whoami");
    expect(lines[2]).toBe("uname -a");
  });

  it("pegado entre corchetes con un salto de línea dentro: ambos comandos quedan auditados", () => {
    const { lines } = type("\x1b[200~echo pegado\rtouch /tmp/no-audit-3\x1b[201~", "\r");
    expect(lines).toHaveLength(2);
    expect(lines.every((l) => l.includes(UNRELIABLE))).toBe(true);
    expect(lines[0]).toContain("echo pegado");
    expect(lines[1]).toContain("touch /tmp/no-audit-3");
    expect(lines[1]).toContain(String.raw`\e[201~\r`);
  });

  it("Ctrl-R (búsqueda en el historial), Tab, Ctrl-W y Ctrl-O se marcan", () => {
    expect(type("\x12touch\r").lines[0]).toContain(UNRELIABLE);
    expect(type("ls /et\t\r").lines[0]).toContain(UNRELIABLE);
    expect(type("git push --force\x17--dry-run\r").lines[0]).toContain(UNRELIABLE);
    // Ctrl-O (operate-and-get-next) ejecuta la línea como un Enter.
    const ctrlO = type("touch /tmp/o\x0f");
    expect(ctrlO.lines).toHaveLength(1);
    expect(ctrlO.lines[0]).toContain("touch /tmp/o");
  });

  it("un Enter vacío también se audita (con marca y teclas)", () => {
    const { lines } = type("\r");
    expect(lines).toEqual([`${EMPTY} teclas: "\\r"`]);
  });

  it("las líneas limpias siguen auditándose tal cual; \\r\\n cuenta una vez", () => {
    expect(type("ls -la\r").lines).toEqual(["ls -la"]);
    expect(type("lss\x7f -la\r").lines).toEqual(["ls -la"]);
    expect(type("ls\r\n", "pwd\n").lines).toEqual(["ls", "pwd"]);
  });

  it("una secuencia de escape termina tras un límite de bytes (no se traga el resto)", () => {
    // 100 bytes de parámetros CSI (> límite de 64) y luego un comando, todo en < 1 trozo crudo.
    const { lines, state } = type("\x1b[" + "1".repeat(100) + " rm -rf /tmp/x\r");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(UNRELIABLE);
    // La reconstrucción (no solo las teclas crudas) recupera el comando tras el límite.
    expect(lines[0]).toMatch(/texto≈"1+ rm -rf \/tmp\/x"/);
    expect(state.esc).toBe(0);
    // Una cadena OSC sin terminar tampoco se arrastra: tras el límite el parser vuelve a 0.
    const osc = newLineState();
    feedLine(osc, enc.encode("\x1b]" + "x".repeat(100)));
    expect(osc.esc).toBe(0);
  });

  it("teclas largas sin Enter: se auditan por trozos y nada queda oculto en medio", () => {
    const input = "x".repeat(250) + ";touch /tmp/EVIL;" + "y".repeat(300) + "\r";
    const { lines } = type(input);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("\n")).toContain("touch /tmp/EVIL");
    expect(lines[lines.length - 1]).toContain(UNRELIABLE);
  });

  it("la entrada SIEMPRE se audita antes de reenviarse; si la auditoría falla, no se reenvía", async () => {
    const auditThenForward = (terminal as Record<string, unknown>)["auditThenForward"];
    expect(typeof auditThenForward).toBe("function");
    const fn = auditThenForward as (s: LineState, b: Uint8Array, a: (d: string) => Promise<void>, f: () => void) => Promise<void>;
    const order: string[] = [];
    await fn(newLineState(), enc.encode("\x1b[A\r"), async (d) => void order.push(`audit:${d}`), () => void order.push("forward"));
    expect(order).toHaveLength(2);
    expect(order[0]).toContain(`audit:${UNRELIABLE}`);
    expect(order[1]).toBe("forward");
    let forwarded = false;
    await expect(
      fn(newLineState(), enc.encode("touch /tmp/x\r"), async () => Promise.reject(new Error("D1 caída")), () => {
        forwarded = true;
      }),
    ).rejects.toThrow("D1 caída");
    expect(forwarded).toBe(false);
  });

  it("el estado (con teclas crudas) cabe en el adjunto del socket (máx. 2 KB)", () => {
    const state = newLineState();
    feedLine(state, enc.encode("\x1b[A" + "ñ\"\\".repeat(150)));
    expect(enc.encode(JSON.stringify(state)).length).toBeLessThan(1300);
  });
});

describe("A5: la línea auditada siempre deja ver el comando", () => {
  it("300 espacios delante no esconden el comando", () => {
    const { lines } = type(" ".repeat(300) + "rm -rf /tmp/Z\r");
    expect(lines[lines.length - 1]).toContain("rm -rf /tmp/Z");
  });
  it("una línea larga conserva cabeza y cola (primeros 200 + … + últimos 100)", () => {
    const { lines } = type("echo " + "x".repeat(400) + " && rm -rf /tmp/Z\r");
    const last = lines[lines.length - 1] ?? "";
    expect(last).toContain("echo xxx");
    expect(last).toContain("…");
    expect(last).toContain("&& rm -rf /tmp/Z");
  });
  it("lo pendiente sin Enter al cerrar también conserva el comando", () => {
    expect(type("  sudo reboot").pending).toBe("sudo reboot");
    expect(type("uptime\r").pending).toBeNull();
  });
});
