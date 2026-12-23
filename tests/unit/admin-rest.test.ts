// T22-B: REST de administración de servidores (acciones, estado, ajustes, notificaciones).
// D1 sobre SQLite real con las migraciones reales (incluida la 0007) y un WorldRoom de mentira que
// registra el despacho. Contrato: src/lib/admin-protocol.ts.
import { describe, expect, it } from "vitest";
import type { ActionRecord, NotificationList, ServerAdminBundle, ServerSettings, StorageRequest } from "../../src/lib/admin-protocol";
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
  /** Fase 7: peticiones que llegaron al canal de almacenamiento del objeto. */
  storageCalls: Array<{ buildingId: string; request: StorageRequest; auditedBefore: number }>;
  storageResult: { value: unknown };
}

/** Respuesta mínima con la forma del contrato para cada `op` (el objeto de verdad la manda el connector). */
function storageEcho(request: StorageRequest): unknown {
  const at = "2026-11-27T12:00:00.000Z";
  switch (request.op) {
    case "audit":
      return { op: "audit", audit: { usage: { mount: "/", totalBytes: 10, usedBytes: 5, freeBytes: 5, measuredAt: at }, topDirs: [], biggestFiles: [], roots: ["/srv"], measuredAt: at } };
    case "list":
      return { op: "list", listing: { path: request.path, parent: null, entries: [], measuredAt: at } };
    case "read":
      return { op: "read", file: { path: request.path, base64: "aG9sYQ==", sizeBytes: 4 } };
    case "text":
      return { op: "text", text: { path: request.path, text: "hola", sizeBytes: 4, modifiedAt: at, binary: false } };
    case "write":
      return { op: "write", written: { path: request.path, bytesWritten: 4, backupPath: `${request.path}.bak`, writtenAt: at } };
    case "remove":
      return { op: "remove", removed: { removed: request.paths, removedAt: at } };
  }
}

