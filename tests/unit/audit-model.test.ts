// Lógica pura de la vista «Auditoría»: etiquetas en español, búsqueda en el cliente y servidor inicial.
import { describe, expect, it } from "vitest";
import { AUDIT_KIND_LABELS, auditKindLabel, filterAuditEntries, formatAuditTime, initialAuditBuilding } from "../../src/components/admin/audit-model";
import type { AuditEntry } from "../../src/lib/protocol";

function entry(id: string, over: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id,
    buildingId: "srv-1",
    sessionId: null,
    actor: "admin@example.com",
    kind: "command",
    mode: null,
    detail: null,
    createdAt: "2026-11-26T12:00:00.000Z",
    ...over,
  };
}

const ENTRIES: AuditEntry[] = [
  entry("1", { kind: "terminal.open", mode: "pty", sessionId: "sess-abc", actor: "ops@example.com" }),
  entry("2", { kind: "command", mode: "readonly", detail: "uptime", sessionId: "sess-abc" }),
  entry("3", { kind: "connector.revoke", createdAt: "2026-10-01T08:30:00.000Z" }),
];
const ids = (list: readonly AuditEntry[]): string[] => list.map((e) => e.id);

describe("etiquetas de auditoría", () => {
  it("traduce cada tipo y conserva el tipo crudo si no se conoce", () => {
    expect(auditKindLabel("connector.revoke")).toBe("Connector revocado");
    expect(AUDIT_KIND_LABELS["terminal.open"]).toBe("Terminal abierta");
    expect(auditKindLabel("tipo.nuevo" as AuditEntry["kind"])).toBe("tipo.nuevo");
  });

  it("una fecha ilegible no rompe: se muestra como desconocida", () => {
    expect(formatAuditTime("no-es-fecha")).toBe("fecha desconocida");
  });
});

describe("búsqueda en la auditoría", () => {
  it("busca por actor, tipo crudo, etiqueta en español, modo, detalle y sesión", () => {
    expect(ids(filterAuditEntries(ENTRIES, "ops@"))).toEqual(["1"]);
    expect(ids(filterAuditEntries(ENTRIES, "connector.revoke"))).toEqual(["3"]);
    expect(ids(filterAuditEntries(ENTRIES, "connector revocado"))).toEqual(["3"]);
    expect(ids(filterAuditEntries(ENTRIES, "terminal abierta"))).toEqual(["1"]);
    expect(ids(filterAuditEntries(ENTRIES, "solo lectura"))).toEqual(["2"]);
    expect(ids(filterAuditEntries(ENTRIES, "pty"))).toEqual(["1"]);
    expect(ids(filterAuditEntries(ENTRIES, "uptime"))).toEqual(["2"]);
    expect(ids(filterAuditEntries(ENTRIES, "sess-abc"))).toEqual(["1", "2"]);
  });

  it("busca por la fecha tal y como se muestra", () => {
    const shown = formatAuditTime("2026-10-01T08:30:00.000Z");
    expect(ids(filterAuditEntries(ENTRIES, shown))).toEqual(["3"]);
  });

  it("la búsqueda vacía deja todo y una sin coincidencias no deja nada", () => {
    expect(filterAuditEntries(ENTRIES, "")).toHaveLength(3);
    expect(filterAuditEntries(ENTRIES, "nada-que-ver")).toEqual([]);
  });
});

describe("servidor inicial de la auditoría", () => {
  const buildings = [{ id: "srv-1" }, { id: "srv-2" }];

  it("empieza en el servidor pedido si existe", () => {
    expect(initialAuditBuilding(buildings, "srv-2")).toBe("srv-2");
  });

  it("sin servidor pedido, o si ya no existe, empieza en el primero", () => {
    expect(initialAuditBuilding(buildings)).toBe("srv-1");
    expect(initialAuditBuilding(buildings, "borrado")).toBe("srv-1");
    expect(initialAuditBuilding([], "srv-1")).toBe("");
  });
});
