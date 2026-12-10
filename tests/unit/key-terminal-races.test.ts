// Carreras de la terminal para claves de agente (fase 10, entrega 3): lo que ocurre cuando una
// revocación, un cierre o una ráfaga llegan MIENTRAS el Durable Object espera a D1. Cada caso retiene
// una respuesta de D1 ya calculada y deja pasar el otro suceso entero antes de soltarla.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEY_EXEC_MAX_CONCURRENT } from "../../src/lib/key-terminal-protocol";
import { READONLY_COMMANDS } from "../../src/lib/protocol";
import { inputPath, openSession, outputPath, ready } from "./key-terminal-pty.test";
import {
  auditOf,
  B,
  connectConnector,
  createTerminalHarness,
  execPath,
  human,
  login,
  resetLimiters,
  seedKey,
  sessionsPath,
  withKey,
  type FakeConnector,
  type TerminalHarness,
} from "./key-terminal-readonly.test";

const T0 = "2026-12-10T12:00:00.000Z";

beforeEach(() => {
  resetLimiters();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(T0));
});
afterEach(() => {
  vi.useRealTimers();
});

const types = (conn: FakeConnector): string[] => conn.received().map((m) => String(m["type"]));
const immediate = (globalThis as unknown as { setImmediate(fn: () => void): void }).setImmediate;
/** El arnés usa `crypto.subtle` real: vaciar microtareas no basta, hay que ceder al bucle de eventos. */
const settle = async (rounds = 60): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => immediate(resolve));
};
const sessionRows = (h: TerminalHarness): number => h.storage.prepare("SELECT session_id FROM key_pty_sessions").all().length;

/** Retiene la respuesta (ya calculada) de la primera consulta D1 que cumpla `match` hasta `release()`. */
function gateD1(h: TerminalHarness, match: (sql: string) => boolean): { hit: Promise<void>; release(): void } {
  const db = h.env.DB as unknown as { prepare(text: string): Record<string, unknown> };
  const original = db.prepare;
  let armed = true;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let onHit: () => void = () => undefined;
  const hit = new Promise<void>((resolve) => (onHit = resolve));
  const wrap = (statement: Record<string, unknown>, sql: string): Record<string, unknown> =>
    new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => wrap((target["bind"] as (...a: unknown[]) => Record<string, unknown>)(...args), sql);
        if (prop === "first" || prop === "all" || prop === "run") {
          return async () => {
            const result = await (target[prop] as () => Promise<unknown>)();
            if (armed && match(sql)) {
              armed = false;
              onHit();
              await gate;
            }
            return result;
          };
        }
        return target[prop as string];
      },
    });
  db.prepare = (text: string) => wrap(original.call(db, text), text);
  return { hit, release };
}

describe("apertura de PTY frente a una revocación en vuelo", () => {
  for (const cause of ["clave revocada", "concesión retirada", "terminal deshabilitada"] as const) {
    it(`${cause} mientras el objeto espera a D1: no se abre y el host no conserva un shell`, async () => {
      const r = await ready();
      const cookie = await login(r.h);
      let gate: ReturnType<typeof gateD1>;
      if (cause === "terminal deshabilitada") {
        // La ventana es la lectura de `connectors.fingerprint` (memo de --allow-pty vacío tras un desalojo).
        (r.h.room as unknown as { allowPtyMemo: Map<string, boolean> }).allowPtyMemo.clear();
        gate = gateD1(r.h, (sql) => /SELECT fingerprint FROM connectors/.test(sql));
      } else {
        gate = gateD1(r.h, (sql) => /FROM agent_key_pty_grants WHERE key_id = \? ORDER BY/.test(sql));
      }
      const opening = withKey(r.h, r.key.secret, "POST", sessionsPath(B), {});
      await gate.hit;
      const revoked =
        cause === "clave revocada"
          ? await human(r.h, cookie, "POST", `/api/keys/${r.key.id}/revoke`, {})
          : cause === "concesión retirada"
            ? await human(r.h, cookie, "PUT", `/api/keys/${r.key.id}/pty/${B}`, { enabled: false })
            : await human(r.h, cookie, "PATCH", `/api/buildings/${B}/terminal`, { enabled: false });
      expect(revoked.status).toBe(200);
      gate.release();
      const opened = await opening;

      expect(opened.status).not.toBe(201);
      expect([403, 409]).toContain(opened.status);
      // O el host no recibió nada, o todo `pty.open` va seguido de su `session.close`.
      const seen = types(r.conn);
      expect(seen.filter((t) => t === "pty.open").length).toBeLessThanOrEqual(seen.filter((t) => t === "session.close").length);
      expect((r.h.room as unknown as { keyPtys: Map<string, unknown> }).keyPtys.size).toBe(0);
      expect(sessionRows(r.h)).toBe(0);
      // Lo que se anotó como abierto queda anotado como cerrado.
      const rows = (await auditOf(r.h, B)).filter((a) => a.mode === "pty");
      expect(rows.filter((a) => a.kind === "terminal.open").length).toBe(rows.filter((a) => a.kind === "terminal.close").length);
    });
  }
});

describe("escritura en vuelo frente al cierre de la sesión", () => {
  it("el shell termina mientras se audita una línea: la sesión no revive ni la entrada llega al host", async () => {
    const r = await ready();
    const sid = await openSession(r);
    r.conn.clear();
    const gate = gateD1(r.h, (sql) => /INSERT INTO audit_log/.test(sql));
    const writing = withKey(r.h, r.key.secret, "POST", inputPath(B, sid), { input: "echo fin\r" });
    await gate.hit;
    await r.conn.emit({ type: "pty.exit", sessionId: sid, code: 0, reason: "" });
    gate.release();
    const written = await writing;

    expect(written.status).toBe(409);
    expect(types(r.conn)).not.toContain("pty.data");
    expect((r.h.room as unknown as { keyPtys: Map<string, unknown> }).keyPtys.has(sid)).toBe(false);
    expect(sessionRows(r.h)).toBe(0);
    // La sesión sigue cerrada para quien la lee.
    const read = await withKey(r.h, r.key.secret, "GET", outputPath(B, sid));
    expect(read.body["closed"]).toBe(true);
  });
});

describe("tope de comandos de solo lectura simultáneos", () => {
  it(`una ráfaga no pasa de ${KEY_EXEC_MAX_CONCURRENT} exec en el host y el resto recibe 429`, async () => {
    const h = await createTerminalHarness();
    const conn = await connectConnector(h, B, { respond: false });
    const key = await seedKey(h, ["terminal:readonly"]);
    const command = READONLY_COMMANDS[0] ?? "uptime";
    const burst = Array.from({ length: 12 }, () => withKey(h, key.secret, "POST", execPath(B), { command }));
    await settle();
    expect(types(conn).filter((t) => t === "exec").length).toBe(KEY_EXEC_MAX_CONCURRENT);
    await vi.advanceTimersByTimeAsync(31_000);
    const statuses = (await Promise.all(burst)).map((res) => res.status);
    expect(statuses.filter((s) => s === 429).length).toBe(12 - KEY_EXEC_MAX_CONCURRENT);
    expect(statuses.filter((s) => s === 504).length).toBe(KEY_EXEC_MAX_CONCURRENT);
  });
});
