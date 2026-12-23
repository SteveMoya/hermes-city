// T26 (rebanada 2): tabla ruta → alcance (función pura, falla cerrado) y limitador en memoria.
import { describe, expect, it } from "vitest";
import { AGENT_KEY_SCOPES, type AgentKeyScope } from "../../src/lib/keys-protocol";
import { FixedWindowLimiter } from "../../worker/src/key-rate-limit";
import { actionScope, authorizeKeyRoute, KEY_ROUTE_RULES, matchKeyRoute, storageScope } from "../../worker/src/key-scopes";

const ALL: AgentKeyScope[] = [...AGENT_KEY_SCOPES];

describe("matchKeyRoute: lista blanca exacta de método + ruta", () => {
  it("reconoce solo las rutas de la tabla y extrae el servidor", () => {
    expect(matchKeyRoute("GET", "/api/world")).toMatchObject({ buildingId: null, rule: { scopes: ["read"] } });
    expect(matchKeyRoute("HEAD", "/api/world")).toMatchObject({ rule: { scopes: ["read"] } });
    expect(matchKeyRoute("GET", "/api/buildings/dokploy-01/admin")).toMatchObject({ buildingId: "dokploy-01", rule: { scopes: ["read"] } });
    expect(matchKeyRoute("GET", "/api/buildings/dokploy-01/actions/abc")).toMatchObject({ buildingId: "dokploy-01" });
    expect(matchKeyRoute("POST", "/api/buildings/dokploy-01/actions")).toMatchObject({ buildingId: "dokploy-01", rule: { scopes: ["read", "actions"], refine: "action" } });
    expect(matchKeyRoute("POST", "/api/buildings/dokploy-01/storage")).toMatchObject({ rule: { scopes: ["read", "actions", "files:write"], refine: "storage" } });
    expect(matchKeyRoute("GET", "/api/notifications")).toMatchObject({ rule: { scopes: ["read"] } });
    expect(matchKeyRoute("GET", "/api/audit")).toMatchObject({ rule: { scopes: ["audit"] } });
  });

  it.each([
    ["POST", "/api/world"],
    ["GET", "/api/world/"],
    ["GET", "/api/World"],
    ["GET", "//api/world"],
    ["GET", "/api/world;x=1"],
    ["GET", "/api/export"],
    ["GET", "/api/keys"],
    ["POST", "/api/keys"],
    ["POST", "/api/keys/abc/revoke"],
    ["PUT", "/api/keys/abc/pty/dokploy-01"],
    ["DELETE", "/api/keys/abc"],
    ["POST", "/api/buildings"],
    ["PATCH", "/api/buildings/dokploy-01"],
    ["DELETE", "/api/buildings/dokploy-01"],
    ["PATCH", "/api/buildings/dokploy-01/terminal"],
    ["PUT", "/api/buildings/dokploy-01/settings"],
    ["GET", "/api/buildings/dokploy-01/actions"],
    ["POST", "/api/buildings/dokploy-01/admin"],
    ["GET", "/api/buildings/dokploy-01/admin/x"],
    ["GET", "/api/buildings/a/b/admin"],
    ["POST", "/api/connectors/token"],
    ["POST", "/api/connectors/c1/revoke"],
    ["POST", "/api/notifications/read"],
    ["POST", "/api/notifications/clear-read"],
    ["POST", "/api/ingest/metrics"],
    ["GET", "/ws/world"],
    ["GET", "/ws/terminal"],
    ["GET", "/mcp"],
    ["POST", "/mcp"],
    ["GET", "/"],
  ])("%s %s no está en la tabla", (method, path) => {
    expect(matchKeyRoute(method, path)).toBeNull();
    expect(authorizeKeyRoute(method, path, ALL, null)).toMatchObject({ ok: false });
  });

  it("terminal:readonly abre SOLO el exec de solo lectura; terminal:pty, SOLO las cuatro rutas de sesión", () => {
    expect(KEY_ROUTE_RULES.filter((r) => r.scopes.includes("terminal:readonly")).map((r) => `${r.method} ${r.template}`)).toEqual(["POST /api/buildings/:id/terminal/exec"]);
    expect(matchKeyRoute("POST", "/api/buildings/dokploy-01/terminal/exec")).toMatchObject({ buildingId: "dokploy-01", rule: { scopes: ["terminal:readonly"] } });
    for (const [method, path] of [["GET", "/api/buildings/dokploy-01/terminal/exec"], ["POST", "/api/buildings/dokploy-01/terminal"], ["PATCH", "/api/buildings/dokploy-01/terminal"], ["POST", "/api/buildings/dokploy-01/terminal/exec/"]] as const) {
      expect(matchKeyRoute(method, path), `${method} ${path}`).toBeNull();
    }
    expect(authorizeKeyRoute("POST", "/api/buildings/dokploy-01/terminal/exec", ["read", "actions", "files:write", "terminal:pty", "audit"], null)).toMatchObject({ ok: false, reason: "scope" });
    expect(authorizeKeyRoute("POST", "/api/buildings/dokploy-01/terminal/exec", ["terminal:readonly"], ["hermes-local"])).toMatchObject({ ok: false, reason: "building" });
    expect(KEY_ROUTE_RULES.filter((r) => r.scopes.includes("terminal:pty")).map((r) => `${r.method} ${r.template}`)).toEqual([
      "POST /api/buildings/:id/terminal/sessions",
      "POST /api/buildings/:id/terminal/sessions/:sessionId/input",
      "GET /api/buildings/:id/terminal/sessions/:sessionId/output",
      "POST /api/buildings/:id/terminal/sessions/:sessionId/close",
    ]);
    const sid = "0b0e7a52-6c1d-4f6e-9d51-3f3c1f0a9b77";
    expect(matchKeyRoute("GET", `/api/buildings/dokploy-01/terminal/sessions/${sid}/output`)).toMatchObject({ buildingId: "dokploy-01" });
    // Sin listado de sesiones, sin ids que no sean un UUID y sin subrutas nuevas.
    for (const [method, path] of [["GET", "/api/buildings/dokploy-01/terminal/sessions"], ["POST", "/api/buildings/dokploy-01/terminal/sessions/abc/input"], ["POST", `/api/buildings/dokploy-01/terminal/sessions/${sid.toUpperCase()}/input`], ["POST", `/api/buildings/dokploy-01/terminal/sessions/${sid}/resize`], ["GET", `/api/buildings/dokploy-01/terminal/sessions/${sid}`], ["POST", `/api/buildings/dokploy-01/terminal/sessions/${sid}/input/x`]] as const) {
      expect(matchKeyRoute(method, path), `${method} ${path}`).toBeNull();
    }
    for (const rule of KEY_ROUTE_RULES.filter((r) => r.scopes.includes("terminal:pty"))) expect(rule.scopes).toEqual(["terminal:pty"]);
    expect(authorizeKeyRoute("GET", "/api/world", ["terminal:readonly", "terminal:pty"], null)).toMatchObject({ ok: false });
  });
});

