// T22-B: validación estricta del cable connector → Worker (hello ampliado, state, action.result).
// Nunca se confía en la forma de lo que llega: lo malformado se rechaza, las listas y cadenas se recortan.
import { describe, expect, it } from "vitest";
import { parseConnectorMessage } from "../../worker/src/connector-protocol";

const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const AT = "2026-11-27T11:59:00.000Z";

const parse = (value: unknown) => parseConnectorMessage(JSON.stringify(value), NOW);

function updates(extra: Record<string, unknown> = {}) {
  return {
    type: "state",
    kind: "updates",
    data: { manager: "apt", pending: [{ name: "openssl", from: "3.0.1", to: "3.0.2" }], count: 1, securityCount: 1, rebootRequired: false, measuredAt: AT, ...extra },
  };
}

function security(extra: Record<string, unknown> = {}) {
  return {
    type: "state",
    kind: "security",
    data: { engine: "clamav", available: true, lastScan: { startedAt: AT, finishedAt: AT, scannedFiles: 10, infected: [{ path: "/tmp/eicar", signature: "Eicar-Test" }], paths: ["/tmp"] }, measuredAt: AT, ...extra },
  };
}

function processes(list: unknown[], extra: Record<string, unknown> = {}) {
  return { type: "state", kind: "processes", data: { processes: list, measuredAt: AT, ...extra } };
}

const proc = (extra: Record<string, unknown> = {}) => ({ pid: 42, name: "nginx", user: "www", cpuPercent: 1.5, memBytes: 1024, cmd: "nginx -g daemon off;", ...extra });

describe("hello con capacidades", () => {
  it("lee allowActions, packageManager y clamav", () => {
    const msg = parse({ type: "hello", version: "1", hostname: "h", os: "linux", arch: "amd64", allowPty: false, allowActions: true, packageManager: "dnf", clamav: true });
    expect(msg).toMatchObject({ type: "hello", allowActions: true, packageManager: "dnf", clamav: true });
  });
  it("sin los campos nuevos (connector antiguo): todo desactivado", () => {
    const msg = parse({ type: "hello", version: "1", hostname: "h", os: "linux", arch: "amd64", allowPty: true });
    expect(msg).toMatchObject({ allowActions: false, packageManager: null, clamav: false });
  });
  it.each([["yum"], [3], [""], [null]])("gestor de paquetes no válido (%j) → null; allowActions solo con true estricto", (pm) => {
    const msg = parse({ type: "hello", allowActions: "true", packageManager: pm, clamav: 1 });
    expect(msg).toMatchObject({ allowActions: false, packageManager: null, clamav: false });
  });
});

describe("state updates", () => {
  it("acepta la forma del contrato y normaliza measuredAt", () => {
    expect(parse(updates())).toEqual({
      type: "state",
      kind: "updates",
      data: { manager: "apt", pending: [{ name: "openssl", from: "3.0.1", to: "3.0.2" }], count: 1, securityCount: 1, rebootRequired: false, measuredAt: AT },
    });
  });
  it("from y securityCount pueden ser null", () => {
    const msg = parse(updates({ pending: [{ name: "a", from: null, to: "2" }], securityCount: null }));
    expect(msg).toMatchObject({ data: { securityCount: null, pending: [{ name: "a", from: null, to: "2" }] } });
  });
  it.each([
    ["gestor desconocido", { manager: "yum" }],
    ["count negativo", { count: -1 }],
    ["count no entero", { count: 1.5 }],
    ["count enorme", { count: 10 ** 9 }],
    ["rebootRequired no booleano", { rebootRequired: "yes" }],
    ["sin measuredAt", { measuredAt: undefined }],
    ["measuredAt no ISO", { measuredAt: "ayer" }],
    ["measuredAt en el futuro", { measuredAt: "2027-01-01T00:00:00.000Z" }],
    ["pending no es lista", { pending: "openssl" }],
    ["entrada de pending sin nombre", { pending: [{ from: null, to: "2" }] }],
    ["securityCount negativo", { securityCount: -3 }],
  ])("rechaza %s", (_name, extra) => {
    expect(parse(updates(extra))).toBeNull();
  });
  it("recorta la lista a 500 y las cadenas largas; count se conserva", () => {
    const pending = Array.from({ length: 800 }, (_v, i) => ({ name: `pkg-${i}`.padEnd(300, "x"), from: null, to: "9".repeat(200) }));
    const msg = parse(updates({ pending, count: 800 }));
    if (msg?.type !== "state" || msg.kind !== "updates") throw new Error("se esperaba state updates");
    expect(msg.data.pending).toHaveLength(500);
    expect(msg.data.count).toBe(800);
    expect(msg.data.pending[0]?.name.length).toBeLessThanOrEqual(128);
    expect(msg.data.pending[0]?.to.length).toBeLessThanOrEqual(64);
  });
});

