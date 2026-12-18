// PUT /api/buildings/:id/permissions: quién puede cambiar los permisos de un connector y con qué pruebas.
// D1 sobre SQLite real con las migraciones reales; el WorldRoom es de mentira y registra lo que recibe.
import { describe, expect, it } from "vitest";
import type { ConnectorPermissions } from "../../src/lib/admin-protocol";
import { checkPermissions, describePermissions, permissionsExpand, versionAtLeast } from "../../src/lib/permissions";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import type { Env } from "../../worker/src/env";
import { AGENT_KEY_SCOPES } from "../../src/lib/keys-protocol";
import { SESSION_COOKIE } from "../../worker/src/session";
import { applyMigration, createHarness, createTestD1, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const BUILDING = "dokploy-01";
const PASSWORD = "una-clave-larga-1";
const OFF: ConnectorPermissions = { allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false };
const ACTIONS: ConnectorPermissions = { ...OFF, allowActions: true };

interface Rig {
  h: Harness;
  headers: Record<string, string>;
  reinstalled: Array<{ buildingId: string; auditedBefore: number }>;
  applied: Array<{ buildingId: string; permissions: ConnectorPermissions; passwordVerified: boolean; auditedBefore: number }>;
}

const rows = (h: Harness, text: string) => h.d1.sql.prepare(text).all() as Array<Record<string, unknown>>;
const count = (h: Harness, kind: string) => rows(h, `SELECT id FROM audit_log WHERE kind = '${kind}'`).length;

async function rig(state: { managed?: boolean; online?: boolean; version?: string; permissions?: ConnectorPermissions; terminal?: boolean; vars?: Record<string, string | undefined> } = {}): Promise<Rig> {
  const h = await createHarness();
  const login = await h.request(`${ORIGIN}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ username: "steve", password: PASSWORD }) });
  const cookie = /ac_session=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  const applied: Rig["applied"] = [];
  const reinstalled: Rig["reinstalled"] = [];
  const base = (h.env.WORLD_ROOM as unknown as { get(): Record<string, unknown> }).get();
  const stub = {
    ...base,
    reinstallConnector: async (buildingId: string) => {
      reinstalled.push({ buildingId, auditedBefore: count(h, "permission.update") });
      return { ok: true };
    },
    applyPermissions: async (buildingId: string, permissions: ConnectorPermissions, passwordVerified: boolean) => {
      applied.push({ buildingId, permissions, passwordVerified, auditedBefore: count(h, "permission.update") });
      return { ok: true, capabilities: { ...permissions, managed: true, packageManager: null, clamav: false } };
    },
  };
  h.env.WORLD_ROOM = { idFromName: () => "room-id", get: () => stub } as unknown as Env["WORLD_ROOM"];
  const p = state.permissions ?? OFF;
  h.d1.sql
    .prepare("INSERT INTO connectors (id, building_id, token_hash, status, created_at, version, terminal_enabled) VALUES ('conn-1', ?, 'h', ?, '2026-12-17T10:00:00.000Z', ?, ?)")
    .run(BUILDING, state.online === false ? "offline" : "online", state.version ?? "v0.9.0", state.terminal === true ? 1 : 0);
  h.d1.sql
    .prepare("INSERT INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at, managed, allow_pty, allow_tasks, file_roots, files_write) VALUES (?, ?, 'apt', 0, '2026-12-17T10:00:00.000Z', ?, ?, ?, ?, ?)")
    .run(BUILDING, p.allowActions ? 1 : 0, state.managed === false ? 0 : 1, p.allowPty ? 1 : 0, p.allowTasks ? 1 : 0, JSON.stringify(p.fileRoots), p.filesWrite ? 1 : 0);
  return { h, headers: { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" }, applied, reinstalled };
}

const put = (r: Rig, body: unknown, headers = r.headers, id = BUILDING): Promise<Response> =>
  r.h.request(`${ORIGIN}/api/buildings/${id}/permissions`, { method: "PUT", headers, body: JSON.stringify(body) });

describe("PUT /api/buildings/:id/permissions", () => {
  it("activar con nombre y contraseña: audita ANTES de enviar y devuelve lo confirmado", async () => {
    const r = await rig();
    const res = await put(r, { permissions: ACTIONS, confirm: BUILDING, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ capabilities: { ...ACTIONS, managed: true } });
    expect(r.applied).toEqual([{ buildingId: BUILDING, permissions: ACTIONS, passwordVerified: true, auditedBefore: 1 }]);
    // La contraseña no se guarda en ningún sitio.
    expect(JSON.stringify(rows(r.h, "SELECT * FROM audit_log"))).not.toContain(PASSWORD);
  });

  it("cerrar permisos no pide ni nombre ni contraseña", async () => {
    const r = await rig({ permissions: { allowActions: true, allowPty: true, allowTasks: false, fileRoots: ["/"], filesWrite: true }, terminal: true });
    expect((await put(r, { permissions: { ...ACTIONS, fileRoots: ["/srv/app"] } })).status).toBe(200);
    expect((await put(r, { permissions: OFF })).status).toBe(200);
    expect(r.applied.map((a) => a.passwordVerified)).toEqual([false, false]);
  });

  it("ataque: con la cookie robada pero sin la contraseña no se activa nada, y se bloquea al sexto intento", async () => {
    const r = await rig();
    expect((await put(r, { permissions: ACTIONS, confirm: BUILDING })).status).toBe(403);
    for (let i = 0; i < 5; i++) {
      // 403 y no 401: el panel cierra la sesión al ver un 401.
      expect((await put(r, { permissions: ACTIONS, confirm: BUILDING, password: `mala-${i}` })).status).toBe(403);
    }
    const locked = await put(r, { permissions: ACTIONS, confirm: BUILDING, password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(count(r.h, "auth.fail")).toBe(5);
    expect(count(r.h, "auth.lockout")).toBe(1);
    expect(count(r.h, "permission.update")).toBe(0);
    expect(r.applied).toEqual([]);
  });

  it("sin el nombre exacto es 422 y no gasta un intento de contraseña", async () => {
    const r = await rig();
    expect((await put(r, { permissions: ACTIONS, confirm: "otro", password: PASSWORD })).status).toBe(422);
    expect(rows(r.h, "SELECT * FROM login_attempts")).toEqual([]);
    expect(r.applied).toEqual([]);
  });

  it("ataque: una clave de agente con todos los alcances recibe 403", async () => {
    const r = await rig();
    const minted = await mintAgentKey({ worldId: "demo", name: "k", kind: "api", scopes: [...AGENT_KEY_SCOPES], buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
    await new D1AgentKeyRepository(r.h.env.DB).insertIfBelowLimit(minted.row, new Date().toISOString(), 50);
    const headers = { Authorization: `Bearer ${minted.secret}`, "Content-Type": "application/json" };
    expect((await put(r, { permissions: ACTIONS, confirm: BUILDING, password: PASSWORD }, headers)).status).toBe(403);
    expect((await put(r, { permissions: OFF }, headers)).status).toBe(403);
    expect(r.applied).toEqual([]);
  });

  it("ataque: la ruta de la terminal no sirve para saltarse la contraseña en un servidor gestionado", async () => {
    const r = await rig({ permissions: { ...OFF, allowPty: true } });
    const toggle = (enabled: boolean) => r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/terminal`, { method: "PATCH", headers: r.headers, body: JSON.stringify({ enabled }) });
    expect((await toggle(true)).status).toBe(409);
    expect(rows(r.h, "SELECT terminal_enabled FROM connectors")).toEqual([{ terminal_enabled: 0 }]);
    expect((await toggle(false)).status).toBe(200);
    // Con la llave del panel echada, volver a abrirla es activar.
    expect((await put(r, { permissions: { ...OFF, allowPty: true } })).status).toBe(422);
  });

  it("ataque: activar «Tareas» con la cookie sola no llega al connector; apagarlas no pide nada", async () => {
    const r = await rig();
    expect((await put(r, { permissions: { ...OFF, allowTasks: true } })).status).toBe(422);
    expect((await put(r, { permissions: { ...OFF, allowTasks: true }, confirm: BUILDING })).status).toBe(403);
    expect(r.applied).toEqual([]);
    const on = await rig({ permissions: { ...OFF, allowTasks: true } });
    expect((await put(on, { permissions: OFF })).status).toBe(200);
    expect(on.applied.map((a) => a.passwordVerified)).toEqual([false]);
  });

  it("401 sin sesión; 403 con Origin ajeno o sin X-AC-Client", async () => {
    const r = await rig();
    expect((await put(r, { permissions: OFF }, { "Content-Type": "application/json" })).status).toBe(401);
    expect((await put(r, { permissions: OFF }, { ...r.headers, Origin: "https://evil.example" })).status).toBe(403);
    const { "X-AC-Client": _client, ...rest } = r.headers;
    expect((await put(r, { permissions: OFF }, rest)).status).toBe(403);
    expect(r.applied).toEqual([]);
  });

  it("409 sin conexión o con los permisos fijados por el host; 404 y 400", async () => {
    const offline = await rig({ online: false });
    expect((await put(offline, { permissions: OFF })).status).toBe(409);
    const locked = await rig({ managed: false });
    expect((await put(locked, { permissions: ACTIONS, confirm: BUILDING, password: PASSWORD })).status).toBe(409);
    expect((await put(locked, { permissions: OFF }, locked.headers, "no-existe")).status).toBe(404);
    for (const body of [null, {}, { permissions: { allowActions: true } }, { permissions: OFF, extra: 1 }, { permissions: OFF, password: 3 }]) {
      expect((await put(locked, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect([...offline.applied, ...locked.applied]).toEqual([]);
  });

  it("sin AES_KEY (503) o si la auditoría falla (500) el connector no recibe nada", async () => {
    const noKey = await rig();
    (noKey.h.env as unknown as Record<string, unknown>)["AES_KEY"] = undefined;
    expect((await put(noKey, { permissions: OFF })).status).toBe(503);
    const broken = await rig();
    broken.h.d1.sql.exec("DROP TABLE audit_log");
    expect((await put(broken, { permissions: OFF })).status).toBe(500);
    expect([...noKey.applied, ...broken.applied]).toEqual([]);
  });
});

describe("POST /api/buildings/:id/reinstall", () => {
  const post = (r: Rig, body: unknown, headers = r.headers, id = BUILDING): Promise<Response> =>
    r.h.request(`${ORIGIN}/api/buildings/${id}/reinstall`, { method: "POST", headers, body: JSON.stringify(body) });
  const OLD = { managed: false, permissions: ACTIONS };
  const GOOD = { confirm: BUILDING, password: PASSWORD };

  it("con nombre y contraseña: audita ANTES de enviar", async () => {
    const r = await rig(OLD);
    const res = await post(r, GOOD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "restarting" });
    expect(r.reinstalled).toEqual([{ buildingId: BUILDING, auditedBefore: 1 }]);
    expect(JSON.stringify(rows(r.h, "SELECT * FROM audit_log"))).not.toContain(PASSWORD);
  });

  it("un connector anterior pide actualizarse antes, pero solo con la contraseña correcta", async () => {
    const r = await rig({ ...OLD, version: "v0.7.2" });
    expect((await post(r, { confirm: BUILDING, password: "mala" })).status).toBe(403);
    expect(await (await post(r, GOOD)).json()).toEqual({ status: "update-required" });
    expect(count(r.h, "permission.update")).toBe(0);
    expect(r.reinstalled).toEqual([]);
  });

  it("ataque: con la cookie robada pero sin la contraseña no pasa nada, y se bloquea al sexto intento", async () => {
    const r = await rig(OLD);
    expect((await post(r, { confirm: BUILDING })).status).toBe(403);
    for (let i = 0; i < 5; i++) expect((await post(r, { confirm: BUILDING, password: `mala-${i}` })).status).toBe(403);
    expect((await post(r, GOOD)).status).toBe(429);
    expect(count(r.h, "auth.lockout")).toBe(1);
    expect(r.reinstalled).toEqual([]);
  });

  it("ataque: ni una clave de agente con todos los alcances, ni sin sesión, ni desde otro origen", async () => {
    const r = await rig(OLD);
    const minted = await mintAgentKey({ worldId: "demo", name: "k", kind: "api", scopes: [...AGENT_KEY_SCOPES], buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
    await new D1AgentKeyRepository(r.h.env.DB).insertIfBelowLimit(minted.row, new Date().toISOString(), 50);
    expect((await post(r, GOOD, { Authorization: `Bearer ${minted.secret}`, "Content-Type": "application/json" })).status).toBe(403);
    expect((await post(r, GOOD, { "Content-Type": "application/json" })).status).toBe(401);
    expect((await post(r, GOOD, { ...r.headers, Origin: "https://evil.example" })).status).toBe(403);
    expect(r.reinstalled).toEqual([]);
  });

  it("409 si ya está gestionado, sin conexión o con las acciones apagadas; 422, 404 y 400", async () => {
    for (const state of [{ managed: true, permissions: ACTIONS }, { ...OLD, online: false }, { managed: false }]) {
      const r = await rig(state);
      expect((await post(r, GOOD)).status, JSON.stringify(state)).toBe(409);
      expect(r.reinstalled).toEqual([]);
    }
    const r = await rig(OLD);
    expect((await post(r, { ...GOOD, confirm: "otro" })).status).toBe(422);
    expect(rows(r.h, "SELECT * FROM login_attempts")).toEqual([]);
    expect((await post(r, GOOD, r.headers, "no-existe")).status).toBe(404);
    for (const body of [null, {}, { password: PASSWORD }, { ...GOOD, extra: 1 }, { confirm: BUILDING, password: 3 }]) expect((await post(r, body)).status, JSON.stringify(body)).toBe(400);
    expect(r.reinstalled).toEqual([]);
  });

  it("si la auditoría falla (500) el connector no recibe nada", async () => {
    const r = await rig(OLD);
    r.h.d1.sql.exec("DROP TABLE audit_log");
    expect((await post(r, GOOD)).status).toBe(500);
    expect(r.reinstalled).toEqual([]);
  });
});

describe("reglas compartidas", () => {
  it("compara versiones por número; una compilación local decide por sí misma", () => {
    for (const version of ["v0.9.0", "v0.9.1", "v0.10.0", "v1.0.0", "dev", null]) expect(versionAtLeast(version, "v0.9.0"), String(version)).toBe(true);
    for (const version of ["v0.7.0", "v0.8.0", "v0.8.12", "0.8.9"]) expect(versionAtLeast(version, "v0.9.0"), version).toBe(false);
  });

  it.each([
    ["relativa", ["srv"]],
    ["con ..", ["/srv/../etc"]],
    ["con .", ["/srv/./app"]],
    ["doble barra", ["//"]],
    ["con coma", ["/srv,/etc"]],
    ["carácter invisible", ["/srv\u202e/app"]],
    ["todo el sistema con otra", ["/", "/srv"]],
    ["no es texto", [3]],
    ["demasiadas", Array.from({ length: 33 }, (_v, i) => `/srv/${i}`)],
  ])("carpeta no válida: %s", (_name, fileRoots) => {
    expect(checkPermissions({ ...ACTIONS, fileRoots }).ok).toBe(false);
  });

  it("normaliza y exige las dependencias entre permisos", () => {
    expect(checkPermissions({ ...ACTIONS, fileRoots: ["/srv/app/", "/srv/app"], filesWrite: true })).toEqual({ ok: true, value: { ...ACTIONS, fileRoots: ["/srv/app"], filesWrite: true } });
    expect(checkPermissions({ ...OFF, fileRoots: ["/srv"] }).ok).toBe(false);
    expect(checkPermissions({ ...ACTIONS, filesWrite: true }).ok).toBe(false);
  });

  it("abrir cuenta como ampliar; una subcarpeta también (puede ser un enlace hacia fuera)", () => {
    const srv = { ...ACTIONS, fileRoots: ["/srv"] };
    expect(permissionsExpand(OFF, OFF)).toBe(false);
    expect(permissionsExpand(srv, { ...srv, fileRoots: ["/srv/app"] })).toBe(true);
    expect(permissionsExpand({ ...srv, fileRoots: ["/"] }, srv)).toBe(false);
    expect(permissionsExpand(srv, { ...srv, filesWrite: true })).toBe(true);
    expect(permissionsExpand(srv, { ...srv, fileRoots: ["/"] })).toBe(true);
    expect(permissionsExpand(srv, ACTIONS)).toBe(false);
  });

  it("«Tareas» es obligatorio, no depende de las acciones y activarlo cuenta como ampliar", () => {
    const { allowTasks: _omit, ...sinTareas } = OFF;
    expect(checkPermissions(sinTareas).ok).toBe(false);
    expect(checkPermissions({ ...OFF, allowTasks: "si" }).ok).toBe(false);
    expect(checkPermissions({ ...OFF, allowTasks: true })).toEqual({ ok: true, value: { ...OFF, allowTasks: true } });
    expect(permissionsExpand(OFF, { ...OFF, allowTasks: true })).toBe(true);
    expect(permissionsExpand({ ...OFF, allowTasks: true }, OFF)).toBe(false);
    expect(describePermissions({ ...OFF, allowTasks: true })).toContain("Tareas: sí");
  });
});

describe("migración 0013", () => {
  it("conserva auditoría, avisos y capacidades, y admite los tipos nuevos (y solo esos)", () => {
    const d1 = createTestD1({ before: "0013_connector_permissions.sql" });
    d1.sql.exec(`INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES ('a-1', '${BUILDING}', 'steve', 'key.create', 't')`);
    d1.sql.exec(`INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at) VALUES ('n-1', '${BUILDING}', 'action.failed', 'warn', 'x', 'y', 't')`);
    d1.sql.exec(`INSERT INTO server_capabilities (building_id, allow_actions, clamav, updated_at) VALUES ('${BUILDING}', 1, 0, 't')`);
    applyMigration(d1.sql, "0013_connector_permissions.sql");
    expect(d1.sql.prepare("SELECT id FROM audit_log").all()).toEqual([{ id: "a-1" }]);
    expect(d1.sql.prepare("SELECT id FROM notifications").all()).toEqual([{ id: "n-1" }]);
    expect(d1.sql.prepare("SELECT allow_actions, managed, allow_pty, file_roots, files_write FROM server_capabilities").all()).toEqual([{ allow_actions: 1, managed: 0, allow_pty: 0, file_roots: "[]", files_write: 0 }]);
    const audit = (kind: string) => () => d1.sql.exec(`INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES ('${kind}', 'b', 'a', '${kind}', 't')`);
    expect(audit("permission.update")).not.toThrow();
    expect(audit("otro")).toThrow();
    d1.sql.exec(`INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at) VALUES ('n-2', '${BUILDING}', 'permission.changed', 'warn', 'x', 'y', 't')`);
  });
});

describe("migración 0014", () => {
  it("conserva los datos, añade «Tareas» y runtime, y admite los tipos task.* (y solo esos)", () => {
    const d1 = createTestD1({ before: "0014_agent_tasks.sql" });
    d1.sql.exec(`INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES ('a-1', '${BUILDING}', 'steve', 'permission.update', 't')`);
    d1.sql.exec(`INSERT INTO server_capabilities (building_id, allow_actions, clamav, updated_at, managed, allow_pty) VALUES ('${BUILDING}', 1, 0, 't', 1, 1)`);
    const agentsBefore = d1.sql.prepare("SELECT COUNT(*) AS n FROM agents").all();
    applyMigration(d1.sql, "0014_agent_tasks.sql");
    expect(d1.sql.prepare("SELECT id FROM audit_log").all()).toEqual([{ id: "a-1" }]);
    expect(d1.sql.prepare("SELECT managed, allow_pty, allow_tasks FROM server_capabilities").all()).toEqual([{ managed: 1, allow_pty: 1, allow_tasks: 0 }]);
    expect(d1.sql.prepare("SELECT COUNT(*) AS n FROM agents").all()).toEqual(agentsBefore);
    expect(d1.sql.prepare("SELECT DISTINCT runtime FROM agents").all()).toEqual([{ runtime: "hermes" }]);
    expect(() => d1.sql.exec("UPDATE agents SET runtime = 'otro'")).toThrow();
    const audit = (kind: string) => () => d1.sql.exec(`INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES ('${kind}', 'b', 'a', '${kind}', 't')`);
    for (const kind of ["task.create", "task.cancel", "task.result", "permission.update"]) expect(audit(kind)).not.toThrow();
    expect(audit("task.otro")).toThrow();
  });

  it("agent_tasks: estado cerrado y se borra con su edificio", () => {
    const d1 = createTestD1();
    d1.sql.exec("PRAGMA foreign_keys = ON");
    const building = (d1.sql.prepare("SELECT id FROM buildings LIMIT 1").all()[0] as { id: string }).id;
    const insert = (id: string, status: string) => () =>
      d1.sql.exec(`INSERT INTO agent_tasks (id, building_id, profile, status, spec_ciphertext, spec_iv, created_by, created_at, updated_at) VALUES ('${id}', '${building}', 'default', '${status}', 'c', 'i', 'steve', 't', 't')`);
    expect(insert("k-1", "sending")).not.toThrow();
    expect(insert("k-2", "pendiente")).toThrow();
    d1.sql.exec(`DELETE FROM buildings WHERE id = '${building}'`);
    expect(d1.sql.prepare("SELECT id FROM agent_tasks").all()).toEqual([]);
  });
});
