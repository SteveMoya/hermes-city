// La allowlist de solo lectura existe en tres sitios y debe ser idéntica: src/lib/protocol.ts
// (fuente), el Worker (worker/src/terminal.ts la importa de ahí) y el connector Go
// (connector/exec.go, ReadonlyCommands). connector/exec_test.go hace la comprobación inversa.
import { describe, expect, it } from "vitest";
import goSource from "../../connector/exec.go?raw";
import { READONLY_COMMANDS } from "../../src/lib/protocol";
import { isReadonlyCommand } from "../../worker/src/terminal";

/** Extrae los literales de `var ReadonlyCommands = []string{ … }` del código Go. */
function goAllowlist(source: string): string[] {
  const block = /var ReadonlyCommands = \[\]string\{([\s\S]*?)\n\}/.exec(source)?.[1];
  if (block === undefined) throw new Error("ReadonlyCommands no encontrado en connector/exec.go");
  return [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1] ?? ""}"`) as string);
}

describe("allowlist de solo lectura sincronizada", () => {
  it("connector/exec.go == READONLY_COMMANDS (mismo orden)", () => {
    expect(goAllowlist(goSource)).toEqual([...READONLY_COMMANDS]);
  });
  it("el Worker acepta exactamente esas entradas", () => {
    for (const command of READONLY_COMMANDS) expect(isReadonlyCommand(command)).toBe(true);
    expect(isReadonlyCommand("bash")).toBe(false);
  });
});