describe("state security", () => {
  it("acepta un escaneo con infectados", () => {
    const msg = parse(security());
    expect(msg).toMatchObject({ kind: "security", data: { engine: "clamav", available: true, lastScan: { scannedFiles: 10, infected: [{ path: "/tmp/eicar", signature: "Eicar-Test" }] } } });
  });
  it("available=false y lastScan=null (ClamAV no instalado) son válidos", () => {
    expect(parse(security({ available: false, lastScan: null }))).toMatchObject({ data: { available: false, lastScan: null } });
  });
  it.each([
    ["motor distinto", { engine: "sophos" }],
    ["available no booleano", { available: "si" }],
    ["lastScan que no es objeto", { lastScan: "ok" }],
    ["scannedFiles negativo", { lastScan: { startedAt: AT, finishedAt: AT, scannedFiles: -1, infected: [], paths: [] } }],
    ["finishedAt inválido", { lastScan: { startedAt: AT, finishedAt: "x", scannedFiles: 1, infected: [], paths: [] } }],
    ["infected no es lista", { lastScan: { startedAt: AT, finishedAt: AT, scannedFiles: 1, infected: {}, paths: [] } }],
  ])("rechaza %s", (_name, extra) => {
    expect(parse(security(extra))).toBeNull();
  });
  it("recorta infected a 100, rutas a 20 y cadenas largas", () => {
    const infected = Array.from({ length: 300 }, (_v, i) => ({ path: `/x/${i}`.padEnd(900, "y"), signature: "S".repeat(400) }));
    const paths = Array.from({ length: 50 }, (_v, i) => `/p${i}`);
    const msg = parse(security({ lastScan: { startedAt: AT, finishedAt: AT, scannedFiles: 5, infected, paths } }));
    if (msg?.type !== "state" || msg.kind !== "security" || !msg.data.lastScan) throw new Error("se esperaba state security");
    expect(msg.data.lastScan.infected).toHaveLength(100);
    expect(msg.data.lastScan.paths).toHaveLength(20);
    expect(msg.data.lastScan.infected[0]?.path.length).toBeLessThanOrEqual(500);
    expect(msg.data.lastScan.infected[0]?.signature.length).toBeLessThanOrEqual(128);
  });
});

