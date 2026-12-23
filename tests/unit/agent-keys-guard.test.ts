// T26 (rebanada 2): guard Bearer de las claves de agente contra la app REAL (Hono + D1 sobre SQLite).
// Matriz ruta × alcance × credencial generada a partir de TODAS las rutas registradas en index.ts
// (una ruta nueva sin clasificar hace fallar la primera prueba) y los ataques del brief.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_KEY_DISPLAY_PREFIX_LENGTH, AGENT_KEY_RATE_LIMIT_PER_MINUTE, AGENT_KEY_SCOPES, type AgentKeyScope } from "../../src/lib/keys-protocol";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { classifyRoute } from "../../worker/src/auth";
import { SESSION_COOKIE } from "../../worker/src/session";
import { ADMIN, createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade" };
const DAY = 86_400_000;
const ACTION_ID = "0f0e0d0c-0b0a-4908-8706-050403020100";

interface SeedOptions {
  buildingIds?: string[] | null;
  kind?: "api" | "mcp";
  /** Momento del alta (ms). Con `days` permite sembrar una clave ya caducada. */
  now?: number;
  days?: number;
}

async function seedKey(h: Harness, scopes: AgentKeyScope[], opts: SeedOptions = {}): Promise<{ id: string; secret: string }> {
  const minted = await mintAgentKey(
    { worldId: "demo", name: "agente", kind: opts.kind ?? "api", scopes, buildingIds: opts.buildingIds ?? null, expiresInDays: opts.days ?? 30, createdBy: "steve" },
    opts.now ?? Date.now(),
  );
  // El tope se evalúa en el pasado para poder sembrar también claves caducadas.
  expect(await new D1AgentKeyRepository(h.env.DB).insertIfBelowLimit(minted.row, new Date(0).toISOString(), 1000)).toBe(true);
  return { id: minted.row.id, secret: minted.secret };
}

const bearer = (secret: string, extra: Record<string, string> = {}): Record<string, string> => ({ Authorization: `Bearer ${secret}`, ...extra });

async function login(h: Harness): Promise<string> {
  const res = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  expect(res.status).toBe(200);
  return /ac_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
}

function count(h: Harness, table: string, where = "1 = 1"): number {
  return Number(h.d1.sql.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).all()[0]?.["n"]);
}

const WATCHED = ["buildings", "floors", "agents", "connectors", "connector_tokens", "server_actions", "server_settings", "agent_keys", "agent_key_pty_grants", "notifications"];
const snapshot = (h: Harness): Record<string, number> => Object.fromEntries(WATCHED.map((t) => [t, count(h, t)]));

/** Sentencias que el Worker prepara contra D1 mientras corre `run` (para afirmar «sin escrituras»). */
async function recordSql(h: Harness, run: () => Promise<void>): Promise<string[]> {
  const db = h.env.DB as unknown as { prepare(text: string): unknown };
  const original = db.prepare;
  const seen: string[] = [];
  db.prepare = (text: string) => {
    seen.push(text.trim().replace(/\s+/g, " "));
    return original(text);
  };
  try {
    await run();
  } finally {
    db.prepare = original;
  }
  return seen;
}

const isWrite = (text: string): boolean => !/^SELECT\b/i.test(text);

