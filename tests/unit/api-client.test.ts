// Peticiones del cliente REST (Fase 4): cabecera de cliente, cookie del mismo origen, CRUD y errores.
import { describe, expect, it } from "vitest";
import {
  ApiError,
  SESSION_INVALID_MESSAGE,
  createBuilding,
  createFloor,
  deleteBuilding,
  deleteFloor,
  describeHttpError,
  moveAgent,
  parseAuditEntry,
  patchBuilding,
  patchFloor,
  requestConnectorToken,
} from "../../src/lib/api-client";

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(status: number, body: unknown): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return Promise.resolve(new Response(body === null ? null : JSON.stringify(body), { status }));
  };
  return { fetchImpl, calls };
}

describe("cabeceras de seguridad", () => {
  it("toda mutación envía X-AC-Client: web y credentials same-origin", async () => {
    const { fetchImpl, calls } = fakeFetch(201, { id: "b-1" });
    await createBuilding({ name: "srv" }, { fetchImpl });
    const second = fakeFetch(204, null);
    await deleteBuilding("b-1", { fetchImpl: second.fetchImpl });
    for (const call of [...calls, ...second.calls]) {
      expect(new Headers(call.init.headers).get("X-AC-Client")).toBe("web");
      expect(call.init.credentials).toBe("same-origin");
    }
  });
});

describe("CRUD de servidores", () => {
  it("POST /api/buildings devuelve el id", async () => {
    const { fetchImpl, calls } = fakeFetch(201, { id: "b-9" });
    const result = await createBuilding({ name: "srv", host: "h", skin: { style: "neon" } }, { fetchImpl });
    expect(result).toEqual({ id: "b-9" });
    expect(calls[0]?.url).toBe("/api/buildings");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ name: "srv", host: "h", skin: { style: "neon" } });
  });

  it("PATCH building/floor, DELETE floor, POST floor y move del agente usan las rutas correctas", async () => {
    const a = fakeFetch(200, { id: "b" });
    await patchBuilding("b", { name: "x" }, { fetchImpl: a.fetchImpl });
    expect([a.calls[0]?.init.method, a.calls[0]?.url]).toEqual(["PATCH", "/api/buildings/b"]);
    const b = fakeFetch(200, { id: "f" });
    await patchFloor("f", { name: "x" }, { fetchImpl: b.fetchImpl });
    expect([b.calls[0]?.init.method, b.calls[0]?.url]).toEqual(["PATCH", "/api/floors/f"]);
    const c = fakeFetch(204, null);
    await deleteFloor("f", { fetchImpl: c.fetchImpl });
    expect([c.calls[0]?.init.method, c.calls[0]?.url]).toEqual(["DELETE", "/api/floors/f"]);
    const d = fakeFetch(201, { id: "f2" });
    await createFloor({ buildingId: "b", name: "N", kind: "infra", position: 0 }, { fetchImpl: d.fetchImpl });
    expect(d.calls[0]?.url).toBe("/api/floors");
    const e = fakeFetch(200, { id: "a", floorId: "f" });
    await moveAgent("a", "f", { fetchImpl: e.fetchImpl });
    expect([e.calls[0]?.init.method, e.calls[0]?.url]).toEqual(["POST", "/api/agents/a/move"]);
    expect(JSON.parse(String(e.calls[0]?.init.body))).toEqual({ floorId: "f" });
  });

  it("el id se codifica en la URL", async () => {
    const { fetchImpl, calls } = fakeFetch(204, null);
    await deleteBuilding("a/b", { fetchImpl });
    expect(calls[0]?.url).toBe("/api/buildings/a%2Fb");
  });

  it("un 502 del connector muestra su causa; un 500 se queda genérico", () => {
    // El caso real: el connector no podía leer una carpeta y el panel solo decía «Error del servidor
    // (502)». La causa viajaba en el cuerpo y se tiraba por ser 5xx.
    expect(describeHttpError(502, "No se pudo leer el directorio /home/usuario: permiso denegado")).toBe(
      "No se pudo leer el directorio /home/usuario: permiso denegado",
    );
    expect(describeHttpError(504, "El connector no respondió a tiempo")).toBe("El connector no respondió a tiempo");
    expect(describeHttpError(500, "stack interno")).toBe("Error del servidor (500)");
  });

  it("un 400 del Worker muestra su texto; un 201 sin id es inesperado", async () => {
    const bad = await createBuilding({ name: "" }, { fetchImpl: fakeFetch(400, { error: "name no puede estar vacío" }).fetchImpl }).catch((e: unknown) => e);
    expect((bad as ApiError).message).toBe("name no puede estar vacío");
    const weird = await createBuilding({ name: "x" }, { fetchImpl: fakeFetch(201, {}).fetchImpl }).catch((e: unknown) => e);
    expect((weird as ApiError).message).toBe("Respuesta inesperada del servidor");
  });
});

describe("sesión", () => {
  it("401 usa texto de sesión propia, sin mencionar Cloudflare Access", () => {
    expect(SESSION_INVALID_MESSAGE).not.toMatch(/Cloudflare|Access/);
    expect(describeHttpError(401)).toBe(SESSION_INVALID_MESSAGE);
    expect(SESSION_INVALID_MESSAGE).toBe("Tu sesión caducó");
  });

  it("requestConnectorToken también envía la cabecera de cliente", async () => {
    const { fetchImpl, calls } = fakeFetch(201, { token: "t", expiresAt: "2026-11-26T12:10:00.000Z", installCommand: "x" });
    await requestConnectorToken("b-1", { fetchImpl });
    expect(new Headers(calls[0]?.init.headers).get("X-AC-Client")).toBe("web");
  });
});

describe("auditoría", () => {
  it("acepta los tipos de las tareas a agentes y sigue rechazando los desconocidos", () => {
    const base = { id: "a-1", buildingId: "b", sessionId: null, actor: "steve", mode: null, detail: "perfil=default", createdAt: "2026-12-18T10:00:00.000Z" };
    for (const kind of ["task.create", "task.cancel", "task.result"]) expect(parseAuditEntry({ ...base, kind }), kind).toEqual({ ...base, kind });
    expect(parseAuditEntry({ ...base, kind: "task.otro" })).toBeNull();
  });
});
