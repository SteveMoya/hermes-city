// Alcance de la excepción de Access (worker/src/auth.ts + MACHINE_ROUTES) y rechazo de
// credenciales en las dos rutas de máquina del connector (worker/src/connectors.ts).
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { accessAuth, type AuthVariables } from "../../worker/src/auth";
import {
  authenticateConnector,
  isMachineRoute,
  MACHINE_ROUTES,
  registerConnector,
  type ConnectorCredentials,
  type ConnectorStore,
  type ConsumeResult,
  type NewConnectorRow,
} from "../../worker/src/connectors";
import { sha256Hex } from "../../worker/src/crypto";
import type { AuthEnv } from "../../worker/src/jwt";

const ACCESS_ENV: AuthEnv = { ACCESS_TEAM_DOMAIN: "steve.cloudflareaccess.com", ACCESS_AUD: "aud-tag" };
const BYPASS_ENV: AuthEnv = { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", DEV_AUTH_BYPASS: "true" };

/** App mínima con el MISMO middleware y orden que worker/src/index.ts. */
function buildApp() {
  const app = new Hono<{ Bindings: AuthEnv; Variables: AuthVariables }>();
  app.use("/api/*", accessAuth());
  app.use("/ws/*", accessAuth());
  app.get("/api/health", (c) => c.json({ ok: true }));
  app.post("/api/connectors/register", (c) => c.text("machine:register"));
  app.get("/ws/connector", (c) => c.text("machine:ws-connector"));
  app.all("*", (c) => c.text(`protected:${c.req.method} ${c.req.path} actor=${c.get("actor") ?? "-"}`));
  return app;
}

// Todas las rutas protegidas del Worker (Fases 2 y 3) y variantes engañosas de las de máquina.
const PROTECTED: Array<[string, string]> = [
  ["GET", "/api/world"],
  ["GET", "/api/export"],
  ["POST", "/api/buildings"],
  ["PATCH", "/api/buildings/hermes-local"],
  ["DELETE", "/api/buildings/hermes-local"],
  ["POST", "/api/floors"],
  ["PATCH", "/api/floors/f1"],
  ["DELETE", "/api/floors/f1"],
  ["POST", "/api/agents"],
  ["PATCH", "/api/agents/a1"],
  ["DELETE", "/api/agents/a1"],
  ["POST", "/api/agents/a1/move"],
  ["POST", "/api/ingest/metrics"],
  ["POST", "/api/ingest/agent-state"],
  ["POST", "/api/connectors/token"],
  ["POST", "/api/connectors/c1/revoke"],
  ["PATCH", "/api/buildings/hermes-local/terminal"],
  ["GET", "/api/audit?buildingId=hermes-local"],
  ["GET", "/ws/world"],
  ["GET", "/ws/terminal?buildingId=hermes-local"],
  // Variantes: otro método, barra final, sufijos, mayúsculas, rutas hermanas.
  ["GET", "/api/connectors/register"],
  ["PUT", "/api/connectors/register"],
  ["DELETE", "/api/connectors/register"],
  ["POST", "/api/connectors/register/"],
  ["POST", "/api/connectors/register/extra"],
  ["POST", "/api/connectors/registerx"],
  ["POST", "/api/connectors"],
  ["POST", "/ws/connector"],
  ["GET", "/ws/connector/"],
  ["GET", "/ws/connectorx"],
  ["GET", "/ws/connector/../world"],
  ["HEAD", "/ws/connector"],
  ["GET", "/api/connectors/register/../../world"],
];

describe("Access: solo las dos rutas de máquina quedan fuera", () => {
  it("MACHINE_ROUTES contiene exactamente register (POST) y /ws/connector (GET)", () => {
    expect(MACHINE_ROUTES).toEqual([
      { method: "POST", path: "/api/connectors/register" },
      { method: "GET", path: "/ws/connector" },
    ]);
    expect(isMachineRoute("POST", "/api/connectors/register")).toBe(true);
    expect(isMachineRoute("GET", "/ws/connector")).toBe(true);
    expect(isMachineRoute("GET", "/api/connectors/register")).toBe(false);
    expect(isMachineRoute("POST", "/ws/connector")).toBe(false);
  });

  it.each(PROTECTED)("%s %s exige Access (401 sin sesión)", async (method, path) => {
    const res = await buildApp().request(path, { method }, ACCESS_ENV);
    expect(res.status).toBe(401);
  });

  it.each(PROTECTED)("%s %s rechaza un JWT basura", async (method, path) => {
    const res = await buildApp().request(path, { method, headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } }, ACCESS_ENV);
    expect(res.status).toBe(401);
  });

  it("las rutas de máquina llegan a SU manejador sin sesión de Access (que valida sus credenciales)", async () => {
    const app = buildApp();
    const register = await app.request("/api/connectors/register", { method: "POST" }, ACCESS_ENV);
    expect(await register.text()).toBe("machine:register");
    const ws = await app.request("/ws/connector", { method: "GET" }, ACCESS_ENV);
    expect(await ws.text()).toBe("machine:ws-connector");
  });

  it("en mayúsculas no es la ruta de máquina: nunca llega a su manejador", async () => {
    // Hono distingue mayúsculas: /API/… no casa ni con /api/* ni con ninguna ruta real (404).
    const res = await buildApp().request("/API/connectors/register", { method: "POST" }, ACCESS_ENV);
    expect(await res.text()).not.toContain("machine:");
    expect(isMachineRoute("POST", "/API/connectors/register")).toBe(false);
  });

  it("una ruta codificada que equivale a la de máquina solo puede llegar al manejador de máquina", async () => {
    const res = await buildApp().request("/api/connectors/%72egister", { method: "POST" }, ACCESS_ENV);
    if (res.status === 200) expect(await res.text()).toBe("machine:register");
    else expect(res.status).toBe(401);
  });

  it("/api/health sigue siendo pública y el bypass local fija actor = dev", async () => {
    const app = buildApp();
    expect((await app.request("/api/health", {}, ACCESS_ENV)).status).toBe(200);
    const res = await app.request("/api/world", {}, BYPASS_ENV);
    expect(await res.text()).toContain("actor=dev");
  });
});