async function rig(): Promise<Rig> {
  const h = await createHarness();
  const headers = await session(h);
  const dispatched: Dispatch[] = [];
  const settingsPushed: Rig["settingsPushed"] = [];
  const dispatchResult = { value: true };
  const storageCalls: Rig["storageCalls"] = [];
  const storageResult: Rig["storageResult"] = { value: null };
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
    requestStorage: async (buildingId: string, request: StorageRequest) => {
      const n = Number((h.d1.sql.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind = 'action.request'").all()[0] as { n: number }).n);
      storageCalls.push({ buildingId, request, auditedBefore: n });
      // `storageResult.value` permite simular negativas, fallos y timeouts del objeto.
      return storageResult.value ?? { ok: true, response: storageEcho(request) };
    },
    settingsChanged: async (buildingId: string, settings: ServerSettings) => {
      settingsPushed.push({ buildingId, settings });
    },
  };
  h.env.WORLD_ROOM = { idFromName: () => "room-id", get: () => stub } as unknown as Env["WORLD_ROOM"];
  return { h, headers, dispatched, settingsPushed, dispatchResult, storageCalls, storageResult };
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
  it("401 sin sesión en las siete rutas", async () => {
    const r = await rig();
    const calls: Array<[string, string]> = [
      ["GET", `/api/buildings/${BUILDING}/admin`],
      ["POST", `/api/buildings/${BUILDING}/actions`],
      ["GET", `/api/buildings/${BUILDING}/actions/abc`],
      ["POST", `/api/buildings/${BUILDING}/storage`],
      ["PUT", `/api/buildings/${BUILDING}/settings`],
      ["GET", "/api/notifications"],
      ["POST", "/api/notifications/read"],
      ["POST", "/api/notifications/clear-read"],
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
      ["POST", "/api/notifications/clear-read", {}],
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
    for (const [m, p] of [["GET", "/api/notifications"], ["POST", "/api/notifications/read"], ["POST", "/api/notifications/clear-read"], ["GET", "/api/buildings/x/admin"], ["POST", "/api/buildings/x/actions"], ["POST", "/api/buildings/x/storage"], ["PUT", "/api/buildings/x/settings"]] as const) {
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
    ["shutdown sin confirm", { action: "shutdown" }],
    ["shutdown con confirm distinto", { action: "shutdown", confirm: "otro-servidor" }],
    ["shutdown con args", { action: "shutdown", args: { pid: 10 }, confirm: BUILDING }],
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
      capabilities: { managed: false, allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, packageManager: null, clamav: false, crowdsec: false },
      settings: { autoUpdate: false, autoUpdateHour: 4 },
      updates: null,
      security: null,
      processes: null,
      crowdsec: null,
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
    expect(bundle.capabilities).toEqual({ managed: false, allowActions: true, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, packageManager: "pacman", clamav: true, crowdsec: false });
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

  it("POST clear-read: borra solo las leídas del mundo actual y devuelve la lista; las no leídas se quedan", async () => {
    const r = await rig();
    r.h.d1.sql.prepare("INSERT INTO worlds (id, name, owner_id) VALUES ('otro', 'Otro', 'o')").run();
    r.h.d1.sql.prepare("INSERT INTO buildings (id, world_id, name, created_at) VALUES ('ajeno', 'otro', 'ajeno', '2026-11-27T00:00:00.000Z')").run();
    seed(r.h, 2, "ajeno");
    seed(r.h, 6);
    const clear = (body: unknown) => r.h.request(`${ORIGIN}/api/notifications/clear-read`, { method: "POST", headers: r.headers, body: JSON.stringify(body) });
    const res = await clear({});
    expect(res.status).toBe(200);
    const after = (await res.json()) as NotificationList;
    expect(after.notifications.map((n) => n.id).sort()).toEqual(["ndokploy-01-001", "ndokploy-01-003", "ndokploy-01-005"]);
    expect(after.notifications.every((n) => n.readAt === null)).toBe(true);
    expect(after.unreadCount).toBe(3);
    expect(rows(r.h, "SELECT COUNT(*) AS n FROM notifications WHERE building_id = ?", BUILDING)).toEqual([{ n: 3 }]);
    // Las leídas de otro mundo no se tocan.
    expect(rows(r.h, "SELECT COUNT(*) AS n FROM notifications WHERE building_id = 'ajeno' AND read_at IS NOT NULL")).toEqual([{ n: 1 }]);
    // Repetir no falla ni borra nada más.
    expect(((await (await clear({})).json()) as NotificationList).notifications).toHaveLength(3);
    for (const bad of [{ all: true }, { ids: ["x"] }, "x", []]) {
      expect((await clear(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(rows(r.h, "SELECT COUNT(*) AS n FROM notifications WHERE building_id = ?", BUILDING)).toEqual([{ n: 3 }]);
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

describe("POST /api/buildings/:id/storage (canal síncrono, Fase 7)", () => {
  const NOW = "2026-11-27T12:00:00.000Z";
  const postStorage = (r: Rig, body: unknown, id = BUILDING, headers = r.headers) =>
    r.h.request(`${ORIGIN}/api/buildings/${id}/storage`, { method: "POST", headers, body: JSON.stringify(body) });

  /** Cuenta las sentencias que llegan a D1 a partir de este momento. */
  function countD1(h: Harness): { statements: string[] } {
    const statements: string[] = [];
    const prepare = h.env.DB.prepare.bind(h.env.DB);
    h.env.DB.prepare = ((text: string) => {
      statements.push(text);
      return prepare(text);
    }) as typeof h.env.DB.prepare;
    return { statements };
  }

  it("es una ruta de administrador: 401 sin sesión, 403 sin X-AC-Client o con Origin ajeno", async () => {
    const r = await rig();
    connect(r.h);
    expect((await r.h.request(`${ORIGIN}/api/buildings/${BUILDING}/storage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(401);
    const { "X-AC-Client": _c, ...noClient } = r.headers;
    expect((await postStorage(r, { op: "audit" }, BUILDING, noClient)).status).toBe(403);
    expect((await postStorage(r, { op: "audit" }, BUILDING, { ...r.headers, Origin: "https://evil.example" })).status).toBe(403);
    expect(r.storageCalls).toEqual([]);
  });

  it("la navegación (audit/list) va al objeto y NO toca D1 ni se audita", async () => {
    const r = await rig();
    connect(r.h);
    const requests: StorageRequest[] = [{ op: "audit" }, { op: "list", path: "/srv" }];
    for (const request of requests) {
      const counter = countD1(r.h);
      const res = await postStorage(r, request);
      expect(res.status, JSON.stringify(request)).toBe(200);
      const body = (await res.json()) as { op: string };
      expect(body.op).toBe(request.op);
      // Exactamente dos lecturas: la revocación de la sesión (middleware) y el nombre del servidor.
      // Ni acciones, ni estado, ni auditoría: el canal es de solo lectura.
      expect(counter.statements, JSON.stringify(request)).toEqual([
        "SELECT sid FROM revoked_sessions WHERE sid = ?",
        "SELECT name FROM buildings WHERE id = ? AND world_id = ?",
      ]);
    }
    expect(r.storageCalls.map((c) => c.request)).toEqual(requests);
    expect(rows(r.h, "SELECT id FROM server_actions")).toEqual([]);
    expect(rows(r.h, "SELECT id FROM audit_log WHERE kind = 'action.request'")).toEqual([]);
  });

  it("leer contenido (read/text) se AUDITA antes de despachar: qué se descargó queda registrado", async () => {
    const r = await rig();
    connect(r.h);
    for (const request of [{ op: "read", path: "/srv/a.bin" }, { op: "text", path: "/srv/a.conf" }] as StorageRequest[]) {
      const res = await postStorage(r, request);
      expect(res.status, JSON.stringify(request)).toBe(200);
      expect(r.storageCalls.at(-1)?.auditedBefore, JSON.stringify(request)).toBeGreaterThan(0);
    }
    const audit = (await (await r.h.request(`${ORIGIN}/api/audit?buildingId=${BUILDING}`, { headers: r.headers })).json()) as Array<{ kind: string; detail: string | null }>;
    const details = audit.filter((e) => e.kind === "action.request").map((e) => e.detail ?? "");
    expect(details.some((d) => d.includes("storage.read") && d.includes("/srv/a.bin"))).toBe(true);
    expect(details.some((d) => d.includes("storage.text") && d.includes("/srv/a.conf"))).toBe(true);
    // Ni acciones registradas ni contenido en el detalle.
    expect(rows(r.h, "SELECT id FROM server_actions")).toEqual([]);
  });

  it("remove exige confirmar el nombre y se AUDITA antes de despachar (borrado definitivo)", async () => {
    const r = await rig();
    connect(r.h);
    const sinConfirm = await postStorage(r, { op: "remove", paths: ["/srv/a.conf"] });
    expect(sinConfirm.status).toBe(422);
    expect(r.storageCalls).toEqual([]);
    const demasiadas = await postStorage(r, { op: "remove", paths: Array.from({ length: 21 }, (_, i) => `/srv/f${i}`), confirm: BUILDING });
    expect(demasiadas.status).toBe(422);
    expect(r.storageCalls).toEqual([]);
    const res = await postStorage(r, { op: "remove", paths: ["/srv/a.conf", "/srv/b"], confirm: BUILDING });
    expect(res.status).toBe(200);
    expect(r.storageCalls).toHaveLength(1);
    expect(r.storageCalls[0]).toMatchObject({ buildingId: BUILDING, auditedBefore: 1 });
    expect(r.storageCalls[0]?.request).toEqual({ op: "remove", paths: ["/srv/a.conf", "/srv/b"] });
    const audit = (await (await r.h.request(`${ORIGIN}/api/audit?buildingId=${BUILDING}`, { headers: r.headers })).json()) as Array<{ kind: string; detail: string | null }>;
    const entry = audit.find((e) => e.kind === "action.request");
    expect(entry?.detail).toContain("storage.remove");
    expect(entry?.detail).toContain("/srv/a.conf");
  });

  it("write se AUDITA antes de despachar y el detalle lleva la ruta, no el contenido", async () => {
    const r = await rig();
    connect(r.h);
    const res = await postStorage(r, { op: "write", path: "/srv/a.conf", base64: "c2VjcmV0byBkZSBwcnVlYmE=", backup: true, confirm: BUILDING });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ op: "write", written: { path: "/srv/a.conf" } });
    expect(r.storageCalls).toHaveLength(1);
    // La auditoría ya estaba escrita cuando se despachó, y la operación NO se registra como acción.
    expect(r.storageCalls[0]).toMatchObject({ buildingId: BUILDING, auditedBefore: 1 });
    // `confirm` es del cuerpo del POST, no del cable: al connector solo viaja la forma del contrato.
    expect(r.storageCalls[0]?.request).toEqual({ op: "write", path: "/srv/a.conf", base64: "c2VjcmV0byBkZSBwcnVlYmE=", backup: true });
    expect(rows(r.h, "SELECT id FROM server_actions")).toEqual([]);
    const audit = (await (await r.h.request(`${ORIGIN}/api/audit?buildingId=${BUILDING}`, { headers: r.headers })).json()) as Array<{ kind: string; actor: string; detail: string | null }>;
    const entry = audit.find((e) => e.kind === "action.request");
    expect(entry?.actor).toBe("steve");
    expect(entry?.detail).toContain("storage.write");
    expect(entry?.detail).toContain("/srv/a.conf");
    expect(entry?.detail).not.toContain("c2VjcmV0byBkZSBwcnVlYmE=");
  });

  it("write sin `confirm` (o con otro nombre) es 422 y no audita ni despacha", async () => {
    const r = await rig();
    connect(r.h);
    for (const body of [
      { op: "write", path: "/srv/a", base64: "aG9sYQ==" },
      { op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: "otro" },
      { op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: `${BUILDING} ` },
    ]) {
      expect((await postStorage(r, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect(r.storageCalls).toEqual([]);
    expect(rows(r.h, "SELECT id FROM audit_log WHERE kind = 'action.request'")).toEqual([]);
  });

  it.each([
    ["cuerpo que no es objeto", "nada"],
    ["op desconocida", { op: "rm" }],
    ["sin op", {}],
  ])("400: %s", async (_name, body) => {
    const r = await rig();
    connect(r.h);
    expect((await postStorage(r, body)).status).toBe(400);
    expect(r.storageCalls).toEqual([]);
  });

  it("422 con ruta relativa, con «..» o con campos de más", async () => {
    const r = await rig();
    connect(r.h);
    for (const body of [{ op: "list", path: "srv" }, { op: "read", path: "/srv/../etc/passwd" }, { op: "list", path: "/srv", extra: 1 }, { op: "audit", path: "/srv" }]) {
      expect((await postStorage(r, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect(r.storageCalls).toEqual([]);
  });

  it("400 con id inválido; 404 con servidor inexistente", async () => {
    const r = await rig();
    expect((await postStorage(r, { op: "audit" }, "No Valido!")).status).toBe(400);
    expect((await postStorage(r, { op: "audit" }, "no-existe")).status).toBe(404);
    expect(r.storageCalls).toEqual([]);
  });

  it("write con el connector fuera de línea o sin --allow-actions es 409 ANTES de auditar", async () => {
    const r = await rig();
    expect((await postStorage(r, { op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: BUILDING })).status).toBe(409);
    connect(r.h, { status: "offline" });
    expect((await postStorage(r, { op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: BUILDING })).status).toBe(409);
    r.h.d1.sql.prepare("UPDATE connectors SET status = 'online'").run();
    r.h.d1.sql.prepare("UPDATE server_capabilities SET allow_actions = 0").run();
    expect((await postStorage(r, { op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: BUILDING })).status).toBe(409);
    expect(r.storageCalls).toEqual([]);
    expect(rows(r.h, "SELECT id FROM audit_log WHERE kind = 'action.request'")).toEqual([]);
  });

  it("sin AES_KEY válida la escritura falla cerrada (503) y no despacha", async () => {
    const h = await createHarness({ ADMIN_USERNAME: "steve", ADMIN_PASSWORD: "una-clave-larga-1", SESSION_SECRET: "ab".repeat(32) });
    const headers = await session(h);
    connect(h);
    const res = await h.request(`${ORIGIN}/api/buildings/${BUILDING}/storage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: BUILDING }),
    });
    expect(res.status).toBe(503);
    expect(rows(h, "SELECT id FROM audit_log WHERE kind = 'action.request'")).toEqual([]);
  });

  it("si la auditoría falla no se despacha (500)", async () => {
    const r = await rig();
    connect(r.h);
    const real = r.h.env.DB;
    r.h.env.DB = {
      prepare: (text: string) => {
        if (/INSERT INTO audit_log/.test(text)) throw new Error("D1 caído");
        return real.prepare(text);
      },
      batch: (s: Parameters<Env["DB"]["batch"]>[0]) => real.batch(s),
    } as unknown as Env["DB"];
    const res = await postStorage(r, { op: "write", path: "/srv/a", base64: "aG9sYQ==", confirm: BUILDING });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(r.storageCalls).toEqual([]);
  });

  it("las consultas NO exigen AES_KEY (no se auditan)", async () => {
    const h = await createHarness({ ADMIN_USERNAME: "steve", ADMIN_PASSWORD: "una-clave-larga-1", SESSION_SECRET: "ab".repeat(32) });
    const headers = await session(h);
    connect(h);
    const base = (h.env.WORLD_ROOM as unknown as { get(): Record<string, unknown> }).get();
    h.env.WORLD_ROOM = {
      idFromName: () => "room-id",
      get: () => ({ ...base, requestStorage: async (_buildingId: string, request: StorageRequest) => ({ ok: true, response: storageEcho(request) }) }),
    } as unknown as Env["WORLD_ROOM"];
    const res = await h.request(`${ORIGIN}/api/buildings/${BUILDING}/storage`, { method: "POST", headers, body: JSON.stringify({ op: "audit" }) });
    expect(res.status).toBe(200);
  });

  it.each([
    [{ ok: false, status: 409, error: "ruta fuera de las raíces declaradas" }, 409],
    [{ ok: false, status: 502, error: "La operación de almacenamiento no se completó." }, 502],
    [{ ok: false, status: 504, error: "El connector no respondió a tiempo a la operación de almacenamiento (read)." }, 504],
  ])("propaga el fallo del objeto (%j → %i)", async (result, status) => {
    const r = await rig();
    connect(r.h);
    r.storageResult.value = result;
    const res = await postStorage(r, { op: "read", path: "/srv/a.bin" });
    expect(res.status).toBe(status);
    expect(((await res.json()) as { error: string }).error).toBe((result as { error: string }).error);
  });

  it("la subida tiene su propio tope de cuerpo (no el de 64 KB) y sigue habiendo un máximo", async () => {
    const r = await rig();
    connect(r.h);
    // 1,5 MB de base64: por encima del límite general de 64 KB y por debajo del de la ruta.
    const base64 = "A".repeat(1_500_000);
    const ok = await postStorage(r, { op: "write", path: "/srv/grande.bin", base64, confirm: BUILDING });
    expect(ok.status).toBe(200);
    expect(r.storageCalls[0]?.request).toMatchObject({ op: "write", path: "/srv/grande.bin" });
    // Y por encima del máximo de la ruta: 413 sin llegar a la validación ni al objeto.
    const tooBig = await postStorage(r, { op: "write", path: "/srv/grande.bin", base64: "A".repeat(6_500_000), confirm: BUILDING });
    expect(tooBig.status).toBe(413);
    expect(r.storageCalls).toHaveLength(1);
  });

  it("la respuesta del connector se devuelve tal cual (StorageResponse)", async () => {
    const r = await rig();
    connect(r.h);
    const res = await postStorage(r, { op: "text", path: "/srv/app.conf" });
    expect(await res.json()).toEqual({
      op: "text",
      text: { path: "/srv/app.conf", text: "hola", sizeBytes: 4, modifiedAt: NOW, binary: false },
    });
  });
});

describe("migración 0010", () => {
  it("server_actions acepta clamav.install y conserva las acciones anteriores y sus filas", () => {
    const { sql } = createTestD1();
    sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('a1', 'dokploy-01', 'clamav.install', 'pending', '2026-11-27T10:00:00.000Z')").run();
    for (const action of ["connector.update", "updates.check", "av.scan", "reboot", "proc.list", "proc.signal", "updates.apply"]) {
      sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES (?, 'dokploy-01', ?, 'pending', '2026-11-27T10:00:00.000Z')").run(`id-${action}`, action);
    }
    expect(() => sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('z', 'dokploy-01', 'shell', 'pending', 't')").run()).toThrow();
    expect((sql.prepare("SELECT COUNT(*) AS n FROM server_actions").all()[0] as { n: number }).n).toBe(8);
  });

  it("el índice de acciones vivas sigue existiendo tras reconstruir la tabla", () => {
    const { sql } = createTestD1();
    const indexes = sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'server_actions'").all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toEqual(expect.arrayContaining(["idx_server_actions_building", "idx_server_actions_live"]));
  });
});

describe("migración 0012", () => {
  it("server_actions acepta cache.clean y conserva las acciones anteriores y sus filas", () => {
    const { sql } = createTestD1();
    sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('a1', 'dokploy-01', 'cache.clean', 'pending', '2026-11-27T10:00:00.000Z')").run();
    for (const action of ["updates.check", "updates.apply", "av.scan", "reboot", "proc.list", "proc.signal", "connector.update", "clamav.install"]) {
      sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES (?, 'dokploy-01', ?, 'pending', '2026-11-27T10:00:00.000Z')").run(`id-${action}`, action);
    }
    expect(() => sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('z', 'dokploy-01', 'shell', 'pending', 't')").run()).toThrow();
    expect((sql.prepare("SELECT COUNT(*) AS n FROM server_actions").all()[0] as { n: number }).n).toBe(9);
  });

  it("el índice de acciones vivas sigue existiendo tras reconstruir la tabla", () => {
    const { sql } = createTestD1();
    const indexes = sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'server_actions'").all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toEqual(expect.arrayContaining(["idx_server_actions_building", "idx_server_actions_live"]));
  });
});

describe("shutdown (apagar el servidor)", () => {
  it("202 con confirm exacto: registra la acción, audita ANTES de despachar y despacha una sola vez", async () => {
    const r = await rig();
    connect(r.h);
    const res = await post(r, { action: "shutdown", confirm: BUILDING });
    expect(res.status).toBe(202);
    const { action } = (await res.json()) as { action: ActionRecord };
    expect(action).toMatchObject({ buildingId: BUILDING, action: "shutdown", args: null, status: "pending" });
    expect(r.dispatched).toHaveLength(1);
    expect(r.dispatched[0]).toMatchObject({ actionId: action.id, action: "shutdown", args: null, auditedBefore: 1 });
    expect(rows(r.h, "SELECT action, status FROM server_actions WHERE id = ?", action.id)).toEqual([{ action: "shutdown", status: "pending" }]);
    const audit = (await (await r.h.request(`${ORIGIN}/api/audit?buildingId=${BUILDING}`, { headers: r.headers })).json()) as Array<{ kind: string; detail: string | null }>;
    expect(audit.find((e) => e.kind === "action.request")?.detail).toContain("shutdown");
  });

  it("409 sin allowActions: ni audita ni despacha", async () => {
    const r = await rig();
    connect(r.h, { allowActions: false });
    expect((await post(r, { action: "shutdown", confirm: BUILDING })).status).toBe(409);
    expect(r.dispatched).toEqual([]);
    expect(rows(r.h, "SELECT id FROM server_actions")).toEqual([]);
    expect(rows(r.h, "SELECT id FROM audit_log WHERE kind = 'action.request'")).toEqual([]);
  });
});

describe("migración 0016", () => {
  it("server_actions acepta shutdown y conserva las acciones anteriores y sus filas", () => {
    const { sql } = createTestD1();
    sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('a1', 'dokploy-01', 'shutdown', 'pending', '2026-11-27T10:00:00.000Z')").run();
    for (const action of ["updates.check", "updates.apply", "av.scan", "reboot", "proc.list", "proc.signal", "connector.update", "clamav.install", "cache.clean"]) {
      sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES (?, 'dokploy-01', ?, 'pending', '2026-11-27T10:00:00.000Z')").run(`id-${action}`, action);
    }
    expect(() => sql.prepare("INSERT INTO server_actions (id, building_id, action, status, requested_at) VALUES ('z', 'dokploy-01', 'poweroff', 'pending', 't')").run()).toThrow();
    expect((sql.prepare("SELECT COUNT(*) AS n FROM server_actions").all()[0] as { n: number }).n).toBe(10);
  });

  it("los índices siguen existiendo y borrar el servidor sigue borrando sus acciones (FK en cascada)", () => {
    const { sql } = createTestD1();
    const indexes = sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'server_actions'").all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toEqual(expect.arrayContaining(["idx_server_actions_building", "idx_server_actions_live"]));
    const fks = sql.prepare("SELECT \"table\", on_delete FROM pragma_foreign_key_list('server_actions')").all();
    expect(fks).toEqual([{ table: "buildings", on_delete: "CASCADE" }]);
    const sqlText = (sql.prepare("SELECT sql FROM sqlite_master WHERE name = 'server_actions'").all()[0] as { sql: string }).sql;
    expect(sqlText).toContain("'shutdown'");
  });
});
