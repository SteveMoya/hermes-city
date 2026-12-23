// T26 (rebanada 1): migración 0011 sobre una base CON datos, repositorio D1 de claves de agente y
// la lógica pura de alta y autenticación (con el almacén en memoria).
import { describe, expect, it } from "vitest";
import { AGENT_KEY_DISPLAY_PREFIX_LENGTH, AGENT_KEY_SECRET_PATTERN, type AgentKeyScope } from "../../src/lib/keys-protocol";
import {
  agentKeyStatus,
  authenticateAgentKey,
  LAST_USED_GRANULARITY_MS,
  MemoryAgentKeyStore,
  mintAgentKey,
  parseAgentKeyBearer,
  toAgentKeyInfo,
  type AgentKeyStore,
} from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { sha256Hex } from "../../worker/src/crypto";
import { applyMigration, createTestD1, migrationFiles } from "./auth-d1.test";

const WORLD = "demo";
const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const DAY = 86_400_000;

async function mint(scopes: AgentKeyScope[] = ["read"], extra: { buildingIds?: string[] | null; kind?: "api" | "mcp"; days?: number } = {}) {
  return mintAgentKey({ worldId: WORLD, name: "Agente", kind: extra.kind ?? "api", scopes, buildingIds: extra.buildingIds ?? null, expiresInDays: extra.days ?? 90, createdBy: "steve" }, NOW);
}

describe("migración 0011 sobre una base con datos", () => {
  it("conserva las filas de audit_log en orden, admite los tipos key.* y sigue rechazando los desconocidos", () => {
    const file = migrationFiles().find((f) => f.startsWith("0011"));
    expect(file).toBe("0011_agent_keys.sql");
    const { sql } = createTestD1({ before: "0011" });
    const insert = sql.prepare("INSERT INTO audit_log (id, building_id, session_id, actor, kind, mode, detail_ciphertext, detail_iv, created_at, aad_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run("a1", "_auth", "s1", "steve", "auth.login", null, null, null, "2026-11-01T00:00:00.000Z", 2);
    insert.run("a2", "dokploy-01", "s2", "steve", "command", "pty", "Y2lmcmFkbw==", "aXY=", "2026-11-02T00:00:00.000Z", 1);
    insert.run("a3", "borrado", null, "steve", "action.request", null, "eA==", "eQ==", "2026-11-03T00:00:00.000Z", 2);
    const before = sql.prepare("SELECT * FROM audit_log ORDER BY rowid").all();
    const buildings = sql.prepare("SELECT COUNT(*) AS n FROM buildings").all()[0]?.["n"];
    // Antes de la 0011 el CHECK no conoce key.create.
    expect(() => insert.run("k0", "_auth", null, "steve", "key.create", null, null, null, "t", 2)).toThrow();

    applyMigration(sql, file ?? "");

    expect(sql.prepare("SELECT * FROM audit_log ORDER BY rowid").all()).toEqual(before);
    expect(sql.prepare("SELECT COUNT(*) AS n FROM buildings").all()[0]?.["n"]).toBe(buildings);
    for (const kind of ["key.create", "key.revoke", "key.pty.grant", "key.pty.revoke", "key.reject"]) {
      insert.run(`n-${kind}`, "_auth", null, "key:x", kind, null, null, null, "2026-12-09T00:00:00.000Z", 2);
    }
    expect(() => insert.run("bad", "_auth", null, "x", "key.nope", null, null, null, "t", 2)).toThrow();
    const tables = sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r["name"]);
    expect(tables).toEqual(expect.arrayContaining(["agent_keys", "agent_key_pty_grants", "audit_log"]));
    expect(tables).not.toContain("audit_log_new");
    const indexes = sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_log'").all().map((r) => r["name"]);
    expect(indexes).toContain("idx_audit_building");
  });

  it("agent_keys: hash único, kind cerrado; las concesiones caen con la clave y con el servidor", () => {
    const { sql } = createTestD1();
    const key = sql.prepare("INSERT INTO agent_keys (id, world_id, name, kind, secret_hash, prefix, scopes, building_ids, created_by, created_at, expires_at) VALUES (?, 'demo', 'n', ?, ?, 'p', '[]', NULL, 'steve', 't', 't')");
    key.run("k1", "api", "h1");
    key.run("k2", "mcp", "h2");
    expect(() => key.run("k3", "api", "h1")).toThrow();
    expect(() => key.run("k4", "root", "h4")).toThrow();
    const grant = sql.prepare("INSERT INTO agent_key_pty_grants (key_id, building_id, granted_by, granted_at) VALUES (?, ?, 'steve', 't')");
    grant.run("k1", "dokploy-01");
    grant.run("k2", "dokploy-01");
    expect(() => grant.run("k1", "dokploy-01")).toThrow();
    expect(() => grant.run("no-existe", "dokploy-01")).toThrow();
    expect(() => grant.run("k1", "no-existe")).toThrow();
    sql.prepare("DELETE FROM agent_keys WHERE id = 'k1'").run();
    expect(sql.prepare("SELECT key_id FROM agent_key_pty_grants").all()).toEqual([{ key_id: "k2" }]);
    sql.prepare("DELETE FROM buildings WHERE id = 'dokploy-01'").run();
    expect(sql.prepare("SELECT key_id FROM agent_key_pty_grants").all()).toEqual([]);
  });
});

