// Ataque (verificador T28, A1): una clave limitada a un servidor y con alcance `audit` no puede leer
// la auditoría de otros servidores ni la de sesiones (`_auth`), ni pedirla sin filtro.
import { describe, expect, it } from "vitest";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const A = "dokploy-01";
const B = "hermes-local";

async function seed(h: Harness, buildingIds: string[] | null): Promise<string> {
  const minted = await mintAgentKey({ worldId: "demo", name: "auditor", kind: "api", scopes: ["audit"], buildingIds, expiresInDays: 30, createdBy: "steve" }, Date.now());
  expect(await new D1AgentKeyRepository(h.env.DB).insertIfBelowLimit(minted.row, new Date(0).toISOString(), 1000)).toBe(true);
  return minted.secret;
}

const audit = (h: Harness, secret: string, query: string): Promise<Response> => h.request(`${ORIGIN}/api/audit${query}`, { headers: { Authorization: `Bearer ${secret}` } });

describe("GET /api/audit con una clave restringida por servidor", () => {
  it("solo sirve la auditoría de sus servidores", async () => {
    const h = await createHarness();
    const secret = await seed(h, [A]);
    expect((await audit(h, secret, `?buildingId=${A}`)).status).toBe(200);
    expect((await audit(h, secret, `?buildingId=${B}`)).status).toBe(403);
    expect((await audit(h, secret, "?buildingId=_auth")).status).toBe(403);
    expect((await audit(h, secret, "")).status).toBe(403);
  });

  it("una clave sin restricción conserva la lectura global", async () => {
    const h = await createHarness();
    const secret = await seed(h, null);
    expect((await audit(h, secret, "")).status).toBe(200);
    expect((await audit(h, secret, `?buildingId=${B}`)).status).toBe(200);
    expect((await audit(h, secret, "?buildingId=_auth")).status).toBe(200);
  });
});
