// Lógica pura de la vista «Conectores»: filas por servidor, quién se puede actualizar, selección
// y resumen del lote de actualización.
import { describe, expect, it } from "vitest";
import {
  BATCH_CONCURRENCY,
  allUpdatableSelected,
  batchSummary,
  connectorRows,
  filterConnectorRows,
  hiddenSelected,
  outcomeOfRecord,
  pruneSelection,
  runBatch,
  selectAllUpdatable,
  startBatch,
  toggleAllVisible,
  toggleSelection,
  updatableIds,
  type BatchItem,
  type ConnectorRowStatus,
} from "../../src/components/admin/connectors-model";
import type { ActionRecord } from "../../src/lib/admin-protocol";
import type { Building, ConnectorInfo, ConnectorStatus } from "../../src/lib/types";

const AT = "2026-11-26T12:00:00.000Z";

function connector(status: ConnectorStatus, over: Partial<ConnectorInfo> = {}): ConnectorInfo {
  return { id: `c-${status}`, status, version: "0.4.0", hostname: "vps-demo.example", lastHeartbeatAt: AT, terminalEnabled: false, ...over };
}

function building(id: string, info: ConnectorInfo | null | undefined): Building {
  return {
    id,
    name: `server-${id}`,
    host: `${id}.example.com`,
    provider: "Demo",
    region: "eu",
    os: "linux",
    state: "healthy",
    skin: { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "night" },
    position: { x: 0, z: 0 },
    metrics: null,
    floors: [],
    ...(info === undefined ? {} : { connector: info }),
  };
}

const WORLD: Building[] = [
  building("a", connector("online")),
  building("b", connector("offline")),
  building("c", null),
  building("d", connector("pending", { version: null, lastHeartbeatAt: null })),
  building("e", connector("revoked")),
  building("f", connector("online", { version: null })),
  building("g", undefined),
];

function record(status: ActionRecord["status"], summary: string | null): ActionRecord {
  return { id: "act-1", buildingId: "a", action: "connector.update", args: null, status, requestedAt: AT, finishedAt: AT, summary };
}

describe("connectorRows", () => {
  const rows = connectorRows(WORLD);

  it("genera una fila por servidor, en el mismo orden, con los datos medidos del connector", () => {
    expect(rows.map((r) => r.buildingId)).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(rows[0]).toEqual({
      buildingId: "a",
      name: "server-a",
      host: "a.example.com",
      status: "online",
      version: "0.4.0",
      lastHeartbeatAt: AT,
      updatable: true,
      blockedReason: null,
    });
  });

  it("un servidor sin connector (null o ausente) sale como «none», sin versión ni latido, y no es actualizable", () => {
    for (const id of ["c", "g"]) {
      const row = rows.find((r) => r.buildingId === id);
      expect(row).toMatchObject({ status: "none", version: null, lastHeartbeatAt: null, updatable: false });
      expect(row?.blockedReason).toMatch(/sin connector/i);
    }
  });

  it("solo los connectors en línea son actualizables; el resto explica por qué no", () => {
    expect(updatableIds(rows)).toEqual(["a", "f"]);
    expect(rows.find((r) => r.buildingId === "b")?.blockedReason).toMatch(/sin conexión/i);
    expect(rows.find((r) => r.buildingId === "d")?.blockedReason).toMatch(/pendiente/i);
    expect(rows.find((r) => r.buildingId === "e")?.blockedReason).toMatch(/revocado/i);
  });

  it("no inventa versión ni latido cuando el connector no los declara", () => {
    expect(rows.find((r) => r.buildingId === "d")).toMatchObject({ version: null, lastHeartbeatAt: null });
    expect(rows.find((r) => r.buildingId === "f")).toMatchObject({ version: null, updatable: true });
  });
});