describe("alta de una clave (lógica pura)", () => {
  it("el secreto cumple el patrón del contrato, lleva el prefijo de su tipo y la fila solo guarda el hash", async () => {
    for (const kind of ["api", "mcp"] as const) {
      const { row, secret } = await mint(["read", "actions"], { kind });
      expect(secret).toMatch(AGENT_KEY_SECRET_PATTERN);
      expect(secret.startsWith(`ack_${kind}_`)).toBe(true);
      expect(row.secretHash).toBe(await sha256Hex(secret));
      expect(row.prefix).toBe(secret.slice(0, AGENT_KEY_DISPLAY_PREFIX_LENGTH));
      expect(JSON.stringify(row)).not.toContain(secret);
      expect(row.expiresAt).toBe(new Date(NOW + 90 * DAY).toISOString());
      expect(row.revokedAt).toBeNull();
      expect(row.lastUsedAt).toBeNull();
    }
    const a = await mint();
    const b = await mint();
    expect(a.secret).not.toBe(b.secret);
    expect(a.row.id).not.toBe(b.row.id);
  });

  it("estado: revocada gana a caducada; la info pública no lleva secreto ni hash", async () => {
    const { row, secret } = await mint(["terminal:pty"], { buildingIds: ["dokploy-01"], days: 1 });
    expect(agentKeyStatus(row, NOW)).toBe("active");
    expect(agentKeyStatus(row, NOW + DAY)).toBe("expired");
    expect(agentKeyStatus({ ...row, revokedAt: new Date(NOW).toISOString() }, NOW + 2 * DAY)).toBe("revoked");
    const info = toAgentKeyInfo({ ...row, ptyBuildingIds: ["dokploy-01"] }, NOW);
    expect(info).toEqual({
      id: row.id,
      name: "Agente",
      kind: "api",
      prefix: row.prefix,
      scopes: ["terminal:pty"],
      buildingIds: ["dokploy-01"],
      ptyBuildingIds: ["dokploy-01"],
      originBuildingId: null,
      status: "active",
      createdAt: row.createdAt,
      createdBy: "steve",
      expiresAt: row.expiresAt,
      revokedAt: null,
      lastUsedAt: null,
    });
    expect(JSON.stringify(info)).not.toContain(secret);
    expect(JSON.stringify(info)).not.toContain(row.secretHash);
  });
});

describe("cabecera Authorization: ¿es una clave de agente?", () => {
  it("solo el esquema Bearer con un valor que empieza por ack_ se trata como clave; lo demás se ignora como hasta ahora", () => {
    expect(parseAgentKeyBearer(undefined)).toBeNull();
    expect(parseAgentKeyBearer("")).toBeNull();
    expect(parseAgentKeyBearer("Basic c3RldmU6eA==")).toBeNull();
    expect(parseAgentKeyBearer("Bearer abcdef")).toBeNull();
    expect(parseAgentKeyBearer("Bearer ack_api_x")).toBe("ack_api_x");
    expect(parseAgentKeyBearer("bearer ack_mcp_y")).toBe("ack_mcp_y");
    expect(parseAgentKeyBearer("  Bearer   ack_zzz  ")).toBe("ack_zzz");
    expect(parseAgentKeyBearer("Bearer ack_api_x, Bearer otro")).toBe("ack_api_x, Bearer otro");
  });
});

function stores(): Array<[string, () => AgentKeyStore]> {
  return [
    ["memoria", () => new MemoryAgentKeyStore()],
    ["D1", () => new D1AgentKeyRepository(createTestD1().db)],
  ];
}