describe("authorizeKeyRoute: alcance y servidor", () => {
  it("exige uno de los alcances de la regla", () => {
    expect(authorizeKeyRoute("GET", "/api/world", ["read"], null)).toMatchObject({ ok: true });
    expect(authorizeKeyRoute("GET", "/api/world", ["actions", "audit"], null)).toMatchObject({ ok: false });
    expect(authorizeKeyRoute("GET", "/api/world", [], null)).toMatchObject({ ok: false });
    expect(authorizeKeyRoute("GET", "/api/audit", ["audit"], null)).toMatchObject({ ok: true });
    expect(authorizeKeyRoute("GET", "/api/audit", ["read", "actions"], null)).toMatchObject({ ok: false });
    expect(authorizeKeyRoute("POST", "/api/buildings/dokploy-01/actions", ["read"], null)).toMatchObject({ ok: true });
    expect(authorizeKeyRoute("POST", "/api/buildings/dokploy-01/actions", ["actions"], null)).toMatchObject({ ok: true });
    expect(authorizeKeyRoute("POST", "/api/buildings/dokploy-01/actions", ["audit"], null)).toMatchObject({ ok: false });
  });

  it("con lista de servidores, un servidor fuera de ella se deniega; las lecturas globales no se filtran", () => {
    const only = ["hermes-local"];
    expect(authorizeKeyRoute("GET", "/api/buildings/hermes-local/admin", ["read"], only)).toMatchObject({ ok: true, buildingId: "hermes-local" });
    expect(authorizeKeyRoute("GET", "/api/buildings/dokploy-01/admin", ["read"], only)).toMatchObject({ ok: false });
    expect(authorizeKeyRoute("POST", "/api/buildings/dokploy-01/actions", ["actions"], only)).toMatchObject({ ok: false });
    expect(authorizeKeyRoute("POST", "/api/buildings/dokploy-01/storage", ["actions"], only)).toMatchObject({ ok: false });
    expect(authorizeKeyRoute("GET", "/api/buildings/dokploy-01/actions/abc", ["read"], only)).toMatchObject({ ok: false });
    expect(authorizeKeyRoute("GET", "/api/world", ["read"], only)).toMatchObject({ ok: true });
    expect(authorizeKeyRoute("GET", "/api/buildings/dokploy-01/admin", ["read"], [])).toMatchObject({ ok: false });
  });

  it("un id de servidor que no es canónico se deniega a toda clave (sin decodificar ni adivinar)", () => {
    for (const id of ["%68ermes-local", "Hermes-Local", "hermes-local%00", "hermes-local%2f..", "..", "hermes_local", `a${"b".repeat(64)}`]) {
      expect(authorizeKeyRoute("GET", `/api/buildings/${id}/admin`, ALL, null), id).toMatchObject({ ok: false });
      expect(authorizeKeyRoute("GET", `/api/buildings/${id}/admin`, ALL, ["hermes-local"]), id).toMatchObject({ ok: false });
    }
  });
});