// --- Las rutas de máquina rechazan credenciales ausentes o inválidas ---

class MemoryStore implements ConnectorStore {
  connectors: Array<NewConnectorRow & { revokedAt: string | null }> = [];
  async consumeToken(): Promise<ConsumeResult> {
    return { status: "unknown" };
  }
  async insertConnector(row: NewConnectorRow): Promise<void> {
    this.connectors.push({ ...row, revokedAt: null });
  }
  async revokeOtherConnectors(): Promise<string[]> {
    return [];
  }
  async findBySecretHash(secretHash: string): Promise<ConnectorCredentials | null> {
    const row = this.connectors.find((c) => c.secretHash === secretHash);
    return row ? { id: row.id, buildingId: row.buildingId, revokedAt: row.revokedAt } : null;
  }
}

const SECRET = "s".repeat(43);
const fingerprint = { hostname: "workstation", os: "linux", arch: "amd64", version: "0.3.0" };

async function storeWithConnector(revokedAt: string | null): Promise<MemoryStore> {
  const store = new MemoryStore();
  store.connectors.push({
    id: "c1",
    buildingId: "hermes-local",
    tokenHash: "t",
    secretHash: await sha256Hex(SECRET),
    fingerprint,
    createdAt: "2026-11-26T12:00:00.000Z",
    revokedAt,
  });
  return store;
}

describe("GET /ws/connector: credenciales del connector", () => {
  it("acepta el secreto vigente", async () => {
    expect(await authenticateConnector(`Bearer ${SECRET}`, await storeWithConnector(null))).toEqual({ ok: true, connectorId: "c1", buildingId: "hermes-local" });
  });
  it.each([
    ["sin cabecera", undefined],
    ["vacía", ""],
    ["Basic", `Basic ${SECRET}`],
    ["Bearer vacío", "Bearer "],
    ["demasiado corto", "Bearer abc"],
    ["con caracteres raros", `Bearer ${"s".repeat(40)}!!!`],
    ["secreto desconocido", `Bearer ${"x".repeat(43)}`],
  ])("rechaza %s con 401", async (_name, header) => {
    const result = await authenticateConnector(header, await storeWithConnector(null));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });
  it("rechaza un connector revocado con 401", async () => {
    const result = await authenticateConnector(`Bearer ${SECRET}`, await storeWithConnector("2026-11-26T12:30:00.000Z"));
    expect(result).toEqual({ ok: false, status: 401, error: "Connector revocado" });
  });
});

describe("POST /api/connectors/register: credenciales de alta", () => {
  const deps = { newId: () => "c-new", newSecret: () => "n".repeat(43) };
  it.each([
    ["cuerpo vacío", undefined, 400],
    ["sin token", { fingerprint }, 400],
    ["token con formato inválido", { token: "corto", fingerprint }, 400],
    ["sin fingerprint", { token: "t".repeat(43) }, 400],
    ["fingerprint incompleto", { token: "t".repeat(43), fingerprint: { hostname: "x" } }, 400],
    ["token desconocido", { token: "t".repeat(43), fingerprint }, 401],
  ])("rechaza %s", async (_name, body, status) => {
    const store = new MemoryStore();
    const result = await registerConnector(body, store, Date.now(), deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(status);
    expect(store.connectors).toHaveLength(0);
  });
});
