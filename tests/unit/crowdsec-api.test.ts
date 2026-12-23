// CrowdSec (S6): el cliente admin-api lee la capacidad y el estado `crowdsec` del bundle (validando la
// forma) y lista los servidores para «Todos los servidores».
import { describe, expect, it } from "vitest";
import { getServerAdmin, listAdminServers } from "../../src/lib/admin-api";

function fakeFetch(body: unknown): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl: typeof fetch = (input) => {
    urls.push(String(input));
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  };
  return { fetchImpl, urls };
}

const AT = "2026-12-20T12:00:00.000Z";
const base = {
  buildingId: "b1",
  capabilities: { allowActions: true, packageManager: "apt", clamav: false, crowdsec: true },
  settings: { autoUpdate: false, autoUpdateHour: 4 },
  updates: null,
  security: null,
  processes: null,
  actions: [],
};
const crowdsec = {
  installed: true,
  version: "v1.6.4",
  alerts: [{ id: 1, scenario: "crowdsecurity/ssh-bf", sourceIp: "192.0.2.10", sourceCountry: null, createdAt: AT, eventsCount: 4 }, { id: "x" }],
  decisions: [{ id: 2, value: "198.51.100.7", type: "ban", scope: "Ip", duration: "3h", origin: "crowdsec", scenario: null }, { id: 3 }],
  measuredAt: AT,
};

describe("bundle con CrowdSec", () => {
  it("lee la capacidad y el estado, y descarta las filas malformadas", async () => {
    const bundle = await getServerAdmin("b1", { fetchImpl: fakeFetch({ ...base, crowdsec }).fetchImpl });
    expect(bundle.capabilities.crowdsec).toBe(true);
    expect(bundle.crowdsec).toEqual({ ...crowdsec, alerts: [crowdsec.alerts[0]], decisions: [crowdsec.decisions[0]] });
  });

  it("un Worker anterior (sin crowdsec) deja la capacidad en false y el estado en null", async () => {
    const { crowdsec: _drop, ...caps } = base.capabilities;
    const bundle = await getServerAdmin("b1", { fetchImpl: fakeFetch({ ...base, capabilities: caps }).fetchImpl });
    expect(bundle.capabilities.crowdsec).toBe(false);
    expect(bundle.crowdsec).toBeNull();
  });

  it("un estado crowdsec sin la forma del contrato invalida la respuesta (no se inventa nada)", async () => {
    await expect(getServerAdmin("b1", { fetchImpl: fakeFetch({ ...base, crowdsec: { installed: "sí" } }).fetchImpl })).rejects.toThrow();
  });
});

describe("listAdminServers", () => {
  it("devuelve id, nombre y versión del connector de cada servidor del mundo", async () => {
    const { fetchImpl, urls } = fakeFetch({
      id: "w",
      buildings: [
        { id: "a", name: "Alfa", connector: { id: "c", status: "online", version: "v0.11.0" } },
        { id: "b", name: "Beta", connector: null },
        { id: 3, name: "roto" },
      ],
    });
    expect(await listAdminServers({ fetchImpl })).toEqual([
      { id: "a", name: "Alfa", connectorStatus: "online", connectorVersion: "v0.11.0" },
      { id: "b", name: "Beta", connectorStatus: null, connectorVersion: null },
    ]);
    expect(urls).toEqual(["/api/world"]);
  });
});