describe("selección", () => {
  const rows = connectorRows(WORLD);

  it("alterna una fila actualizable y conserva el orden de la lista", () => {
    const one = toggleSelection([], rows, "f");
    expect(one).toEqual(["f"]);
    const two = toggleSelection(one, rows, "a");
    expect(two).toEqual(["a", "f"]);
    expect(toggleSelection(two, rows, "f")).toEqual(["a"]);
  });

  it("ignora los servidores no actualizables (sin conexión, sin connector o desconocidos)", () => {
    expect(toggleSelection(["a"], rows, "b")).toEqual(["a"]);
    expect(toggleSelection(["a"], rows, "c")).toEqual(["a"]);
    expect(toggleSelection(["a"], rows, "no-existe")).toEqual(["a"]);
  });

  it("«seleccionar todos» marca solo los actualizables y, si ya lo estaban todos, los desmarca", () => {
    expect(allUpdatableSelected(rows, ["a"])).toBe(false);
    const all = selectAllUpdatable(rows, ["a"]);
    expect(all).toEqual(["a", "f"]);
    expect(allUpdatableSelected(rows, all)).toBe(true);
    expect(selectAllUpdatable(rows, all)).toEqual([]);
  });

  it("sin ningún actualizable, «todos seleccionados» es falso y seleccionar todos no marca nada", () => {
    const none = connectorRows([building("b", connector("offline")), building("c", null)]);
    expect(allUpdatableSelected(none, [])).toBe(false);
    expect(selectAllUpdatable(none, [])).toEqual([]);
  });

  it("la selección pierde a los que dejan de ser actualizables (p. ej. el connector se cae)", () => {
    const later = connectorRows([building("a", connector("offline")), building("f", connector("online"))]);
    expect(pruneSelection(["a", "f", "z"], later)).toEqual(["f"]);
  });
});

const STATUS_LABEL: Record<ConnectorRowStatus, string> = {
  none: "Sin connector",
  pending: "Pendiente",
  online: "En línea",
  offline: "Sin conexión",
  revoked: "Revocado",
};
const label = (status: ConnectorRowStatus): string => STATUS_LABEL[status];

describe("búsqueda en «Conectores»", () => {
  const rows = connectorRows(WORLD);
  const names = (list: readonly { buildingId: string }[]): string[] => list.map((r) => r.buildingId);

  it("busca por nombre, host, etiqueta de estado y versión, sin tildes ni mayúsculas", () => {
    expect(names(filterConnectorRows(rows, "SERVER-B", label))).toEqual(["b"]);
    expect(names(filterConnectorRows(rows, "e.example.com", label))).toEqual(["e"]);
    expect(names(filterConnectorRows(rows, "en linea", label))).toEqual(["a", "f"]);
    expect(names(filterConnectorRows(rows, "sin connector", label))).toEqual(["c", "g"]);
    expect(names(filterConnectorRows(rows, "0.4.0", label))).toEqual(["a", "b", "e"]);
  });

  it("la búsqueda vacía deja todas las filas y una sin coincidencias no deja ninguna", () => {
    expect(filterConnectorRows(rows, "  ", label)).toHaveLength(rows.length);
    expect(filterConnectorRows(rows, "no-existe-en-ningun-sitio", label)).toEqual([]);
  });

  it("el lote solo incluye lo seleccionado Y visible: lo que oculta la búsqueda no se actualiza", () => {
    const visible = filterConnectorRows(rows, "server-f", label);
    const batch = startBatch(visible, ["a", "f"]);
    expect(batch.map((item) => item.buildingId)).toEqual(["f"]);
    expect(hiddenSelected(["a", "f"], visible)).toEqual(["a"]);
    expect(hiddenSelected(["a", "f"], rows)).toEqual([]);
  });

  it("«seleccionar todos» con búsqueda marca o desmarca solo los visibles y conserva los ocultos", () => {
    const visible = filterConnectorRows(rows, "server-f", label);
    const marked = toggleAllVisible(rows, visible, ["a"]);
    expect(marked).toEqual(["a", "f"]);
    expect(toggleAllVisible(rows, visible, marked)).toEqual(["a"]);
    // Sin búsqueda se comporta como «seleccionar todos los actualizables» de siempre.
    expect(toggleAllVisible(rows, rows, ["a"])).toEqual(["a", "f"]);
    expect(toggleAllVisible(rows, rows, ["a", "f"])).toEqual([]);
  });
});

