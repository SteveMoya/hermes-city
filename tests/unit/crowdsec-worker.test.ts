// CrowdSec (S6): acciones `crowdsec.install`, `crowdsec.refresh` y `crowdsec.enroll` en el Worker,
// estado `crowdsec` del cable, capacidad `crowdsec` y migraciones 0017/0018. La clave de inscripción
// en la Console es un SECRETO: viaja al connector, pero nunca se guarda en claro (ni en D1, ni en la
// auditoría, ni en la respuesta).
import { describe, expect, it } from "vitest";
import { CROWDSEC_ENROLL_KEY_PATTERN, type ActionRecord, type ServerAdminBundle } from "../../src/lib/admin-protocol";
import type { AgentKeyScope } from "../../src/lib/keys-protocol";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { MAX_CROWDSEC_ALERTS, MAX_CROWDSEC_DECISIONS, parseConnectorMessage } from "../../worker/src/connector-protocol";
import type { Env } from "../../worker/src/env";
import { SESSION_COOKIE } from "../../worker/src/session";
import { parseActionRequest, storedActionArgs } from "../../worker/src/validation";
import { applyMigration, createHarness, createTestD1, migrationFiles, openSqlite, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const BUILDING = "dokploy-01";
// Forma de las claves que entrega la Console (minúsculas y dígitos); valor inventado para la prueba.
const ENROLL_KEY = "cl5r8zvzs000009l8bkf4e1fs";

/* ------------------------------------------------------------------ */
/* Validación                                                          */
/* ------------------------------------------------------------------ */

describe("parseActionRequest: acciones de CrowdSec", () => {
  it("crowdsec.refresh no exige confirmación ni admite argumentos", () => {
    expect(parseActionRequest({ action: "crowdsec.refresh" }, BUILDING)).toEqual({ ok: true, value: { action: "crowdsec.refresh", args: null } });
    expect(parseActionRequest({ action: "crowdsec.refresh", args: { key: ENROLL_KEY } }, BUILDING)).toMatchObject({ ok: false, status: 422 });
  });

  it("crowdsec.install exige el nombre exacto y no admite argumentos", () => {
    expect(parseActionRequest({ action: "crowdsec.install", confirm: BUILDING }, BUILDING)).toEqual({ ok: true, value: { action: "crowdsec.install", args: null } });
    for (const body of [{ action: "crowdsec.install" }, { action: "crowdsec.install", confirm: "DOKPLOY-01" }, { action: "crowdsec.install", confirm: BUILDING, args: { bouncer: "nft" } }]) {
      expect(parseActionRequest(body, BUILDING), JSON.stringify(body)).toMatchObject({ ok: false, status: 422 });
    }
  });

  it("crowdsec.enroll exige confirmación y una clave con el formato de la Console", () => {
    expect(parseActionRequest({ action: "crowdsec.enroll", args: { key: ENROLL_KEY }, confirm: BUILDING }, BUILDING)).toEqual({
      ok: true,
      value: { action: "crowdsec.enroll", args: { key: ENROLL_KEY } },
    });
    expect(parseActionRequest({ action: "crowdsec.enroll", args: { key: ENROLL_KEY } }, BUILDING)).toMatchObject({ ok: false, status: 422 });
  });

  it("crowdsec.enroll rechaza claves que podrían ser una opción, llevar shell o salirse de la forma", () => {
    const bad = ["", "corta", "-cl5r8zvzs000009l8bkf4e1fs", "--overwrite", "cl5r8zvzs 000009l8bkf4e1fs", "cl5r8zvzs;rm -rf /", "cl5r8zvzs$(id)00000000", "a".repeat(65), "cl5r8zvzs000009l8bkf4e1f\n", "clé5r8zvzs000009l8bkf4e1fs", 12345678901234];
    for (const key of bad) {
      expect(parseActionRequest({ action: "crowdsec.enroll", args: { key }, confirm: BUILDING }, BUILDING), JSON.stringify(key)).toMatchObject({ ok: false, status: 422 });
    }
    expect(parseActionRequest({ action: "crowdsec.enroll", confirm: BUILDING }, BUILDING)).toMatchObject({ ok: false, status: 422 });
    expect(parseActionRequest({ action: "crowdsec.enroll", args: { key: ENROLL_KEY, name: "x" }, confirm: BUILDING }, BUILDING)).toMatchObject({ ok: false, status: 422 });
  });

  it("el patrón compartido acepta la forma de la Console y rechaza lo que empieza por guion", () => {
    expect(CROWDSEC_ENROLL_KEY_PATTERN.test(ENROLL_KEY)).toBe(true);
    expect(CROWDSEC_ENROLL_KEY_PATTERN.test("-abcdefghijk")).toBe(false);
  });

  it("storedActionArgs redacta la clave (solo quedan los 4 últimos) y deja el resto igual", () => {
    expect(storedActionArgs("crowdsec.enroll", { key: ENROLL_KEY })).toEqual({ key: "…e1fs" });
    expect(storedActionArgs("proc.signal", { pid: 10, signal: "TERM" })).toEqual({ pid: 10, signal: "TERM" });
    expect(storedActionArgs("crowdsec.refresh", null)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Cable: estado `crowdsec` y capacidad                                 */
/* ------------------------------------------------------------------ */

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const AT = "2026-12-20T11:59:00.000Z";
const parse = (value: unknown) => parseConnectorMessage(JSON.stringify(value), NOW);

const alert = (i: number, extra: Record<string, unknown> = {}) => ({ id: i, scenario: "crowdsecurity/ssh-bf", sourceIp: `192.0.2.${i % 250}`, sourceCountry: "DO", createdAt: AT, eventsCount: 6, ...extra });
const decision = (i: number, extra: Record<string, unknown> = {}) => ({ id: i, value: `198.51.100.${i % 250}`, type: "ban", scope: "Ip", duration: "3h59m", origin: "crowdsec", scenario: "crowdsecurity/ssh-bf", ...extra });
const crowdsec = (data: Record<string, unknown> = {}) => ({ type: "state", kind: "crowdsec", data: { installed: true, version: "v1.6.4", alerts: [alert(1)], decisions: [decision(1)], measuredAt: AT, ...data } });

describe("cable: estado crowdsec", () => {
  it("acepta un estado bien formado", () => {
    expect(parse(crowdsec())).toEqual({
      type: "state",
      kind: "crowdsec",
      data: { installed: true, version: "v1.6.4", alerts: [alert(1)], decisions: [decision(1)], measuredAt: AT },
    });
  });

  it("acepta «no instalado» con versión nula y listas vacías", () => {
    expect(parse(crowdsec({ installed: false, version: null, alerts: [], decisions: [] }))).toMatchObject({ data: { installed: false, version: null, alerts: [], decisions: [] } });
  });

  it("acota las listas (50 alertas, 100 decisiones) y los textos, y quita controles", () => {
    const many = parse(crowdsec({ alerts: Array.from({ length: 80 }, (_, i) => alert(i + 1)), decisions: Array.from({ length: 300 }, (_, i) => decision(i + 1)) }));
    expect(MAX_CROWDSEC_ALERTS).toBe(50);
    expect(MAX_CROWDSEC_DECISIONS).toBe(100);
    expect(many && many.type === "state" && many.kind === "crowdsec" ? [many.data.alerts.length, many.data.decisions.length] : null).toEqual([50, 100]);

    const dirty = parse(crowdsec({ alerts: [alert(1, { scenario: `crowdsecurity/\u001b[31mssh${"x".repeat(500)}` })], version: "v1.6.4\u0007" }));
    expect(dirty && dirty.type === "state" && dirty.kind === "crowdsec" ? dirty.data : null).toMatchObject({ version: "v1.6.4" });
    const scenario = dirty && dirty.type === "state" && dirty.kind === "crowdsec" ? (dirty.data.alerts[0]?.scenario ?? "") : "";
    expect(scenario.length).toBeLessThanOrEqual(128);
    expect(scenario).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it("descarta alertas y decisiones malformadas sin tirar el estado", () => {
    const msg = parse(crowdsec({ alerts: [alert(1), { id: "x" }, alert(2, { createdAt: "ayer" }), null], decisions: [decision(1), { id: 2 }, decision(3, { value: "" })] }));
    expect(msg && msg.type === "state" && msg.kind === "crowdsec" ? [msg.data.alerts.map((a) => a.id), msg.data.decisions.map((d) => d.id)] : null).toEqual([[1], [1]]);
  });

  it("rechaza el estado sin measuredAt, con hora futura o sin `installed` booleano", () => {
    expect(parse(crowdsec({ measuredAt: "nunca" }))).toBeNull();
    expect(parse(crowdsec({ measuredAt: "2027-01-01T00:00:00.000Z" }))).toBeNull();
    expect(parse(crowdsec({ installed: "sí" }))).toBeNull();
    expect(parse(crowdsec({ alerts: "muchas" }))).toBeNull();
  });

  it("hello y capabilities llevan `crowdsec` solo con true estricto (un connector anterior no lo envía)", () => {
    const hello = { type: "hello", version: "v0.11.0", hostname: "h", os: "linux", arch: "amd64", allowPty: false, allowActions: true, packageManager: "apt", clamav: false };
    expect(parse({ ...hello, crowdsec: true })).toMatchObject({ crowdsec: true });
    expect(parse({ ...hello, crowdsec: "true" })).toMatchObject({ crowdsec: false });
    expect(parse(hello)).toMatchObject({ crowdsec: false });
    expect(parse({ type: "capabilities", data: { allowActions: true, packageManager: "apt", clamav: false, crowdsec: true } })).toMatchObject({ data: { crowdsec: true } });
  });
});

/* ------------------------------------------------------------------ */
/* Migraciones                                                          */
/* ------------------------------------------------------------------ */

describe("migraciones 0017 y 0018", () => {
  it("server_actions acepta las tres acciones nuevas y conserva las anteriores y sus filas", () => {
    const { sql } = createTestD1();
    const all = ["updates.check", "updates.apply", "av.scan", "reboot", "proc.list", "proc.signal", "connector.update", "clamav.install", "cache.clean", "shutdown", "crowdsec.install", "crowdsec.refresh", "crowdsec.enroll"];
    for (const action of all) {
      sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES (?, 'dokploy-01', ?, 'pending', '2026-12-20T10:00:00.000Z')").run(`id-${action}`, action);
    }
    expect(() => sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('z', 'dokploy-01', 'crowdsec.shell', 'pending', 't')").run()).toThrow();
    expect((sql.prepare("SELECT COUNT(*) AS n FROM server_actions").all()[0] as { n: number }).n).toBe(all.length);
  });

  it("server_state acepta kind 'crowdsec' y sigue rechazando lo desconocido", () => {
    const { sql } = createTestD1();
    sql.prepare("INSERT INTO server_state (building_id, kind, data, measured_at) VALUES ('dokploy-01', 'crowdsec', '{}', 't')").run();
    for (const kind of ["updates", "security", "processes"]) sql.prepare("INSERT INTO server_state (building_id, kind, data, measured_at) VALUES ('dokploy-01', ?, '{}', 't')").run(kind);
    expect(() => sql.prepare("INSERT INTO server_state (building_id, kind, data, measured_at) VALUES ('dokploy-01', 'otro', '{}', 't')").run()).toThrow();
  });

  it("server_capabilities.crowdsec existe con 0 por defecto y solo admite 0/1", () => {
    const { sql } = createTestD1();
    sql.prepare("INSERT INTO server_capabilities (building_id, allow_actions, clamav, updated_at) VALUES ('dokploy-01', 1, 0, 't')").run();
    expect(sql.prepare("SELECT crowdsec FROM server_capabilities").all()).toEqual([{ crowdsec: 0 }]);
    expect(() => sql.prepare("UPDATE server_capabilities SET crowdsec = 2").run()).toThrow();
  });

  it("conserva filas, índices y la FK en cascada al migrar sobre datos existentes", () => {
    const sql = openSqlite();
    sql.exec("PRAGMA foreign_keys = ON");
    const files = migrationFiles();
    for (const file of files.filter((f) => f < "0017")) applyMigration(sql, file);
    sql.prepare("INSERT INTO server_actions (id, building_id, action, args, status, requested_at, finished_at, summary) VALUES ('a1', 'dokploy-01', 'shutdown', NULL, 'ok', 't1', 't2', 'Apagando')").run();
    sql.prepare("INSERT INTO server_state (building_id, kind, data, measured_at) VALUES ('dokploy-01', 'security', '{\"engine\":\"clamav\"}', 't')").run();
    sql.prepare("INSERT INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at) VALUES ('dokploy-01', 1, 'apt', 1, 't')").run();
    for (const file of files.filter((f) => f >= "0017")) applyMigration(sql, file);

    expect(sql.prepare("SELECT id, action, status, summary FROM server_actions").all()).toEqual([{ id: "a1", action: "shutdown", status: "ok", summary: "Apagando" }]);
    expect(sql.prepare("SELECT kind, data FROM server_state").all()).toEqual([{ kind: "security", data: '{"engine":"clamav"}' }]);
    expect(sql.prepare("SELECT clamav, crowdsec FROM server_capabilities").all()).toEqual([{ clamav: 1, crowdsec: 0 }]);
    const actionIdx = (sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'server_actions'").all() as Array<{ name: string }>).map((i) => i.name);
    expect(actionIdx).toEqual(expect.arrayContaining(["idx_server_actions_building", "idx_server_actions_live"]));
    for (const table of ["server_actions", "server_state"]) {
      expect(sql.prepare(`SELECT "table", on_delete FROM pragma_foreign_key_list('${table}')`).all(), table).toEqual([{ table: "buildings", on_delete: "CASCADE" }]);
    }
    sql.prepare("DELETE FROM buildings WHERE id = 'dokploy-01'").run();
    expect(sql.prepare("SELECT COUNT(*) AS n FROM server_state").all()).toEqual([{ n: 0 }]);
  });
});

/* ------------------------------------------------------------------ */
/* REST                                                                 */
/* ------------------------------------------------------------------ */

interface Dispatch {
  actionId: string;
  action: string;
  args: unknown;
}

async function session(h: Harness): Promise<Record<string, string>> {
  const login = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  const cookie = /ac_session=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  return { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" };
}

async function rig(): Promise<{ h: Harness; headers: Record<string, string>; dispatched: Dispatch[] }> {
  const h = await createHarness();
  const headers = await session(h);
  const dispatched: Dispatch[] = [];
  const base = (h.env.WORLD_ROOM as unknown as { get(): Record<string, unknown> }).get();
  const stub = {
    ...base,
    dispatchAction: async (_b: string, actionId: string, action: string, args: unknown) => {
      dispatched.push({ actionId, action, args });
      return true;
    },
    getProcesses: async () => null,
  };
  h.env.WORLD_ROOM = { idFromName: () => "room-id", get: () => stub } as unknown as Env["WORLD_ROOM"];
  return { h, headers, dispatched };
}

function connect(h: Harness, allowActions = true): void {
  h.d1.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, created_at) VALUES ('conn-1', ?, 'h', 'online', '2026-12-20T10:00:00.000Z')").run(BUILDING);
  h.d1.sql
    .prepare("INSERT OR REPLACE INTO server_capabilities (building_id, allow_actions, package_manager, clamav, crowdsec, updated_at) VALUES (?, ?, 'apt', 0, 1, '2026-12-20T10:00:00.000Z')")
    .run(BUILDING, allowActions ? 1 : 0);
}

const post = (r: { h: Harness; headers: Record<string, string> }, body: unknown, headers = r.headers): Promise<Response> =>
  r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/actions`, { method: "POST", headers, body: JSON.stringify(body) });

async function auditOf(r: { h: Harness; headers: Record<string, string> }): Promise<Array<{ kind: string; detail: string | null }>> {
  return (await (await r.h.request(`${ORIGIN}/api/audit?buildingId=${BUILDING}`, { headers: r.headers })).json()) as Array<{ kind: string; detail: string | null }>;
}

describe("REST: acciones de CrowdSec", () => {
  it("crowdsec.install: 422 sin confirm, 409 sin allowActions, 202 con confirm exacto", async () => {
    const r = await rig();
    connect(r.h, false);
    expect((await post(r, { action: "crowdsec.install" })).status).toBe(422);
    expect((await post(r, { action: "crowdsec.install", confirm: BUILDING })).status).toBe(409);
    expect(r.dispatched).toEqual([]);
    r.h.d1.sql.prepare("UPDATE server_capabilities SET allow_actions = 1").run();
    const res = await post(r, { action: "crowdsec.install", confirm: BUILDING });
    expect(res.status).toBe(202);
    expect(r.dispatched).toMatchObject([{ action: "crowdsec.install", args: null }]);
  });

  it("crowdsec.refresh: 202 sin confirm, registrada y auditada", async () => {
    const r = await rig();
    connect(r.h);
    const res = await post(r, { action: "crowdsec.refresh" });
    expect(res.status).toBe(202);
    const { action } = (await res.json()) as { action: ActionRecord };
    expect(action).toMatchObject({ action: "crowdsec.refresh", status: "pending", args: null });
    expect((await auditOf(r)).find((e) => e.kind === "action.request")?.detail).toContain("crowdsec.refresh");
  });

  it("crowdsec.enroll: la clave llega al connector, pero ni D1, ni la auditoría, ni la respuesta la guardan en claro", async () => {
    const r = await rig();
    connect(r.h);
    expect((await post(r, { action: "crowdsec.enroll", args: { key: ENROLL_KEY } })).status).toBe(422);
    const res = await post(r, { action: "crowdsec.enroll", args: { key: ENROLL_KEY }, confirm: BUILDING });
    expect(res.status).toBe(202);
    const text = await res.text();
    expect(text).not.toContain(ENROLL_KEY);
    expect((JSON.parse(text) as { action: ActionRecord }).action.args).toEqual({ key: "…e1fs" });

    expect(r.dispatched).toEqual([{ actionId: expect.any(String), action: "crowdsec.enroll", args: { key: ENROLL_KEY } }]);

    const rows = r.h.d1.sql.prepare("SELECT * FROM server_actions").all();
    expect(JSON.stringify(rows)).not.toContain(ENROLL_KEY);
    expect(rows).toMatchObject([{ action: "crowdsec.enroll", args: '{"key":"…e1fs"}' }]);

    // La auditoría va cifrada: se lee descifrada por la API y se mira también la tabla cruda.
    const audit = await auditOf(r);
    expect(JSON.stringify(audit)).not.toContain(ENROLL_KEY);
    expect(audit.find((e) => e.kind === "action.request")?.detail).toContain("…e1fs");
    expect(JSON.stringify(r.h.d1.sql.prepare("SELECT * FROM audit_log").all())).not.toContain(ENROLL_KEY);

    const one = await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/actions/${(JSON.parse(text) as { action: ActionRecord }).action.id}`, { headers: r.headers });
    expect(await one.text()).not.toContain(ENROLL_KEY);
    const bundle = await (await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/admin`, { headers: r.headers })).text();
    expect(bundle).not.toContain(ENROLL_KEY);
  });

  it("crowdsec.enroll: 409 si el servidor no tiene CrowdSec instalado, sin fila ni despacho (humano y clave de agente)", async () => {
    const r = await rig();
    connect(r.h);
    r.h.d1.sql.prepare("UPDATE server_capabilities SET crowdsec = 0").run();
    const res = await post(r, { action: "crowdsec.enroll", args: { key: ENROLL_KEY }, confirm: BUILDING });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("CrowdSec no está instalado en este servidor: instálalo antes de inscribirlo en la Console.");
    const minted = await mintAgentKey({ worldId: "demo", name: "agente", kind: "api", scopes: ["actions"], buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
    expect(await new D1AgentKeyRepository(r.h.env.DB).insertIfBelowLimit(minted.row, new Date(0).toISOString(), 1000)).toBe(true);
    const agent = await post(r, { action: "crowdsec.enroll", args: { key: ENROLL_KEY }, confirm: BUILDING }, { Authorization: `Bearer ${minted.secret}`, "Content-Type": "application/json" });
    expect(agent.status).toBe(409);
    expect(r.dispatched).toEqual([]);
    expect(r.h.d1.sql.prepare("SELECT * FROM server_actions").all()).toEqual([]);
    // Instalar y actualizar siguen disponibles sin CrowdSec: son las que lo instalan o lo comprueban.
    expect((await post(r, { action: "crowdsec.refresh" })).status).toBe(202);
  });

  it("el bundle trae la capacidad crowdsec y el último estado crowdsec guardado", async () => {
    const r = await rig();
    connect(r.h);
    const state = { installed: true, version: "v1.6.4", alerts: [], decisions: [], measuredAt: AT };
    r.h.d1.sql.prepare("INSERT INTO server_state (building_id, kind, data, measured_at) VALUES (?, 'crowdsec', ?, ?)").run(BUILDING, JSON.stringify(state), AT);
    const bundle = (await (await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/admin`, { headers: r.headers })).json()) as ServerAdminBundle;
    expect(bundle.capabilities.crowdsec).toBe(true);
    expect(bundle.crowdsec).toEqual(state);
  });
});

describe("REST: claves de agente y CrowdSec", () => {
  async function seedKey(h: Harness, scopes: AgentKeyScope[]): Promise<string> {
    const minted = await mintAgentKey({ worldId: "demo", name: "agente", kind: "api", scopes, buildingIds: null, expiresInDays: 30, createdBy: "steve" }, Date.now());
    expect(await new D1AgentKeyRepository(h.env.DB).insertIfBelowLimit(minted.row, new Date(0).toISOString(), 1000)).toBe(true);
    return minted.secret;
  }

  it("con solo `read` las tres acciones dan 403; con `actions` se comportan como las demás", async () => {
    const r = await rig();
    connect(r.h);
    const readKey = await seedKey(r.h, ["read"]);
    const auth = (secret: string) => ({ Authorization: `Bearer ${secret}`, "Content-Type": "application/json" });
    for (const body of [{ action: "crowdsec.refresh" }, { action: "crowdsec.install", confirm: BUILDING }, { action: "crowdsec.enroll", args: { key: ENROLL_KEY }, confirm: BUILDING }]) {
      expect((await post(r, body, auth(readKey))).status, JSON.stringify(body)).toBe(403);
    }
    expect(r.dispatched).toEqual([]);
    const actionsKey = await seedKey(r.h, ["actions"]);
    expect((await post(r, { action: "crowdsec.install" }, auth(actionsKey))).status).toBe(422);
    expect((await post(r, { action: "crowdsec.refresh" }, auth(actionsKey))).status).toBe(202);
  });
});
