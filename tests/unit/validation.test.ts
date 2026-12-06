// Validación de cuerpos del Worker (worker/src/validation.ts). S3: ninguna métrica sin measuredAt.
import { describe, expect, it } from "vitest";
import {
  MAX_FUTURE_SKEW_MS,
  MAX_STORAGE_BASE64_LENGTH,
  MAX_STORAGE_PATH_LENGTH,
  parseActionRequest,
  parseAgentStateEvent,
  parseCreateAgent,
  parseCreateBuilding,
  parseCreateFloor,
  parseMetricsEvent,
  parseMoveAgent,
  parsePatchAgent,
  parsePatchBuilding,
  parsePatchFloor,
  parseStorageRequest,
  touchesHermesManaged,
} from "../../worker/src/validation";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const goodMetrics = { cpu: 38, ram: 61, disk: 88, load: 1.42, uptimeDays: 47, measuredAt: "2026-11-26T11:59:30Z" };

describe("parseMetricsEvent", () => {
  it("acepta métricas completas y normaliza measuredAt a ISO UTC", () => {
    const r = parseMetricsEvent({ buildingId: "dokploy-01", metrics: goodMetrics }, NOW);
    expect(r).toEqual({ ok: true, value: { buildingId: "dokploy-01", metrics: { ...goodMetrics, measuredAt: "2026-11-26T11:59:30.000Z" } } });
  });
  it("rechaza métricas sin measuredAt", () => {
    const { measuredAt: _omit, ...rest } = goodMetrics;
    const r = parseMetricsEvent({ buildingId: "dokploy-01", metrics: rest }, NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("measuredAt es obligatorio");
  });
  it("rechaza measuredAt null, sin zona, inválido o en el futuro", () => {
    for (const measuredAt of [null, "2026-11-26T11:59:30", "ayer", "2026-13-40T00:00:00Z", new Date(NOW + MAX_FUTURE_SKEW_MS + 1000).toISOString()]) {
      expect(parseMetricsEvent({ buildingId: "b", metrics: { ...goodMetrics, measuredAt } }, NOW).ok).toBe(false);
    }
  });
  it("rechaza fechas imposibles que Date.parse desbordaría (31 de febrero)", () => {
    for (const measuredAt of ["2026-02-31T00:00:00Z", "2026-04-31T10:00:00Z", "2025-02-29T00:00:00Z"]) {
      expect(parseMetricsEvent({ buildingId: "b", metrics: { ...goodMetrics, measuredAt } }, NOW).ok).toBe(false);
    }
    expect(parseMetricsEvent({ buildingId: "b", metrics: { ...goodMetrics, measuredAt: "2024-02-29T00:00:00Z" } }, NOW).ok).toBe(true);
  });
  it("rechaza porcentajes fuera de 0–100 y números no finitos", () => {
    expect(parseMetricsEvent({ buildingId: "b", metrics: { ...goodMetrics, disk: 100.5 } }, NOW).ok).toBe(false);
    expect(parseMetricsEvent({ buildingId: "b", metrics: { ...goodMetrics, cpu: -1 } }, NOW).ok).toBe(false);
    expect(parseMetricsEvent({ buildingId: "b", metrics: { ...goodMetrics, ram: "61" } }, NOW).ok).toBe(false);
    expect(parseMetricsEvent({ buildingId: "b", metrics: { ...goodMetrics, load: Number.NaN } }, NOW).ok).toBe(false);
  });
  it("acepta los extremos 0 y 100", () => {
    expect(parseMetricsEvent({ buildingId: "b", metrics: { ...goodMetrics, disk: 100, cpu: 0 } }, NOW).ok).toBe(true);
  });
  it("rechaza cuerpos que no son objeto o sin buildingId", () => {
    expect(parseMetricsEvent(null, NOW).ok).toBe(false);
    expect(parseMetricsEvent([], NOW).ok).toBe(false);
    expect(parseMetricsEvent({ metrics: goodMetrics }, NOW).ok).toBe(false);
    expect(parseMetricsEvent({ buildingId: "DROP TABLE;", metrics: goodMetrics }, NOW).ok).toBe(false);
  });
});

describe("parseAgentStateEvent", () => {
  it("acepta un estado válido y pone at = recepción por defecto", () => {
    expect(parseAgentStateEvent({ agentId: "disk-watch", state: "working", task: "Rotando logs" }, NOW)).toEqual({
      ok: true,
      value: { agentId: "disk-watch", state: "working", task: "Rotando logs", at: "2026-11-26T12:00:00.000Z" },
    });
  });
  it("conserva task null y tokensToday", () => {
    const r = parseAgentStateEvent({ agentId: "a", state: "idle", task: null, tokensToday: 10 }, NOW);
    expect(r).toMatchObject({ ok: true, value: { task: null, tokensToday: 10 } });
  });
  it("rechaza estados fuera del enum, tokens negativos y at en el futuro", () => {
    expect(parseAgentStateEvent({ agentId: "a", state: "sleeping" }, NOW).ok).toBe(false);
    expect(parseAgentStateEvent({ agentId: "a", state: "idle", tokensToday: -1 }, NOW).ok).toBe(false);
    expect(parseAgentStateEvent({ agentId: "a", state: "idle", tokensToday: 1.5 }, NOW).ok).toBe(false);
    expect(parseAgentStateEvent({ agentId: "a", state: "idle", at: "2027-01-01T00:00:00Z" }, NOW).ok).toBe(false);
    expect(parseAgentStateEvent({ agentId: "a", state: "idle", task: "x".repeat(501) }, NOW).ok).toBe(false);
  });
});

describe("edificios", () => {
  it("crear exige name y valida enums, colores y posición", () => {
    expect(parseCreateBuilding({}).ok).toBe(false);
    expect(parseCreateBuilding({ name: "  " }).ok).toBe(false);
    expect(parseCreateBuilding({ name: "srv", state: "on-fire" }).ok).toBe(false);
    expect(parseCreateBuilding({ name: "srv", skin: { facadeColor: "red" } }).ok).toBe(false);
    expect(parseCreateBuilding({ name: "srv", position: { x: 1 } }).ok).toBe(false);
    expect(parseCreateBuilding({ name: "x".repeat(65) }).ok).toBe(false);
    expect(parseCreateBuilding({ id: "srv-2", name: "srv", skin: { facadeColor: "#112233", timeOfDay: "day" }, position: { x: 3, z: -2 } })).toEqual({
      ok: true,
      value: { id: "srv-2", name: "srv", skin: { facadeColor: "#112233", timeOfDay: "day" }, position: { x: 3, z: -2 } },
    });
  });
  it("editar exige al menos un campo y no permite cambiar id", () => {
    expect(parsePatchBuilding({}).ok).toBe(false);
    expect(parsePatchBuilding({ id: "otro" }).ok).toBe(false);
    expect(parsePatchBuilding({ name: "nuevo" })).toEqual({ ok: true, value: { name: "nuevo" } });
  });
});

describe("pisos", () => {
  it("crear valida kind, posición entera y capacidad", () => {
    const base = { buildingId: "dokploy-01", name: "Piso", kind: "bar", position: 5 };
    expect(parseCreateFloor(base).ok).toBe(true);
    expect(parseCreateFloor({ ...base, kind: "gym" }).ok).toBe(false);
    expect(parseCreateFloor({ ...base, position: 1.5 }).ok).toBe(false);
    expect(parseCreateFloor({ ...base, capacity: 0 }).ok).toBe(false);
    expect(parseCreateFloor({ ...base, buildingId: undefined }).ok).toBe(false);
  });
  it("editar no permite mover de edificio", () => {
    expect(parsePatchFloor({ buildingId: "otro" }).ok).toBe(false);
    expect(parsePatchFloor({ capacity: 4 })).toEqual({ ok: true, value: { capacity: 4 } });
  });
});

describe("agentes", () => {
  it("crear exige floorId y name; valida paleta y estado", () => {
    expect(parseCreateAgent({ name: "A" }).ok).toBe(false);
    expect(parseCreateAgent({ floorId: "f", name: "A", sprite: { palette: "neon" } }).ok).toBe(false);
    expect(parseCreateAgent({ floorId: "f", name: "A", state: "error", sprite: { palette: "moss" } })).toEqual({
      ok: true,
      value: { floorId: "f", name: "A", state: "error", sprite: { palette: "moss" } },
    });
  });
  it("editar no permite floorId (se usa move)", () => {
    const r = parsePatchAgent({ floorId: "otro" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("/move");
  });
  it("move exige floorId válido", () => {
    expect(parseMoveAgent({}).ok).toBe(false);
    expect(parseMoveAgent({ floorId: "dokploy-01-bar" })).toEqual({ ok: true, value: { floorId: "dokploy-01-bar" } });
  });
});

describe("agentes de Hermes: solo sprite", () => {
  it("detecta campos que el connector sobrescribe en la siguiente sincronización", () => {
    for (const body of [{ name: "x" }, { role: "x" }, { model: "x" }, { state: "idle" }, { task: null }, { tokensToday: 1 }]) {
      const parsed = parsePatchAgent(body);
      expect(parsed.ok && touchesHermesManaged(parsed.value), JSON.stringify(body)).toBe(true);
    }
  });

  it("el sprite sí se puede cambiar", () => {
    const parsed = parsePatchAgent({ sprite: { pack: "bots", palette: "teal" } });
    expect(parsed.ok && touchesHermesManaged(parsed.value)).toBe(false);
  });
});

describe("clamav.install: acción de la lista cerrada, sin argumentos y con confirmación", () => {
  it("acepta la acción con el nombre exacto del servidor y args vacíos", () => {
    expect(parseActionRequest({ action: "clamav.install", confirm: "dokploy-01" }, "dokploy-01")).toEqual({
      ok: true,
      value: { action: "clamav.install", args: null },
    });
  });
  it("sin `args` o con `args: null` es lo mismo: no lleva parámetros", () => {
    expect(parseActionRequest({ action: "clamav.install", args: null, confirm: "dokploy-01" }, "dokploy-01").ok).toBe(true);
    expect(parseActionRequest({ action: "clamav.install", args: {}, confirm: "dokploy-01" }, "dokploy-01").ok).toBe(true);
  });
  it("rechaza cualquier argumento (el helper solo conoce el subcomando cerrado)", () => {
    const parsed = parseActionRequest({ action: "clamav.install", args: { package: "clamav" }, confirm: "dokploy-01" }, "dokploy-01");
    expect(parsed).toEqual({ ok: false, status: 422, error: "clamav.install no admite argumentos" });
  });
  it("rechaza confirm ausente, distinto o con otra capitalización", () => {
    for (const body of [{ action: "clamav.install" }, { action: "clamav.install", confirm: "otro" }, { action: "clamav.install", confirm: "DOKPLOY-01" }, { action: "clamav.install", confirm: " dokploy-01" }]) {
      expect(parseActionRequest(body, "dokploy-01"), JSON.stringify(body)).toMatchObject({ ok: false, status: 422 });
    }
  });
});

describe("parseStorageRequest (canal de almacenamiento)", () => {
  const NAME = "dokploy-01";

  it("audit no lleva nada más", () => {
    expect(parseStorageRequest({ op: "audit" }, NAME)).toEqual({ ok: true, value: { op: "audit" } });
  });

  it("las consultas con ruta la conservan TAL CUAL (ni trim ni normalización)", () => {
    for (const op of ["list", "read", "text"] as const) {
      const path = "/srv/ apps//./raro ";
      expect(parseStorageRequest({ op, path }, NAME)).toEqual({ ok: true, value: { op, path } });
    }
  });

  it("write admite backup opcional y lo refleja solo si viene", () => {
    const base = { op: "write", path: "/srv/a.conf", base64: "aG9sYQ==", confirm: NAME };
    expect(parseStorageRequest(base, NAME)).toEqual({ ok: true, value: { op: "write", path: "/srv/a.conf", base64: "aG9sYQ==" } });
    expect(parseStorageRequest({ ...base, backup: true }, NAME)).toEqual({
      ok: true,
      value: { op: "write", path: "/srv/a.conf", base64: "aG9sYQ==", backup: true },
    });
  });

  it.each([
    ["op desconocida", { op: "delete", path: "/srv/a" }],
    ["sin op", { path: "/srv/a" }],
    ["op no cadena", { op: 7 }],
    ["cuerpo que no es objeto", "/srv/a"],
  ])("400: %s", (_name, body) => {
    const parsed = parseStorageRequest(body, NAME);
    expect(parsed).toMatchObject({ ok: false, status: 400 });
  });

  it.each([
    ["ruta relativa", { op: "list", path: "srv/a" }],
    ["ruta vacía", { op: "list", path: "" }],
    ["sin ruta", { op: "list" }],
    ["ruta con ..", { op: "read", path: "/srv/../etc/passwd" }],
    ["ruta con .. al final", { op: "text", path: "/srv/a/.." }],
    ["ruta con NUL", { op: "text", path: "/srv/\u0000a" }],
    ["ruta con salto de línea", { op: "text", path: "/srv/a\nb" }],
    ["ruta con ancho cero", { op: "list", path: "/srv/\u200ba" }],
    ["ruta que no es cadena", { op: "list", path: 7 }],
    ["ruta demasiado larga", { op: "list", path: `/${"a".repeat(MAX_STORAGE_PATH_LENGTH)}` }],
    ["campo de más en una consulta", { op: "list", path: "/srv", base64: "aa" }],
    ["campo de más en audit", { op: "audit", path: "/srv" }],
    ["confirm en una consulta", { op: "list", path: "/srv", confirm: NAME }],
  ])("422: %s", (_name, body) => {
    const parsed = parseStorageRequest(body, NAME);
    expect(parsed).toMatchObject({ ok: false, status: 422 });
    if (!parsed.ok) expect(parsed.error.length).toBeGreaterThan(10);
  });

  it("acepta la ruta de longitud exacta máxima", () => {
    const path = `/${"a".repeat(MAX_STORAGE_PATH_LENGTH - 1)}`;
    expect(parseStorageRequest({ op: "list", path }, NAME).ok).toBe(true);
  });

  it.each([
    ["sin base64", { op: "write", path: "/srv/a", confirm: NAME }],
    ["base64 no cadena", { op: "write", path: "/srv/a", base64: 5, confirm: NAME }],
    ["base64 con caracteres fuera del alfabeto", { op: "write", path: "/srv/a", base64: "aG9s YQ==", confirm: NAME }],
    ["base64 con relleno en medio", { op: "write", path: "/srv/a", base64: "aG9s=YQ", confirm: NAME }],
    ["base64 demasiado grande", { op: "write", path: "/srv/a", base64: "A".repeat(MAX_STORAGE_BASE64_LENGTH + 4), confirm: NAME }],
    ["backup que no es booleano", { op: "write", path: "/srv/a", base64: "aG9sYQ==", backup: "si", confirm: NAME }],
    ["campo de más", { op: "write", path: "/srv/a", base64: "aG9sYQ==", chmod: 511, confirm: NAME }],
    ["confirm distinto", { op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: "otro" }],
    ["confirm con espacios", { op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: ` ${NAME}` }],
    ["sin confirm", { op: "write", path: "/srv/a", base64: "aG9sYQ==" }],
  ])("422: write con %s", (_name, body) => {
    expect(parseStorageRequest(body, NAME)).toMatchObject({ ok: false, status: 422 });
  });

  it("acepta el base64 del tamaño máximo exacto", () => {
    const base64 = "A".repeat(MAX_STORAGE_BASE64_LENGTH);
    expect(parseStorageRequest({ op: "write", path: "/srv/a", base64, confirm: NAME }, NAME).ok).toBe(true);
  });

  it("acepta base64 vacío (un fichero nuevo vacío es legítimo)", () => {
    expect(parseStorageRequest({ op: "write", path: "/srv/vacio", base64: "", confirm: NAME }, NAME)).toEqual({
      ok: true,
      value: { op: "write", path: "/srv/vacio", base64: "" },
    });
  });
});