describe("state processes", () => {
  it("acepta procesos con cpuPercent null", () => {
    expect(parse(processes([proc({ cpuPercent: null })]))).toMatchObject({ kind: "processes", data: { processes: [{ pid: 42, cpuPercent: null }] } });
  });
  it.each([
    ["pid 0", { pid: 0 }],
    ["pid fraccionario", { pid: 1.5 }],
    ["pid como texto", { pid: "42" }],
    ["memBytes negativo", { memBytes: -1 }],
    ["cpuPercent texto", { cpuPercent: "alto" }],
    ["sin nombre", { name: undefined }],
  ])("descarta el proceso con %s (los demás sobreviven)", (_name, extra) => {
    const msg = parse(processes([proc(extra), proc({ pid: 7 })]));
    if (msg?.type !== "state" || msg.kind !== "processes") throw new Error("se esperaba state processes");
    expect(msg.data.processes.map((p) => p.pid)).toEqual([7]);
  });
  it("recorta a 100 procesos, cmd a 200 y redacta secretos en cmd", () => {
    const list = Array.from({ length: 150 }, (_v, i) => proc({ pid: i + 2, cmd: "c".repeat(500) }));
    const msg = parse(processes(list));
    if (msg?.type !== "state" || msg.kind !== "processes") throw new Error("se esperaba state processes");
    expect(msg.data.processes).toHaveLength(100);
    expect(msg.data.processes[0]?.cmd.length).toBeLessThanOrEqual(200);
    const secret = parse(processes([proc({ cmd: "curl -H sk-abcdefghijklmnopqrstuvwxyz0123 http://x" })]));
    expect(JSON.stringify(secret)).not.toContain("sk-abcdefghij");
  });
  it("rechaza processes que no es lista o sin measuredAt", () => {
    expect(parse(processes("nada" as unknown as unknown[]))).toBeNull();
    expect(parse(processes([], { measuredAt: undefined }))).toBeNull();
  });
});

describe("state: forma general y action.result", () => {
  it.each([
    ["kind desconocido", { type: "state", kind: "disks", data: {} }],
    ["sin data", { type: "state", kind: "updates" }],
    ["data nulo", { type: "state", kind: "updates", data: null }],
  ])("rechaza %s", (_name, body) => {
    expect(parse(body)).toBeNull();
  });
  it("mensaje enorme se descarta", () => {
    expect(parseConnectorMessage(JSON.stringify(updates({ pad: "x".repeat(1_100_000) })), NOW)).toBeNull();
  });

  it("action.result válido; resumen limpio, recortado a 300 y sin secretos", () => {
    const id = "0b9f0c5e-8a77-4f0e-9d4e-3a1c2b1d5e6f";
    const msg = parse({ type: "action.result", actionId: id, status: "failed", summary: `${"a".repeat(400)} sk-abcdefghijklmnopqrstuvwxyz0123` });
    if (msg?.type !== "action.result") throw new Error("se esperaba action.result");
    expect(msg.actionId).toBe(id);
    expect(msg.status).toBe("failed");
    expect(msg.summary.length).toBeLessThanOrEqual(300);
    expect(msg.summary).not.toContain("sk-abcdefghij");
  });
  it.each([
    ["estado timeout (solo lo pone el Worker)", { status: "timeout" }],
    ["estado pending", { status: "pending" }],
    ["estado desconocido", { status: "done" }],
    ["actionId con barras", { actionId: "../x" }],
    ["actionId vacío", { actionId: "" }],
    ["actionId larguísimo", { actionId: "a".repeat(65) }],
    ["actionId numérico", { actionId: 5 }],
  ])("rechaza action.result con %s", (_name, extra) => {
    expect(parse({ type: "action.result", actionId: "abc-123", status: "ok", summary: "listo", ...extra })).toBeNull();
  });
  it("summary ausente → cadena vacía (no rechaza)", () => {
    expect(parse({ type: "action.result", actionId: "abc-123", status: "ok" })).toMatchObject({ summary: "" });
  });

  // Un puntero nulo tipado en Go se serializa como `"data":null`: tratarlo como mensaje inválido hacía
  // que se descartara y la petición de almacenamiento muriese con un 504 en vez de con su error.
  it("data null cuenta como «sin carga útil» y el mensaje llega", () => {
    const msg = parse({ type: "action.result", actionId: "abc-123", status: "failed", summary: "No se pudo leer la ruta", data: null });
    if (msg?.type !== "action.result") throw new Error("se esperaba action.result");
    expect(msg.status).toBe("failed");
    expect(msg.summary).toBe("No se pudo leer la ruta");
    expect("data" in msg).toBe(false);
  });

  it("data con un objeto sigue viajando (canal de almacenamiento)", () => {
    const msg = parse({ type: "action.result", actionId: "abc-123", status: "ok", summary: "", data: { op: "list" } });
    if (msg?.type !== "action.result") throw new Error("se esperaba action.result");
    expect(msg.data).toEqual({ op: "list" });
  });
});

