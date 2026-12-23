// T30: herramientas del endpoint MCP contra la app REAL. Matriz herramienta × alcance, ataques y
// equivalencia con la ruta REST que cada herramienta despacha (mismo resultado, misma auditoría).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_KEY_RATE_LIMIT_PER_MINUTE, AGENT_KEY_SCOPES, type AgentKeyKind, type AgentKeyScope } from "../../src/lib/keys-protocol";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { D1AgentKeyRepository } from "../../worker/src/agent-keys-db";
import { keyRejectAuditLimiter, keyRequestLimiter, unknownKeyRejectAuditLimiter } from "../../worker/src/key-rate-limit";
import { KEY_ROUTE_RULES } from "../../worker/src/key-scopes";
import { MCP_PROTOCOL_VERSION } from "../../worker/src/mcp";
import { MCP_TOOLS, validateAgainstSchema } from "../../worker/src/mcp-tools";
import { SESSION_COOKIE } from "../../worker/src/session";
import { createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const A = "hermes-local";
const B = "dokploy-01";
const ACTION_ID = "0f0e0d0c-0b0a-4908-8706-050403020100";

async function seedKey(h: Harness, scopes: AgentKeyScope[], opts: { kind?: AgentKeyKind; buildingIds?: string[] | null } = {}): Promise<{ id: string; secret: string }> {
  const minted = await mintAgentKey({ worldId: "demo", name: "agente", kind: opts.kind ?? "mcp", scopes, buildingIds: opts.buildingIds ?? null, expiresInDays: 30, createdBy: "steve" }, Date.now());
  expect(await new D1AgentKeyRepository(h.env.DB).insertIfBelowLimit(minted.row, new Date(0).toISOString(), 1000)).toBe(true);
  return { id: minted.row.id, secret: minted.secret };
}

interface ToolReply {
  status: number;
  error?: { code: number; message: string };
  isError?: boolean;
  text: string;
  structured?: unknown;
  raw: string;
}

async function rpc(h: Harness, secret: string, method: string, params?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown>; raw: string; res: Response }> {
  const res = await h.request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
  });
  const raw = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: res.status, body, raw, res };
}

async function call(h: Harness, secret: string, name: string, args?: unknown): Promise<ToolReply> {
  const { status, body, raw } = await rpc(h, secret, "tools/call", args === undefined ? { name } : { name, arguments: args });
  const result = body["result"] as { content?: Array<{ type: string; text: string }>; isError?: boolean; structuredContent?: unknown } | undefined;
  const reply: ToolReply = { status, text: result?.content?.[0]?.text ?? "", raw };
  if (body["error"] !== undefined) reply.error = body["error"] as { code: number; message: string };
  if (result?.isError !== undefined) reply.isError = result.isError;
  if (result?.structuredContent !== undefined) reply.structured = result.structuredContent;
  return reply;
}

async function listNames(h: Harness, secret: string): Promise<string[]> {
  const { body } = await rpc(h, secret, "tools/list");
  return ((body["result"] as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name).sort();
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

function onlineConnector(h: Harness, building: string): void {
  h.d1.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, secret_hash, terminal_enabled, created_at) VALUES (?, ?, ?, 'online', ?, 0, '2026-11-27T10:00:00.000Z')").run(`conn-${building}`, building, `th-${building}`, `sh-${building}`);
  h.d1.sql.prepare("INSERT OR REPLACE INTO server_capabilities (building_id, allow_actions, package_manager, clamav, updated_at) VALUES (?, 1, 'apt', 1, '2026-11-27T10:00:00.000Z')").run(building);
}

function count(h: Harness, table: string, where = "1 = 1"): number {
  return Number(h.d1.sql.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).all()[0]?.["n"]);
}

const WATCHED = ["buildings", "floors", "agents", "connectors", "connector_tokens", "server_actions", "server_settings", "agent_keys", "agent_key_pty_grants"];
const snapshot = (h: Harness): Record<string, number> => Object.fromEntries(WATCHED.map((t) => [t, count(h, t)]));

/** Nombre del servidor (lo que exige `confirm`). */
function nameOf(h: Harness, id: string): string {
  return String(h.d1.sql.prepare("SELECT name FROM buildings WHERE id = ?").all(id)[0]?.["name"]);
}