describe.each(stores())("almacén de claves (%s)", (_name, make) => {
  it("alta, búsqueda por hash dentro de su mundo, listado sin secreto", async () => {
    const store = make();
    const { row, secret } = await mint(["read", "audit"], { buildingIds: ["dokploy-01"] });
    expect(await store.insertIfBelowLimit(row, new Date(NOW).toISOString(), 50)).toBe(true);
    expect(await store.findBySecretHash(WORLD, row.secretHash)).toEqual(row);
    expect(await store.findBySecretHash("otro-mundo", row.secretHash)).toBeNull();
    expect(await store.findBySecretHash(WORLD, await sha256Hex("otra"))).toBeNull();
    const listed = await store.list(WORLD);
    expect(listed).toEqual([{ ...row, ptyBuildingIds: [] }]);
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(await store.list("otro-mundo")).toEqual([]);
    expect(await store.get(WORLD, row.id)).toEqual({ ...row, ptyBuildingIds: [] });
    expect(await store.get("otro-mundo", row.id)).toBeNull();
  });

  it("tope de claves vivas: las revocadas y caducadas no cuentan", async () => {
    const store = make();
    const nowIso = new Date(NOW).toISOString();
    const a = await mint();
    const b = await mint();
    const expired = await mintAgentKey({ worldId: WORLD, name: "vieja", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 1, createdBy: "steve" }, NOW - 2 * DAY);
    expect(await store.insertIfBelowLimit(expired.row, nowIso, 2)).toBe(true);
    expect(await store.insertIfBelowLimit(a.row, nowIso, 2)).toBe(true);
    expect(await store.insertIfBelowLimit(b.row, nowIso, 2)).toBe(true);
    const c = await mint();
    expect(await store.insertIfBelowLimit(c.row, nowIso, 2)).toBe(false);
    expect(await store.findBySecretHash(WORLD, c.row.secretHash)).toBeNull();
    await store.revoke(WORLD, a.row.id, nowIso);
    expect(await store.insertIfBelowLimit(c.row, nowIso, 2)).toBe(true);
  });

  it("revocar es idempotente, conserva la primera fecha y retira las concesiones de terminal", async () => {
    const store = make();
    const { row } = await mint(["terminal:pty"]);
    const nowIso = new Date(NOW).toISOString();
    await store.insertIfBelowLimit(row, nowIso, 50);
    await store.setPtyGrant(row.id, "dokploy-01", true, "steve", nowIso);
    await store.setPtyGrant(row.id, "dokploy-01", true, "steve", nowIso);
    await store.setPtyGrant(row.id, "hermes-local", true, "steve", nowIso);
    expect((await store.get(WORLD, row.id))?.ptyBuildingIds).toEqual(["dokploy-01", "hermes-local"]);
    await store.setPtyGrant(row.id, "hermes-local", false, "steve", nowIso);
    expect((await store.get(WORLD, row.id))?.ptyBuildingIds).toEqual(["dokploy-01"]);
    const first = new Date(NOW + 1000).toISOString();
    expect((await store.revoke(WORLD, row.id, first))?.revokedAt).toBe(first);
    const again = await store.revoke(WORLD, row.id, new Date(NOW + 9000).toISOString());
    expect(again?.revokedAt).toBe(first);
    expect(again?.ptyBuildingIds).toEqual([]);
    expect(await store.revoke(WORLD, "no-existe", first)).toBeNull();
    expect(await store.revoke("otro-mundo", row.id, first)).toBeNull();
  });

  it("eliminar borra la clave y sus concesiones, solo en su mundo; el secreto pasa a desconocido", async () => {
    const store = make();
    const { row, secret } = await mint(["read", "terminal:pty"]);
    const other = await mint();
    const nowIso = new Date(NOW).toISOString();
    await store.insertIfBelowLimit(row, nowIso, 50);
    await store.insertIfBelowLimit(other.row, nowIso, 50);
    await store.setPtyGrant(row.id, "dokploy-01", true, "steve", nowIso);
    expect(await store.delete("otro-mundo", row.id)).toBe(false);
    expect(await store.get(WORLD, row.id)).not.toBeNull();
    expect(await store.delete(WORLD, row.id)).toBe(true);
    expect(await store.get(WORLD, row.id)).toBeNull();
    expect((await store.list(WORLD)).map((k) => k.id)).toEqual([other.row.id]);
    expect(await authenticateAgentKey(secret, WORLD, store, NOW)).toMatchObject({ ok: false, status: 401, reason: "unknown" });
    expect(await store.delete(WORLD, row.id)).toBe(false);
    // Si se volviera a insertar la misma fila, no hereda concesiones de la eliminada.
    await store.insertIfBelowLimit(row, nowIso, 50);
    expect((await store.get(WORLD, row.id))?.ptyBuildingIds).toEqual([]);
  });

  it("last_used_at solo se escribe si el valor guardado es más viejo que el umbral", async () => {
    const store = make();
    const { row } = await mint();
    await store.insertIfBelowLimit(row, new Date(NOW).toISOString(), 50);
    const t0 = new Date(NOW).toISOString();
    const t1 = new Date(NOW + 60_000).toISOString();
    const t2 = new Date(NOW + LAST_USED_GRANULARITY_MS + 1).toISOString();
    await store.touchLastUsed(row.id, t0, new Date(NOW - LAST_USED_GRANULARITY_MS).toISOString());
    expect((await store.get(WORLD, row.id))?.lastUsedAt).toBe(t0);
    await store.touchLastUsed(row.id, t1, new Date(NOW + 60_000 - LAST_USED_GRANULARITY_MS).toISOString());
    expect((await store.get(WORLD, row.id))?.lastUsedAt).toBe(t0);
    await store.touchLastUsed(row.id, t2, new Date(NOW + 1).toISOString());
    expect((await store.get(WORLD, row.id))?.lastUsedAt).toBe(t2);
  });

  it("autenticación: válida, desconocida, con un carácter cambiado, mal formada, caducada, revocada y de otro mundo", async () => {
    const store = make();
    const { row, secret } = await mint(["read"], { days: 1 });
    await store.insertIfBelowLimit(row, new Date(NOW).toISOString(), 50);
    expect(await authenticateAgentKey(secret, WORLD, store, NOW)).toEqual({ ok: true, key: row });
    const last = secret.slice(-1) === "A" ? "B" : "A";
    expect(await authenticateAgentKey(secret.slice(0, -1) + last, WORLD, store, NOW)).toMatchObject({ ok: false, status: 401, reason: "unknown" });
    for (const bad of ["", "ack_api_corta", `${secret}x`, secret.replace("ack_api_", "ack_adm_"), ` ${secret}`, `${secret}, Bearer x`, secret.toUpperCase()]) {
      expect(await authenticateAgentKey(bad, WORLD, store, NOW), bad.length.toString()).toMatchObject({ ok: false, status: 401, reason: "malformed" });
    }
    expect(await authenticateAgentKey(secret, "otro-mundo", store, NOW)).toMatchObject({ ok: false, status: 401, reason: "unknown" });
    expect(await authenticateAgentKey(secret, WORLD, store, NOW + DAY)).toMatchObject({ ok: false, status: 401, reason: "expired", keyId: row.id });
    await store.revoke(WORLD, row.id, new Date(NOW).toISOString());
    expect(await authenticateAgentKey(secret, WORLD, store, NOW)).toMatchObject({ ok: false, status: 401, reason: "revoked", keyId: row.id });
  });
});

