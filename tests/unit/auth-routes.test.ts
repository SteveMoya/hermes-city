// T16: matriz completa de rutas × credenciales contra la app REAL (Hono) con D1 sobre SQLite real.
// Cada petición sin sesión válida debe dar 401 sin tocar el WorldRoom ni la base de datos; las
// públicas solo devuelven la proyección pública; las mutaciones con sesión exigen X-AC-Client y Origin.
import { describe, expect, it } from "vitest";
import { parseSecret, SESSION_COOKIE, signSession } from "../../worker/src/session";
import { ADMIN, createHarness, SESSION_SECRET, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade" };
const NOW = Math.floor(Date.now() / 1000);

type Case = { method: string; path: string; body?: unknown; upgrade?: boolean };

/** TODAS las rutas de administrador registradas en el Worker (+ una inexistente). */
const ADMIN_ROUTES: Case[] = [
  { method: "GET", path: "/api/world" },
  { method: "GET", path: "/api/export" },
  { method: "GET", path: "/api/audit" },
  { method: "POST", path: "/api/buildings", body: { name: "Nuevo" } },
  { method: "PATCH", path: "/api/buildings/dokploy-01", body: { name: "Renombrado" } },
  { method: "DELETE", path: "/api/buildings/dokploy-01" },
  { method: "PATCH", path: "/api/buildings/dokploy-01/terminal", body: { enabled: true } },
  { method: "POST", path: "/api/floors", body: { buildingId: "dokploy-01", name: "F", kind: "bar", position: 9 } },
  { method: "PATCH", path: "/api/floors/dokploy-01-bar", body: { name: "X" } },
  { method: "DELETE", path: "/api/floors/dokploy-01-bar" },
  { method: "POST", path: "/api/agents", body: { floorId: "dokploy-01-bar", name: "A" } },
  { method: "PATCH", path: "/api/agents/roxy", body: { name: "R" } },
  { method: "DELETE", path: "/api/agents/roxy" },
  { method: "POST", path: "/api/agents/roxy/move", body: { floorId: "dokploy-01-bar" } },
  { method: "POST", path: "/api/ingest/metrics", body: {} },
  { method: "POST", path: "/api/ingest/agent-state", body: {} },
  { method: "POST", path: "/api/connectors/token", body: { buildingId: "dokploy-01" } },
  { method: "POST", path: "/api/connectors/c1/revoke", body: {} },
  { method: "GET", path: "/ws/world", upgrade: true },
  { method: "GET", path: "/ws/terminal?buildingId=dokploy-01", upgrade: true },
  { method: "GET", path: "/api/no-existe" },
  { method: "GET", path: "/cualquier-cosa" },
];

function init(c: Case, headers: Record<string, string> = {}): RequestInit {
  const base: Record<string, string> = { ...(c.upgrade ? UPGRADE : {}), ...headers };
  if (c.body !== undefined) {
    base["Content-Type"] = "application/json";
    return { method: c.method, headers: base, body: JSON.stringify(c.body) };
  }
  return { method: c.method, headers: base };
}

async function login(h: Harness): Promise<string> {
  const res = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  expect(res.status).toBe(200);
  const match = /ac_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "");
  return match?.[1] ?? "";
}

function count(h: Harness, table: string): number {
  return Number(h.d1.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).all()[0]?.["n"]);
}

function untouched(h: Harness): void {
  expect(h.room.forwarded).toHaveLength(0);
  expect(h.room.calls).toEqual({});
}

async function cookies(h: Harness): Promise<Record<string, string>> {
  const valid = await login(h);
  const secret = parseSecret(SESSION_SECRET) as Uint8Array<ArrayBuffer>;
  const expired = await signSession(secret, { u: "steve", iat: NOW - 20_000, exp: NOW - 5, sid: "viejo" });
  const [payload = "", sig = ""] = valid.split(".");
  const tamperedPayload = btoa(JSON.stringify({ u: "steve", iat: NOW, exp: NOW + 40_000, sid: "x" })).replace(/=+$/, "");
  const other = await signSession(parseSecret("cd".repeat(32)) as Uint8Array<ArrayBuffer>, { u: "steve", iat: NOW, exp: NOW + 600, sid: "otra-clave" });
  return {
    wrong: "garbage",
    tampered: `${tamperedPayload}.${sig}`,
    badSignature: `${payload}.${sig.slice(0, -3)}AAA`,
    otherKey: other,
    expired,
    valid,
  };
}

