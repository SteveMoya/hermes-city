// Cliente REST de las claves de agente: rutas y cuerpos del contrato, cabecera de cliente y
// validación campo a campo de cada respuesta (una respuesta mal formada es un error).
import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/lib/api-client";
import {
  createAgentKey,
  deleteAgentKey,
  listAgentKeys,
  parseAgentKeyCreateResponse,
  parseAgentKeyInfo,
  parseAgentKeyList,
  revokeAgentKey,
  setAgentKeyPtyGrant,
} from "../../src/lib/keys-client";
import { AGENT_KEY_SECRET_PATTERN, type AgentKeyInfo } from "../../src/lib/keys-protocol";

// Secreto de prueba: cumple el patrón del contrato y es obviamente falso (relleno de «A»).
const FAKE_SECRET = `ack_api_${"A".repeat(43)}`;

const KEY: AgentKeyInfo = {
  id: "key-1",
  name: "agente de despliegue",
  kind: "api",
  prefix: "ack_api_AAAAAA",
  scopes: ["read", "terminal:pty"],
  buildingIds: ["srv-1"],
  ptyBuildingIds: [],
  originBuildingId: null,
  status: "active",
  createdAt: "2026-12-01T10:00:00.000Z",
  createdBy: "steve",
  expiresAt: "2027-03-01T10:00:00.000Z",
  revokedAt: null,
  lastUsedAt: null,
};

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

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("la promesa no falló");
}

describe("validación de AgentKeyInfo", () => {
  it("acepta una clave completa y la devuelve campo a campo, sin extras", () => {
    expect(FAKE_SECRET).toMatch(AGENT_KEY_SECRET_PATTERN);
    expect(parseAgentKeyInfo({ ...KEY, secretHash: "no-debe-pasar" })).toEqual(KEY);
    expect(parseAgentKeyInfo({ ...KEY, buildingIds: null, revokedAt: "2026-12-02T00:00:00.000Z", lastUsedAt: "2026-12-02T00:00:00.000Z", status: "revoked" })).toEqual({
      ...KEY,
      buildingIds: null,
      revokedAt: "2026-12-02T00:00:00.000Z",
      lastUsedAt: "2026-12-02T00:00:00.000Z",
      status: "revoked",
    });
  });

  it("rechaza cualquier campo ausente o de tipo incorrecto", () => {
    const broken: Array<Record<string, unknown>> = [
      { id: "" },
      { id: 7 },
      { name: null },
      { kind: "ssh" },
      { prefix: 12 },
      { scopes: "read" },
      { scopes: ["read", "root"] },
      { buildingIds: "srv-1" },
      { buildingIds: [1] },
      { ptyBuildingIds: null },
      { ptyBuildingIds: [null] },
      { originBuildingId: 3 },
      { status: "paused" },
      { createdAt: "ayer" },
      { createdBy: 1 },
      { expiresAt: null },
      { revokedAt: "nunca" },
      { lastUsedAt: 0 },
    ];
    for (const patch of broken) expect(parseAgentKeyInfo({ ...KEY, ...patch }), JSON.stringify(patch)).toBeNull();
    for (const field of Object.keys(KEY)) {
      const copy: Record<string, unknown> = { ...KEY };
      delete copy[field];
      expect(parseAgentKeyInfo(copy), `sin ${field}`).toBeNull();
    }
    expect(parseAgentKeyInfo(null)).toBeNull();
    expect(parseAgentKeyInfo([KEY])).toBeNull();
  });

  it("la lista es un error entero si una sola clave está mal formada", () => {
    expect(parseAgentKeyList({ keys: [KEY, { ...KEY, id: "key-2" }] })?.map((k) => k.id)).toEqual(["key-1", "key-2"]);
    expect(parseAgentKeyList({ keys: [] })).toEqual([]);
    expect(parseAgentKeyList({ keys: [KEY, { ...KEY, kind: "ssh" }] })).toBeNull();
    expect(parseAgentKeyList([KEY])).toBeNull();
    expect(parseAgentKeyList({})).toBeNull();
  });

  it("la respuesta de alta exige un secreto con el formato del contrato y del mismo tipo que la clave", () => {
    expect(parseAgentKeyCreateResponse({ key: KEY, secret: FAKE_SECRET })).toEqual({ key: KEY, secret: FAKE_SECRET });
    expect(parseAgentKeyCreateResponse({ key: KEY, secret: "ack_api_corto" })).toBeNull();
    expect(parseAgentKeyCreateResponse({ key: KEY })).toBeNull();
    expect(parseAgentKeyCreateResponse({ key: { ...KEY, id: "" }, secret: FAKE_SECRET })).toBeNull();
    // Un secreto MCP para una clave API delata una respuesta incoherente.
    expect(parseAgentKeyCreateResponse({ key: KEY, secret: `ack_mcp_${"A".repeat(43)}` })).toBeNull();
  });
});