/** Hace que toda consulta sobre las claves falle, como si D1 no respondiera. */
function breakKeyTable(h: Harness): void {
  const db = h.env.DB as unknown as { prepare(text: string): unknown };
  const original = db.prepare;
  db.prepare = (text: string) => {
    if (/agent_key/.test(text)) throw new Error("D1 no responde");
    return original(text);
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* Matriz                                                              */
/* ------------------------------------------------------------------ */

interface Case {
  /** `MÉTODO /ruta/con/:parametros` tal como la registra Hono. */
  route: string;
  path: string;
  body?: unknown;
  upgrade?: boolean;
  /** Alcance que la abre a una clave; null = NUNCA accesible con clave. */
  scope: AgentKeyScope | null;
}

const B = "dokploy-01";

/** TODAS las rutas de administrador del Worker, clasificadas. Una ruta nueva debe añadirse aquí. */
const CASES: Case[] = [
  { route: "GET /api/world", path: "/api/world", scope: "read" },
  { route: "GET /api/export", path: "/api/export", scope: null },
  { route: "POST /api/buildings", path: "/api/buildings", body: { name: "Nuevo" }, scope: null },
  { route: "PATCH /api/buildings/:id", path: `/api/buildings/${B}`, body: { name: "Renombrado" }, scope: null },
  { route: "DELETE /api/buildings/:id", path: `/api/buildings/${B}`, scope: null },
  { route: "POST /api/floors", path: "/api/floors", body: { buildingId: B, name: "F", kind: "bar", position: 9 }, scope: null },
  { route: "PATCH /api/floors/:id", path: "/api/floors/dokploy-01-bar", body: { name: "X" }, scope: null },
  { route: "DELETE /api/floors/:id", path: "/api/floors/dokploy-01-bar", scope: null },
  { route: "POST /api/agents", path: "/api/agents", body: { floorId: "dokploy-01-bar", name: "A" }, scope: null },
  { route: "PATCH /api/agents/:id", path: "/api/agents/roxy", body: { name: "R" }, scope: null },
  { route: "DELETE /api/agents/:id", path: "/api/agents/roxy", scope: null },
  { route: "POST /api/agents/:id/move", path: "/api/agents/roxy/move", body: { floorId: "dokploy-01-bar" }, scope: null },
  { route: "POST /api/ingest/metrics", path: "/api/ingest/metrics", body: {}, scope: null },
  { route: "POST /api/ingest/agent-state", path: "/api/ingest/agent-state", body: {}, scope: null },
  { route: "POST /api/connectors/token", path: "/api/connectors/token", body: { buildingId: B }, scope: null },
  { route: "POST /api/connectors/:id/revoke", path: "/api/connectors/c1/revoke", body: {}, scope: null },
  { route: "PATCH /api/buildings/:id/terminal", path: `/api/buildings/${B}/terminal`, body: { enabled: true }, scope: null },
  { route: "GET /api/buildings/:id/admin", path: `/api/buildings/${B}/admin`, scope: "read" },
  { route: "POST /api/buildings/:id/actions", path: `/api/buildings/${B}/actions`, body: { action: "proc.list" }, scope: "read" },
  { route: "POST /api/buildings/:id/actions", path: `/api/buildings/${B}/actions`, body: { action: "updates.check" }, scope: "actions" },
  { route: "POST /api/buildings/:id/actions", path: `/api/buildings/${B}/actions`, body: { action: "reboot", confirm: B }, scope: "actions" },
  { route: "POST /api/buildings/:id/actions", path: `/api/buildings/${B}/actions`, body: { action: "no-existe" }, scope: "actions" },
  { route: "GET /api/buildings/:id/actions/:actionId", path: `/api/buildings/${B}/actions/${ACTION_ID}`, scope: "read" },
  { route: "POST /api/buildings/:id/storage", path: `/api/buildings/${B}/storage`, body: { op: "audit" }, scope: "read" },
  { route: "POST /api/buildings/:id/storage", path: `/api/buildings/${B}/storage`, body: { op: "list", path: "/srv" }, scope: "read" },
  { route: "POST /api/buildings/:id/storage", path: `/api/buildings/${B}/storage`, body: { op: "read", path: "/srv/a.txt" }, scope: "actions" },
  { route: "POST /api/buildings/:id/storage", path: `/api/buildings/${B}/storage`, body: { op: "text", path: "/srv/a.txt" }, scope: "actions" },
  { route: "POST /api/buildings/:id/storage", path: `/api/buildings/${B}/storage`, body: { op: "write", path: "/srv/a.txt", base64: "eA==", confirm: B }, scope: "files:write" },
  { route: "POST /api/buildings/:id/storage", path: `/api/buildings/${B}/storage`, body: { op: "no-existe", path: "/srv/a.txt" }, scope: "files:write" },
  { route: "POST /api/buildings/:id/storage", path: `/api/buildings/${B}/storage`, body: { op: "remove", paths: ["/srv/a.txt"], confirm: B }, scope: "files:write" },
  { route: "POST /api/buildings/:id/terminal/exec", path: `/api/buildings/${B}/terminal/exec`, body: { command: "uptime" }, scope: "terminal:readonly" },
  { route: "POST /api/buildings/:id/terminal/sessions", path: `/api/buildings/${B}/terminal/sessions`, body: {}, scope: "terminal:pty" },
  { route: "POST /api/buildings/:id/terminal/sessions/:sessionId/input", path: `/api/buildings/${B}/terminal/sessions/${ACTION_ID}/input`, body: { input: "id\r" }, scope: "terminal:pty" },
  { route: "GET /api/buildings/:id/terminal/sessions/:sessionId/output", path: `/api/buildings/${B}/terminal/sessions/${ACTION_ID}/output`, scope: "terminal:pty" },
  { route: "POST /api/buildings/:id/terminal/sessions/:sessionId/close", path: `/api/buildings/${B}/terminal/sessions/${ACTION_ID}/close`, scope: "terminal:pty" },
  { route: "PUT /api/buildings/:id/settings", path: `/api/buildings/${B}/settings`, body: { autoUpdate: true, autoUpdateHour: 4 }, scope: null },
  { route: "PUT /api/buildings/:id/permissions", path: `/api/buildings/${B}/permissions`, body: { permissions: { allowActions: true, allowPty: true, fileRoots: ["/"], filesWrite: true }, confirm: B }, scope: null },
  { route: "POST /api/buildings/:id/reinstall", path: `/api/buildings/${B}/reinstall`, body: { confirm: B }, scope: null },
  { route: "GET /api/buildings/:id/tasks", path: `/api/buildings/${B}/tasks`, scope: null },
  { route: "POST /api/buildings/:id/tasks", path: `/api/buildings/${B}/tasks`, body: { profile: "default", title: "T", body: "B" }, scope: null },
  { route: "POST /api/buildings/:id/tasks/:taskId/cancel", path: `/api/buildings/${B}/tasks/4b6f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f/cancel`, body: {}, scope: null },
  // Parte B: el interruptor «Colaboración» es solo de personas; delegar, solo con tasks:delegate.
  { route: "GET /api/buildings/:id/collaboration", path: `/api/buildings/${B}/collaboration`, scope: null },
  { route: "PUT /api/buildings/:id/collaboration", path: `/api/buildings/${B}/collaboration`, body: { enabled: true }, scope: null },
  { route: "GET /api/delegation/targets", path: "/api/delegation/targets", scope: "tasks:delegate" },
  { route: "POST /api/delegation/tasks", path: "/api/delegation/tasks", body: { target: "auto", title: "T", body: "B" }, scope: "tasks:delegate" },
  { route: "GET /api/delegation/tasks/:taskId", path: "/api/delegation/tasks/4b6f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f", scope: "tasks:delegate" },
  { route: "GET /api/notifications", path: "/api/notifications", scope: "read" },
  { route: "POST /api/notifications/read", path: "/api/notifications/read", body: { all: true }, scope: null },
  { route: "POST /api/notifications/clear-read", path: "/api/notifications/clear-read", body: {}, scope: null },
  { route: "GET /api/audit", path: "/api/audit", scope: "audit" },
  { route: "GET /ws/world", path: "/ws/world", upgrade: true, scope: null },
  { route: "GET /ws/terminal", path: `/ws/terminal?buildingId=${B}`, upgrade: true, scope: null },
  // Gestión de claves (KEY_ROUTES): solo sesión humana.
  { route: "GET /api/keys", path: "/api/keys", scope: null },
  { route: "POST /api/keys", path: "/api/keys", body: { name: "otra", kind: "api", scopes: ["read", "actions", "terminal:pty"], buildingIds: null }, scope: null },
  { route: "POST /api/keys/:id/revoke", path: "/api/keys/00000000-0000-4000-8000-000000000000/revoke", body: {}, scope: null },
  { route: "DELETE /api/keys/:id", path: "/api/keys/00000000-0000-4000-8000-000000000000", scope: null },
  { route: "PUT /api/keys/:id/pty/:buildingId", path: `/api/keys/00000000-0000-4000-8000-000000000000/pty/${B}`, body: { enabled: true }, scope: null },
  // Endpoint MCP: solo claves de tipo `mcp` (esta matriz siembra claves `api`: 403 siempre). Sus
  // herramientas tienen matriz propia en tests/unit/mcp-tools.test.ts.
  { route: "POST /mcp", path: "/mcp", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_world" } }, scope: null },
];

function send(h: Harness, c: Case, headers: Record<string, string>): Promise<Response> {
  const [method = "GET"] = c.route.split(" ");
  const all: Record<string, string> = { ...(c.upgrade ? UPGRADE : {}), ...headers };
  if (c.body === undefined) return h.request(`${ORIGIN}${c.path}`, { method, headers: all });
  return h.request(`${ORIGIN}${c.path}`, { method, headers: { ...all, "Content-Type": "application/json" }, body: JSON.stringify(c.body) });
}

const label = (c: Case): string => `${c.route} ${c.body === undefined ? "" : JSON.stringify(c.body)}`;

describe("matriz ruta × alcance × credencial", () => {
  it("la matriz cubre EXACTAMENTE las rutas de administrador registradas en index.ts", async () => {
    const app = (await import("../../worker/src/index")).default;
    const registered = new Set<string>();
    for (const r of app.routes) {
      // Los middleware (`app.use`) se registran con método ALL: no son rutas.
      if (r.method === "ALL") continue;
      if (classifyRoute(r.method, r.path) === "admin") registered.add(`${r.method} ${r.path}`);
    }
    expect([...new Set(CASES.map((c) => c.route))].sort()).toEqual([...registered].sort());
  });

  const credentials: Array<[string, AgentKeyScope[]]> = [["todos los alcances", [...AGENT_KEY_SCOPES]], ...AGENT_KEY_SCOPES.map((s): [string, AgentKeyScope[]] => [`solo ${s}`, [s]])];

  it.each(credentials)("clave con %s", async (_name, scopes) => {
    const h = await createHarness();
    const key = await seedKey(h, scopes);
    // El alcance terminal:pty no basta: escribir en una sesión exige además la concesión humana del servidor.
    if (scopes.includes("terminal:pty")) h.d1.sql.prepare("INSERT INTO agent_key_pty_grants (key_id, building_id, granted_by, granted_at) VALUES (?, ?, 'steve', '2026-12-10T00:00:00.000Z')").run(key.id, B);
    // Una notificación leída: si una clave pudiera llegar a clear-read, el recuento bajaría.
    h.d1.sql.prepare("INSERT INTO notifications (id, building_id, kind, severity, title, body, created_at, read_at) VALUES ('n-leida', ?, 'updates.available', 'info', 't', 'b', '2026-12-10T00:00:00.000Z', '2026-12-10T01:00:00.000Z')").run(B);
    const before = snapshot(h);
    const denied = CASES.filter((c) => c.scope === null || !scopes.includes(c.scope));
    const allowed = CASES.filter((c) => c.scope !== null && scopes.includes(c.scope));

    for (const c of denied) {
      const res = await send(h, c, bearer(key.secret));
      expect(res.status, label(c)).toBe(403);
      expect(Object.keys((await res.json()) as object), label(c)).toEqual(["error"]);
    }
    // Nada de lo denegado llegó al objeto ni cambió la base.
    expect(h.room.forwarded).toHaveLength(0);
    expect(h.room.calls).toEqual({});
    expect(snapshot(h)).toEqual(before);

    for (const c of allowed) {
      const res = await send(h, c, bearer(key.secret));
      expect([401, 403, 429], label(c)).not.toContain(res.status);
    }
  });

  it("sin credencial y con una clave desconocida, TODAS responden 401 y no se toca nada", async () => {
    const h = await createHarness();
    const stranger = await mintAgentKey({ worldId: "demo", name: "x", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 1, createdBy: "x" }, Date.now());
    const before = snapshot(h);
    for (const c of CASES) {
      expect((await send(h, c, {})).status, label(c)).toBe(401);
      expect((await send(h, c, bearer(stranger.secret))).status, label(c)).toBe(401);
    }
    expect(h.room.forwarded).toHaveLength(0);
    expect(h.room.calls).toEqual({});
    expect(snapshot(h)).toEqual(before);
  });
});

/* ------------------------------------------------------------------ */
/* Uso legítimo                                                        */
/* ------------------------------------------------------------------ */

describe("una clave válida opera sin cookie, sin X-AC-Client y sin Origin", () => {
  it("lee el mundo y la administración de un servidor; el actor es key:<id>", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read", "actions"]);
    const world = await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) });
    expect(world.status).toBe(200);
    expect(h.room.calls["getSnapshot"]).toHaveLength(1);
    expect((await h.request(`${ORIGIN}/api/buildings/${B}/admin`, { headers: bearer(key.secret) })).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/notifications`, { headers: bearer(key.secret) })).status).toBe(200);

    // Una lectura de contenido se audita ANTES de despachar, con la clave como actor.
    h.d1.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, created_at) VALUES ('conn-1', ?, 'h', 'online', '2026-11-27T10:00:00.000Z')").run(B);
    h.d1.sql.prepare("INSERT OR REPLACE INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at) VALUES (?, 1, 'apt', 1, '2026-11-27T10:00:00.000Z')").run(B);
    const read = await send(h, { route: "POST x", path: `/api/buildings/${B}/storage`, body: { op: "read", path: "/srv/a.txt" }, scope: "actions" }, bearer(key.secret));
    expect(read.status).toBe(200);
    expect(h.d1.sql.prepare("SELECT actor, building_id FROM audit_log WHERE kind = 'action.request'").all()).toEqual([{ actor: `key:${key.id}`, building_id: B }]);
  });

  it("las acciones confirmadas siguen exigiendo el nombre del servidor: sin `confirm` → 422, sin atajos", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["actions"]);
    const res = await send(h, { route: "POST x", path: `/api/buildings/${B}/actions`, body: { action: "reboot" }, scope: "actions" }, bearer(key.secret));
    expect(res.status).toBe(422);
    const wrong = await send(h, { route: "POST x", path: `/api/buildings/${B}/actions`, body: { action: "reboot", confirm: "otro" }, scope: "actions" }, bearer(key.secret));
    expect(wrong.status).toBe(422);
    expect(count(h, "server_actions")).toBe(0);
    expect(h.room.calls["dispatchAction"]).toBeUndefined();
  });

  it("sin AES_KEY, las rutas auditadas siguen respondiendo 503 también con clave", async () => {
    const { AES_KEY: _omit, ...noAes } = ADMIN;
    const h = await createHarness(noAes);
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    expect((await h.request(`${ORIGIN}/api/audit`, { headers: bearer(key.secret) })).status).toBe(503);
    const action = await send(h, { route: "POST x", path: `/api/buildings/${B}/actions`, body: { action: "updates.check" }, scope: "actions" }, bearer(key.secret));
    expect(action.status).toBe(503);
    expect(count(h, "server_actions")).toBe(0);
  });

  it("solo con `read`: proc.list sí; cualquier otra acción y toda lectura de contenido → 403 sin auditar ni despachar", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    const post = (path: string, body: unknown): Promise<Response> => send(h, { route: "POST x", path, body, scope: null }, bearer(key.secret));
    expect((await post(`/api/buildings/${B}/actions`, { action: "proc.list" })).status).toBe(202);
    h.room.calls = {};
    for (const body of [{ action: "reboot", confirm: B }, { action: "shutdown", confirm: B }, { action: "updates.apply", confirm: B }, { action: "proc.signal", args: { pid: 1, signal: "KILL" }, confirm: B }, { action: "PROC.LIST" }, {}]) {
      expect((await post(`/api/buildings/${B}/actions`, body)).status, JSON.stringify(body)).toBe(403);
    }
    for (const body of [{ op: "read", path: "/etc/shadow" }, { op: "text", path: "/srv/a" }, { op: "write", path: "/srv/a", base64: "eA==", confirm: B }, { op: "remove", paths: ["/srv/a"], confirm: B }, {}]) {
      expect((await post(`/api/buildings/${B}/storage`, body)).status, JSON.stringify(body)).toBe(403);
    }
    expect(h.room.calls).toEqual({});
    expect(count(h, "server_actions")).toBe(0);
    expect(count(h, "audit_log", "kind = 'action.request'")).toBe(0);
  });

  it("solo con `actions`: no puede usar las lecturas (proc.list, audit, list)", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["actions"]);
    const post = (path: string, body: unknown): Promise<Response> => send(h, { route: "POST x", path, body, scope: null }, bearer(key.secret));
    expect((await post(`/api/buildings/${B}/actions`, { action: "proc.list" })).status).toBe(403);
    expect((await post(`/api/buildings/${B}/storage`, { op: "audit" })).status).toBe(403);
    expect((await post(`/api/buildings/${B}/storage`, { op: "list", path: "/srv" })).status).toBe(403);
    expect(h.room.calls).toEqual({});
  });

  it("solo con `actions`: lee contenido (read, text) pero NO escribe ni borra ficheros → 403 sin auditar ni despachar", async () => {
    const h = await createHarness();
    h.d1.sql.prepare("INSERT OR REPLACE INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at) VALUES (?, 1, 'apt', 1, '2026-11-27T10:00:00.000Z')").run(B);
    const key = await seedKey(h, ["actions"]);
    const post = (path: string, body: unknown): Promise<Response> => send(h, { route: "POST x", path, body, scope: null }, bearer(key.secret));
    for (const body of [{ op: "write", path: "/srv/a", base64: "eA==", confirm: B }, { op: "remove", paths: ["/srv/a"], confirm: B }, { op: "WRITE", path: "/srv/a" }, { op: "nuevo" }, {}]) {
      const res = await post(`/api/buildings/${B}/storage`, body);
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(await res.json(), JSON.stringify(body)).toEqual({ error: "La clave no tiene el alcance necesario (files:write)" });
    }
    expect(h.room.calls).toEqual({});
    expect(count(h, "audit_log", "kind = 'action.request'")).toBe(0);
    for (const op of ["read", "text"]) {
      expect([401, 403], op).not.toContain((await post(`/api/buildings/${B}/storage`, { op, path: "/srv/a.txt" })).status);
    }
  });

  it("solo con `files:write`: escribe y borra, y nada más (ni leer contenido, ni navegar, ni acciones)", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["files:write"]);
    const post = (path: string, body: unknown): Promise<Response> => send(h, { route: "POST x", path, body, scope: null }, bearer(key.secret));
    for (const body of [{ op: "read", path: "/srv/a" }, { op: "text", path: "/srv/a" }, { op: "audit" }, { op: "list", path: "/srv" }]) {
      expect((await post(`/api/buildings/${B}/storage`, body)).status, JSON.stringify(body)).toBe(403);
    }
    for (const body of [{ action: "proc.list" }, { action: "reboot", confirm: B }, { action: "shutdown", confirm: B }]) {
      expect((await post(`/api/buildings/${B}/actions`, body)).status, JSON.stringify(body)).toBe(403);
    }
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) })).status).toBe(403);
    expect(h.room.calls).toEqual({});
    for (const body of [{ op: "write", path: "/srv/a", base64: "eA==", confirm: B }, { op: "remove", paths: ["/srv/a"], confirm: B }]) {
      expect([401, 403], JSON.stringify(body)).not.toContain((await post(`/api/buildings/${B}/storage`, body)).status);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Ataques                                                             */
/* ------------------------------------------------------------------ */

describe("ataques", () => {
  it("una clave con todos los alcances no puede habilitar la PTY del servidor", async () => {
    const h = await createHarness();
    h.d1.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, secret_hash, terminal_enabled, created_at) VALUES ('conn-1', ?, 'h', 'online', 'sh', 0, '2026-11-27T10:00:00.000Z')").run(B);
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const res = await h.request(`${ORIGIN}/api/buildings/${B}/terminal`, {
      method: "PATCH",
      headers: bearer(key.secret, { "Content-Type": "application/json", "X-AC-Client": "web" }),
      body: JSON.stringify({ enabled: true }),
    });
    expect(res.status).toBe(403);
    expect(h.d1.sql.prepare("SELECT terminal_enabled FROM connectors WHERE id = 'conn-1'").all()).toEqual([{ terminal_enabled: 0 }]);
    expect(h.room.calls["terminalToggled"]).toBeUndefined();
    expect(count(h, "audit_log", "kind = 'terminal.toggle'")).toBe(0);
  });

  it("clave caducada → 401; clave revocada → 401; ninguna llega al objeto", async () => {
    const h = await createHarness();
    const expired = await seedKey(h, ["read"], { now: Date.now() - 2 * DAY, days: 1 });
    const revoked = await seedKey(h, ["read"]);
    await new D1AgentKeyRepository(h.env.DB).revoke("demo", revoked.id, new Date().toISOString());
    const a = await h.request(`${ORIGIN}/api/world`, { headers: bearer(expired.secret) });
    const b = await h.request(`${ORIGIN}/api/world`, { headers: bearer(revoked.secret) });
    expect(a.status).toBe(401);
    expect(await a.json()).toEqual({ error: "Clave de agente caducada" });
    expect(b.status).toBe(401);
    expect(await b.json()).toEqual({ error: "Clave de agente revocada" });
    expect(h.room.calls).toEqual({});
  });

  it("una clave recién revocada deja de valer en la siguiente petición", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) })).status).toBe(200);
    await new D1AgentKeyRepository(h.env.DB).revoke("demo", key.id, new Date().toISOString());
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) })).status).toBe(401);
  });

  it("clave de otro servidor: 403 en acciones, almacenamiento y administración del servidor ajeno", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read", "actions"], { buildingIds: ["hermes-local"] });
    const post = (path: string, body: unknown): Promise<Response> => send(h, { route: "POST x", path, body, scope: null }, bearer(key.secret));
    expect((await h.request(`${ORIGIN}/api/buildings/${B}/admin`, { headers: bearer(key.secret) })).status).toBe(403);
    expect((await post(`/api/buildings/${B}/actions`, { action: "reboot", confirm: B })).status).toBe(403);
    expect((await post(`/api/buildings/${B}/actions`, { action: "proc.list" })).status).toBe(403);
    expect((await post(`/api/buildings/${B}/storage`, { op: "read", path: "/etc/shadow" })).status).toBe(403);
    expect((await h.request(`${ORIGIN}/api/buildings/${B}/actions/${ACTION_ID}`, { headers: bearer(key.secret) })).status).toBe(403);
    for (const id of ["%68ermes-local/../dokploy-01", "Hermes-Local", "%64okploy-01"]) {
      expect((await h.request(`${ORIGIN}/api/buildings/${id}/admin`, { headers: bearer(key.secret) })).status, id).toBe(403);
    }
    expect(h.room.calls).toEqual({});
    expect(count(h, "server_actions")).toBe(0);
    // Su propio servidor y las lecturas globales (no se filtran en v1) sí.
    expect((await h.request(`${ORIGIN}/api/buildings/hermes-local/admin`, { headers: bearer(key.secret) })).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) })).status).toBe(200);
  });

  it("clave + cabecera Origin (aunque sea el propio sitio) → 403, en lecturas y en mutaciones", async () => {
    const h = await createHarness();
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    for (const origin of [ORIGIN, "https://evil.example", "null", ""]) {
      const res = await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret, { Origin: origin }) });
      expect(res.status, origin).toBe(403);
      const post = await send(h, { route: "POST x", path: `/api/buildings/${B}/actions`, body: { action: "proc.list" }, scope: "read" }, bearer(key.secret, { Origin: origin, "X-AC-Client": "web" }));
      expect(post.status, origin).toBe(403);
    }
    expect(h.room.calls).toEqual({});
  });

  it("Bearer ack_ + cookie válida: gana la denegación de la clave, nunca la cookie", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    h.room.calls = {};
    const session = { Cookie: `${SESSION_COOKIE}=${cookie}`, "X-AC-Client": "web" };
    const stranger = await mintAgentKey({ worldId: "demo", name: "x", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 1, createdBy: "x" }, Date.now());
    const revoked = await seedKey(h, [...AGENT_KEY_SCOPES]);
    await new D1AgentKeyRepository(h.env.DB).revoke("demo", revoked.id, new Date().toISOString());
    const readOnly = await seedKey(h, ["read"]);

    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(stranger.secret, session) })).status).toBe(401);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(revoked.secret, session) })).status).toBe(401);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer("ack_api_corta", session) })).status).toBe(401);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer("ack_", session) })).status).toBe(401);
    expect(h.room.calls).toEqual({});
    // Una clave de solo lectura no «hereda» la sesión para mutar.
    const created = await send(h, { route: "POST x", path: "/api/buildings", body: { name: "Colado" }, scope: null }, bearer(readOnly.secret, session));
    expect(created.status).toBe(403);
    expect(count(h, "buildings")).toBe(3);
    const exported = await h.request(`${ORIGIN}/api/export`, { headers: bearer(readOnly.secret, session) });
    expect(exported.status).toBe(403);
    // La misma cookie, sin la cabecera de clave, sigue valiendo (regresión de la sesión).
    expect((await h.request(`${ORIGIN}/api/export`, { headers: session })).status).toBe(200);
  });

  it("una clave no cae al bypass de desarrollo ni a Access", async () => {
    const stranger = await mintAgentKey({ worldId: "demo", name: "x", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 1, createdBy: "x" }, Date.now());
    const dev = await createHarness({ DEV_AUTH_BYPASS: "true" });
    expect((await dev.request(`${ORIGIN}/api/world`)).status).toBe(200);
    expect((await dev.request(`${ORIGIN}/api/world`, { headers: bearer(stranger.secret) })).status).toBe(401);
    expect((await dev.request(`${ORIGIN}/api/world`, { headers: bearer("ack_x") })).status).toBe(401);
    const access = await createHarness({ ...ADMIN, ACCESS_TEAM_DOMAIN: "t.cloudflareaccess.com", ACCESS_AUD: "aud" });
    expect((await access.request(`${ORIGIN}/api/world`, { headers: bearer(stranger.secret, { "Cf-Access-Jwt-Assertion": "a.b.c" }) })).status).toBe(401);
  });

  it("secreto con un carácter cambiado, truncado, alargado o con otro prefijo → 401", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    const flipped = key.secret.slice(0, -1) + (key.secret.endsWith("A") ? "B" : "A");
    const middle = `${key.secret.slice(0, 20)}${key.secret[20] === "x" ? "y" : "x"}${key.secret.slice(21)}`;
    for (const secret of [flipped, middle, key.secret.slice(0, -1), `${key.secret}A`, key.secret.replace("ack_api_", "ack_mcp_"), key.secret.toUpperCase(), `${key.secret} `.trimEnd() + ",x"]) {
      const res = await h.request(`${ORIGIN}/api/world`, { headers: bearer(secret) });
      expect(res.status, String(secret.length)).toBe(401);
    }
    expect(h.room.calls).toEqual({});
    expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) })).status).toBe(200);
  });

  it("un Bearer mal formado se rechaza sin consultar D1", async () => {
    const h = await createHarness();
    const seen = await recordSql(h, async () => {
      expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer("ack_api_corta") })).status).toBe(401);
      expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer("ack_") })).status).toBe(401);
    });
    expect(seen).toEqual([]);
  });

  it("clave válida contra /ws/terminal y /ws/world → 403 y nada se reenvía al objeto", async () => {
    const h = await createHarness();
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    for (const path of ["/ws/world", `/ws/terminal?buildingId=${B}`, "/ws/terminal"]) {
      const res = await h.request(`${ORIGIN}${path}`, { headers: bearer(key.secret, UPGRADE) });
      expect(res.status, path).toBe(403);
    }
    expect(h.room.forwarded).toHaveLength(0);
    expect(count(h, "audit_log", "kind = 'terminal.open'")).toBe(0);
  });

  it("D1 caído → deniega (503), también con una cookie válida al lado", async () => {
    const h = await createHarness();
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const cookie = await login(h);
    h.room.calls = {};
    breakKeyTable(h);
    const alone = await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) });
    expect(alone.status).toBe(503);
    expect(await alone.json()).toEqual({ error: "No se pudo comprobar la clave de agente" });
    const withCookie = await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret, { Cookie: `${SESSION_COOKIE}=${cookie}` }) });
    expect(withCookie.status).toBe(503);
    expect(h.room.calls).toEqual({});
  });

  it("el secreto no aparece en la auditoría ni en ningún log; el rechazo queda auditado con actor y prefijo", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warns = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { keyRejectAuditLimiter, unknownKeyRejectAuditLimiter } = await import("../../worker/src/key-rate-limit");
    keyRejectAuditLimiter.reset();
    unknownKeyRejectAuditLimiter.reset();
    const h = await createHarness();
    const cookie = await login(h);
    const revoked = await seedKey(h, ["read"]);
    await new D1AgentKeyRepository(h.env.DB).revoke("demo", revoked.id, new Date().toISOString());
    const limited = await seedKey(h, ["read"]);
    const stranger = await mintAgentKey({ worldId: "demo", name: "x", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 1, createdBy: "x" }, Date.now());
    const secrets = [revoked.secret, limited.secret, stranger.secret];

    for (let i = 0; i < 3; i++) {
      await h.request(`${ORIGIN}/api/world`, { headers: bearer(revoked.secret) });
      await h.request(`${ORIGIN}/api/world`, { headers: bearer(stranger.secret) });
      await h.request(`${ORIGIN}/api/export`, { headers: bearer(limited.secret) });
      await h.request(`${ORIGIN}/api/world`, { headers: bearer(limited.secret, { Origin: ORIGIN }) });
    }
    // Fuerza además un fallo de auditoría para que se escriba un log de error.
    breakAuditOnce(h);
    await h.request(`${ORIGIN}/api/audit`, { headers: bearer(limited.secret) });

    const audit = await h.request(`${ORIGIN}/api/audit?limit=200`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(audit.status).toBe(200);
    const text = await audit.text();
    const entries = (JSON.parse(text) as Array<{ kind: string; actor: string; detail: string | null; buildingId: string }>).filter((e) => e.kind === "key.reject");
    // Un rechazo por clave y motivo como mucho por minuto: tres intentos repetidos dejan una fila.
    expect(entries.filter((e) => e.actor === `key:${revoked.id}`)).toHaveLength(1);
    expect(entries.filter((e) => e.actor === `key:${limited.id}`).map((e) => e.detail).sort()).toEqual([
      "motivo=origin metodo=GET ruta=/api/world",
      "motivo=route metodo=GET ruta=/api/export",
    ]);
    const unknown = entries.filter((e) => e.actor === "key:desconocida");
    expect(unknown).toHaveLength(3);
    expect(unknown[0]?.detail).toBe(`motivo=unknown prefijo=${stranger.secret.slice(0, AGENT_KEY_DISPLAY_PREFIX_LENGTH)} metodo=GET ruta=/api/world`);
    expect(entries.every((e) => e.buildingId === "_auth")).toBe(true);

    const everything = [text, JSON.stringify(h.d1.sql.prepare("SELECT * FROM audit_log").all()), JSON.stringify([...errors.mock.calls, ...logs.mock.calls, ...warns.mock.calls])].join("\n");
    for (const secret of secrets) {
      expect(everything).not.toContain(secret);
      expect(everything).not.toContain(secret.slice(AGENT_KEY_DISPLAY_PREFIX_LENGTH));
    }
  });

  it("los rechazos de claves desconocidas no pueden inundar la auditoría: tope global por minuto", async () => {
    const { unknownKeyRejectAuditLimiter } = await import("../../worker/src/key-rate-limit");
    unknownKeyRejectAuditLimiter.reset();
    const h = await createHarness();
    for (let i = 0; i < 25; i++) {
      const stranger = await mintAgentKey({ worldId: "demo", name: "x", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 1, createdBy: "x" }, Date.now());
      expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(stranger.secret) })).status).toBe(401);
    }
    expect(count(h, "audit_log", "kind = 'key.reject'")).toBe(unknownKeyRejectAuditLimiter.limit);
    expect(unknownKeyRejectAuditLimiter.limit).toBeLessThanOrEqual(10);
  });
});

/** La siguiente inserción en audit_log falla (una sola vez). */
function breakAuditOnce(h: Harness): void {
  const db = h.env.DB as unknown as { prepare(text: string): unknown };
  const original = db.prepare;
  db.prepare = (text: string) => {
    if (/INSERT INTO audit_log/.test(text)) {
      db.prepare = original;
      throw new Error("D1 no responde");
    }
    return original(text);
  };
}

/* ------------------------------------------------------------------ */
/* Límite de peticiones y último uso                                   */
/* ------------------------------------------------------------------ */

describe("límite de peticiones por clave", () => {
  it(`la petición ${AGENT_KEY_RATE_LIMIT_PER_MINUTE + 1} del minuto → 429 con Retry-After, sin escribir en D1 ni llegar al objeto`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
      const h = await createHarness();
      const key = await seedKey(h, ["read"]);
      const other = await seedKey(h, ["read"]);
      for (let i = 0; i < AGENT_KEY_RATE_LIMIT_PER_MINUTE; i++) {
        const res = await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) });
        expect(res.status, `petición ${i + 1}`).toBe(200);
      }
      h.room.calls = {};
      vi.setSystemTime(new Date("2026-12-09T12:00:20.000Z"));
      let limited: Response | undefined;
      const seen = await recordSql(h, async () => {
        limited = await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) });
      });
      expect(limited?.status).toBe(429);
      expect(limited?.headers.get("Retry-After")).toBe("40");
      expect(await limited?.json()).toEqual({ error: "Demasiadas peticiones con esta clave. Espera antes de reintentar." });
      expect(seen.filter(isWrite)).toEqual([]);
      expect(h.room.calls).toEqual({});
      // El límite es por clave: otra clave sigue pasando.
      expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(other.secret) })).status).toBe(200);
      // Las denegadas (403) también cuentan y, agotado el cupo, responden 429.
      expect((await h.request(`${ORIGIN}/api/export`, { headers: bearer(key.secret) })).status).toBe(429);
      // Ventana nueva.
      vi.setSystemTime(new Date("2026-12-09T12:01:00.001Z"));
      expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) })).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("last_used_at: una sola escritura por clave cada 10 minutos", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-09T13:00:00.000Z"));
      const h = await createHarness();
      const key = await seedKey(h, ["read"]);
      const lastUsed = (): unknown => h.d1.sql.prepare("SELECT last_used_at FROM agent_keys WHERE id = ?").all(key.id)[0]?.["last_used_at"];
      expect(lastUsed()).toBeNull();
      const first = await recordSql(h, async () => {
        for (let i = 0; i < 5; i++) expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) })).status).toBe(200);
      });
      expect(first.filter(isWrite)).toHaveLength(1);
      expect(lastUsed()).toBe("2026-12-09T13:00:00.000Z");
      vi.setSystemTime(new Date("2026-12-09T13:09:59.000Z"));
      const second = await recordSql(h, async () => {
        expect((await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) })).status).toBe(200);
      });
      expect(second.filter(isWrite)).toEqual([]);
      vi.setSystemTime(new Date("2026-12-09T13:10:00.001Z"));
      await h.request(`${ORIGIN}/api/world`, { headers: bearer(key.secret) });
      expect(lastUsed()).toBe("2026-12-09T13:10:00.001Z");
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Regresión: lo que NO cambia                                         */
/* ------------------------------------------------------------------ */

describe("regresión: rutas de máquina, públicas y sesión por cookie", () => {
  it("las rutas de máquina siguen con sus propias credenciales: una clave de agente no es un connector", async () => {
    const h = await createHarness();
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const ws = await h.request(`${ORIGIN}/ws/connector`, { headers: bearer(key.secret, UPGRADE) });
    expect(ws.status).toBe(401);
    // La ruta de máquina la mira como una credencial de connector cualquiera: no existe ninguno con ese secreto.
    expect(await ws.json()).toEqual({ error: "Connector desconocido" });
    const none = await h.request(`${ORIGIN}/ws/connector`, { headers: UPGRADE });
    expect(await none.json()).toEqual({ error: "Credenciales del connector ausentes o inválidas" });
    const register = await h.request(`${ORIGIN}/api/connectors/register`, { method: "POST", headers: bearer(key.secret, { "Content-Type": "application/json" }), body: "{}" });
    expect(register.status).toBe(400);
    expect(h.room.forwarded).toHaveLength(0);
    // Tampoco consume cupo de la clave ni anota su uso.
    expect(h.d1.sql.prepare("SELECT last_used_at FROM agent_keys WHERE id = ?").all(key.id)).toEqual([{ last_used_at: null }]);
  });

  it("las rutas públicas responden igual con o sin Bearer de clave (válido o no)", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    for (const headers of [{}, bearer(key.secret), bearer("ack_x"), bearer(key.secret, { Origin: ORIGIN })]) {
      expect((await h.request(`${ORIGIN}/api/health`, { headers })).status).toBe(200);
      const me = await h.request(`${ORIGIN}/api/auth/me`, { headers });
      expect(await me.json()).toEqual({ authenticated: false });
      expect((await h.request(`${ORIGIN}/api/public/world`, { headers })).status).toBe(200);
    }
    expect(h.room.calls["getSnapshot"]).toBeUndefined();
  });

  it("la sesión por cookie se comporta como antes: GET sin cabecera, mutación con X-AC-Client y Origin propio", async () => {
    const h = await createHarness();
    const cookie = await login(h);
    const session = { Cookie: `${SESSION_COOKIE}=${cookie}` };
    expect((await h.request(`${ORIGIN}/api/world`, { headers: session })).status).toBe(200);
    const noHeader = await send(h, { route: "POST x", path: "/api/buildings", body: { name: "N" }, scope: null }, { ...session, Origin: ORIGIN });
    expect(noHeader.status).toBe(403);
    const ok = await send(h, { route: "POST x", path: "/api/buildings", body: { name: "N" }, scope: null }, { ...session, Origin: ORIGIN, "X-AC-Client": "web" });
    expect(ok.status).toBe(201);
    // Un Authorization que NO es una clave de agente se ignora, como siempre: ni concede ni estorba.
    expect((await h.request(`${ORIGIN}/api/world`, { headers: { ...session, Authorization: "Bearer otra-cosa" } })).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: { ...session, Authorization: "Basic c3RldmU6eA==" } })).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: { Authorization: "Bearer otra-cosa" } })).status).toBe(401);
    expect((await h.request(`${ORIGIN}/api/world`, { headers: { Authorization: `Bearer ${cookie}` } })).status).toBe(401);
  });
});