beforeEach(() => {
  keyRequestLimiter.reset();
  keyRejectAuditLimiter.reset();
  unknownKeyRejectAuditLimiter.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* Matriz herramienta × alcance                                        */
/* ------------------------------------------------------------------ */

/**
 * TODAS las herramientas con su alcance, escritas a mano. Una herramienta nueva (o un cambio de
 * alcance) hace fallar la primera prueba hasta que alguien la clasifique aquí a propósito.
 */
const EXPECTED: Record<string, AgentKeyScope> = {
  get_world: "read",
  get_server_admin: "read",
  list_processes: "read",
  get_action: "read",
  list_notifications: "read",
  storage_audit: "read",
  storage_list: "read",
  run_action: "actions",
  storage_read: "actions",
  storage_text: "actions",
  storage_write: "files:write",
  storage_remove: "files:write",
  get_audit: "audit",
  readonly_exec: "terminal:readonly",
  pty_open: "terminal:pty",
  pty_write: "terminal:pty",
  pty_read: "terminal:pty",
  pty_close: "terminal:pty",
  list_delegation_targets: "tasks:delegate",
  delegate_task: "tasks:delegate",
  get_delegated_task: "tasks:delegate",
};

/** Una llamada VÁLIDA por herramienta (la matriz comprueba que el alcance, y solo él, la abre). */
function validArgs(h: Harness): Record<string, Record<string, unknown>> {
  return {
    get_world: {},
    get_server_admin: { serverId: B },
    list_processes: { serverId: B },
    get_action: { serverId: B, actionId: ACTION_ID },
    list_notifications: { unread: true, limit: 5 },
    storage_audit: { serverId: B },
    storage_list: { serverId: B, path: "/srv" },
    run_action: { serverId: B, action: "reboot", confirm: nameOf(h, B) },
    storage_read: { serverId: B, path: "/srv/a.txt" },
    storage_text: { serverId: B, path: "/srv/a.txt" },
    storage_write: { serverId: B, path: "/srv/a.txt", base64: "eA==", confirm: nameOf(h, B) },
    storage_remove: { serverId: B, paths: ["/srv/a.txt"], confirm: nameOf(h, B) },
    get_audit: { serverId: B, limit: 5 },
    readonly_exec: { serverId: B, command: "uptime" },
    pty_open: { serverId: B },
    pty_write: { serverId: B, sessionId: ACTION_ID, input: "id\r" },
    pty_read: { serverId: B, sessionId: ACTION_ID, cursor: 0, waitMs: 0 },
    pty_close: { serverId: B, sessionId: ACTION_ID },
    list_delegation_targets: { profile: "default" },
    delegate_task: { target: "auto", title: "Informe", instructions: "Resume los errores de hoy" },
    get_delegated_task: { taskId: ACTION_ID },
  };
}

describe("matriz herramienta × alcance", () => {
  it("toda herramienta tiene un alcance clasificado y despacha solo a rutas de la tabla de claves que ese alcance abre", () => {
    expect(Object.fromEntries(MCP_TOOLS.map((t) => [t.name, t.scope]))).toEqual(EXPECTED);
    expect(new Set(MCP_TOOLS.map((t) => t.name)).size).toBe(MCP_TOOLS.length);
    for (const tool of MCP_TOOLS) {
      expect(AGENT_KEY_SCOPES, tool.name).toContain(tool.scope);
      expect(tool.routes.length, tool.name).toBeGreaterThan(0);
      for (const route of tool.routes) {
        const rule = KEY_ROUTE_RULES.find((r) => r.method === route.method && r.template === route.template);
        expect(rule, `${tool.name} → ${route.method} ${route.template}`).toBeDefined();
        expect(rule?.scopes, `${tool.name} → ${route.template}`).toContain(tool.scope);
      }
    }
    // Entrega 3: las herramientas de terminal son exactamente estas cinco, cada una con su alcance.
    expect(MCP_TOOLS.filter((t) => /pty|terminal|exec|shell/i.test(t.name)).map((t) => t.name).sort()).toEqual(["pty_close", "pty_open", "pty_read", "pty_write", "readonly_exec"]);
    expect(MCP_TOOLS.filter((t) => t.scope === "terminal:readonly").map((t) => t.name)).toEqual(["readonly_exec"]);
    expect(MCP_TOOLS.filter((t) => t.scope === "terminal:pty").map((t) => t.name).sort()).toEqual(["pty_close", "pty_open", "pty_read", "pty_write"]);
    // Ninguna herramienta de terminal admite `confirm` ni nada que supla la concesión humana.
    for (const tool of MCP_TOOLS.filter((t) => t.scope === "terminal:readonly" || t.scope === "terminal:pty")) {
      expect(Object.keys(tool.inputSchema.properties).filter((p) => /confirm|grant|mode|enable/i.test(p)), tool.name).toEqual([]);
    }
  });

  it("tools/list: nombres estables, esquema estricto, descripción y anotaciones coherentes", async () => {
    const h = await createHarness();
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const { body } = await rpc(h, key.secret, "tools/list");
    const tools = (body["result"] as { tools: Array<{ name: string; description: string; inputSchema: { type: string; additionalProperties: unknown; properties: Record<string, unknown> }; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }> }).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z_]{1,64}$/);
      expect(tool.description.length, tool.name).toBeGreaterThan(20);
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      expect(typeof tool.annotations.readOnlyHint, tool.name).toBe("boolean");
      expect(tool.annotations.readOnlyHint && tool.annotations.destructiveHint, tool.name).toBe(false);
    }
    const readOnly = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort();
    expect(readOnly).toEqual(["get_action", "get_audit", "get_delegated_task", "get_server_admin", "get_world", "list_delegation_targets", "list_notifications", "list_processes", "pty_read", "readonly_exec", "storage_audit", "storage_list", "storage_read", "storage_text"]);
    expect(tools.filter((t) => t.annotations.destructiveHint).map((t) => t.name).sort()).toEqual(["pty_open", "pty_write", "run_action", "storage_remove", "storage_write"]);
    // Los objetos anidados también son cerrados.
    const nested = JSON.stringify(tools).match(/"type":"object"/g)?.length ?? 0;
    expect(JSON.stringify(tools).match(/"additionalProperties":false/g)?.length ?? 0).toBe(nested);
    expect(JSON.stringify(tools)).not.toMatch(/"default"/);
  });

  it.each(AGENT_KEY_SCOPES.map((s): [AgentKeyScope] => [s]))("clave con solo %s: tools/list y tools/call abren exactamente sus herramientas", async (scope) => {
    const h = await createHarness();
    const key = await seedKey(h, [scope]);
    // terminal:pty no basta por sí solo: escribir exige además la concesión humana del servidor.
    if (scope === "terminal:pty") h.d1.sql.prepare("INSERT INTO agent_key_pty_grants (key_id, building_id, granted_by, granted_at) VALUES (?, ?, 'steve', '2026-12-10T00:00:00.000Z')").run(key.id, B);
    const mine = Object.keys(EXPECTED).filter((n) => EXPECTED[n] === scope).sort();
    expect(await listNames(h, key.secret)).toEqual(mine);

    const before = snapshot(h);
    const args = validArgs(h);
    for (const name of Object.keys(EXPECTED).filter((n) => EXPECTED[n] !== scope)) {
      const reply = await call(h, key.secret, name, args[name]);
      expect(reply.status, name).toBe(200);
      expect(reply.error?.code, name).toBe(-32602);
      expect(reply.isError, name).toBeUndefined();
    }
    // Lo que no está en su alcance no llegó al objeto, ni a la base, ni a la auditoría de acciones.
    expect(h.room.calls).toEqual({});
    expect(h.room.forwarded).toHaveLength(0);
    expect(snapshot(h)).toEqual(before);
    expect(count(h, "audit_log", "kind = 'action.request'")).toBe(0);

    for (const name of mine) {
      const reply = await call(h, key.secret, name, args[name]);
      expect(reply.error, name).toBeUndefined();
      // Autorizada: si falla es por el estado del servidor (connector sin conexión, acción inexistente), nunca por permisos.
      expect(reply.text, name).not.toMatch(/^Error (401|403|429)/);
    }
  });

  it("clave con todos los alcances: ve todas; con los de terminal, solo las cinco de terminal", async () => {
    const h = await createHarness();
    expect(await listNames(h, (await seedKey(h, [...AGENT_KEY_SCOPES])).secret)).toEqual(Object.keys(EXPECTED).sort());
    expect(await listNames(h, (await seedKey(h, ["terminal:readonly", "terminal:pty"])).secret)).toEqual(["pty_close", "pty_open", "pty_read", "pty_write", "readonly_exec"]);
    expect(await listNames(h, (await seedKey(h, ["terminal:readonly"])).secret)).toEqual(["readonly_exec"]);
    expect(await listNames(h, (await seedKey(h, ["read", "actions", "files:write", "audit"])).secret).then((names) => names.filter((n) => /pty|exec/.test(n)))).toEqual([]);
  });

  it("con solo `actions`, storage_write y storage_remove no existen; con solo `files:write`, son las únicas", async () => {
    const h = await createHarness();
    onlineConnector(h, B);
    const actions = await seedKey(h, ["actions"]);
    expect(await listNames(h, actions.secret)).toEqual(["run_action", "storage_read", "storage_text"]);
    const confirm = nameOf(h, B);
    for (const [name, args] of [["storage_write", { serverId: B, path: "/srv/a", base64: "eA==", confirm }], ["storage_remove", { serverId: B, paths: ["/srv/a"], confirm }]] as const) {
      const reply = await call(h, actions.secret, name, args);
      expect(reply.error?.code, name).toBe(-32602);
    }
    expect(h.room.calls).toEqual({});
    expect(count(h, "audit_log", "kind = 'action.request'")).toBe(0);
    const writer = await seedKey(h, ["files:write"]);
    expect(await listNames(h, writer.secret)).toEqual(["storage_remove", "storage_write"]);
    const written = await call(h, writer.secret, "storage_write", { serverId: B, path: "/srv/a", base64: "eA==", confirm });
    expect(written.error).toBeUndefined();
    expect(written.text).not.toMatch(/^Error (401|403)/);
    expect(count(h, "audit_log", "kind = 'action.request'")).toBe(1);
  });

  it("run_action sigue el refinado de REST: con solo `actions`, proc.list (lectura) se deniega", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["actions"]);
    const reply = await call(h, key.secret, "run_action", { serverId: B, action: "proc.list" });
    expect(reply.isError).toBe(true);
    expect(reply.text).toBe("Error 403: La clave no tiene el alcance necesario (read)");
    expect(h.room.calls).toEqual({});
  });
});