describe("peticiones", () => {
  it("GET /api/keys con cookie del mismo origen y cabecera de cliente", async () => {
    const { fetchImpl, calls } = fakeFetch(200, { keys: [KEY] });
    expect(await listAgentKeys({ fetchImpl })).toEqual([KEY]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/keys");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.credentials).toBe("same-origin");
    expect(new Headers(calls[0]?.init.headers).get("X-AC-Client")).toBe("web");
    // Una clave de agente nunca se usa desde el panel: no viaja ninguna cabecera Authorization.
    expect(new Headers(calls[0]?.init.headers).get("Authorization")).toBeNull();
  });

  it("POST /api/keys envía el cuerpo del contrato y devuelve clave y secreto", async () => {
    const { fetchImpl, calls } = fakeFetch(201, { key: KEY, secret: FAKE_SECRET });
    const body = { name: "agente de despliegue", kind: "api" as const, scopes: ["read" as const], buildingIds: null, expiresInDays: 30 };
    expect(await createAgentKey(body, { fetchImpl })).toEqual({ key: KEY, secret: FAKE_SECRET });
    expect(calls[0]?.url).toBe("/api/keys");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(body);
  });

  it("POST /api/keys/:id/revoke codifica el id y devuelve la clave actualizada", async () => {
    const revoked = { ...KEY, status: "revoked", revokedAt: "2026-12-09T00:00:00.000Z" };
    const { fetchImpl, calls } = fakeFetch(200, { key: revoked });
    expect(await revokeAgentKey("key/1", { fetchImpl })).toEqual(revoked);
    expect(calls[0]?.url).toBe("/api/keys/key%2F1/revoke");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("PUT /api/keys/:id/pty/:buildingId envía { enabled } y devuelve la clave actualizada", async () => {
    const granted = { ...KEY, ptyBuildingIds: ["srv-1"] };
    const { fetchImpl, calls } = fakeFetch(200, { key: granted });
    expect(await setAgentKeyPtyGrant("key-1", "srv 1", true, { fetchImpl })).toEqual(granted);
    expect(calls[0]?.url).toBe("/api/keys/key-1/pty/srv%201");
    expect(calls[0]?.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ enabled: true });
  });

  it("DELETE /api/keys/:id sin cuerpo; devuelve el id eliminado", async () => {
    const { fetchImpl, calls } = fakeFetch(200, { id: "key/1" });
    expect(await deleteAgentKey("key/1", { fetchImpl })).toBe("key/1");
    expect(calls[0]?.url).toBe("/api/keys/key%2F1");
    expect(calls[0]?.init.method).toBe("DELETE");
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("una respuesta 2xx mal formada es un ApiError, nunca un dato a medias", async () => {
    const cases: Array<() => Promise<unknown>> = [
      () => listAgentKeys({ fetchImpl: fakeFetch(200, { keys: [{ ...KEY, scopes: ["root"] }] }).fetchImpl }),
      () => listAgentKeys({ fetchImpl: fakeFetch(200, null).fetchImpl }),
      () => createAgentKey({ name: "x", kind: "api", scopes: ["read"], buildingIds: null }, { fetchImpl: fakeFetch(201, { key: KEY, secret: "x" }).fetchImpl }),
      () => revokeAgentKey("key-1", { fetchImpl: fakeFetch(200, { ok: true }).fetchImpl }),
      () => deleteAgentKey("key-1", { fetchImpl: fakeFetch(200, { ok: true }).fetchImpl }),
      () => deleteAgentKey("key-1", { fetchImpl: fakeFetch(200, { id: "otra" }).fetchImpl }),
      () => setAgentKeyPtyGrant("key-1", "srv-1", false, { fetchImpl: fakeFetch(200, { key: { ...KEY, status: "x" } }).fetchImpl }),
    ];
    for (const run of cases) {
      const error = await rejection(run());
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).message).toBe("Respuesta inesperada del servidor");
    }
  });

  it("los errores HTTP salen con el mensaje del Worker en español", async () => {
    const error = await rejection(createAgentKey({ name: "x", kind: "api", scopes: ["read"], buildingIds: null }, { fetchImpl: fakeFetch(409, { error: "Límite de 50 claves activas alcanzado" }).fetchImpl }));
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).message).toBe("Límite de 50 claves activas alcanzado");
  });
});