describe("alcance según el cuerpo (acciones y almacenamiento)", () => {
  it("solo proc.list es lectura; cualquier otra cosa (también lo desconocido o mal formado) exige actions", () => {
    expect(actionScope({ action: "proc.list" })).toBe("read");
    for (const body of [{ action: "reboot" }, { action: "updates.check" }, { action: "proc.signal" }, { action: "PROC.LIST" }, { action: " proc.list" }, { action: ["proc.list"] }, {}, null, undefined, "proc.list", []]) {
      expect(actionScope(body), JSON.stringify(body)).toBe("actions");
    }
  });

  it("audit y list son lectura; read y text exigen actions; write, remove y lo desconocido exigen files:write", () => {
    expect(storageScope({ op: "audit" })).toBe("read");
    expect(storageScope({ op: "list", path: "/srv" })).toBe("read");
    expect(storageScope({ op: "read" })).toBe("actions");
    expect(storageScope({ op: "text" })).toBe("actions");
    for (const body of [{ op: "write" }, { op: "remove" }, { op: "LIST" }, { op: "READ" }, { op: " read" }, { op: ["read"] }, { op: "nuevo" }, {}, null, undefined, "list", []]) {
      expect(storageScope(body), JSON.stringify(body)).toBe("files:write");
    }
  });
});

describe("FixedWindowLimiter: ventana fija en memoria, mapa acotado", () => {
  it("admite `limit` por ventana y rechaza la siguiente con los segundos que faltan", () => {
    const limiter = new FixedWindowLimiter(3, 60_000, 10);
    expect(limiter.take("a", 1_000)).toEqual({ ok: true });
    expect(limiter.take("a", 2_000)).toEqual({ ok: true });
    expect(limiter.take("a", 30_000)).toEqual({ ok: true });
    expect(limiter.take("a", 31_000)).toEqual({ ok: false, retryAfterSeconds: 30 });
    expect(limiter.take("a", 60_999)).toEqual({ ok: false, retryAfterSeconds: 1 });
    // Otra clave no se ve afectada.
    expect(limiter.take("b", 31_000)).toEqual({ ok: true });
    // Ventana nueva.
    expect(limiter.take("a", 61_000)).toEqual({ ok: true });
  });

  it("nunca guarda más de `maxEntries` claves y `reset` lo vacía", () => {
    const limiter = new FixedWindowLimiter(1, 60_000, 3);
    for (let i = 0; i < 50; i++) limiter.take(`k${i}`, 1_000 + i);
    expect(limiter.size).toBeLessThanOrEqual(3);
    // Las ventanas caducadas se podan antes de desalojar ninguna viva.
    const fresh = new FixedWindowLimiter(1, 1_000, 2);
    fresh.take("vieja", 0);
    fresh.take("viva", 5_000);
    fresh.take("nueva", 5_100);
    expect(fresh.take("viva", 5_200)).toMatchObject({ ok: false });
    fresh.reset();
    expect(fresh.size).toBe(0);
    expect(fresh.take("viva", 5_300)).toEqual({ ok: true });
  });
});
