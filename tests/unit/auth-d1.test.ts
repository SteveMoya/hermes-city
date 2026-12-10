// Utilidades de prueba de T16 (D1 falsa sobre SQLite REAL con las migraciones reales, y un stub del
// WorldRoom que registra las llamadas) + su propia comprobación. Las importan auth-*.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { PublicWorld } from "../../src/lib/protocol";
import type { Env } from "../../worker/src/env";

// El DO importa "cloudflare:workers": la clase base guarda ctx y env como el runtime.
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

/** Lo mínimo de node:sqlite que usan las pruebas (sin @types/node: se carga dinámicamente). */
export interface SqliteDb {
  exec(sqlText: string): void;
  prepare(sqlText: string): {
    all(...params: unknown[]): Array<Record<string, unknown>>;
    run(...params: unknown[]): { changes: number | bigint };
  };
}
const sqliteModule = (await import(/* @vite-ignore */ ["node", "sqlite"].join(":"))) as { DatabaseSync: new (path: string) => SqliteDb };
export const openSqlite = (): SqliteDb => new sqliteModule.DatabaseSync(":memory:");

const MIGRATIONS = new URL("../../worker/migrations/", import.meta.url);

type Param = string | number | null;

interface Statement {
  sqlText: string;
  bind(...params: Param[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; meta: { changes: number } }>;
  run(): Promise<{ results: unknown[]; meta: { changes: number }; success: true }>;
}

export interface TestD1 {
  db: Env["DB"];
  sql: SqliteDb;
}

/** Ficheros de migración en orden (0001…). */
export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
}

/** Aplica UNA migración sobre una base ya abierta (para probar una migración sobre datos existentes). */
export function applyMigration(sql: SqliteDb, file: string): void {
  sql.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
}

/**
 * Aplica las migraciones (0001…) sobre una base SQLite en memoria. Con `before`, se detiene justo
 * antes de la primera migración cuyo nombre empiece por ese prefijo (p. ej. "0011").
 */