describe("lote de actualización", () => {
  const rows = connectorRows(WORLD);

  it("arranca con un elemento pendiente por cada seleccionado actualizable", () => {
    expect(startBatch(rows, ["f", "b", "a"])).toEqual([
      { buildingId: "a", name: "server-a", status: "pending", message: null },
      { buildingId: "f", name: "server-f", status: "pending", message: null },
    ]);
  });

  it("traduce el registro final de la acción: ok con su resumen, cualquier otro estado es error", () => {
    expect(outcomeOfRecord(record("ok", "connector actualizado a v0.5.0"))).toEqual({ status: "ok", message: "connector actualizado a v0.5.0" });
    expect(outcomeOfRecord(record("ok", null))).toEqual({ status: "ok", message: "Actualizado" });
    expect(outcomeOfRecord(record("failed", "firma no válida"))).toEqual({ status: "error", message: "firma no válida" });
    expect(outcomeOfRecord(record("timeout", null)).status).toBe("error");
    expect(outcomeOfRecord(record("timeout", null)).message).toMatch(/tiempo/i);
    expect(outcomeOfRecord(record("rejected", null)).message).toMatch(/rechaz/i);
  });

  it("resume el lote: en curso mientras quede algo, y al final cuenta aciertos y fallos", () => {
    const items: BatchItem[] = [
      { buildingId: "a", name: "server-a", status: "ok", message: "listo" },
      { buildingId: "f", name: "server-f", status: "running", message: null },
      { buildingId: "h", name: "server-h", status: "pending", message: null },
    ];
    expect(batchSummary(items)).toEqual({ total: 3, ok: 1, failed: 0, finished: 1, done: false, text: "Actualizando connectors: 1 de 3 terminados…" });
    const done: BatchItem[] = [
      { buildingId: "a", name: "server-a", status: "ok", message: "listo" },
      { buildingId: "f", name: "server-f", status: "error", message: "falló" },
      { buildingId: "h", name: "server-h", status: "ok", message: "listo" },
    ];
    expect(batchSummary(done)).toEqual({ total: 3, ok: 2, failed: 1, finished: 3, done: true, text: "Lote terminado: 2 actualizados, 1 con error." });
    expect(batchSummary([{ buildingId: "a", name: "server-a", status: "ok", message: null }]).text).toBe("Lote terminado: 1 actualizado, 0 con error.");
  });

  it("ejecuta todos los elementos aunque uno falle y deja el mensaje del fallo en su fila", async () => {
    const items = startBatch(connectorRows([building("a", connector("online")), building("b", connector("online")), building("c", connector("online"))]), ["a", "b", "c"]);
    const seen: BatchItem[][] = [];
    const final = await runBatch(
      items,
      async (item) => {
        if (item.buildingId === "b") throw new Error("Connector sin conexión o sin acciones");
        return { status: "ok", message: `hecho ${item.name}` };
      },
      (next) => seen.push(next),
      (error) => (error instanceof Error ? error.message : "desconocido"),
    );
    expect(final).toEqual([
      { buildingId: "a", name: "server-a", status: "ok", message: "hecho server-a" },
      { buildingId: "b", name: "server-b", status: "error", message: "Connector sin conexión o sin acciones" },
      { buildingId: "c", name: "server-c", status: "ok", message: "hecho server-c" },
    ]);
    // Cada elemento pasa por «en curso» antes de terminar y la última notificación es el estado final.
    for (const id of ["a", "b", "c"]) {
      expect(seen.some((snapshot) => snapshot.find((i) => i.buildingId === id)?.status === "running")).toBe(true);
    }
    expect(seen.at(-1)).toEqual(final);
  });

  it("nunca ejecuta más de BATCH_CONCURRENCY actualizaciones a la vez", async () => {
    expect(BATCH_CONCURRENCY).toBeGreaterThanOrEqual(1);
    expect(BATCH_CONCURRENCY).toBeLessThanOrEqual(3);
    const many = Array.from({ length: 8 }, (_, i) => building(`n${i}`, connector("online")));
    const items = startBatch(connectorRows(many), many.map((b) => b.id));
    let active = 0;
    let peak = 0;
    const final = await runBatch(
      items,
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
        return { status: "ok", message: "ok" };
      },
      () => undefined,
      () => "x",
    );
    expect(final.every((i) => i.status === "ok")).toBe(true);
    expect(peak).toBeLessThanOrEqual(BATCH_CONCURRENCY);
    expect(peak).toBeGreaterThanOrEqual(1);
  });
});