describe("action.result con data (canal de almacenamiento, Fase 7)", () => {
  const id = "0b9f0c5e-8a77-4f0e-9d4e-3a1c2b1d5e6f";
  const listing = { op: "list", listing: { path: "/srv", parent: null, entries: [], measuredAt: AT } };

  it("conserva el objeto `data` tal cual", () => {
    const msg = parse({ type: "action.result", actionId: id, status: "ok", summary: "listo", data: listing });
    expect(msg).toMatchObject({ type: "action.result", status: "ok", data: listing });
  });

  it("sin `data` el mensaje no lleva la propiedad (ni null ni undefined)", () => {
    const msg = parse({ type: "action.result", actionId: id, status: "ok", summary: "listo" });
    if (msg?.type !== "action.result") throw new Error("se esperaba action.result");
    expect("data" in msg).toBe(false);
  });

  // `null` se acepta como «sin carga útil»; antes se rechazaba y eso hacía que el DO descartara el
  // mensaje de un fallo de almacenamiento, dejando la petición en un 504 sin explicación.
  it.each([["texto", "nada"], ["lista", [1, 2]], ["número", 3]])( "rechaza data de tipo %s", (_name, data) => {
    expect(parse({ type: "action.result", actionId: id, status: "ok", summary: "", data })).toBeNull();
  });

  it("data null se acepta y no viaja como propiedad", () => {
    const msg = parse({ type: "action.result", actionId: id, status: "failed", summary: "No se pudo leer la ruta", data: null });
    if (msg?.type !== "action.result") throw new Error("se esperaba action.result");
    expect(msg.summary).toBe("No se pudo leer la ruta");
    expect("data" in msg).toBe(false);
  });

  it("un action.result grande (descarga en base64) pasa del tope normal, pero un state grande no", () => {
    const base64 = "A".repeat(1_200_000);
    const big = parse({ type: "action.result", actionId: id, status: "ok", summary: "", data: { op: "read", file: { path: "/srv/a", base64, sizeBytes: 900_000 } } });
    expect(big).not.toBeNull();
    expect(parse(updates({ pad: "x".repeat(1_200_000) }))).toBeNull();
    // Y sigue habiendo un techo duro por encima del canal de almacenamiento.
    expect(parseConnectorMessage(JSON.stringify({ type: "action.result", actionId: id, status: "ok", data: { pad: "A".repeat(8_500_000) } }), NOW)).toBeNull();
  });
});

describe("capabilities: el connector vuelve a anunciarse (Fase 7)", () => {
  it("lee allowActions, packageManager y clamav con las mismas reglas que el hello", () => {
    const msg = parse({ type: "capabilities", data: { allowActions: true, packageManager: "pacman", clamav: true } });
    expect(msg).toEqual({ type: "capabilities", data: { allowActions: true, packageManager: "pacman", clamav: true, crowdsec: false } });
  });

  it("normaliza campo a campo lo dudoso, sin inventar capacidades", () => {
    // Solo cae el campo inválido; los válidos se conservan.
    expect(parse({ type: "capabilities", data: { allowActions: true, packageManager: "yum", clamav: true } })).toMatchObject({
      data: { allowActions: true, packageManager: null, clamav: true },
    });
    expect(parse({ type: "capabilities", data: { allowActions: "true", packageManager: "apt", clamav: 1 } })).toMatchObject({
      data: { allowActions: false, packageManager: "apt", clamav: false },
    });
    expect(parse({ type: "capabilities", data: {} })).toEqual({ type: "capabilities", data: { allowActions: false, packageManager: null, clamav: false, crowdsec: false } });
  });

  it.each([["sin data", undefined], ["data texto", { type: "capabilities", data: "todo" }], ["data lista", { type: "capabilities", data: [] }]])("rechaza %s", (_name, body) => {
    expect(parse(body === undefined ? { type: "capabilities" } : body)).toBeNull();
  });
});
