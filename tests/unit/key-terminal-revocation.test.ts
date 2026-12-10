// T33 (entrega 3): revocación EFECTIVA de las sesiones PTY de una clave (S4). Cada causa cierra el
// shell en el host (el connector recibe `session.close`), no solo rechaza la siguiente petición.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditOf, B, human, login, resetLimiters, sessionsPath, withKey } from "./key-terminal-readonly.test";
import { inputPath, openSession, outputPath, ready, type Ready } from "./key-terminal-pty.test";

const T0 = "2026-12-10T12:00:00.000Z";

beforeEach(() => {
  resetLimiters();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(T0));
});
afterEach(() => {
  vi.useRealTimers();
});

/** Dos sesiones abiertas con algo tecleado sin Enter, y el connector «limpio» para ver solo el cierre. */
async function withOpenSessions(days = 7): Promise<Ready & { sids: string[] }> {
  const r = await ready(["terminal:pty"], days);
  const sids = [await openSession(r), await openSession(r)];
  await withKey(r.h, r.key.secret, "POST", inputPath(B, sids[0] ?? ""), { input: "tail -f /var/log/syslog" });
  r.conn.clear();
  return { ...r, sids };
}

async function expectClosedInHost(r: Ready & { sids: string[] }, reason: string): Promise<void> {
  // El host recibe el cierre de CADA sesión, y nada más.
  expect(r.conn.received().sort((a, b) => String(a["sessionId"]).localeCompare(String(b["sessionId"])))).toEqual(
    [...r.sids].sort().map((sessionId) => ({ type: "session.close", sessionId })),
  );
  const audit = await auditOf(r.h, B);
  for (const sid of r.sids) {
    expect(audit.filter((a) => a.sessionId === sid).at(-1)).toMatchObject({ actor: `key:${r.key.id}`, kind: "terminal.close", mode: "pty", detail: reason });
  }
  // Lo tecleado sin Enter queda auditado al cerrar.
  expect(audit.filter((a) => a.sessionId === r.sids[0]).at(-2)).toMatchObject({ kind: "command", detail: "tail -f /var/log/syslog (sin Enter)" });
}

describe("S4: revocación efectiva de las sesiones PTY de una clave", () => {
  it("revocar la clave cierra sus sesiones en el host", async () => {
    const r = await withOpenSessions();
    const cookie = await login(r.h);
    expect((await human(r.h, cookie, "POST", `/api/keys/${r.key.id}/revoke`, {})).status).toBe(200);
    await expectClosedInHost(r, "clave revocada");
    r.conn.clear();
    // Y la clave ya no autentica: ni escribir, ni leer, ni abrir.
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, r.sids[0] ?? ""), { input: "id\r" })).status).toBe(401);
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, r.sids[0] ?? ""))).status).toBe(401);
    expect((await withKey(r.h, r.key.secret, "POST", sessionsPath(B), {})).status).toBe(401);
    expect(r.conn.received()).toEqual([]);
  });

  it("retirar la concesión de PTY de ese servidor cierra sus sesiones en el host", async () => {
    const r = await withOpenSessions();
    const cookie = await login(r.h);
    expect((await human(r.h, cookie, "PUT", `/api/keys/${r.key.id}/pty/${B}`, { enabled: false })).status).toBe(200);
    await expectClosedInHost(r, "concesión de terminal retirada");
    r.conn.clear();
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, r.sids[0] ?? ""), { input: "id\r" })).status).toBe(403);
    expect((await withKey(r.h, r.key.secret, "GET", outputPath(B, r.sids[0] ?? ""))).body).toMatchObject({ closed: true, reason: "concesión de terminal retirada" });
    expect((await withKey(r.h, r.key.secret, "POST", sessionsPath(B), {})).status).toBe(403);
    expect(r.conn.received()).toEqual([]);
  });

  it("deshabilitar la terminal completa del servidor cierra sus sesiones en el host", async () => {
    const r = await withOpenSessions();
    const cookie = await login(r.h);
    expect((await human(r.h, cookie, "PATCH", `/api/buildings/${B}/terminal`, { enabled: false })).status).toBe(200);
    await expectClosedInHost(r, "terminal completa deshabilitada");
    r.conn.clear();
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, r.sids[0] ?? ""), { input: "id\r" })).status).toBe(409);
    expect((await withKey(r.h, r.key.secret, "POST", sessionsPath(B), {})).status).toBe(409);
    expect(r.conn.received()).toEqual([]);
  });

  it("la caducidad de la clave cierra sus sesiones en el host (alarma del objeto)", async () => {
    const r = await withOpenSessions(1);
    // Aún vigente: la alarma no cierra nada.
    vi.setSystemTime(new Date(Date.parse(T0) + 5 * 60_000));
    await r.conn.emit({ type: "heartbeat" });
    await r.h.room.alarm();
    expect(r.conn.received()).toEqual([]);
    vi.setSystemTime(new Date(Date.parse(T0) + 86_400_000 + 1000));
    await r.conn.emit({ type: "heartbeat" });
    await r.h.room.alarm();
    await expectClosedInHost(r, "clave caducada");
    r.conn.clear();
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, r.sids[0] ?? ""), { input: "id\r" })).status).toBe(401);
    expect(r.conn.received()).toEqual([]);
  });

  it("si el aviso de la retirada se perdiera, la siguiente escritura cierra la sesión y no llega al shell", async () => {
    const r = await withOpenSessions();
    // La concesión desaparece de la base sin que el objeto se entere.
    r.h.d1.sql.prepare("DELETE FROM agent_key_pty_grants WHERE key_id = ?").run(r.key.id);
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, r.sids[1] ?? ""), { input: "id\r" })).status).toBe(403);
    await expectClosedInHost(r, "concesión de terminal retirada");
  });

  it("revocar otra clave, o retirar la concesión de otro servidor, no toca estas sesiones", async () => {
    const r = await withOpenSessions();
    const { seedKey } = await import("./key-terminal-readonly.test");
    const other = await seedKey(r.h, ["terminal:pty"]);
    const cookie = await login(r.h);
    expect((await human(r.h, cookie, "POST", `/api/keys/${other.id}/revoke`, {})).status).toBe(200);
    expect((await human(r.h, cookie, "PUT", `/api/keys/${r.key.id}/pty/hermes-local`, { enabled: false })).status).toBe(200);
    expect(r.conn.received()).toEqual([]);
    expect((await withKey(r.h, r.key.secret, "POST", inputPath(B, r.sids[1] ?? ""), { input: "id\r" })).status).toBe(200);
  });
});