describe("sin sesión válida: TODA ruta de administrador → 401 y nada se toca", () => {
  it.each(["none", "wrong", "tampered", "badSignature", "otherKey", "expired"])("credencial %s", async (kind) => {
    const h = await createHarness();
    const jar = await cookies(h);
    const before = { buildings: count(h, "buildings"), floors: count(h, "floors"), agents: count(h, "agents"), audit: count(h, "audit_log") };
    h.room.calls = {};
    for (const route of ADMIN_ROUTES) {
      const headers: Record<string, string> = { "X-AC-Client": "web", Origin: ORIGIN };
      if (kind !== "none") headers["Cookie"] = `${SESSION_COOKIE}=${jar[kind]}`;
      const res = await h.request(`${ORIGIN}${route.path}`, init(route, headers));
      expect(res.status, `${route.method} ${route.path} con ${kind}`).toBe(401);
      expect(await res.json()).toEqual({ error: "No autenticado" });
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    untouched(h);
    expect({ buildings: count(h, "buildings"), floors: count(h, "floors"), agents: count(h, "agents"), audit: count(h, "audit_log") }).toEqual({ ...before, audit: before.audit });
  });

  it("la cookie ac_session no cuenta si va en otra cabecera o con otro nombre", async () => {
    const h = await createHarness();
    const valid = await login(h);
    const a = await h.request(`${ORIGIN}/api/world`, { headers: { Authorization: `Bearer ${valid}` } });
    const b = await h.request(`${ORIGIN}/api/world`, { headers: { Cookie: `session=${valid}` } });
    const c = await h.request(`${ORIGIN}/api/world?ac_session=${valid}`);
    for (const res of [a, b, c]) expect(res.status).toBe(401);
  });
});

describe("con sesión válida: las rutas de administrador están autorizadas", () => {
  it("GET con sesión y SIN X-AC-Client → autorizado (las lecturas no lo exigen)", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    for (const route of ADMIN_ROUTES.filter((r) => r.method === "GET")) {
      const res = await h.request(`${ORIGIN}${route.path}`, init(route, { Cookie: `${SESSION_COOKIE}=${cookie}` }));
      expect([401, 403], `${route.path}`).not.toContain(res.status);
    }
  });

  it("mutaciones con sesión SIN X-AC-Client → 403 y no se ejecuta nada", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    h.room.calls = {};
    const before = count(h, "buildings");
    for (const route of ADMIN_ROUTES.filter((r) => r.method !== "GET")) {
      const res = await h.request(`${ORIGIN}${route.path}`, init(route, { Cookie: `${SESSION_COOKIE}=${cookie}`, Origin: ORIGIN }));
      expect(res.status, `${route.method} ${route.path}`).toBe(403);
    }
    expect(count(h, "buildings")).toBe(before);
    untouched(h);
  });

  it("X-AC-Client con otro valor → 403", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    for (const value of ["", "WEB", "1", "true"]) {
      const res = await h.request(`${ORIGIN}/api/buildings`, init({ method: "POST", path: "", body: { name: "N" } }, { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": value, Origin: ORIGIN }));
      expect(res.status, JSON.stringify(value)).toBe(403);
    }
    expect(count(h, "buildings")).toBe(3);
  });

  it("mutación con sesión + X-AC-Client pero Origin de otro sitio → 403; con Origin propio o sin Origin → se ejecuta", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    const headers = (origin?: string): Record<string, string> => ({ Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", ...(origin ? { Origin: origin } : {}) });
    const post = (origin?: string, name = "N"): Promise<Response> => h.request(`${ORIGIN}/api/buildings`, init({ method: "POST", path: "", body: { name } }, headers(origin)));
    expect((await post("https://evil.example")).status).toBe(403);
    expect((await post("null")).status).toBe(403);
    expect((await post("https://agents.test.evil.example")).status).toBe(403);
    expect(count(h, "buildings")).toBe(3);
    const sameOrigin = await post(ORIGIN, "uno");
    expect(sameOrigin.status).toBe(201);
    expect((await post(undefined, "dos")).status).toBe(201);
    expect(count(h, "buildings")).toBe(5);
  });

  it("Content-Type no JSON con sesión y cabecera → 400 (nada se crea)", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    const res = await h.request(`${ORIGIN}/api/buildings`, {
      method: "POST",
      headers: { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "text/plain" },
      body: JSON.stringify({ name: "N" }),
    });
    expect(res.status).toBe(400);
    expect(count(h, "buildings")).toBe(3);
  });

  it("la sesión sigue valiendo si hay Access configurado; sin sesión, Access exige su JWT (401)", async () => {
    const h = await createHarness({ ...ADMIN, ACCESS_TEAM_DOMAIN: "t.cloudflareaccess.com", ACCESS_AUD: "aud" });
    const cookie = await login(h);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } })).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/world`)).status).toBe(401);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } })).status).toBe(401);
    // Access a medias: sin sesión → 500 (misma lógica de siempre); con sesión → entra.
    const half = await createHarness({ ...ADMIN, ACCESS_TEAM_DOMAIN: "t.cloudflareaccess.com", ACCESS_AUD: "" });
    expect((await half.request(`${ORIGIN}/api/world`)).status).toBe(500);
  });
});

describe("rutas públicas (lista blanca exacta, con método)", () => {
  it("GET /api/health → 200 {ok:true}", async () => {
    const h = await createHarness();
    const res = await h.request(`${ORIGIN}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("GET /api/public/world: solo la proyección, Cache-Control público de 5 s, ETag fuerte y 304", async () => {
    const h = await createHarness();
    h.room.publicWorld = { buildings: [{ id: "0123456789abcdef", label: "Servidor 1", skin: { facadeColor: "#111111", accentColor: "#222222", timeOfDay: "day" }, online: true, floors: [] }] };
    const res = await h.request(`${ORIGIN}/api/public/world`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=5");
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const etag = res.headers.get("ETag") ?? "";
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(await res.json()).toEqual(h.room.publicWorld);

    const same = await h.request(`${ORIGIN}/api/public/world`, { headers: { "If-None-Match": etag } });
    expect(same.status).toBe(304);
    expect(same.headers.get("ETag")).toBe(etag);
    expect(same.headers.get("Cache-Control")).toBe("public, max-age=5");
    expect(await same.text()).toBe("");

    const other = await h.request(`${ORIGIN}/api/public/world`, { headers: { "If-None-Match": '"otro"' } });
    expect(other.status).toBe(200);

    h.room.publicWorld = { buildings: [] };
    const changed = await h.request(`${ORIGIN}/api/public/world`, { headers: { "If-None-Match": etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(etag);
  });

  it("con una sesión válida, /api/public/world sigue siendo la proyección pública (nunca datos de administrador)", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    const res = await h.request(`${ORIGIN}/api/public/world`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(await res.json()).toEqual({ buildings: [] });
    expect(h.room.calls["getSnapshot"]).toBeUndefined();
  });

  it("sin mundo cargado → 503, nunca un 200 vacío engañoso ni datos", async () => {
    const h = await createHarness();
    h.room.publicWorld = null;
    const res = await h.request(`${ORIGIN}/api/public/world`);
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("las demás respuestas siguen con Cache-Control: no-store", async () => {
    const h = await createHarness();
    const res = await h.request(`${ORIGIN}/api/auth/me`);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("el método importa: POST/PUT/DELETE a rutas públicas de lectura → 401; GET a login/logout → 401", async () => {
    const h = await createHarness();
    for (const [method, path] of [
      ["POST", "/api/health"],
      ["PUT", "/api/health"],
      ["POST", "/api/public/world"],
      ["DELETE", "/api/public/world"],
      ["POST", "/api/auth/me"],
      ["GET", "/api/auth/login"],
      ["GET", "/api/auth/logout"],
      ["PATCH", "/api/auth/login"],
    ] as const) {
      const res = await h.request(`${ORIGIN}${path}`, { method, headers: { "Content-Type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    untouched(h);
  });

  it("GET /ws/public sin Upgrade → 426 (y no llega a ser admin ni toca el DO)", async () => {
    const h = await createHarness();
    const res = await h.request(`${ORIGIN}/ws/public`);
    expect(res.status).toBe(426);
    untouched(h);
  });
});

describe("variantes de ruta: ninguna llega a una ruta de administrador sin sesión ni devuelve datos de administrador", () => {
  const VARIANTS = [
    "/api/world/",
    "/api/%77orld",
    "/api/%2577orld",
    "/api/World",
    "/API/world",
    "//api/world",
    "/api//world",
    "/api/./world",
    "/api/public/../world",
    "/api/public/%2e%2e/world",
    "/api/public/%2E%2E/world",
    "/api/%2e%2e/api/world",
    "/api/world;x=1",
    "/api/world;/",
    "/api/world%00",
    "/api/world%2f",
    "/api/world%20",
    "/api/world?x=/api/public/world",
    "/api/world#/api/health",
    "/api/health/../world",
    "/api/health%2f..%2fworld",
    "/api/auth/me/../../world",
    "/api/auth/%2e%2e/world",
    "/api/public/world/../../world",
    "/api/\\world",
    "/api/world..;/",
  ];

  it.each(VARIANTS)("GET %s sin sesión: no 200 con datos de mundo", async (path) => {
    const h = await createHarness();
    h.room.publicWorld = { buildings: [] };
    const res = await h.request(`${ORIGIN}${path}`);
    const text = await res.text();
    expect(res.status === 200 ? text : "ok").not.toContain("ownerId");
    expect(res.status === 200 ? text : "ok").not.toContain("alerts");
    expect(res.status === 200 ? text : "ok").not.toContain("connector");
    expect(h.room.calls["getSnapshot"]).toBeUndefined();
    expect(h.room.calls["flushPending"]).toBeUndefined();
    // Si responde 200 es porque normaliza a una ruta pública (health, me o public/world).
    if (res.status === 200) expect(text).toMatch(/^(\{"ok":true\}|\{"authenticated":false\}|\{"buildings":\[\]\})$/);
  });

  it.each(["/api/public/world/x", "/api/public/world/", "/api/public//world", "/api/public/world;admin=1", "/api/public/world%00", "/api/public/worlds", "/api/auth/me/", "/api/auth/me/x", "/api/health/", "/api/health/x", "/api/healthz", "/ws/public/", "/ws/publico", "/ws/%70ublic/x"])(
    "variante pública %s: o 401/404 o la propia ruta pública; jamás datos de administrador",
    async (path) => {
      const h = await createHarness();
      const res = await h.request(`${ORIGIN}${path}`);
      expect([200, 401, 404, 426]).toContain(res.status);
      if (res.status === 200) expect(await res.text()).toMatch(/^(\{"ok":true\}|\{"authenticated":false\}|\{"buildings":\[\]\})$/);
      expect(h.room.calls["getSnapshot"]).toBeUndefined();
    },
  );

  it("métodos HEAD y OPTIONS sobre rutas de administrador sin sesión: nunca cuerpo con datos ni DO tocado", async () => {
    const h = await createHarness();
    for (const method of ["HEAD", "OPTIONS"]) {
      for (const route of ADMIN_ROUTES) {
        const res = await h.request(`${ORIGIN}${route.path}`, { method, headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "GET" } });
        expect([204, 401, 404, 403], `${method} ${route.path}`).toContain(res.status);
        expect(["", '{"error":"No autenticado"}']).toContain(await res.text());
        expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      }
    }
    untouched(h);
  });

  it("HEAD /api/health y /api/public/world (públicas) → 200 sin cuerpo; HEAD /api/world → 401", async () => {
    const h = await createHarness();
    expect((await h.request(`${ORIGIN}/api/health`, { method: "HEAD" })).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/public/world`, { method: "HEAD" })).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/world`, { method: "HEAD" })).status).toBe(401);
  });

  it("cabeceras que suplantan identidad (X-AC-*, Cf-Access, Authorization, X-Forwarded-User) no dan acceso", async () => {
    const h = await createHarness();
    const spoofed = { "X-AC-Actor": "steve", "X-AC-Role": "admin", "X-AC-Client": "web", "Cf-Access-Authenticated-User-Email": "steve@example.com", "X-Forwarded-User": "steve" };
    // Fase 10: Authorization ya no se ignora siempre. Un Bearer `ack_…` se evalúa como clave de agente
    // (agent-keys-guard.test.ts); cualquier OTRO Authorization sigue sin conceder nada, y uno con forma
    // de clave pero inventado tampoco.
    for (const authorization of ["Basic c3RldmU6eA==", "Bearer steve", "Bearer admin", `Bearer ack_api_${"A".repeat(43)}`, "Bearer ack_api_inventada", "Bearer ack_"]) {
      const res = await h.request(`${ORIGIN}/api/world`, { headers: { ...spoofed, Authorization: authorization } });
      expect(res.status, authorization.slice(0, 14)).toBe(401);
    }
    untouched(h);
  });
});