export function createTestD1(options: { before?: string } = {}): TestD1 {
  const sql = openSqlite();
  for (const file of migrationFiles()) {
    if (options.before !== undefined && file.slice(0, options.before.length) >= options.before) break;
    applyMigration(sql, file);
  }
  const statement = (text: string, params: Param[] = []): Statement => ({
    sqlText: text,
    bind: (...next) => statement(text, next),
    first: async <T>() => (sql.prepare(text).all(...params)[0] as T | undefined) ?? null,
    all: async <T>() => ({ results: sql.prepare(text).all(...params) as T[], meta: { changes: 0 } }),
    run: async () => {
      if (/\bRETURNING\b/i.test(text)) {
        const results = sql.prepare(text).all(...params);
        return { results, meta: { changes: results.length }, success: true as const };
      }
      const info = sql.prepare(text).run(...params);
      return { results: [], meta: { changes: Number(info.changes) }, success: true as const };
    },
  });
  const db = {
    prepare: (text: string) => statement(text),
    batch: async (statements: Statement[]) => {
      sql.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(/^\s*SELECT/i.test(s.sqlText) ? await s.all() : await s.run());
        sql.exec("COMMIT");
        return out;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { db: db as unknown as Env["DB"], sql };
}

export interface RoomStub {
  calls: Record<string, unknown[][]>;
  forwarded: Request[];
  publicWorld: PublicWorld | null;
  fetchStatus: number;
}

/** Stub del DO: registra RPC y peticiones reenviadas. */
export function createRoom(): { namespace: Env["WORLD_ROOM"]; room: RoomStub } {
  const room: RoomStub = { calls: {}, forwarded: [], publicWorld: { buildings: [] }, fetchStatus: 200 };
  const record = (name: string, args: unknown[]): void => {
    (room.calls[name] ??= []).push(args);
  };
  const stub = {
    fetch: async (request: Request) => {
      room.forwarded.push(request);
      return new Response(JSON.stringify({ stub: true }), { status: room.fetchStatus });
    },
    flushPending: async () => record("flushPending", []),
    reloadFromStore: async () => record("reloadFromStore", []),
    getSnapshot: async () => (record("getSnapshot", []), { id: "demo", name: "x", ownerId: "o", buildings: [], alerts: [] }),
    getPublicWorld: async () => (record("getPublicWorld", []), room.publicWorld),
    closeSessionSockets: async (...args: unknown[]) => record("closeSessionSockets", args),
    buildingDeleting: async (...args: unknown[]) => record("buildingDeleting", args),
    connectorRevoked: async (...args: unknown[]) => record("connectorRevoked", args),
    connectorRegistered: async (...args: unknown[]) => record("connectorRegistered", args),
    terminalToggled: async (...args: unknown[]) => record("terminalToggled", args),
    ingestMetrics: async (...args: unknown[]) => (record("ingestMetrics", args), { ok: true, at: "t" }),
    ingestAgentState: async (...args: unknown[]) => (record("ingestAgentState", args), { ok: true, at: "t" }),
    // Fase 5/7: lo mínimo para que las rutas de administración de un servidor respondan en las matrices.
    getProcesses: async (...args: unknown[]) => (record("getProcesses", args), null),
    requestProcesses: async (...args: unknown[]) => (record("requestProcesses", args), { ok: true, state: { processes: [], measuredAt: "2026-12-09T10:00:00.000Z" } }),
    requestStorage: async (...args: unknown[]) => (record("requestStorage", args), { ok: true, response: { op: "audit" } }),
    keyReadonlyExec: async (...args: unknown[]) => (record("keyReadonlyExec", args), { ok: false, status: 409, error: "El connector de este servidor no está en línea." }),
    keyPtyOpen: async (...args: unknown[]) => (record("keyPtyOpen", args), { ok: false, status: 409, error: "El connector de este servidor no está en línea." }),
    keyPtyWrite: async (...args: unknown[]) => (record("keyPtyWrite", args), { ok: false, status: 404, error: "No existe la sesión de terminal" }),
    keyPtyRead: async (...args: unknown[]) => (record("keyPtyRead", args), { ok: false, status: 404, error: "No existe la sesión de terminal" }),
    keyPtyClose: async (...args: unknown[]) => (record("keyPtyClose", args), { ok: false, status: 404, error: "No existe la sesión de terminal" }),
    keyPtyRevoked: async (...args: unknown[]) => (record("keyPtyRevoked", args), 0),
    dispatchAction: async (...args: unknown[]) => (record("dispatchAction", args), true),
    settingsChanged: async (...args: unknown[]) => record("settingsChanged", args),
  };
  const namespace = { idFromName: () => "room-id", get: () => stub } as unknown as Env["WORLD_ROOM"];
  return { namespace, room };
}

export const AES_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
export const SESSION_SECRET = "ab".repeat(32);
export const ADMIN = { ADMIN_USERNAME: "steve", ADMIN_PASSWORD: "una-clave-larga-1", SESSION_SECRET, AES_KEY };

export interface Harness {
  env: Env;
  d1: TestD1;
  room: RoomStub;
  request(path: string, init?: RequestInit): Promise<Response>;
}

export async function createHarness(vars: Partial<Env> & Record<string, string | undefined> = ADMIN): Promise<Harness> {
  const d1 = createTestD1();
  const { namespace, room } = createRoom();
  const env = { DB: d1.db, WORLD_ROOM: namespace, WORLD_ID: "demo", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ...vars } as unknown as Env;
  const app = (await import("../../worker/src/index")).default;
  return { env, d1, room, request: async (path, init = {}) => app.request(path, init, env) };
}

describe("utilidades de prueba: D1 sobre SQLite real", () => {
  it("las migraciones se aplican (incluida 0005) y el CHECK de audit_log acepta auth.*", () => {
    const { sql } = createTestD1();
    const tables = sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r: Record<string, unknown>) => r["name"]);
    expect(tables).toEqual(expect.arrayContaining(["login_attempts", "audit_log", "buildings"]));
    sql.prepare("INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES ('1', '_auth', 'x', 'auth.login', 't')").run();
    expect(() => sql.prepare("INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES ('2', '_auth', 'x', 'auth.nope', 't')").run()).toThrow();
  });
});
