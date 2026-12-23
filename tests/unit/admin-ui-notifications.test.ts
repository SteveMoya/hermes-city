// Lógica pura de la campanita: contador, hora relativa, agrupado y detección de nuevas.
import { describe, expect, it } from "vitest";
import type { AppNotification } from "../../src/lib/admin-protocol";
import {
  SEVERITY_INFO,
  announceText,
  formatUnread,
  groupByBuilding,
  markRead,
  newNotificationIds,
  relativeTime,
  removeRead,
  sortNewestFirst,
  unreadCount,
} from "../../src/lib/notifications-model";

function note(id: string, over: Partial<AppNotification> = {}): AppNotification {
  return {
    id,
    buildingId: "b1",
    buildingName: "vps-demo.example",
    kind: "updates.available",
    severity: "info",
    title: "Hay actualizaciones",
    body: "3 paquetes",
    createdAt: "2026-11-26T12:00:00.000Z",
    readAt: null,
    ...over,
  };
}

describe("formatUnread", () => {
  it("oculta el 0, muestra el número y limita a 99+", () => {
    expect(formatUnread(0)).toBe("");
    expect(formatUnread(-3)).toBe("");
    expect(formatUnread(7)).toBe("7");
    expect(formatUnread(99)).toBe("99");
    expect(formatUnread(100)).toBe("99+");
    expect(formatUnread(4000)).toBe("99+");
  });
});

describe("relativeTime", () => {
  const now = Date.parse("2026-11-26T12:00:00.000Z");
  it("ahora / min / h / d", () => {
    expect(relativeTime("2026-11-26T11:59:40.000Z", now)).toBe("ahora");
    expect(relativeTime("2026-11-26T11:55:00.000Z", now)).toBe("hace 5 min");
    expect(relativeTime("2026-11-26T09:00:00.000Z", now)).toBe("hace 3 h");
    expect(relativeTime("2026-11-24T12:00:00.000Z", now)).toBe("hace 2 d");
  });
  it("fecha inválida o futura no se inventa", () => {
    expect(relativeTime("nope", now)).toBe("fecha desconocida");
    expect(relativeTime("2026-11-26T12:10:00.000Z", now)).toBe("ahora");
  });
});

describe("severidad", () => {
  it("siempre lleva texto además de color", () => {
    for (const sev of ["info", "warn", "critical"] as const) {
      expect(SEVERITY_INFO[sev].label.length).toBeGreaterThan(3);
      expect(SEVERITY_INFO[sev].color).toMatch(/^#[0-9A-F]{6}$/i);
    }
    expect(SEVERITY_INFO.critical.label).toBe("Crítica");
  });
});

describe("orden, agrupado y contador", () => {
  it("ordena la más reciente primero sin mutar la entrada", () => {
    const list = [note("a", { createdAt: "2026-11-26T10:00:00.000Z" }), note("b", { createdAt: "2026-11-26T11:00:00.000Z" })];
    expect(sortNewestFirst(list).map((n) => n.id)).toEqual(["b", "a"]);
    expect(list.map((n) => n.id)).toEqual(["a", "b"]);
  });
  it("agrupa por servidor conservando el orden del más reciente", () => {
    const list = [
      note("a", { buildingId: "x", buildingName: "uno", createdAt: "2026-11-26T09:00:00.000Z" }),
      note("b", { buildingId: "y", buildingName: "dos", createdAt: "2026-11-26T11:00:00.000Z" }),
      note("c", { buildingId: "x", buildingName: "uno", createdAt: "2026-11-26T10:00:00.000Z" }),
    ];
    const groups = groupByBuilding(list);
    expect(groups.map((g) => [g.buildingId, g.items.map((n) => n.id)])).toEqual([
      ["y", ["b"]],
      ["x", ["c", "a"]],
    ]);
  });
  it("cuenta solo las no leídas", () => {
    expect(unreadCount([note("a"), note("b", { readAt: "2026-11-26T12:00:00.000Z" })])).toBe(1);
  });
});

describe("markRead (optimista)", () => {
  const at = "2026-11-26T12:30:00.000Z";
  it("marca ids concretos o todas, sin tocar las ya leídas", () => {
    const list = [note("a"), note("b", { readAt: "2026-11-26T12:01:00.000Z" }), note("c")];
    expect(markRead(list, { ids: ["a"] }, at).map((n) => n.readAt)).toEqual([at, "2026-11-26T12:01:00.000Z", null]);
    expect(markRead(list, { all: true }, at).map((n) => n.readAt)).toEqual([at, "2026-11-26T12:01:00.000Z", at]);
  });
});

describe("removeRead (papelera, optimista)", () => {
  it("quita solo las leídas y conserva el orden de las demás", () => {
    const list = [note("a"), note("b", { readAt: "2026-11-26T12:01:00.000Z" }), note("c")];
    expect(removeRead(list).map((n) => n.id)).toEqual(["a", "c"]);
    expect(removeRead([note("x", { readAt: "2026-11-26T12:01:00.000Z" })])).toEqual([]);
  });
});

describe("nuevas notificaciones (aria-live)", () => {
  it("la primera carga no anuncia nada", () => {
    expect(newNotificationIds(null, [note("a")])).toEqual([]);
  });
  it("anuncia solo las no leídas que no se conocían", () => {
    const known = new Set(["a"]);
    expect(newNotificationIds(known, [note("a"), note("b"), note("c", { readAt: "2026-11-26T12:00:00.000Z" })])).toEqual(["b"]);
  });
  it("texto singular y plural", () => {
    expect(announceText(0)).toBe("");
    expect(announceText(1)).toBe("1 notificación nueva");
    expect(announceText(3)).toBe("3 notificaciones nuevas");
  });
});
