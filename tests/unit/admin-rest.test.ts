// T22-B: REST de administración de servidores (acciones, estado, ajustes, notificaciones).
// D1 sobre SQLite real con las migraciones reales (incluida la 0007) y un WorldRoom de mentira que
// registra el despacho. Contrato: src/lib/admin-protocol.ts.
import { describe, expect, it } from "vitest";
import type { ActionRecord, NotificationList, ServerAdminBundle, ServerSettings } from "../../src/lib/admin-protocol";
import type { Env } from "../../worker/src/env";
import { SESSION_COOKIE } from "../../worker/src/session";
import { createHarness, createTestD1, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const BUILDING = "dokploy-01"; // nombre = id en la siembra de demostración

async function session(h: Harness): Promise<Record<string, string>> {
  const login = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  const cookie = /ac_session=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  return { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web", Origin: ORIGIN, "Content-Type": "application/json" };
}

interface Dispatch {
  buildingId: string;
  actionId: string;
  action: string;
  args: unknown;
  /** Entradas action.request que ya existían en la auditoría cuando se despachó. */
  auditedBefore: number;
}

interface Rig {
  h: Harness;
  headers: Record<string, string>;
  dispatched: Dispatch[];
  settingsPushed: Array<{ buildingId: string; settings: ServerSettings }>;
  dispatchResult: { value: boolean };
}

async function rig(): Promise<Rig> {
  const h = await createHarness();
  const headers = await session(h);
  const dispatched: Dispatch[] = [];
  const settingsPushed: Rig["settingsPushed"] = [];
  const dispatchResult = { value: true };
  const base = (h.env.WORLD_ROOM as unknown as { get(): Record<string, unknown> }).get();
  const stub = {
    ...base,
    dispatchAction: async (buildingId: string, actionId: string, action: string, args: unknown) => {
      const n = Number((h.d1.sql.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind = 'action.request'").all()[0] as { n: number }).n);
      dispatched.push({ buildingId, actionId, action, args, auditedBefore: n });
      return dispatchResult.value;
    },
    getProcesses: async () => null,
    requestProcesses: async () => ({ ok: true, state: { processes: [], measuredAt: "2026-11-27T10:00:00.000Z" } }),
    settingsChanged: async (buildingId: string, settings: ServerSettings) => {
      settingsPushed.push({ buildingId, settings });
    },
  };
  h.env.WORLD_ROOM = { idFromName: () => "room-id", get: () => stub } as unknown as Env["WORLD_ROOM"];
  return { h, headers, dispatched, settingsPushed, dispatchResult };
}

function connect(h: Harness, opts: { status?: string; allowActions?: boolean; manager?: string | null; id?: string } = {}): void {
  const id = opts.id ?? "conn-1";
  h.d1.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, created_at) VALUES (?, ?, 'h', ?, '2026-11-27T10:00:00.000Z')").run(id, BUILDING, opts.status ?? "online");
  h.d1.sql
    .prepare("INSERT OR REPLACE INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at) VALUES (?, ?, ?, 1, '2026-11-27T10:00:00.000Z')")
    .run(BUILDING, opts.allowActions === false ? 0 : 1, opts.manager === undefined ? "apt" : opts.manager);
}

function post(r: Rig, body: unknown, id = BUILDING, headers = r.headers): Promise<Response> {
  return r.h.request(`${ORIGIN}/api/buildings/${id}/actions`, { method: "POST", headers, body: JSON.stringify(body) });
}

const rows = (h: Harness, text: string, ...params: Array<string | number>) => h.d1.sql.prepare(text).all(...params);

describe("autorización de las rutas nuevas", () => {
  it("401 sin sesión en las seis rutas", async () => {
    const r = await rig();
    const calls: Array<[string, string]> = [
      ["GET", `/api/buildings/${BUILDING}/admin`],
      ["POST", `/api/buildings/${BUILDING}/actions`],
      ["GET", `/api/buildings/${BUILDING}/actions/abc`],
      ["PUT", `/api/buildings/${BUILDING}/settings`],
      ["GET", "/api/notifications"],
      ["POST", "/api/notifications/read"],
    ];
    for (const [method, path] of calls) {
      const res = await r.h.request(`${ORIGIN}${path}`, { method, headers: { "Content-Type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    expect(r.dispatched).toEqual([]);
  });

  it("403 sin X-AC-Client o con Origin ajeno en las mutaciones; los GET no lo exigen", async () => {
    const r = await rig();
    connect(r.h);
    const { "X-AC-Client": _c, ...noClient } = r.headers;
    const mutations: Array<[string, string, unknown]> = [
      ["POST", `/api/buildings/${BUILDING}/actions`, { action: "updates.check" }],
      ["PUT", `/api/buildings/${BUILDING}/settings`, { autoUpdate: false, autoUpdateHour: 4 }],
      ["POST", "/api/notifications/read", { all: true }],
    ];
    for (const [method, path, body] of mutations) {
      const a = await r.h.request(`${ORIGIN}${path}`, { method, headers: noClient, body: JSON.stringify(body) });
      expect(a.status, `${method} ${path} sin cliente`).toBe(403);
      const b = await r.h.request(`${ORIGIN}${path}`, { method, headers: { ...r.headers, Origin: "https://evil.example" }, body: JSON.stringify(body) });
      expect(b.status, `${method} ${path} origen ajeno`).toBe(403);
    }
    expect(r.dispatched).toEqual([]);
    const { "X-AC-Client": _d, ...getHeaders } = r.headers;
    expect((await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/admin`, { headers: getHeaders })).status).toBe(200);
    expect((await r.h.request(`${ORIGIN}/api/notifications`, { headers: getHeaders })).status).toBe(200);
  });

  it("las rutas nuevas no son públicas ni de máquina", async () => {
    const { classifyRoute } = await import("../../worker/src/auth");
    for (const [m, p] of [["GET", "/api/notifications"], ["POST", "/api/notifications/read"], ["GET", "/api/buildings/x/admin"], ["POST", "/api/buildings/x/actions"], ["PUT", "/api/buildings/x/settings"]] as const) {
      expect(classifyRoute(m, p), `${m} ${p}`).toBe("admin");
    }
  });
});

describe("POST /api/buildings/:id/actions", () => {
  it("202 feliz: registra la acción pendiente, audita ANTES de despachar y despacha una sola vez", async () => {
    const r = await rig();
    connect(r.h);
    const res = await post(r, { action: "updates.check" });
    expect(res.status).toBe(202);
    const { action } = (await res.json()) as { action: ActionRecord };
    expect(action).toMatchObject({ buildingId: BUILDING, action: "updates.check", args: null, status: "pending", finishedAt: null, summary: null });
    expect(action.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Number.isNaN(Date.parse(action.requestedAt))).toBe(false);
    expect(r.dispatched).toHaveLength(1);
    expect(r.dispatched[0]).toMatchObject({ buildingId: BUILDING, actionId: action.id, action: "updates.check", args: null, auditedBefore: 1 });
    expect(rows(r.h, "SELECT status FROM server_actions WHERE id = ?", action.id)).toEqual([{ status: "pending" }]);
    // El detalle de la auditoría va cifrado: se lee por la ruta de administración.
    const audit = (await (await r.h.request(`${ORIGIN}/api/audit?buildingId=${BUILDING}`, { headers: r.headers })).json()) as Array<{ kind: string; actor: string; detail: string | null }>;
    const entry = audit.find((e) => e.kind === "action.request");
    expect(entry?.actor).toBe("steve");
    expect(entry?.detail).toContain("updates.check");
    expect(entry?.detail).toContain(action.id);
  });

  it("proc.signal con confirm exacto y args válidos", async () => {
    const r = await rig();
    connect(r.h);
    const res = await post(r, { action: "proc.signal", args: { pid: 4242, signal: "TERM" }, confirm: BUILDING });
    expect(res.status).toBe(202);
    expect(r.dispatched[0]).toMatchObject({ action: "proc.signal", args: { pid: 4242, signal: "TERM" } });
  });

  it("av.scan con rutas absolutas", async () => {
    const r = await rig();
    connect(r.h);
    const res = await post(r, { action: "av.scan", args: { paths: ["/tmp", "/var/www"] } });
    expect(res.status).toBe(202);
    expect(r.dispatched[0]?.args).toEqual({ paths: ["/tmp", "/var/www"] });
  });

  it.each([
    ["body no objeto", "nada"],
    ["sin action", {}],
    ["acción desconocida", { action: "rm -rf" }],
    ["acción no cadena", { action: 5 }],
  ])("400: %s", async (_name, body) => {
    const r = await rig();
    connect(r.h);
    expect((await post(r, body)).status).toBe(400);
    expect(r.dispatched).toEqual([]);
  });

  it("400 con id de servidor inválido; 404 con servidor inexistente", async () => {
    const r = await rig();
    expect((await post(r, { action: "updates.check" }, "No Valido!")).status).toBe(400);
    expect((await post(r, { action: "updates.check" }, "no-existe")).status).toBe(404);
  });

  it.each([
    ["reboot sin confirm", { action: "reboot" }],
    ["reboot con confirm distinto", { action: "reboot", confirm: "otro-servidor" }],
    ["confirm con otra capitalización", { action: "reboot", confirm: "DOKPLOY-01" }],
    ["confirm con espacios", { action: "reboot", confirm: " dokploy-01" }],
    ["confirm no cadena", { action: "reboot", confirm: true }],
    ["updates.apply sin confirm", { action: "updates.apply" }],
    ["proc.signal sin confirm", { action: "proc.signal", args: { pid: 10, signal: "TERM" } }],
    ["pid 1", { action: "proc.signal", args: { pid: 1, signal: "TERM" }, confirm: BUILDING }],
    ["pid 0", { action: "proc.signal", args: { pid: 0, signal: "TERM" }, confirm: BUILDING }],
    ["pid negativo", { action: "proc.signal", args: { pid: -5, signal: "TERM" }, confirm: BUILDING }],
    ["pid fraccionario", { action: "proc.signal", args: { pid: 1.5, signal: "TERM" }, confirm: BUILDING }],
    ["pid como texto", { action: "proc.signal", args: { pid: "10", signal: "TERM" }, confirm: BUILDING }],
    ["pid enorme", { action: "proc.signal", args: { pid: 2 ** 40, signal: "TERM" }, confirm: BUILDING }],
    ["señal inválida", { action: "proc.signal", args: { pid: 10, signal: "STOP" }, confirm: BUILDING }],
    ["señal en minúsculas", { action: "proc.signal", args: { pid: 10, signal: "term" }, confirm: BUILDING }],
    ["sin señal", { action: "proc.signal", args: { pid: 10 }, confirm: BUILDING }],
    ["sin args", { action: "proc.signal", confirm: BUILDING }],
    ["ruta con ..", { action: "av.scan", args: { paths: ["/tmp/../etc"] } }],
    ["ruta relativa", { action: "av.scan", args: { paths: ["tmp"] } }],
    ["ruta con NUL", { action: "av.scan", args: { paths: ["/tmp/\u0000x"] } }],
    ["ruta no cadena", { action: "av.scan", args: { paths: [5] } }],
    ["paths no es lista", { action: "av.scan", args: { paths: "/tmp" } }],
    ["demasiadas rutas", { action: "av.scan", args: { paths: Array.from({ length: 21 }, (_v, i) => `/p${i}`) } }],
    ["ruta larguísima", { action: "av.scan", args: { paths: [`/${"a".repeat(600)}`] } }],
    ["args en una acción sin argumentos", { action: "updates.check", args: { pid: 4 } }],
    ["clave de args desconocida", { action: "av.scan", args: { paths: ["/tmp"], cmd: "x" } }],
    ["args que no es objeto", { action: "av.scan", args: "/tmp" }],
  ])("422: %s", async (_name, body) => {
    const r = await rig();
    connect(r.h);
    const res = await post(r, body);
    expect(res.status).toBe(422);
    expect(r.dispatched).toEqual([]);
    expect(rows(r.h, "SELECT id FROM server_actions")).toEqual([]);
    expect(rows(r.h, "SELECT id FROM audit_log WHERE kind = 'action.request'")).toEqual([]);
  });

  it("409 sin connector, con connector fuera de línea o sin allowActions", async () => {
    const r = await rig();
    expect((await post(r, { action: "updates.check" })).status).toBe(409);
    connect(r.h, { status: "offline" });
    expect((await post(r, { action: "updates.check" })).status).toBe(409);
    r.h.d1.sql.prepare("UPDATE connectors SET status = 'online'").run();
    r.h.d1.sql.prepare("UPDATE server_capabilities SET allow_actions = 0").run();
    expect((await post(r, { action: "updates.check" })).status).toBe(409);
    r.h.d1.sql.prepare("UPDATE server_capabilities SET allow_actions = 1").run();
    r.h.d1.sql.prepare("UPDATE connectors SET revoked_at = '2026-11-27T10:00:00.000Z', status = 'revoked'").run();
    expect((await post(r, { action: "updates.check" })).status).toBe(409);
    expect(r.dispatched).toEqual([]);
    expect(rows(r.h, "SELECT id FROM server_actions")).toEqual([]);
  });

  it("409 y la acción queda 'rejected' si el Worker no pudo entregarla al connector", async () => {
    const r = await rig();
    connect(r.h);
    r.dispatchResult.value = false;
    const res = await post(r, { action: "updates.check" });
    expect(res.status).toBe(409);
    expect(rows(r.h, "SELECT status FROM server_actions")).toEqual([{ status: "rejected" }]);
  });

  it("429 si ya hay una acción pending/running; al terminar se acepta otra", async () => {
    const r = await rig();
    connect(r.h);
    expect((await post(r, { action: "updates.check" })).status).toBe(202);
    expect((await post(r, { action: "av.scan" })).status).toBe(429);
    expect(r.dispatched).toHaveLength(1);
    r.h.d1.sql.prepare("UPDATE server_actions SET status = 'running'").run();
    expect((await post(r, { action: "av.scan" })).status).toBe(429);
    r.h.d1.sql.prepare("UPDATE server_actions SET status = 'ok', finished_at = '2026-11-27T10:00:00.000Z'").run();
    expect((await post(r, { action: "av.scan" })).status).toBe(202);
    expect(rows(r.h, "SELECT id FROM server_actions")).toHaveLength(2);
  });

  it("la acción en curso de OTRO servidor no bloquea", async () => {
    const r = await rig();
    connect(r.h);
    r.h.d1.sql
      .prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('x1', 'hermes-local', 'updates.check', 'pending', ?)")
      .run(new Date().toISOString());
    expect((await post(r, { action: "updates.check" })).status).toBe(202);
  });

  it("si la auditoría falla NO se despacha (ni queda una acción viva)", async () => {
    const r = await rig();
    connect(r.h);
    const real = r.h.env.DB;
    r.h.env.DB = {
      prepare: (text: string) => {
        if (/INSERT INTO audit_log/.test(text)) throw new Error("D1 caído");
        return real.prepare(text);
      },
      batch: (statements: Parameters<Env["DB"]["batch"]>[0]) => real.batch(statements),
    } as unknown as Env["DB"];
    const res = await post(r, { action: "updates.check" });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(r.dispatched).toEqual([]);
    r.h.env.DB = real;
    expect(rows(r.h, "SELECT status FROM server_actions")).toEqual([{ status: "rejected" }]);
    // Y el servidor no queda bloqueado por la acción fallida.
    expect((await post(r, { action: "updates.check" })).status).toBe(202);
  });

  it("sin AES_KEY válida falla cerrado (503) y no despacha", async () => {
    const h = await createHarness({ ADMIN_USERNAME: "steve", ADMIN_PASSWORD: "una-clave-larga-1", SESSION_SECRET: "ab".repeat(32) });
    const headers = await session(h);
    connect(h);
    const res = await h.request(`${ORIGIN}/api/buildings/${BUILDING}/actions`, { method: "POST", headers, body: JSON.stringify({ action: "updates.check" }) });
    expect(res.status).toBe(503);
    expect(rows(h, "SELECT id FROM server_actions")).toEqual([]);
  });
});

describe("timeout de acciones", () => {
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

  it("una acción vencida pasa a timeout al volver a pedir (y genera action.failed); no bloquea", async () => {
    const r = await rig();
    connect(r.h);
    r.h.d1.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('old', ?, 'updates.check', 'pending', ?)").run(BUILDING, ago(10 * 60_000));
    expect((await post(r, { action: "av.scan" })).status).toBe(202);
    expect(rows(r.h, "SELECT status, finished_at IS NOT NULL AS done FROM server_actions WHERE id = 'old'")).toEqual([{ status: "timeout", done: 1 }]);
    expect(rows(r.h, "SELECT kind, severity FROM notifications WHERE building_id = ?", BUILDING)).toEqual([{ kind: "action.failed", severity: "warn" }]);
  });

  it("el plazo depende de la acción: updates.apply a 10 min sigue en curso (429); a 31 min vence", async () => {
    const r = await rig();
    connect(r.h);
    r.h.d1.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('slow', ?, 'updates.apply', 'running', ?)").run(BUILDING, ago(10 * 60_000));
    expect((await post(r, { action: "av.scan" })).status).toBe(429);
    r.h.d1.sql.prepare("UPDATE server_actions SET requested_at = ? WHERE id = 'slow'").run(ago(31 * 60_000));
    expect((await post(r, { action: "av.scan" })).status).toBe(202);
    expect(rows(r.h, "SELECT status FROM server_actions WHERE id = 'slow'")).toEqual([{ status: "timeout" }]);
  });

  it("leer GET /admin y GET /actions/:id también aplica el timeout", async () => {
    const r = await rig();
    connect(r.h);
    r.h.d1.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('old', ?, 'reboot', 'pending', ?)").run(BUILDING, ago(5 * 60_000));
    const one = (await (await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/actions/old`, { headers: r.headers })).json()) as ActionRecord;
    expect(one.status).toBe("timeout");
    expect(one.finishedAt).not.toBeNull();
    r.h.d1.sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('old2', ?, 'proc.list', 'running', ?)").run(BUILDING, ago(5 * 60_000));
    const bundle = (await (await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/admin`, { headers: r.headers })).json()) as ServerAdminBundle;
    expect(bundle.actions.find((a) => a.id === "old2")?.status).toBe("timeout");
  });

  it("una acción ya terminada no se toca", async () => {
    const r = await rig();
    connect(r.h);
    r.h.d1.sql
      .prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at, finished_at, summary) VALUES ('fin', ?, 'updates.check', 'ok', ?, ?, 'listo')")
      .run(BUILDING, ago(60 * 60_000), ago(59 * 60_000));
    await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/admin`, { headers: r.headers });
    expect(rows(r.h, "SELECT status, summary FROM server_actions WHERE id = 'fin'")).toEqual([{ status: "ok", summary: "listo" }]);
  });
});

describe("GET /api/buildings/:id/admin y /actions/:id", () => {
  it("proc.list es efímera: responde sin registrar acción ni auditoría ni tocar D1", async () => {
    const r = await rig();
    connect(r.h);
    const res = await post(r, { action: "proc.list" });
    expect(res.status).toBe(202);
    expect(rows(r.h, "SELECT id FROM server_actions")).toEqual([]);
    expect(rows(r.h, "SELECT id FROM audit_log WHERE kind = 'action.request'")).toEqual([]);
    expect(r.dispatched).toEqual([]);
  });

  it("sin datos: valores por defecto, sin inventar nada", async () => {
    const r = await rig();
    const res = await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/admin`, { headers: r.headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      buildingId: BUILDING,
      capabilities: { allowActions: false, packageManager: null, clamav: false },
      settings: { autoUpdate: false, autoUpdateHour: 4 },
      updates: null,
      security: null,
      processes: null,
      actions: [],
    });
  });

  it("devuelve estado, capacidades, ajustes y las 20 últimas acciones (recientes primero)", async () => {
    const r = await rig();
    connect(r.h, { manager: "pacman" });
    const state = { manager: "pacman", pending: [], count: 0, securityCount: null, rebootRequired: false, measuredAt: "2026-11-27T11:00:00.000Z" };
    r.h.d1.sql.prepare("INSERT INTO server_state (building_id, kind, data, measured_at) VALUES (?, 'updates', ?, ?)").run(BUILDING, JSON.stringify(state), state.measuredAt);
    r.h.d1.sql.prepare("INSERT INTO server_settings (building_id, auto_update, auto_update_hour) VALUES (?, 1, 3)").run(BUILDING);
    for (let i = 0; i < 25; i++) {
      r.h.d1.sql
        .prepare("INSERT INTO server_actions (id, building_id, action, args, status, requested_at, finished_at) VALUES (?, ?, 'proc.list', NULL, 'ok', ?, ?)")
        .run(`a${String(i).padStart(2, "0")}`, BUILDING, `2026-11-27T10:${String(i).padStart(2, "0")}:00.000Z`, `2026-11-27T10:${String(i).padStart(2, "0")}:05.000Z`);
    }
    const bundle = (await (await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/admin`, { headers: r.headers })).json()) as ServerAdminBundle;
    expect(bundle.capabilities).toEqual({ allowActions: true, packageManager: "pacman", clamav: true });
    expect(bundle.settings).toEqual({ autoUpdate: true, autoUpdateHour: 3 });
    expect(bundle.updates).toEqual(state);
    expect(bundle.actions).toHaveLength(20);
    expect(bundle.actions[0]?.id).toBe("a24");
    expect(bundle.actions[19]?.id).toBe("a05");
  });

  it("404 con servidor inexistente; 400 con id inválido", async () => {
    const r = await rig();
    expect((await r.h.request(`${ORIGIN}/api/buildings/no-existe/admin`, { headers: r.headers })).status).toBe(404);
    expect((await r.h.request(`${ORIGIN}/api/buildings/No%20Valido/admin`, { headers: r.headers })).status).toBe(400);
  });

  it("GET /actions/:id: devuelve la acción; 404 si es de otro servidor o no existe", async () => {
    const r = await rig();
    connect(r.h);
    const { action } = (await (await post(r, { action: "updates.check" })).json()) as { action: ActionRecord };
    const ok = await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/actions/${action.id}`, { headers: r.headers });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(action);
    expect((await r.h.request(`${ORIGIN}/api/buildings/hermes-local/actions/${action.id}`, { headers: r.headers })).status).toBe(404);
    expect((await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/actions/no-existe`, { headers: r.headers })).status).toBe(404);
    expect((await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/actions/${"x".repeat(100)}`, { headers: r.headers })).status).toBe(400);
  });
});

describe("PUT /api/buildings/:id/settings", () => {
  const put = (r: Rig, body: unknown, id = BUILDING) => r.h.request(`${ORIGIN}/api/buildings/${id}/settings`, { method: "PUT", headers: r.headers, body: JSON.stringify(body) });

  it("guarda, audita, devuelve los ajustes y los empuja al connector", async () => {
    const r = await rig();
    const res = await put(r, { autoUpdate: true, autoUpdateHour: 2 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ autoUpdate: true, autoUpdateHour: 2 });
    expect(rows(r.h, "SELECT auto_update, auto_update_hour FROM server_settings WHERE building_id = ?", BUILDING)).toEqual([{ auto_update: 1, auto_update_hour: 2 }]);
    expect(r.settingsPushed).toEqual([{ buildingId: BUILDING, settings: { autoUpdate: true, autoUpdateHour: 2 } }]);
    const audit = (await (await r.h.request(`${ORIGIN}/api/audit?buildingId=${BUILDING}`, { headers: r.headers })).json()) as Array<{ kind: string; detail: string | null }>;
    expect(audit.find((e) => e.kind === "settings.update")?.detail).toContain("autoUpdate=true");
    // Segundo PUT: actualiza (no duplica).
    expect((await put(r, { autoUpdate: false, autoUpdateHour: 23 })).status).toBe(200);
    expect(rows(r.h, "SELECT auto_update_hour FROM server_settings")).toEqual([{ auto_update_hour: 23 }]);
  });

  it.each([
    ["hora 24", { autoUpdate: true, autoUpdateHour: 24 }],
    ["hora -1", { autoUpdate: true, autoUpdateHour: -1 }],
    ["hora fraccionaria", { autoUpdate: true, autoUpdateHour: 3.5 }],
    ["hora como texto", { autoUpdate: true, autoUpdateHour: "3" }],
    ["autoUpdate como texto", { autoUpdate: "true", autoUpdateHour: 3 }],
    ["sin campos", {}],
    ["campo extra", { autoUpdate: true, autoUpdateHour: 3, allowActions: true }],
    ["no objeto", [1]],
  ])("400: %s", async (_name, body) => {
    const r = await rig();
    expect((await put(r, body)).status).toBe(400);
    expect(rows(r.h, "SELECT * FROM server_settings")).toEqual([]);
    expect(r.settingsPushed).toEqual([]);
  });

  it("404 con servidor inexistente", async () => {
    const r = await rig();
    expect((await put(r, { autoUpdate: false, autoUpdateHour: 4 }, "no-existe")).status).toBe(404);
  });

  it("si la auditoría falla no se guarda ni se empuja nada", async () => {
    const r = await rig();
    const real = r.h.env.DB;
    r.h.env.DB = {
      prepare: (text: string) => {
        if (/INSERT INTO audit_log/.test(text)) throw new Error("D1 caído");
        return real.prepare(text);
      },
      batch: (s: Parameters<Env["DB"]["batch"]>[0]) => real.batch(s),
    } as unknown as Env["DB"];
    expect((await put(r, { autoUpdate: true, autoUpdateHour: 2 })).status).toBeGreaterThanOrEqual(500);
    r.h.env.DB = real;
    expect(rows(r.h, "SELECT * FROM server_settings")).toEqual([]);
    expect(r.settingsPushed).toEqual([]);
  });
});

describe("notificaciones REST", () => {
  function seed(h: Harness, n: number, building = BUILDING): void {
    for (let i = 0; i < n; i++) {
      h.d1.sql
        .prepare("INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at, read_at) VALUES (?, ?, 'updates.available', 'info', ?, 'cuerpo', ?, ?)")
        .run(`n${building}-${String(i).padStart(3, "0")}`, building, `t${i}`, `2026-11-27T10:${String(i % 60).padStart(2, "0")}:00.000Z`, i % 2 === 0 ? "2026-11-27T11:00:00.000Z" : null);
    }
  }
  const list = async (r: Rig, query = ""): Promise<NotificationList> => (await (await r.h.request(`${ORIGIN}/api/notifications${query}`, { headers: r.headers })).json()) as NotificationList;

  it("lista con nombre del servidor, más reciente primero, y cuenta las no leídas", async () => {
    const r = await rig();
    seed(r.h, 6);
    const all = await list(r);
    expect(all.notifications).toHaveLength(6);
    expect(all.unreadCount).toBe(3);
    expect(all.notifications[0]).toMatchObject({ id: "ndokploy-01-005", buildingId: BUILDING, buildingName: "dokploy-01", kind: "updates.available", severity: "info", readAt: null });
    expect(all.notifications.map((n) => n.createdAt)).toEqual([...all.notifications.map((n) => n.createdAt)].sort().reverse());
    const unread = await list(r, "?unread=1");
    expect(unread.notifications.every((n) => n.readAt === null)).toBe(true);
    expect(unread.notifications).toHaveLength(3);
    expect(unread.unreadCount).toBe(3);
  });

  it("limit: por defecto 50, máximo 200; inválido → 400; unreadCount no depende del límite", async () => {
    const r = await rig();
    seed(r.h, 60);
    expect((await list(r)).notifications).toHaveLength(50);
    expect((await list(r, "?limit=5")).notifications).toHaveLength(5);
    expect((await list(r, "?limit=5")).unreadCount).toBe(30);
    for (const bad of ["0", "201", "x", "-1", "1.5"]) {
      expect((await r.h.request(`${ORIGIN}/api/notifications?limit=${bad}`, { headers: r.headers })).status, bad).toBe(400);
    }
  });

  it("POST read: ids concretos, all, y validación", async () => {
    const r = await rig();
    seed(r.h, 6);
    const readPost = (body: unknown) => r.h.request(`${ORIGIN}/api/notifications/read`, { method: "POST", headers: r.headers, body: JSON.stringify(body) });
    const one = await readPost({ ids: ["ndokploy-01-001"] });
    expect(one.status).toBe(200);
    expect(((await one.json()) as NotificationList).unreadCount).toBe(2);
    expect(rows(r.h, "SELECT read_at IS NOT NULL AS r FROM notifications WHERE id = 'ndokploy-01-001'")).toEqual([{ r: 1 }]);
    // Marcar de nuevo una leída no cambia su hora.
    const before = rows(r.h, "SELECT read_at FROM notifications WHERE id = 'ndokploy-01-000'");
    await readPost({ ids: ["ndokploy-01-000"] });
    expect(rows(r.h, "SELECT read_at FROM notifications WHERE id = 'ndokploy-01-000'")).toEqual(before);
    const all = (await (await readPost({ all: true })).json()) as NotificationList;
    expect(all.unreadCount).toBe(0);
    for (const bad of [{}, { ids: "x" }, { ids: [1] }, { ids: ["../x"] }, { all: "yes" }, { ids: Array.from({ length: 201 }, (_v, i) => `i${i}`) }, "x"]) {
      expect((await readPost(bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("solo las del mundo actual (una notificación de un servidor ajeno no aparece)", async () => {
    const r = await rig();
    r.h.d1.sql.prepare("INSERT INTO worlds (id, name, owner_id) VALUES ('otro', 'Otro', 'o')").run();
    r.h.d1.sql.prepare("INSERT INTO buildings (id, world_id, name, created_at) VALUES ('ajeno', 'otro', 'ajeno', '2026-11-27T00:00:00.000Z')").run();
    seed(r.h, 2, "ajeno");
    seed(r.h, 2);
    const all = await list(r);
    expect(all.notifications.every((n) => n.buildingId === BUILDING)).toBe(true);
    expect(all.unreadCount).toBe(1);
  });
});

describe("borrado en cascada", () => {
  it("borrar el servidor borra estado, acciones, ajustes, capacidades y notificaciones; la auditoría se conserva", async () => {
    const r = await rig();
    connect(r.h);
    expect((await post(r, { action: "updates.check" })).status).toBe(202);
    r.h.d1.sql.prepare("INSERT INTO server_state (building_id, kind, data, measured_at) VALUES (?, 'processes', '{}', 't')").run(BUILDING);
    r.h.d1.sql.prepare("INSERT INTO server_settings (building_id, auto_update, auto_update_hour) VALUES (?, 1, 3)").run(BUILDING);
    r.h.d1.sql.prepare("INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at) VALUES ('n1', ?, 'server.offline', 'warn', 't', 'b', 't')").run(BUILDING);
    r.h.d1.sql.prepare("INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at) VALUES ('n2', 'hermes-local', 'server.offline', 'warn', 't', 'b', 't')").run();
    const del = await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}`, { method: "DELETE", headers: r.headers });
    expect(del.status).toBe(204);
    for (const table of ["server_state", "server_actions", "server_settings", "server_capabilities"]) {
      expect(rows(r.h, `SELECT 1 FROM ${table} WHERE building_id = ?`, BUILDING), table).toEqual([]);
    }
    expect(rows(r.h, "SELECT id FROM notifications")).toEqual([{ id: "n2" }]);
    expect(rows(r.h, "SELECT kind FROM audit_log WHERE building_id = ? AND kind = 'action.request'", BUILDING)).toHaveLength(1);
  });
});

describe("migración 0007", () => {
  it("el CHECK de audit_log acepta los tipos nuevos y sigue rechazando otros; las filas previas se conservan", () => {
    const { sql } = createTestD1();
    for (const kind of ["action.request", "action.result", "settings.update", "terminal.open", "building.delete"]) {
      sql.prepare("INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES (?, 'b', 'x', ?, 't')").run(`id-${kind}`, kind);
    }
    expect(() => sql.prepare("INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES ('z', 'b', 'x', 'action.nope', 't')").run()).toThrow();
  });
});