describe("autenticación: si el almacén falla, se deniega", () => {
  it("un error del almacén (D1 caído) → 503, nunca acceso", async () => {
    const { secret } = await mint();
    const broken = {
      findBySecretHash: async () => {
        throw new Error("D1 no responde");
      },
    } as unknown as AgentKeyStore;
    expect(await authenticateAgentKey(secret, WORLD, broken, NOW)).toMatchObject({ ok: false, status: 503, reason: "unavailable" });
    expect(await authenticateAgentKey(secret, WORLD, undefined, NOW)).toMatchObject({ ok: false, status: 503, reason: "unavailable" });
  });

  it("el repositorio D1 nunca devuelve «todos los servidores» si building_ids está corrupto, ni alcances fuera de la lista", async () => {
    const d1 = createTestD1();
    const store = new D1AgentKeyRepository(d1.db);
    const { row } = await mint(["read"], { buildingIds: ["dokploy-01"] });
    await store.insertIfBelowLimit(row, new Date(NOW).toISOString(), 50);
    d1.sql.prepare("UPDATE agent_keys SET building_ids = '{roto', scopes = ? WHERE id = ?").run(JSON.stringify(["read", "manage", 7]), row.id);
    const found = await store.findBySecretHash(WORLD, row.secretHash);
    expect(found?.buildingIds).toEqual([]);
    expect(found?.scopes).toEqual(["read"]);
    d1.sql.prepare("UPDATE agent_keys SET scopes = 'x' WHERE id = ?").run(row.id);
    expect((await store.findBySecretHash(WORLD, row.secretHash))?.scopes).toEqual([]);
  });

  it("en D1 solo queda el hash del secreto", async () => {
    const d1 = createTestD1();
    const store = new D1AgentKeyRepository(d1.db);
    const { row, secret } = await mint();
    await store.insertIfBelowLimit(row, new Date(NOW).toISOString(), 50);
    const dump = JSON.stringify(d1.sql.prepare("SELECT * FROM agent_keys").all());
    expect(dump).toContain(await sha256Hex(secret));
    expect(dump).not.toContain(secret);
    expect(dump).not.toContain(secret.slice(AGENT_KEY_DISPLAY_PREFIX_LENGTH));
  });
});
