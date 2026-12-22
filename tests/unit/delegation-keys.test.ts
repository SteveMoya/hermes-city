// Parte B (B1): clave vinculada a un servidor de origen con el alcance `tasks:delegate`. El origen queda en la
// clave (lo fija una persona al crearla) y es lo único que el Worker usará como origen de una delegación.
import { describe, expect, it } from "vitest";
import { KEY_ROUTES, type AgentKeyCreateResponse, type AgentKeyListResponse } from "../../src/lib/keys-protocol";
import { SESSION_COOKIE } from "../../worker/src/session";
import { ADMIN, createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const B = "dokploy-01";
const DELEGATE = { name: "Cron de informes", kind: "mcp", scopes: ["tasks:delegate"], buildingIds: null, originBuildingId: B };

interface Rig {
  h: Harness;
  human: Record<string, string>;
}

async function rig(): Promise<Rig> {
  const h = await createHarness(ADMIN);
  const res = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  expect(res.status).toBe(200);
  const cookie = /ac_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  return { h, human: { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" } };
}

const post = (r: Rig, body: unknown): Promise<Response> => r.h.request(`${ORIGIN}${KEY_ROUTES.create}`, { method: "POST", headers: r.human, body: JSON.stringify(body) });
const count = (h: Harness, table: string): number => Number(h.d1.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).all()[0]?.["n"]);

async function auditDetails(r: Rig, kind: string): Promise<string[]> {
  const res = await r.h.request(`${ORIGIN}/api/audit?limit=200`, { headers: { Cookie: r.human["Cookie"] ?? "" } });
  return ((await res.json()) as Array<{ kind: string; detail: string | null }>).filter((e) => e.kind === kind).map((e) => e.detail ?? "");
}

describe("POST /api/keys con tasks:delegate", () => {
  it("201: la clave queda vinculada a su servidor de origen, en D1, en el listado y en la auditoría", async () => {
    const r = await rig();
    const res = await post(r, DELEGATE);
    expect(res.status).toBe(201);
    const { key } = (await res.json()) as AgentKeyCreateResponse;
    expect(key).toMatchObject({ scopes: ["tasks:delegate"], originBuildingId: B });
    expect(r.h.d1.sql.prepare("SELECT origin_building_id FROM agent_keys WHERE id = ?").all(key.id)[0]?.["origin_building_id"]).toBe(B);
    const list = (await (await r.h.request(`${ORIGIN}${KEY_ROUTES.list}`, { headers: r.human })).json()) as AgentKeyListResponse;
    expect(list.keys[0]?.originBuildingId).toBe(B);
    expect((await auditDetails(r, "key.create")).some((d) => d.includes(`origen=${B}`))).toBe(true);
  });

  it("sin servidor de origen → 400 y no se crea nada", async () => {
    const r = await rig();
    for (const originBuildingId of [undefined, null, ""]) {
      const res = await post(r, { ...DELEGATE, originBuildingId });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("tasks:delegate exige originBuildingId: el servidor desde el que delega la clave");
    }
    expect(count(r.h, "agent_keys")).toBe(0);
  });

  it("origen sin el alcance tasks:delegate → 400 (no se guarda un origen que nada usa)", async () => {
    const r = await rig();
    const res = await post(r, { ...DELEGATE, scopes: ["read"] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("originBuildingId solo se admite con el alcance tasks:delegate");
    expect(count(r.h, "agent_keys")).toBe(0);
  });

  it("un origen que no existe → 422 y no se crea nada", async () => {
    const r = await rig();
    const res = await post(r, { ...DELEGATE, originBuildingId: "no-existe" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toBe("No existe el servidor no-existe");
    expect(count(r.h, "agent_keys")).toBe(0);
  });

  it("una clave sin tasks:delegate sigue como antes: sin origen", async () => {
    const r = await rig();
    const res = await post(r, { name: "Lectura", kind: "api", scopes: ["read"], buildingIds: null });
    expect(res.status).toBe(201);
    expect(((await res.json()) as AgentKeyCreateResponse).key.originBuildingId).toBeNull();
  });

  it("borrar el servidor de origen deja la clave sin origen (no puede delegar desde otro)", async () => {
    const r = await rig();
    const { key } = (await (await post(r, DELEGATE)).json()) as AgentKeyCreateResponse;
    r.h.d1.sql.prepare("DELETE FROM buildings WHERE id = ?").run(B);
    expect(r.h.d1.sql.prepare("SELECT origin_building_id FROM agent_keys WHERE id = ?").all(key.id)[0]?.["origin_building_id"]).toBeNull();
  });
});
