// Costura Worker ↔ interfaz de las claves de agente: las dos mitades se escribieron por separado
// contra `keys-protocol.ts`. Aquí las respuestas REALES del Worker pasan por los validadores
// estrictos del cliente; si alguna forma se desvía, el panel mostraría «Respuesta inesperada».
import { describe, expect, it } from "vitest";
import { parseAgentKeyCreateResponse, parseAgentKeyList, parseAgentKeyResponse } from "../../src/lib/keys-client";
import { KEY_ROUTES } from "../../src/lib/keys-protocol";
import { parseAuditList } from "../../src/lib/api-client";
import { SESSION_COOKIE } from "../../worker/src/session";
import { ADMIN, createHarness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const B = "dokploy-01";

async function humanSession() {
  const h = await createHarness(ADMIN);
  const res = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  expect(res.status).toBe(200);
  const cookie = /ac_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  const headers = { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" };
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    h.request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { call };
}

describe("las respuestas del Worker pasan los validadores del cliente", () => {
  it("alta, lista, concesión de terminal completa, revocación y su auditoría", async () => {
    const { call } = await humanSession();

    const createdRes = await call("POST", KEY_ROUTES.create, { name: "Agente de guardia", kind: "mcp", scopes: ["read", "terminal:pty"], buildingIds: [B], expiresInDays: 7 });
    expect(createdRes.status).toBe(201);
    const created = parseAgentKeyCreateResponse(await createdRes.json());
    expect(created).not.toBeNull();
    const id = created?.key.id ?? "";
    expect(created?.key).toMatchObject({ kind: "mcp", scopes: ["read", "terminal:pty"], buildingIds: [B], ptyBuildingIds: [], status: "active", lastUsedAt: null });

    const list = parseAgentKeyList(await (await call("GET", KEY_ROUTES.list)).json());
    expect(list?.map((k) => k.id)).toEqual([id]);

    const granted = parseAgentKeyResponse(await (await call("PUT", KEY_ROUTES.ptyGrant(id, B), { enabled: true })).json());
    expect(granted?.ptyBuildingIds).toEqual([B]);

    const revoked = parseAgentKeyResponse(await (await call("POST", KEY_ROUTES.revoke(id))).json());
    expect(revoked?.status).toBe("revoked");
    expect(revoked?.revokedAt).not.toBeNull();

    const raw = (await (await call("GET", "/api/audit?limit=200")).json()) as unknown[];
    const kinds = new Set((parseAuditList(raw) ?? []).map((e) => e.kind));
    expect(kinds.has("key.create")).toBe(true);
    expect(kinds.has("key.pty.grant")).toBe(true);
    expect(kinds.has("key.revoke")).toBe(true);
    // Ninguna entrada servida por el Worker se pierde en el cliente por tipo desconocido.
    expect(parseAuditList(raw)?.length).toBe(raw.length);
  });
});
