// T26 (rebanada 3): rutas de gestión de claves (KEY_ROUTES) contra la app real. Solo una sesión
// humana las usa; una clave de agente nunca puede crear, listar ni revocar claves, ni concederse la
// terminal completa.
import { describe, expect, it } from "vitest";
import {
  AGENT_KEY_DEFAULT_EXPIRY_DAYS,
  AGENT_KEY_DISPLAY_PREFIX_LENGTH,
  AGENT_KEY_MAX_ACTIVE,
  AGENT_KEY_MAX_EXPIRY_DAYS,
  AGENT_KEY_NAME_MAX,
  AGENT_KEY_SCOPES,
  AGENT_KEY_SECRET_PATTERN,
  KEY_ROUTES,
  type AgentKeyCreateResponse,
  type AgentKeyInfo,
  type AgentKeyListResponse,
  type AgentKeyResponse,
} from "../../src/lib/keys-protocol";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { sha256Hex } from "../../worker/src/crypto";
import { SESSION_COOKIE } from "../../worker/src/session";
import { ADMIN, createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const B = "dokploy-01";
const DAY = 86_400_000;
const VALID = { name: "Agente de guardia", kind: "api", scopes: ["read", "actions"], buildingIds: null };

interface Rig {
  h: Harness;
  /** Cabeceras de una sesión humana completa (cookie + X-AC-Client + Origin + JSON). */
  human: Record<string, string>;
}

async function rig(vars: Parameters<typeof createHarness>[0] = ADMIN): Promise<Rig> {
  const h = await createHarness(vars);
  const res = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  expect(res.status).toBe(200);
  const cookie = /ac_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  h.room.calls = {};
  return { h, human: { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" } };
}

const call = (r: Rig, method: string, path: string, body?: unknown, headers: Record<string, string> = r.human): Promise<Response> =>
  r.h.request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

async function create(r: Rig, body: unknown = VALID): Promise<AgentKeyCreateResponse> {
  const res = await call(r, "POST", KEY_ROUTES.create, body);
  expect(res.status).toBe(201);
  return (await res.json()) as AgentKeyCreateResponse;
}

const rows = (h: Harness, text: string, ...params: Array<string | number>): Array<Record<string, unknown>> => h.d1.sql.prepare(text).all(...params);
const count = (h: Harness, table: string, where = "1 = 1"): number => Number(rows(h, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0]?.["n"]);

async function auditOf(r: Rig, kind: string): Promise<Array<{ actor: string; buildingId: string; detail: string | null }>> {
  const res = await r.h.request(`${ORIGIN}/api/audit?limit=200`, { headers: { Cookie: r.human["Cookie"] ?? "" } });
  expect(res.status).toBe(200);
  return ((await res.json()) as Array<{ kind: string; actor: string; buildingId: string; detail: string | null }>).filter((e) => e.kind === kind);
}

describe("POST /api/keys: alta", () => {
  it("201 con la clave y el secreto UNA vez; en D1 solo el hash; queda auditada sin el secreto", async () => {
    const r = await rig();
    const before = Date.now();
    const { key, secret } = await create(r, { ...VALID, kind: "mcp", scopes: ["read", "terminal:pty"], buildingIds: [B, "hermes-local"], expiresInDays: 7 });
    expect(secret).toMatch(AGENT_KEY_SECRET_PATTERN);
    expect(secret.startsWith("ack_mcp_")).toBe(true);
    expect(key).toMatchObject({
      name: "Agente de guardia",
      kind: "mcp",
      prefix: secret.slice(0, AGENT_KEY_DISPLAY_PREFIX_LENGTH),
      scopes: ["read", "terminal:pty"],
      buildingIds: [B, "hermes-local"],
      ptyBuildingIds: [],
      status: "active",
      createdBy: "steve",
      revokedAt: null,
      lastUsedAt: null,
    });
    expect(Object.keys(key).sort()).toEqual(["buildingIds", "createdAt", "createdBy", "expiresAt", "id", "kind", "lastUsedAt", "name", "originBuildingId", "prefix", "ptyBuildingIds", "revokedAt", "scopes", "status"]);
    const lifetime = Date.parse(key.expiresAt) - Date.parse(key.createdAt);
    expect(lifetime).toBe(7 * DAY);
    expect(Date.parse(key.createdAt)).toBeGreaterThanOrEqual(before);

    const stored = rows(r.h, "SELECT * FROM agent_keys");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.["secret_hash"]).toBe(await sha256Hex(secret));
    expect(JSON.stringify(stored)).not.toContain(secret);

    const audit = await auditOf(r, "key.create");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: "steve", buildingId: "_auth" });
    expect(audit[0]?.detail).toBe(`clave=${key.id} nombre=Agente de guardia tipo=mcp prefijo=${key.prefix} alcances=read,terminal:pty servidores=${B},hermes-local caduca=${key.expiresAt}`);
    expect(JSON.stringify(rows(r.h, "SELECT * FROM audit_log"))).not.toContain(secret);

    // El secreto no vuelve a salir: ni en el listado ni en ninguna otra respuesta.
    const list = await call(r, "GET", KEY_ROUTES.list);
    expect(list.status).toBe(200);
    const text = await list.text();
    expect((JSON.parse(text) as AgentKeyListResponse).keys).toEqual([key]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(secret.slice(AGENT_KEY_DISPLAY_PREFIX_LENGTH));
    expect(text).not.toContain(await sha256Hex(secret));

    // Y la clave recién creada funciona como Bearer donde su tipo vale: una clave `mcp`, solo en /mcp.
    const ping = await r.h.request(`${ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    expect(ping.status).toBe(200);
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: { Authorization: `Bearer ${secret}` } })).status).toBe(403);
  });

  it(`sin expiresInDays caduca a los ${AGENT_KEY_DEFAULT_EXPIRY_DAYS} días`, async () => {
    const r = await rig();
    const { key } = await create(r);
    expect(Date.parse(key.expiresAt) - Date.parse(key.createdAt)).toBe(AGENT_KEY_DEFAULT_EXPIRY_DAYS * DAY);
    expect(key.buildingIds).toBeNull();
  });

  it.each<[string, unknown]>([
    ["cuerpo que no es un objeto", []],
    ["sin nombre", { ...VALID, name: undefined }],
    ["nombre vacío", { ...VALID, name: "   " }],
    ["nombre demasiado largo", { ...VALID, name: "n".repeat(AGENT_KEY_NAME_MAX + 1) }],
    ["nombre con caracteres de control", { ...VALID, name: "agente\nfalso" }],
    ["nombre que no es texto", { ...VALID, name: 7 }],
    ["kind desconocido", { ...VALID, kind: "admin" }],
    ["sin kind", { ...VALID, kind: undefined }],
    ["scopes vacío", { ...VALID, scopes: [] }],
    ["scopes que no es una lista", { ...VALID, scopes: "read" }],
    ["alcance fuera de la lista", { ...VALID, scopes: ["read", "manage"] }],
    ["alcance comodín", { ...VALID, scopes: ["*"] }],
    ["alcance duplicado", { ...VALID, scopes: ["read", "read"] }],
    ["alcance que no es texto", { ...VALID, scopes: ["read", 1] }],
    ["sin buildingIds", { ...VALID, buildingIds: undefined }],
    ["buildingIds vacío", { ...VALID, buildingIds: [] }],
    ["buildingIds que no es una lista", { ...VALID, buildingIds: B }],
    ["buildingIds con un id no válido", { ...VALID, buildingIds: ["../x"] }],
    ["buildingIds duplicado", { ...VALID, buildingIds: [B, B] }],
    ["expiresInDays 0", { ...VALID, expiresInDays: 0 }],
    ["expiresInDays negativo", { ...VALID, expiresInDays: -1 }],
    ["expiresInDays por encima del máximo", { ...VALID, expiresInDays: AGENT_KEY_MAX_EXPIRY_DAYS + 1 }],
    ["expiresInDays decimal", { ...VALID, expiresInDays: 1.5 }],
    ["expiresInDays texto", { ...VALID, expiresInDays: "7" }],
    ["expiresInDays nulo", { ...VALID, expiresInDays: null }],
  ])("400: %s", async (_name, body) => {
    const r = await rig();
    const res = await call(r, "POST", KEY_ROUTES.create, body);
    expect(res.status).toBe(400);
    expect(count(r.h, "agent_keys")).toBe(0);
    expect(count(r.h, "audit_log", "kind = 'key.create'")).toBe(0);
  });

  it("el máximo de caducidad se admite; un servidor que no existe → 422 y no se crea nada", async () => {
    const r = await rig();
    const { key } = await create(r, { ...VALID, expiresInDays: AGENT_KEY_MAX_EXPIRY_DAYS });
    expect(Date.parse(key.expiresAt) - Date.parse(key.createdAt)).toBe(AGENT_KEY_MAX_EXPIRY_DAYS * DAY);
    const res = await call(r, "POST", KEY_ROUTES.create, { ...VALID, buildingIds: [B, "no-existe"] });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "No existe el servidor no-existe" });
    expect(count(r.h, "agent_keys")).toBe(1);
  });

  it(`tope de ${AGENT_KEY_MAX_ACTIVE} claves vivas → 409; al revocar una vuelve a caber`, async () => {
    const r = await rig();
    const repo = new D1AgentKeyRepository(r.h.env.DB);
    let firstId = "";
    for (let i = 0; i < AGENT_KEY_MAX_ACTIVE; i++) {
      const minted = await mintAgentKey({ worldId: "demo", name: `k${i}`, kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
      await repo.insertIfBelowLimit(minted.row, new Date().toISOString(), AGENT_KEY_MAX_ACTIVE);
      if (i === 0) firstId = minted.row.id;
    }
    const full = await call(r, "POST", KEY_ROUTES.create, VALID);
    expect(full.status).toBe(409);
    expect(count(r.h, "agent_keys")).toBe(AGENT_KEY_MAX_ACTIVE);
    expect(count(r.h, "audit_log", "kind = 'key.create'")).toBe(0);
    expect((await call(r, "POST", KEY_ROUTES.revoke(firstId), {})).status).toBe(200);
    await create(r);
  });

  it("sin AES_KEY → 503 y no se crea ninguna clave (sin auditoría no hay alta)", async () => {
    const { AES_KEY: _omit, ...noAes } = ADMIN;
    const r = await rig(noAes);
    const res = await call(r, "POST", KEY_ROUTES.create, VALID);
    expect(res.status).toBe(503);
    expect(count(r.h, "agent_keys")).toBe(0);
  });

  it("si la auditoría falla, la clave no se entrega y queda revocada", async () => {
    const r = await rig();
    const db = r.h.env.DB as unknown as { prepare(text: string): unknown };
    const original = db.prepare;
    db.prepare = (text: string) => {
      if (/INSERT INTO audit_log/.test(text)) throw new Error("D1 no responde");
      return original(text);
    };
    const res = await call(r, "POST", KEY_ROUTES.create, VALID);
    db.prepare = original;
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Error interno" });
    const stored = rows(r.h, "SELECT revoked_at FROM agent_keys");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.["revoked_at"]).not.toBeNull();
  });

  it("con sesión pero sin X-AC-Client, o con Origin ajeno → 403 (como toda mutación del panel)", async () => {
    const r = await rig();
    const { "X-AC-Client": _client, ...noClient } = r.human;
    expect((await call(r, "POST", KEY_ROUTES.create, VALID, noClient)).status).toBe(403);
    expect((await call(r, "POST", KEY_ROUTES.create, VALID, { ...r.human, Origin: "https://evil.example" })).status).toBe(403);
    expect((await call(r, "POST", KEY_ROUTES.create, VALID, { ...r.human, "Content-Type": "text/plain" })).status).toBe(400);
    expect(count(r.h, "agent_keys")).toBe(0);
  });
});

describe("POST /api/keys/:id/revoke", () => {
  it("revoca al instante, es idempotente y no depende de AES_KEY", async () => {
    const r = await rig();
    const { key, secret } = await create(r);
    const bearer = { Authorization: `Bearer ${secret}` };
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: bearer })).status).toBe(200);

    const res = await call(r, "POST", KEY_ROUTES.revoke(key.id), {});
    expect(res.status).toBe(200);
    const revoked = ((await res.json()) as AgentKeyResponse).key;
    expect(revoked).toMatchObject({ id: key.id, status: "revoked" });
    expect(revoked.revokedAt).not.toBeNull();
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: bearer })).status).toBe(401);

    const again = await call(r, "POST", KEY_ROUTES.revoke(key.id), {});
    expect(again.status).toBe(200);
    expect(((await again.json()) as AgentKeyResponse).key.revokedAt).toBe(revoked.revokedAt);
    const audit = await auditOf(r, "key.revoke");
    expect(audit).toEqual([{ kind: "key.revoke", actor: "steve", buildingId: "_auth", detail: `clave=${key.id} prefijo=${key.prefix}` }].map((e) => expect.objectContaining(e)));

    expect((await call(r, "POST", KEY_ROUTES.revoke("00000000-0000-4000-8000-000000000000"), {})).status).toBe(404);
    expect((await call(r, "POST", "/api/keys/NO%20VALIDO/revoke", {})).status).toBe(400);
  });

  it("sin AES_KEY también revoca (la revocación nunca depende de la auditoría)", async () => {
    const { AES_KEY: _omit, ...noAes } = ADMIN;
    const r = await rig(noAes);
    const minted = await mintAgentKey({ worldId: "demo", name: "k", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
    await new D1AgentKeyRepository(r.h.env.DB).insertIfBelowLimit(minted.row, new Date().toISOString(), 50);
    const res = await call(r, "POST", KEY_ROUTES.revoke(minted.row.id), {});
    expect(res.status).toBe(200);
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: { Authorization: `Bearer ${minted.secret}` } })).status).toBe(401);
    expect(rows(r.h, "SELECT actor, detail_ciphertext FROM audit_log WHERE kind = 'key.revoke'")).toEqual([{ actor: "steve", detail_ciphertext: null }]);
  });
});

describe("PUT /api/keys/:id/pty/:buildingId: concesión humana de la terminal completa", () => {
  it("concede y retira; queda auditado en el servidor; no habilita la PTY del servidor", async () => {
    const r = await rig();
    r.h.d1.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, secret_hash, terminal_enabled, created_at) VALUES ('conn-1', ?, 'h', 'online', 'sh', 0, '2026-11-27T10:00:00.000Z')").run(B);
    const { key } = await create(r, { ...VALID, scopes: ["read", "terminal:pty"] });

    const granted = await call(r, "PUT", KEY_ROUTES.ptyGrant(key.id, B), { enabled: true });
    expect(granted.status).toBe(200);
    expect(((await granted.json()) as AgentKeyResponse).key.ptyBuildingIds).toEqual([B]);
    expect(rows(r.h, "SELECT key_id, building_id, granted_by FROM agent_key_pty_grants")).toEqual([{ key_id: key.id, building_id: B, granted_by: "steve" }]);
    // Repetir no duplica la concesión.
    expect((await call(r, "PUT", KEY_ROUTES.ptyGrant(key.id, B), { enabled: true })).status).toBe(200);
    expect(count(r.h, "agent_key_pty_grants")).toBe(1);
    expect((await auditOf(r, "key.pty.grant"))[0]).toMatchObject({ actor: "steve", buildingId: B, detail: `clave=${key.id} prefijo=${key.prefix}` });
    // La concesión por clave NO es el interruptor de la PTY del servidor.
    expect(rows(r.h, "SELECT terminal_enabled FROM connectors WHERE id = 'conn-1'")).toEqual([{ terminal_enabled: 0 }]);
    expect(r.h.room.calls["terminalToggled"]).toBeUndefined();

    const removed = await call(r, "PUT", KEY_ROUTES.ptyGrant(key.id, B), { enabled: false });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as AgentKeyResponse).key.ptyBuildingIds).toEqual([]);
    expect(count(r.h, "agent_key_pty_grants")).toBe(0);
    expect((await auditOf(r, "key.pty.revoke"))[0]).toMatchObject({ actor: "steve", buildingId: B });
  });

  it("exige el alcance terminal:pty, una clave viva, un servidor que exista y que esté dentro de sus servidores", async () => {
    const r = await rig();
    const noScope = (await create(r, { ...VALID, scopes: ["read", "actions", "terminal:readonly"] })).key;
    const scoped = (await create(r, { ...VALID, scopes: ["terminal:pty"], buildingIds: ["hermes-local"] })).key;
    const dead = (await create(r, { ...VALID, scopes: ["terminal:pty"] })).key;
    await call(r, "POST", KEY_ROUTES.revoke(dead.id), {});

    const cases: Array<[string, string, unknown, number]> = [
      [noScope.id, B, { enabled: true }, 422],
      [scoped.id, B, { enabled: true }, 422],
      [scoped.id, "no-existe", { enabled: true }, 404],
      [dead.id, B, { enabled: true }, 409],
      ["00000000-0000-4000-8000-000000000000", B, { enabled: true }, 404],
      [scoped.id, "hermes-local", {}, 400],
      [scoped.id, "hermes-local", { enabled: "true" }, 400],
      [scoped.id, "hermes-local", { enabled: 1 }, 400],
    ];
    for (const [id, building, body, status] of cases) {
      const res = await call(r, "PUT", KEY_ROUTES.ptyGrant(id, building), body);
      expect(res.status, `${id} ${building} ${JSON.stringify(body)}`).toBe(status);
    }
    expect((await call(r, "PUT", `/api/keys/${scoped.id}/pty/NO_VALIDO`, { enabled: true })).status).toBe(400);
    expect(count(r.h, "agent_key_pty_grants")).toBe(0);
    expect(count(r.h, "audit_log", "kind = 'key.pty.grant'")).toBe(0);
    expect((await call(r, "PUT", KEY_ROUTES.ptyGrant(scoped.id, "hermes-local"), { enabled: true })).status).toBe(200);
  });

  it("sin AES_KEY no se concede (503), pero sí se puede retirar", async () => {
    const { AES_KEY: _omit, ...noAes } = ADMIN;
    const r = await rig(noAes);
    const minted = await mintAgentKey({ worldId: "demo", name: "k", kind: "api", scopes: ["terminal:pty"], buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
    const repo = new D1AgentKeyRepository(r.h.env.DB);
    await repo.insertIfBelowLimit(minted.row, new Date().toISOString(), 50);
    expect((await call(r, "PUT", KEY_ROUTES.ptyGrant(minted.row.id, B), { enabled: true })).status).toBe(503);
    expect(count(r.h, "agent_key_pty_grants")).toBe(0);
    await repo.setPtyGrant(minted.row.id, B, true, "steve", new Date().toISOString());
    expect((await call(r, "PUT", KEY_ROUTES.ptyGrant(minted.row.id, B), { enabled: false })).status).toBe(200);
    expect(count(r.h, "agent_key_pty_grants")).toBe(0);
  });

  it("si la auditoría falla, no se concede nada", async () => {
    const r = await rig();
    const { key } = await create(r, { ...VALID, scopes: ["terminal:pty"] });
    const db = r.h.env.DB as unknown as { prepare(text: string): unknown };
    const original = db.prepare;
    db.prepare = (text: string) => {
      if (/INSERT INTO audit_log/.test(text)) throw new Error("D1 no responde");
      return original(text);
    };
    const res = await call(r, "PUT", KEY_ROUTES.ptyGrant(key.id, B), { enabled: true });
    db.prepare = original;
    expect(res.status).toBe(500);
    expect(count(r.h, "agent_key_pty_grants")).toBe(0);
  });
});

describe("ataques: una clave contra la gestión de claves", () => {
  it("con todos los alcances no puede listar, crear, revocar ni concederse la terminal completa", async () => {
    const r = await rig();
    const attacker = await create(r, { ...VALID, scopes: [...AGENT_KEY_SCOPES], originBuildingId: B });
    const victim = await create(r, { ...VALID, name: "otra", scopes: ["read"] });
    const before = JSON.stringify(rows(r.h, "SELECT * FROM agent_keys ORDER BY id"));
    const auditBefore = count(r.h, "audit_log", "kind IN ('key.create','key.revoke','key.pty.grant','key.pty.revoke')");
    const json = { Authorization: `Bearer ${attacker.secret}`, "Content-Type": "application/json" };
    const variants: Array<Record<string, string>> = [json, { ...json, "X-AC-Client": "web" }, { ...json, Cookie: r.human["Cookie"] ?? "", "X-AC-Client": "web" }];
    for (const headers of variants) {
      const attempts: Array<[string, string, unknown?]> = [
        ["GET", KEY_ROUTES.list],
        ["POST", KEY_ROUTES.create, { ...VALID, scopes: [...AGENT_KEY_SCOPES], expiresInDays: AGENT_KEY_MAX_EXPIRY_DAYS }],
        ["POST", KEY_ROUTES.revoke(victim.key.id), {}],
        ["POST", KEY_ROUTES.revoke(attacker.key.id), {}],
        ["PUT", KEY_ROUTES.ptyGrant(attacker.key.id, B), { enabled: true }],
        ["PUT", KEY_ROUTES.ptyGrant(victim.key.id, B), { enabled: true }],
      ];
      for (const [method, path, body] of attempts) {
        const res = await call(r, method, path, body, headers);
        expect(res.status, `${method} ${path}`).toBe(403);
        const text = await res.text();
        expect(text).not.toContain(victim.key.id);
        expect(text).not.toContain("ack_");
      }
    }
    expect(JSON.stringify(rows(r.h, "SELECT * FROM agent_keys ORDER BY id"))).toBe(before);
    expect(count(r.h, "agent_key_pty_grants")).toBe(0);
    expect(count(r.h, "audit_log", "kind IN ('key.create','key.revoke','key.pty.grant','key.pty.revoke')")).toBe(auditBefore);
    // La víctima sigue viva.
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: { Authorization: `Bearer ${victim.secret}` } })).status).toBe(200);
  });

  it("sin sesión → 401 en las cuatro rutas", async () => {
    const h = await createHarness();
    const json = { "Content-Type": "application/json", "X-AC-Client": "web" };
    const id = "00000000-0000-4000-8000-000000000000";
    expect((await h.request(`${ORIGIN}${KEY_ROUTES.list}`)).status).toBe(401);
    expect((await h.request(`${ORIGIN}${KEY_ROUTES.create}`, { method: "POST", headers: json, body: JSON.stringify(VALID) })).status).toBe(401);
    expect((await h.request(`${ORIGIN}${KEY_ROUTES.revoke(id)}`, { method: "POST", headers: json, body: "{}" })).status).toBe(401);
    expect((await h.request(`${ORIGIN}${KEY_ROUTES.ptyGrant(id, B)}`, { method: "PUT", headers: json, body: JSON.stringify({ enabled: true }) })).status).toBe(401);
    expect(Number(h.d1.sql.prepare("SELECT COUNT(*) AS n FROM agent_keys").all()[0]?.["n"])).toBe(0);
  });

  it("el listado refleja estado, concesiones y caducidad, sin secreto ni hash", async () => {
    const r = await rig();
    const a = await create(r, { ...VALID, name: "a", scopes: ["terminal:pty"] });
    const b = await create(r, { ...VALID, name: "b" });
    await call(r, "PUT", KEY_ROUTES.ptyGrant(a.key.id, B), { enabled: true });
    await call(r, "POST", KEY_ROUTES.revoke(b.key.id), {});
    r.h.d1.sql.prepare("INSERT INTO agent_keys (id, world_id, name, kind, secret_hash, prefix, scopes, building_ids, created_by, created_at, expires_at) VALUES ('11111111-1111-4111-8111-111111111111', 'demo', 'vieja', 'api', 'hash-viejo', 'ack_api_viejo0', '[\"read\"]', NULL, 'steve', '2020-01-01T00:00:00.000Z', '2020-02-01T00:00:00.000Z')").run();
    const text = await (await call(r, "GET", KEY_ROUTES.list)).text();
    const keys = (JSON.parse(text) as AgentKeyListResponse).keys;
    const byName = (name: string): AgentKeyInfo | undefined => keys.find((k) => k.name === name);
    expect(keys).toHaveLength(3);
    expect(byName("a")).toMatchObject({ status: "active", ptyBuildingIds: [B] });
    expect(byName("b")).toMatchObject({ status: "revoked", ptyBuildingIds: [] });
    expect(byName("vieja")).toMatchObject({ status: "expired" });
    for (const forbidden of [a.secret, b.secret, "hash-viejo", "secret_hash", "secretHash", await sha256Hex(a.secret)]) expect(text).not.toContain(forbidden);
  });
});

describe("DELETE /api/keys/:id: eliminar una clave", () => {
  it("borra la fila y sus concesiones, audita antes como key.revoke «eliminada» y el secreto pasa a 401", async () => {
    const r = await rig();
    const { key, secret } = await create(r, { ...VALID, scopes: ["read", "terminal:pty"] });
    const other = await create(r, { ...VALID, name: "otra" });
    expect((await call(r, "PUT", KEY_ROUTES.ptyGrant(key.id, B), { enabled: true })).status).toBe(200);
    const bearer = { Authorization: `Bearer ${secret}` };
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: bearer })).status).toBe(200);
    r.h.room.calls = {};

    // Una clave ACTIVA también se elimina: el borrado corta el acceso al instante.
    const res = await call(r, "DELETE", KEY_ROUTES.delete(key.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: key.id });
    expect(count(r.h, "agent_keys", `id = '${key.id}'`)).toBe(0);
    expect(count(r.h, "agent_key_pty_grants")).toBe(0);
    expect(count(r.h, "agent_keys")).toBe(1);
    expect(r.h.room.calls["keyPtyRevoked"]).toEqual([[key.id, null, "clave eliminada"]]);

    const audit = await auditOf(r, "key.revoke");
    expect(audit).toEqual([expect.objectContaining({ actor: "steve", buildingId: "_auth", detail: `clave=${key.id} prefijo=${key.prefix} eliminada` })]);

    // El secreto borrado se comporta como uno desconocido; la otra clave sigue viva.
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: bearer })).status).toBe(401);
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: { Authorization: `Bearer ${other.secret}` } })).status).toBe(200);
    const list = (await (await call(r, "GET", KEY_ROUTES.list)).json()) as AgentKeyListResponse;
    expect(list.keys.map((k) => k.id)).toEqual([other.key.id]);

    // Borrar otra vez: ya no existe.
    expect((await call(r, "DELETE", KEY_ROUTES.delete(key.id))).status).toBe(404);
  });

  it("también elimina una clave ya revocada", async () => {
    const r = await rig();
    const { key } = await create(r);
    await call(r, "POST", KEY_ROUTES.revoke(key.id), {});
    expect((await call(r, "DELETE", KEY_ROUTES.delete(key.id))).status).toBe(200);
    expect(count(r.h, "agent_keys")).toBe(0);
  });

  it("404 si la clave no existe, 400 si el id no es válido; nada cambia", async () => {
    const r = await rig();
    await create(r);
    const res = await call(r, "DELETE", KEY_ROUTES.delete("00000000-0000-4000-8000-000000000000"));
    expect(res.status).toBe(404);
    expect((await call(r, "DELETE", "/api/keys/NO%20VALIDO")).status).toBe(400);
    expect(count(r.h, "agent_keys")).toBe(1);
    expect(count(r.h, "audit_log", "kind = 'key.revoke'")).toBe(0);
  });

  it("sin AES_KEY → 503 y no se elimina (sin auditoría no hay borrado)", async () => {
    const { AES_KEY: _omit, ...noAes } = ADMIN;
    const r = await rig(noAes);
    const minted = await mintAgentKey({ worldId: "demo", name: "k", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
    await new D1AgentKeyRepository(r.h.env.DB).insertIfBelowLimit(minted.row, new Date().toISOString(), 50);
    expect((await call(r, "DELETE", KEY_ROUTES.delete(minted.row.id))).status).toBe(503);
    expect(count(r.h, "agent_keys")).toBe(1);
  });

  it("si la auditoría falla → 500 y no se elimina nada", async () => {
    const r = await rig();
    const { key, secret } = await create(r, { ...VALID, scopes: ["terminal:pty"] });
    await call(r, "PUT", KEY_ROUTES.ptyGrant(key.id, B), { enabled: true });
    const db = r.h.env.DB as unknown as { prepare(text: string): unknown };
    const original = db.prepare;
    db.prepare = (text: string) => {
      if (/INSERT INTO audit_log/.test(text)) throw new Error("D1 no responde");
      return original(text);
    };
    const res = await call(r, "DELETE", KEY_ROUTES.delete(key.id));
    db.prepare = original;
    expect(res.status).toBe(500);
    expect(count(r.h, "agent_keys")).toBe(1);
    expect(count(r.h, "agent_key_pty_grants")).toBe(1);
    expect(r.h.room.calls["keyPtyRevoked"]).toBeUndefined();
    expect((await r.h.request(`${ORIGIN}/api/world`, { headers: { Authorization: `Bearer ${secret}` } })).status).not.toBe(401);
  });

  it("sin sesión → 401; con sesión pero sin X-AC-Client o con Origin ajeno → 403", async () => {
    const h = await createHarness();
    const anon = await h.request(`${ORIGIN}${KEY_ROUTES.delete("00000000-0000-4000-8000-000000000000")}`, { method: "DELETE", headers: { "X-AC-Client": "web" } });
    expect(anon.status).toBe(401);

    const r = await rig();
    const { key } = await create(r);
    const { "X-AC-Client": _client, ...noClient } = r.human;
    expect((await call(r, "DELETE", KEY_ROUTES.delete(key.id), undefined, noClient)).status).toBe(403);
    expect((await call(r, "DELETE", KEY_ROUTES.delete(key.id), undefined, { ...r.human, Origin: "https://evil.example" })).status).toBe(403);
    expect(count(r.h, "agent_keys")).toBe(1);
  });

  it("ataque: una clave con todos los alcances no puede eliminar ni otra clave ni a sí misma", async () => {
    const r = await rig();
    const attacker = await create(r, { ...VALID, scopes: [...AGENT_KEY_SCOPES], originBuildingId: B });
    const victim = await create(r, { ...VALID, name: "otra", scopes: ["read"] });
    const json = { Authorization: `Bearer ${attacker.secret}`, "Content-Type": "application/json" };
    const variants: Array<Record<string, string>> = [json, { ...json, "X-AC-Client": "web" }, { ...json, Cookie: r.human["Cookie"] ?? "", "X-AC-Client": "web", Origin: ORIGIN }];
    for (const headers of variants) {
      for (const id of [victim.key.id, attacker.key.id]) {
        const res = await call(r, "DELETE", KEY_ROUTES.delete(id), undefined, headers);
        expect(res.status).toBe(403);
        expect(await res.text()).not.toContain("ack_");
      }
    }
    expect(count(r.h, "agent_keys")).toBe(2);
    expect(count(r.h, "audit_log", "kind = 'key.revoke'")).toBe(0);
  });
});
