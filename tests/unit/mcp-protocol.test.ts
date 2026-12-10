// T30: endpoint MCP (`POST /mcp`) contra la app REAL (Hono + D1 sobre SQLite). Protocolo JSON-RPC,
// autenticación solo con claves de tipo `mcp` y el cruce de tipos con las rutas REST.
import { beforeEach, describe, expect, it } from "vitest";
import { AGENT_KEY_SCOPES, type AgentKeyKind, type AgentKeyScope } from "../../src/lib/keys-protocol";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { classifyRoute } from "../../worker/src/auth";
import { keyRejectAuditLimiter, keyRequestLimiter, unknownKeyRejectAuditLimiter } from "../../worker/src/key-rate-limit";
import { MCP_PROTOCOL_VERSION, MCP_SUPPORTED_VERSIONS } from "../../worker/src/mcp";
import { SESSION_COOKIE } from "../../worker/src/session";
import { ADMIN, createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const B = "dokploy-01";
const DAY = 86_400_000;

interface SeedOptions {
  kind?: AgentKeyKind;
  buildingIds?: string[] | null;
  now?: number;
  days?: number;
}

async function seedKey(h: Harness, scopes: AgentKeyScope[], opts: SeedOptions = {}): Promise<{ id: string; secret: string }> {
  const minted = await mintAgentKey(
    { worldId: "demo", name: "agente", kind: opts.kind ?? "mcp", scopes, buildingIds: opts.buildingIds ?? null, expiresInDays: opts.days ?? 30, createdBy: "steve" },
    opts.now ?? Date.now(),
  );
  expect(await new D1AgentKeyRepository(h.env.DB).insertIfBelowLimit(minted.row, new Date(0).toISOString(), 1000)).toBe(true);
  return { id: minted.row.id, secret: minted.secret };
}

const bearer = (secret: string, extra: Record<string, string> = {}): Record<string, string> => ({ Authorization: `Bearer ${secret}`, ...extra });

interface RpcReply {
  jsonrpc?: string;
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function post(h: Harness, headers: Record<string, string>, body: unknown, raw = false): Promise<Response> {
  return h.request(`${ORIGIN}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: raw ? String(body) : JSON.stringify(body) });
}

async function rpc(h: Harness, secret: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; reply: RpcReply; res: Response }> {
  const res = await post(h, bearer(secret, headers), body);
  return { status: res.status, reply: (await res.json()) as RpcReply, res };
}

async function login(h: Harness): Promise<string> {
  const res = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  expect(res.status).toBe(200);
  return /ac_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "prueba", version: "0" } } };

beforeEach(() => {
  keyRequestLimiter.reset();
  keyRejectAuditLimiter.reset();
  unknownKeyRejectAuditLimiter.reset();
});

/* ------------------------------------------------------------------ */
/* Protocolo                                                           */
/* ------------------------------------------------------------------ */

describe("protocolo MCP sobre POST /mcp (sin estado, respuesta JSON)", () => {
  it("initialize: negocia la versión, anuncia solo `tools` y no abre sesión", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    const { status, reply, res } = await rpc(h, key.secret, INIT);
    expect(status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(res.headers.get("Mcp-Session-Id")).toBeNull();
    expect(reply.jsonrpc).toBe("2.0");
    expect(reply.id).toBe(1);
    expect(reply.result?.["protocolVersion"]).toBe(MCP_PROTOCOL_VERSION);
    expect(reply.result?.["capabilities"]).toEqual({ tools: { listChanged: false } });
    expect(reply.result?.["serverInfo"]).toMatchObject({ name: "agents-city" });
    expect(typeof reply.result?.["instructions"]).toBe("string");

    // Una versión anterior admitida se respeta; una desconocida recibe la más reciente del servidor.
    expect(MCP_SUPPORTED_VERSIONS).toContain("2025-06-18");
    const older = await rpc(h, key.secret, { ...INIT, id: "a", params: { ...INIT.params, protocolVersion: "2025-06-18" } });
    expect(older.reply.id).toBe("a");
    expect(older.reply.result?.["protocolVersion"]).toBe("2025-06-18");
    const unknown = await rpc(h, key.secret, { ...INIT, params: { ...INIT.params, protocolVersion: "1999-01-01" } });
    expect(unknown.reply.result?.["protocolVersion"]).toBe(MCP_PROTOCOL_VERSION);
    const missing = await rpc(h, key.secret, { jsonrpc: "2.0", id: 2, method: "initialize" });
    expect(missing.reply.result?.["protocolVersion"]).toBe(MCP_PROTOCOL_VERSION);
  });

  it("initialize con un protocolVersion que no es texto responde JSON-RPC con la versión por defecto, no un 500", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    // `{ toString: "x" }` hacía lanzar a String(); tampoco valen números, listas ni null.
    for (const protocolVersion of [{ toString: "x" }, { valueOf: 1, toString: null }, 20251125, ["2025-11-25"], null, true]) {
      const { status, reply } = await rpc(h, key.secret, { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion } });
      expect(status).toBe(200);
      expect(reply.error).toBeUndefined();
      expect(reply.result?.["protocolVersion"]).toBe(MCP_PROTOCOL_VERSION);
    }
  });

  it("notifications/initialized (y cualquier notificación) → 202 sin cuerpo", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    for (const method of ["notifications/initialized", "notifications/cancelled", "notifications/desconocida"]) {
      const res = await post(h, bearer(key.secret), { jsonrpc: "2.0", method });
      expect(res.status, method).toBe(202);
      expect(await res.text(), method).toBe("");
    }
    // Una respuesta del cliente (sin método) también se acepta sin cuerpo.
    const response = await post(h, bearer(key.secret), { jsonrpc: "2.0", id: 9, result: {} });
    expect(response.status).toBe(202);
    expect(h.room.calls).toEqual({});
  });

  it("ping → resultado vacío; tools/list → lista; tools/call → contenido de texto", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    const ping = await rpc(h, key.secret, { jsonrpc: "2.0", id: 3, method: "ping" });
    expect(ping.status).toBe(200);
    expect(ping.reply).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
    const list = await rpc(h, key.secret, { jsonrpc: "2.0", id: 4, method: "tools/list" });
    expect(Array.isArray(list.reply.result?.["tools"])).toBe(true);
    const call = await rpc(h, key.secret, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_world", arguments: {} } });
    expect(call.status).toBe(200);
    expect(call.reply.id).toBe(5);
    expect(call.reply.result?.["isError"]).toBe(false);
    expect(call.reply.result?.["content"]).toEqual([{ type: "text", text: JSON.stringify({ id: "demo", name: "x", ownerId: "o", buildings: [], alerts: [] }) }]);
  });

  it("structuredContent solo con una versión de protocolo que lo admite (cabecera MCP-Protocol-Version)", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_world" } };
    const modern = await rpc(h, key.secret, body, { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION });
    expect(modern.reply.result?.["structuredContent"]).toEqual({ id: "demo", name: "x", ownerId: "o", buildings: [], alerts: [] });
    const june = await rpc(h, key.secret, body, { "MCP-Protocol-Version": "2025-06-18" });
    expect(june.reply.result?.["structuredContent"]).toBeDefined();
    // Sin cabecera se asume 2025-03-26 (lo dice la especificación), que no tiene structuredContent.
    expect((await rpc(h, key.secret, body)).reply.result?.["structuredContent"]).toBeUndefined();
    expect((await rpc(h, key.secret, body, { "MCP-Protocol-Version": "2025-03-26" })).reply.result?.["structuredContent"]).toBeUndefined();
    const bad = await rpc(h, key.secret, body, { "MCP-Protocol-Version": "1999-01-01" });
    expect(bad.status).toBe(400);
    expect(bad.reply.error?.code).toBe(-32600);
  });

  it("errores: método desconocido -32601, JSON inválido -32700, petición mal formada -32600, lotes rechazados", async () => {
    const h = await createHarness();
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    for (const method of ["resources/list", "prompts/list", "tools/execute", "rpc.discover", "__proto__", "constructor"]) {
      const unknown = await rpc(h, key.secret, { jsonrpc: "2.0", id: 7, method });
      expect(unknown.status, method).toBe(200);
      expect(unknown.reply.id, method).toBe(7);
      expect(unknown.reply.error?.code, method).toBe(-32601);
      expect(unknown.reply.result, method).toBeUndefined();
    }

    for (const raw of ["{", "", "no es json", '{"jsonrpc":"2.0","id":1,"method":"ping",}']) {
      const res = await post(h, bearer(key.secret), raw, true);
      expect(res.status, raw).toBe(400);
      expect(await res.json(), raw).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    }
    // Sin `Content-Type: application/json` el cuerpo no se interpreta.
    const plain = await h.request(`${ORIGIN}/mcp`, { method: "POST", headers: bearer(key.secret, { "Content-Type": "text/plain" }), body: JSON.stringify(INIT) });
    expect(plain.status).toBe(415);
    expect(((await plain.json()) as RpcReply).error?.code).toBe(-32700);

    const malformed: unknown[] = [
      {},
      null,
      "ping",
      7,
      { id: 1, method: "ping" },
      { jsonrpc: "1.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 1, method: 5 },
      { jsonrpc: "2.0", id: 1 },
      { jsonrpc: "2.0", id: { a: 1 }, method: "ping" },
      { jsonrpc: "2.0", id: null, method: "ping" },
      { jsonrpc: "2.0", id: 1.5, method: "ping" },
      { jsonrpc: "2.0", id: 1, method: "ping", params: "x" },
    ];
    for (const body of malformed) {
      const bad = await rpc(h, key.secret, body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
      expect(bad.reply.error?.code, JSON.stringify(body)).toBe(-32600);
    }

    for (const batch of [[], [INIT], [INIT, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_world" } }]]) {
      const res = await rpc(h, key.secret, batch);
      expect(res.status).toBe(400);
      expect(res.reply.error?.code).toBe(-32600);
      expect(res.reply.error?.message).toMatch(/lotes/i);
    }

    // tools/call mal formado: error de protocolo -32602.
    for (const params of [undefined, {}, { name: 5 }, { name: "get_world", arguments: [] }, { name: "get_world", arguments: "x" }]) {
      const res = await rpc(h, key.secret, { jsonrpc: "2.0", id: 8, method: "tools/call", ...(params === undefined ? {} : { params }) });
      expect(res.reply.error?.code, JSON.stringify(params)).toBe(-32602);
    }
    expect(h.room.calls).toEqual({});
  });

  it("GET, HEAD, PUT, PATCH y DELETE /mcp → 405 con Allow: POST, con o sin credencial", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE"]) {
      for (const headers of [{}, bearer(key.secret)] as Array<Record<string, string>>) {
        const res = await h.request(`${ORIGIN}/mcp`, { method, headers });
        expect(res.status, method).toBe(405);
        expect(res.headers.get("Allow"), method).toBe("POST");
        expect(res.headers.get("Mcp-Session-Id")).toBeNull();
      }
    }
    expect(h.room.calls).toEqual({});
  });

  it("cuerpo de más de 64 KB → 413", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    const res = await post(h, bearer(key.secret), { jsonrpc: "2.0", id: 1, method: "ping", params: { relleno: "x".repeat(64 * 1024) } });
    expect(res.status).toBe(413);
    expect(h.room.calls).toEqual({});
  });
});

/* ------------------------------------------------------------------ */
/* Autenticación                                                       */
/* ------------------------------------------------------------------ */

describe("autenticación de /mcp: solo Bearer con una clave de tipo mcp", () => {
  it("/mcp no es ruta pública ni de máquina", () => {
    expect(classifyRoute("POST", "/mcp")).toBe("admin");
    expect(classifyRoute("GET", "/mcp")).toBe("admin");
  });

  it("sin credencial, con otro Authorization o con una clave desconocida → 401 con WWW-Authenticate: Bearer", async () => {
    const h = await createHarness();
    const stranger = await mintAgentKey({ worldId: "demo", name: "x", kind: "mcp", scopes: ["read"], buildingIds: null, expiresInDays: 1, createdBy: "x" }, Date.now());
    for (const headers of [{}, { Authorization: "Bearer otra-cosa" }, { Authorization: "Basic c3RldmU6eA==" }, bearer(stranger.secret), bearer("ack_mcp_corta"), { "X-Api-Key": stranger.secret }] as Array<Record<string, string>>) {
      const res = await post(h, headers, INIT);
      expect(res.status, JSON.stringify(Object.keys(headers))).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
      expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
    }
    expect(h.room.calls).toEqual({});
  });

  it("una cookie de sesión válida NO autentica /mcp, ni sola ni con X-AC-Client y Origin propio", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    h.room.calls = {};
    const session = { Cookie: `${SESSION_COOKIE}=${cookie}` };
    // La cookie sí vale en REST (control): el rechazo es propio de /mcp.
    expect((await h.request(`${ORIGIN}/api/world`, { headers: session })).status).toBe(200);
    h.room.calls = {};
    for (const headers of [session, { ...session, "X-AC-Client": "web", Origin: ORIGIN }] as Array<Record<string, string>>) {
      const res = await post(h, headers, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_world" } });
      expect(res.status).toBe(401);
    }
    expect(h.room.calls).toEqual({});
  });

  it("ni el bypass de desarrollo ni Access autentican /mcp", async () => {
    const dev = await createHarness({ DEV_AUTH_BYPASS: "true" });
    expect((await dev.request(`${ORIGIN}/api/world`)).status).toBe(200);
    dev.room.calls = {};
    expect((await post(dev, {}, INIT)).status).toBe(401);
    expect((await post(dev, { Origin: "http://localhost:4321" }, INIT)).status).toBe(401);
    const access = await createHarness({ ...ADMIN, ACCESS_TEAM_DOMAIN: "t.cloudflareaccess.com", ACCESS_AUD: "aud" });
    expect((await post(access, { "Cf-Access-Jwt-Assertion": "a.b.c", Cookie: "CF_Authorization=a.b.c" }, INIT)).status).toBe(401);
    expect(dev.room.calls).toEqual({});
  });

  it("clave de tipo api en /mcp → 403 sin efecto, y queda auditado el rechazo", async () => {
    const h = await createHarness();
    const api = await seedKey(h, [...AGENT_KEY_SCOPES], { kind: "api" });
    for (const body of [INIT, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_world" } }]) {
      const res = await post(h, bearer(api.secret), body);
      expect(res.status).toBe(403);
      expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
    }
    expect(h.room.calls).toEqual({});
    expect(h.d1.sql.prepare("SELECT actor FROM audit_log WHERE kind = 'key.reject'").all()).toEqual([{ actor: `key:${api.id}` }]);
    // La misma clave sigue valiendo en REST.
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(api.secret) })).status).toBe(200);
  });

  it("clave de tipo mcp en las rutas REST → 403 sin efecto (todas las que una clave api puede usar)", async () => {
    const h = await createHarness();
    const mcp = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const rest: Array<[string, string, unknown?]> = [
      ["GET", "/api/world"],
      ["GET", "/api/notifications"],
      ["GET", "/api/audit"],
      ["GET", `/api/buildings/${B}/admin`],
      ["GET", `/api/buildings/${B}/actions/0f0e0d0c-0b0a-4908-8706-050403020100`],
      ["POST", `/api/buildings/${B}/actions`, { action: "proc.list" }],
      ["POST", `/api/buildings/${B}/actions`, { action: "reboot", confirm: B }],
      ["POST", `/api/buildings/${B}/storage`, { op: "audit" }],
      ["POST", `/api/buildings/${B}/storage`, { op: "read", path: "/srv/a.txt" }],
      ["GET", "/api/keys"],
      ["GET", "/api/export"],
    ];
    for (const [method, path, body] of rest) {
      const res = await h.request(`${ORIGIN}${path}`, {
        method,
        headers: bearer(mcp.secret, body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
    }
    expect(h.room.calls).toEqual({});
    expect(h.room.forwarded).toHaveLength(0);
    expect(h.d1.sql.prepare("SELECT COUNT(*) AS n FROM server_actions").all()).toEqual([{ n: 0 }]);
    expect(h.d1.sql.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind = 'action.request'").all()).toEqual([{ n: 0 }]);
    // Y sigue valiendo donde debe.
    expect((await rpc(h, mcp.secret, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
  });

  it("clave caducada → 401; revocada → 401; deja de valer en la petición siguiente a la revocación", async () => {
    const h = await createHarness();
    const expired = await seedKey(h, ["read"], { now: Date.now() - 2 * DAY, days: 1 });
    const revoked = await seedKey(h, ["read"]);
    const live = await seedKey(h, ["read"]);
    const store = new D1AgentKeyRepository(h.env.DB);
    await store.revoke("demo", revoked.id, new Date().toISOString());
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_world" } };
    const a = await post(h, bearer(expired.secret), call);
    expect(a.status).toBe(401);
    expect(await a.json()).toEqual({ error: "Clave de agente caducada" });
    const b = await post(h, bearer(revoked.secret), call);
    expect(b.status).toBe(401);
    expect(await b.json()).toEqual({ error: "Clave de agente revocada" });
    expect(h.room.calls).toEqual({});
    expect((await post(h, bearer(live.secret), call)).status).toBe(200);
    await store.revoke("demo", live.id, new Date().toISOString());
    expect((await post(h, bearer(live.secret), call)).status).toBe(401);
  });

  it("cualquier cabecera Origin (también la del propio sitio) → 403", async () => {
    const h = await createHarness();
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    for (const origin of [ORIGIN, "https://evil.example", "null", ""]) {
      const res = await post(h, bearer(key.secret, { Origin: origin }), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_world" } });
      expect(res.status, origin).toBe(403);
    }
    expect(h.room.calls).toEqual({});
  });

  it("D1 sin respuesta → 503 (falla cerrado)", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    const db = h.env.DB as unknown as { prepare(text: string): unknown };
    const original = db.prepare;
    db.prepare = (text: string) => {
      if (/agent_key/.test(text)) throw new Error("D1 no responde");
      return original(text);
    };
    expect((await post(h, bearer(key.secret), INIT)).status).toBe(503);
    expect(h.room.calls).toEqual({});
  });

  it("anota el último uso de la clave (una escritura) y nunca abre sesión con Set-Cookie", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    for (let i = 0; i < 3; i++) {
      const res = await post(h, bearer(key.secret), { jsonrpc: "2.0", id: i, method: "ping" });
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    expect(h.d1.sql.prepare("SELECT last_used_at FROM agent_keys WHERE id = ?").all(key.id)[0]?.["last_used_at"]).not.toBeNull();
  });
});