/* ------------------------------------------------------------------ */
/* Uso legítimo y equivalencia con REST                                */
/* ------------------------------------------------------------------ */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;
const normalize = (text: string): string => text.replace(UUID, "<uuid>").replace(ISO, "<iso>");

async function auditRows(h: Harness, keyId: string): Promise<string[]> {
  const cookie = await login(h);
  const res = await h.request(`${ORIGIN}/api/audit?limit=200`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as Array<{ kind: string; actor: string; buildingId: string; mode: string | null; detail: string | null }>)
    .filter((e) => e.actor === `key:${keyId}`)
    .map((e) => normalize(`${e.kind}|${e.buildingId}|${e.mode}|${e.detail}`));
}

describe("equivalencia: la herramienta devuelve lo mismo que su ruta REST y deja la misma auditoría", () => {
  const cases: Array<{ tool: string; args: (h: Harness) => Record<string, unknown>; method: string; path: string; body?: (h: Harness) => unknown; audited: boolean }> = [
    { tool: "get_world", args: () => ({}), method: "GET", path: "/api/world", audited: false },
    { tool: "get_server_admin", args: () => ({ serverId: B }), method: "GET", path: `/api/buildings/${B}/admin`, audited: false },
    { tool: "run_action", args: () => ({ serverId: B, action: "updates.check" }), method: "POST", path: `/api/buildings/${B}/actions`, body: () => ({ action: "updates.check" }), audited: true },
    { tool: "run_action", args: (h) => ({ serverId: B, action: "proc.signal", args: { pid: 4242, signal: "TERM" }, confirm: nameOf(h, B) }), method: "POST", path: `/api/buildings/${B}/actions`, body: (h) => ({ action: "proc.signal", args: { pid: 4242, signal: "TERM" }, confirm: nameOf(h, B) }), audited: true },
    { tool: "storage_read", args: () => ({ serverId: B, path: "/srv/a.txt" }), method: "POST", path: `/api/buildings/${B}/storage`, body: () => ({ op: "read", path: "/srv/a.txt" }), audited: true },
    { tool: "storage_write", args: (h) => ({ serverId: B, path: "/srv/a.txt", base64: "eA==", backup: true, confirm: nameOf(h, B) }), method: "POST", path: `/api/buildings/${B}/storage`, body: (h) => ({ op: "write", path: "/srv/a.txt", base64: "eA==", backup: true, confirm: nameOf(h, B) }), audited: true },
    { tool: "get_audit", args: () => ({ serverId: B, limit: 10 }), method: "GET", path: `/api/audit?buildingId=${B}&limit=10`, audited: false },
  ];

  it.each(cases)("$tool $path", async (c) => {
    const scopes: AgentKeyScope[] = ["read", "actions", "files:write", "audit"];
    // Dos instalaciones idénticas: una clave `api` por REST y una clave `mcp` por la herramienta.
    const restH = await createHarness();
    onlineConnector(restH, B);
    const apiKey = await seedKey(restH, scopes, { kind: "api" });
    const body = c.body?.(restH);
    const rest = await restH.request(`${ORIGIN}${c.path}`, {
      method: c.method,
      headers: { Authorization: `Bearer ${apiKey.secret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(rest.status).toBeLessThan(300);
    const restText = JSON.stringify(await rest.json());

    const mcpH = await createHarness();
    onlineConnector(mcpH, B);
    const mcpKey = await seedKey(mcpH, scopes);
    const reply = await call(mcpH, mcpKey.secret, c.tool, c.args(mcpH));
    expect(reply.isError).toBe(false);
    expect(normalize(reply.text)).toBe(normalize(restText));
    // El bloque de texto es JSON compacto y, si es un objeto, coincide con structuredContent.
    expect(reply.text).toBe(JSON.stringify(JSON.parse(reply.text)));
    if (!Array.isArray(JSON.parse(reply.text))) expect(reply.structured).toEqual(JSON.parse(reply.text));

    // Mismo efecto en el objeto y en la base, y la misma fila de auditoría con actor key:<id>.
    expect(normalize(JSON.stringify(mcpH.room.calls))).toBe(normalize(JSON.stringify(restH.room.calls)));
    expect(snapshot(mcpH)).toEqual(snapshot(restH));
    const restAudit = await auditRows(restH, apiKey.id);
    const mcpAudit = await auditRows(mcpH, mcpKey.id);
    expect(mcpAudit).toEqual(restAudit);
    expect(mcpAudit.length).toBe(c.audited ? 1 : 0);
  });

  it("list_processes pide la lista al connector y devuelve los procesos medidos", async () => {
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    const reply = await call(h, key.secret, "list_processes", { serverId: B });
    expect(reply.isError).toBe(false);
    expect(JSON.parse(reply.text)).toEqual({ serverId: B, processes: null });
    expect(h.room.calls["requestProcesses"]).toEqual([[B]]);
    expect(h.room.calls["getProcesses"]).toEqual([[B]]);
    expect(count(h, "server_actions")).toBe(0);
  });

  it("get_action devuelve la acción registrada; list_notifications pasa los filtros", async () => {
    const h = await createHarness();
    h.d1.sql.prepare("INSERT INTO server_actions (id, building_id, action, args, status, requested_at, finished_at, summary) VALUES (?, ?, 'updates.check', NULL, 'ok', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', 'hecho')").run(ACTION_ID, B);
    const key = await seedKey(h, ["read"]);
    const action = await call(h, key.secret, "get_action", { serverId: B, actionId: ACTION_ID });
    expect(JSON.parse(action.text)).toMatchObject({ id: ACTION_ID, buildingId: B, status: "ok", summary: "hecho" });
    const missing = await call(h, key.secret, "get_action", { serverId: A, actionId: ACTION_ID });
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/^Error 404: /);
    const notifications = await call(h, key.secret, "list_notifications", { unread: true, limit: 3 });
    expect(notifications.isError).toBe(false);
    expect(notifications.structured).toEqual(JSON.parse(notifications.text));
  });
});

/* ------------------------------------------------------------------ */
/* Ataques                                                             */
/* ------------------------------------------------------------------ */

describe("ataques", () => {
  it("clave de otro servidor: run_action, storage_* y get_audit del servidor ajeno → error sin efecto", async () => {
    const h = await createHarness();
    onlineConnector(h, B);
    const key = await seedKey(h, ["read", "actions", "files:write", "audit"], { buildingIds: [A] });
    const confirm = nameOf(h, B);
    const attempts: Array<[string, Record<string, unknown>]> = [
      ["run_action", { serverId: B, action: "reboot", confirm }],
      ["run_action", { serverId: B, action: "updates.check" }],
      ["list_processes", { serverId: B }],
      ["get_server_admin", { serverId: B }],
      ["get_action", { serverId: B, actionId: ACTION_ID }],
      ["storage_audit", { serverId: B }],
      ["storage_list", { serverId: B, path: "/srv" }],
      ["storage_read", { serverId: B, path: "/etc/shadow" }],
      ["storage_text", { serverId: B, path: "/etc/shadow" }],
      ["storage_write", { serverId: B, path: "/srv/a", base64: "eA==", confirm }],
      ["storage_remove", { serverId: B, paths: ["/srv/a"], confirm }],
      ["get_audit", { serverId: B }],
      ["get_audit", { serverId: "_auth" }],
      ["get_audit", {}],
    ];
    for (const [name, args] of attempts) {
      const reply = await call(h, key.secret, name, args);
      expect(reply.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(reply.text, name).toMatch(/^Error 403: La clave no tiene acceso/);
    }
    expect(h.room.calls).toEqual({});
    expect(count(h, "server_actions")).toBe(0);
    expect(count(h, "audit_log", "kind = 'action.request'")).toBe(0);
    // Su propio servidor sí.
    expect((await call(h, key.secret, "get_server_admin", { serverId: A })).isError).toBe(false);
    expect((await call(h, key.secret, "get_audit", { serverId: A })).isError).toBe(false);
  });

  it("run_action confirmada sin `confirm`, con el id o con otro nombre → error; nada se registra ni se despacha", async () => {
    const h = await createHarness();
    onlineConnector(h, B);
    const key = await seedKey(h, ["read", "actions", "files:write"]);
    // El nombre del servidor NO es su id: confirmar con el id no vale.
    h.d1.sql.prepare("UPDATE buildings SET name = 'Dokploy Producción' WHERE id = ?").run(B);
    const name = nameOf(h, B);
    expect(name).not.toBe(B);
    for (const action of ["updates.apply", "reboot", "shutdown", "connector.update", "clamav.install", "cache.clean"]) {
      for (const confirm of [undefined, B, `${name} `, name.toUpperCase(), "otro"]) {
        const reply = await call(h, key.secret, "run_action", { serverId: B, action, ...(confirm === undefined ? {} : { confirm }) });
        expect(reply.isError, `${action} ${String(confirm)}`).toBe(true);
        expect(reply.text).toBe("Error 422: Escribe el nombre del servidor para confirmar la acción");
      }
    }
    for (const confirm of [undefined, B, "otro"]) {
      const signal = await call(h, key.secret, "run_action", { serverId: B, action: "proc.signal", args: { pid: 4242, signal: "KILL" }, ...(confirm === undefined ? {} : { confirm }) });
      expect(signal.isError).toBe(true);
    }
    // Las herramientas de almacenamiento que modifican exigen `confirm` en el propio esquema.
    expect((await call(h, key.secret, "storage_write", { serverId: B, path: "/srv/a", base64: "eA==" })).text).toMatch(/Falta el campo obligatorio arguments\.confirm/);
    expect((await call(h, key.secret, "storage_remove", { serverId: B, paths: ["/srv/a"] })).text).toMatch(/Falta el campo obligatorio arguments\.confirm/);
    expect((await call(h, key.secret, "storage_write", { serverId: B, path: "/srv/a", base64: "eA==", confirm: B })).text).toMatch(/^Error 422: /);
    expect((await call(h, key.secret, "storage_remove", { serverId: B, paths: ["/srv/a"], confirm: B })).text).toMatch(/^Error 422: /);
    expect(h.room.calls).toEqual({});
    expect(count(h, "server_actions")).toBe(0);
    expect(count(h, "audit_log", "kind = 'action.request'")).toBe(0);
    // Con el nombre exacto, sí.
    const ok = await call(h, key.secret, "run_action", { serverId: B, action: "reboot", confirm: name });
    expect(ok.isError).toBe(false);
    expect(h.room.calls["dispatchAction"]).toHaveLength(1);
  });

  it("argumentos extra, de tipo incorrecto o fuera de rango → error de herramienta sin efecto", async () => {
    const h = await createHarness();
    onlineConnector(h, B);
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const confirm = nameOf(h, B);
    const bad: Array<[string, unknown]> = [
      ["get_world", { serverId: B }],
      ["get_world", { extra: 1 }],
      ["get_server_admin", {}],
      ["get_server_admin", { serverId: 7 }],
      ["get_server_admin", { serverId: [B] }],
      ["get_server_admin", { serverId: B, buildingId: A }],
      ["get_server_admin", { serverId: "Dokploy-01" }],
      ["get_action", { serverId: B, actionId: "../../keys" }],
      ["list_notifications", { limit: "50" }],
      ["list_notifications", { limit: 0 }],
      ["list_notifications", { limit: 1.5 }],
      ["list_notifications", { unread: "true" }],
      ["run_action", { serverId: B, action: "rm -rf /" }],
      ["run_action", { serverId: B, action: ["reboot"], confirm }],
      ["run_action", { serverId: B, action: "reboot", confirm: true }],
      ["run_action", { serverId: B, action: "reboot", confirm, force: true }],
      ["run_action", { serverId: B, action: "proc.signal", args: { pid: "1", signal: "KILL" }, confirm }],
      ["run_action", { serverId: B, action: "proc.signal", args: { pid: 1, signal: "KILL" }, confirm }],
      ["run_action", { serverId: B, action: "proc.signal", args: { pid: 4242, signal: "STOP" }, confirm }],
      ["run_action", { serverId: B, action: "proc.signal", args: { pid: 4242, signal: "KILL", cmd: "sh" }, confirm }],
      ["run_action", { serverId: B, action: "reboot", args: { pid: 4242 }, confirm }],
      ["run_action", { serverId: B, action: "av.scan", args: { paths: ["../etc"] } }],
      ["storage_list", { serverId: B, path: "srv" }],
      ["storage_read", { serverId: B, path: "/srv/../etc/shadow" }],
      ["storage_read", { serverId: B, path: "/srv/a", op: "write" }],
      ["storage_write", { serverId: B, path: "/srv/a", base64: "no es base64 !!", confirm }],
      ["storage_write", { serverId: B, path: "/srv/a", base64: "eA==", confirm, backup: "si" }],
      ["storage_remove", { serverId: B, paths: [], confirm }],
      ["storage_remove", { serverId: B, paths: "/srv/a", confirm }],
      ["get_audit", { limit: 201 }],
      ["get_audit", { serverId: "_AUTH" }],
    ];
    for (const [name, args] of bad) {
      const reply = await call(h, key.secret, name, args);
      expect(reply.status, `${name} ${JSON.stringify(args)}`).toBe(200);
      expect(reply.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(reply.text, name).toMatch(/^(Argumentos no válidos: |Error 4(00|22): )/);
    }
    expect(h.room.calls).toEqual({});
    expect(count(h, "server_actions")).toBe(0);
    expect(count(h, "audit_log", "kind = 'action.request'")).toBe(0);
  });

  it("lo vetado a las claves no se alcanza por MCP con ningún nombre de herramienta ni argumento", async () => {
    const h = await createHarness();
    h.d1.sql.prepare("INSERT INTO connectors (id, building_id, token_hash, status, secret_hash, terminal_enabled, created_at) VALUES ('conn-1', ?, 'h', 'online', 'sh', 0, '2026-11-27T10:00:00.000Z')").run(B);
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const before = snapshot(h);
    const invented = [
      "create_key", "list_keys", "revoke_key", "grant_pty", "mint_connector_token", "connector_token", "revoke_connector", "enable_pty", "set_terminal",
      "create_server", "create_building", "update_building", "delete_building", "create_floor", "create_agent", "move_agent", "export_world", "export",
      "ingest_metrics", "update_settings", "mark_notifications_read", "pty_resize", "pty_list", "pty_grant", "pty_attach", "list_sessions", "shell", "run_command", "terminal", "exec",
      "POST /api/keys", "/api/keys", "../api/keys", "get_world/../../api/keys", "GET_WORLD", "get_world ", "__proto__", "constructor", "toString", "",
    ];
    for (const name of invented) {
      const reply = await call(h, key.secret, name, { name: "otra", kind: "api", scopes: ["read"], buildingIds: null, buildingId: B, enabled: true });
      expect(reply.error?.code, name).toBe(-32602);
    }
    // Intentos de desviar la ruta interna con los argumentos de herramientas reales.
    const confirm = nameOf(h, B);
    const detours: Array<[string, unknown]> = [
      ["get_server_admin", { serverId: "../keys" }],
      ["get_server_admin", { serverId: `${B}/../../keys` }],
      ["get_server_admin", { serverId: `${B}/terminal` }],
      ["get_server_admin", { serverId: "..%2F..%2Fkeys" }],
      ["get_server_admin", { serverId: `${B}?x=1` }],
      ["get_server_admin", { serverId: `${B}#` }],
      ["get_action", { serverId: B, actionId: "x/../../../keys" }],
      ["get_action", { serverId: B, actionId: "..%2F..%2Fterminal" }],
      ["get_action", { serverId: B, actionId: "a?b" }],
      ["get_audit", { serverId: "x&limit=200" }],
      ["run_action", { serverId: B, action: "reboot", confirm, path: "/api/keys", method: "POST", url: "/api/connectors/token" }],
      ["run_action", { serverId: `${B}/terminal`, action: "reboot", confirm }],
      ["storage_write", { serverId: "../../connectors/token", path: "/srv/a", base64: "eA==", confirm }],
      ["get_world", { path: "/api/export" }],
    ];
    for (const [name, args] of detours) {
      const reply = await call(h, key.secret, name, args);
      expect(reply.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(reply.text, name).toMatch(/^Argumentos no válidos: /);
    }
    expect(snapshot(h)).toEqual(before);
    expect(h.room.calls).toEqual({});
    expect(h.room.forwarded).toHaveLength(0);
    expect(h.d1.sql.prepare("SELECT terminal_enabled FROM connectors WHERE id = 'conn-1'").all()).toEqual([{ terminal_enabled: 0 }]);
    expect(count(h, "audit_log", "kind IN ('key.create', 'key.revoke', 'key.pty.grant', 'terminal.toggle', 'terminal.open', 'building.delete')")).toBe(0);
  });

  it("el despacho interno no se puede falsificar desde fuera con cabeceras", async () => {
    const h = await createHarness();
    const mcp = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const forged: Record<string, string> = {
      "X-AC-Internal": "1",
      "X-AC-Route": "mcp",
      "X-AC-Actor": `key:${mcp.id}`,
      "X-AC-Key-Id": mcp.id,
      "X-AC-Key-Scopes": "read,actions,audit",
      "X-AC-Client": "web",
      "X-MCP-Internal": "true",
      "X-Forwarded-For": "127.0.0.1",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      "Mcp-Session-Id": "interno",
    };
    // Sin credencial, las cabeceras no conceden nada.
    expect((await h.request(`${ORIGIN}/api/world`, { headers: forged })).status).toBe(401);
    expect((await h.request(`${ORIGIN}/api/buildings/${B}/actions`, { method: "POST", headers: { ...forged, "Content-Type": "application/json" }, body: JSON.stringify({ action: "proc.list" }) })).status).toBe(401);
    expect((await h.request(`${ORIGIN}/mcp`, { method: "POST", headers: { ...forged, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status).toBe(401);
    // Con la clave MCP directamente contra REST, tampoco: 403 por el tipo.
    expect((await h.request(`${ORIGIN}/api/world`, { headers: { ...forged, Authorization: `Bearer ${mcp.secret}` } })).status).toBe(403);
    expect((await h.request(`${ORIGIN}/api/keys`, { headers: { ...forged, Authorization: `Bearer ${mcp.secret}` } })).status).toBe(403);
    expect(h.room.calls).toEqual({});
  });

  it(`la petición ${AGENT_KEY_RATE_LIMIT_PER_MINUTE + 1} del minuto → 429, y una llamada con dos despachos internos cuenta UNA vez`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
    const h = await createHarness();
    const key = await seedKey(h, ["read"]);
    // list_processes hace DOS peticiones REST internas por llamada: si contaran, el cupo se agotaría a la mitad.
    for (let i = 0; i < AGENT_KEY_RATE_LIMIT_PER_MINUTE; i++) {
      const reply = await call(h, key.secret, "list_processes", { serverId: B });
      expect(reply.status, `llamada ${i + 1}`).toBe(200);
      expect(reply.isError, `llamada ${i + 1}`).toBe(false);
    }
    expect(h.room.calls["requestProcesses"]).toHaveLength(AGENT_KEY_RATE_LIMIT_PER_MINUTE);
    h.room.calls = {};
    vi.setSystemTime(new Date("2026-12-09T12:00:20.000Z"));
    const limited = await rpc(h, key.secret, "tools/call", { name: "get_world" });
    expect(limited.status).toBe(429);
    expect(limited.res.headers.get("Retry-After")).toBe("40");
    expect((await rpc(h, key.secret, "ping")).status).toBe(429);
    expect(h.room.calls).toEqual({});
    vi.setSystemTime(new Date("2026-12-09T12:01:00.001Z"));
    expect((await rpc(h, key.secret, "ping")).status).toBe(200);
  });

  it("los errores no filtran el secreto, el hash, trazas ni rutas internas", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = await createHarness();
    onlineConnector(h, B);
    const key = await seedKey(h, [...AGENT_KEY_SCOPES]);
    const hash = String(h.d1.sql.prepare("SELECT secret_hash FROM agent_keys WHERE id = ?").all(key.id)[0]?.["secret_hash"]);
    const outputs: string[] = [];
    outputs.push((await call(h, key.secret, "nope")).raw);
    outputs.push((await call(h, key.secret, "get_server_admin", { serverId: "../keys" })).raw);
    outputs.push((await call(h, key.secret, "get_server_admin", { serverId: "no-existe" })).raw);
    outputs.push((await call(h, key.secret, "run_action", { serverId: B, action: "reboot" })).raw);
    outputs.push((await call(h, key.secret, "storage_read", { serverId: B, path: "/srv/a", [key.secret]: 1 })).raw);
    // Fallo interno del manejador REST: la herramienta devuelve el mensaje genérico.
    (h.env.WORLD_ROOM as unknown as { get: () => unknown }).get = () => {
      throw new Error("fallo interno en /srv/app/worker/src/world-do.ts:42");
    };
    const crashed = await call(h, key.secret, "get_world");
    expect(crashed.isError).toBe(true);
    expect(crashed.text).toBe("Error 500: Error interno");
    outputs.push(crashed.raw);
    const everything = outputs.join("\n");
    expect(everything).not.toContain(key.secret);
    expect(everything).not.toContain(key.secret.slice(14));
    expect(everything).not.toContain(hash);
    expect(everything).not.toMatch(/secret_hash|secretHash|world-do|\.ts\b|\bat \w+ \(|\/api\//);
  });
});

/* ------------------------------------------------------------------ */
/* Validador de esquemas                                               */
/* ------------------------------------------------------------------ */

describe("validateAgainstSchema", () => {
  it("objetos cerrados, obligatorios, tipos exactos y sin conversión", () => {
    const schema = { type: "object", properties: { id: { type: "string", pattern: "^[a-z]+$" }, n: { type: "integer", minimum: 1, maximum: 3 }, on: { type: "boolean" } }, required: ["id"], additionalProperties: false } as const;
    expect(validateAgainstSchema(schema, { id: "abc", n: 2, on: false })).toBeNull();
    expect(validateAgainstSchema(schema, {})).toMatch(/obligatorio/);
    expect(validateAgainstSchema(schema, { id: "abc", otro: 1 })).toMatch(/no admite/);
    expect(validateAgainstSchema(schema, { id: "ABC" })).toMatch(/formato/);
    expect(validateAgainstSchema(schema, { id: "abc", n: "2" })).toMatch(/entero/);
    expect(validateAgainstSchema(schema, { id: "abc", n: 4 })).toMatch(/máximo/);
    expect(validateAgainstSchema(schema, { id: "abc", on: 1 })).toMatch(/true o false/);
    expect(validateAgainstSchema(schema, [])).toMatch(/objeto/);
    expect(validateAgainstSchema(schema, null)).toMatch(/objeto/);
    // Un campo heredado del prototipo no cuenta como presente ni como admitido.
    expect(validateAgainstSchema(schema, JSON.parse('{"id":"abc","__proto__":{"n":2}}'))).toMatch(/no admite/);
    expect(validateAgainstSchema(schema, JSON.parse('{"id":"abc","constructor":1}'))).toMatch(/no admite/);
  });
});
