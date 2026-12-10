// La auditoría de las claves de agente (fase 10) debe verse en el panel: el cliente descarta las
// entradas cuyo tipo no conoce, así que cada tipo nuevo del Worker tiene que estar en su lista.
import { describe, expect, it } from "vitest";
import { parseAuditList } from "../../src/lib/api-client";

const KEY_KINDS = ["key.create", "key.revoke", "key.pty.grant", "key.pty.revoke", "key.reject"] as const;

describe("auditoría de claves de agente en el cliente", () => {
  it.each(KEY_KINDS)("conserva las entradas de tipo %s", (kind) => {
    const entry = {
      id: "a-1",
      buildingId: "hermes-local",
      sessionId: null,
      actor: "key:k-1",
      kind,
      mode: kind.startsWith("key.pty") ? "pty" : null,
      detail: "clave=k-1",
      createdAt: "2026-12-09T12:00:00.000Z",
    };
    expect(parseAuditList([entry])).toEqual([entry]);
  });

  it("sigue descartando un tipo desconocido", () => {
    const entry = { id: "a-2", buildingId: "hermes-local", sessionId: null, actor: "x", kind: "key.unknown", mode: null, detail: null, createdAt: "2026-12-09T12:00:00.000Z" };
    expect(parseAuditList([entry])).toEqual([]);
  });
});
