// Endurecimiento tras la verificación independiente T18 (avisos 1–3), contra la app REAL del
// Worker con D1 sobre SQLite real:
//   - el límite de intentos es EXACTO también con peticiones en paralelo,
//   - cerrar sesión invalida la cookie en el servidor (no solo la borra del navegador),
//   - /api/audit muestra los eventos de sesión y los de servidores ya borrados.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE } from "../../worker/src/session";
import { createHarness, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const NOW_MS = Date.UTC(2026, 10, 26, 12, 0, 0);
const good = { username: "steve", password: "una-clave-larga-1" };
const bad = { username: "steve", password: "equivocada-1234" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW_MS);
});
afterEach(() => vi.useRealTimers());

function login(h: Harness, body: unknown, ip = "203.0.113.7"): Promise<Response> {
  return h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": ip },
    body: JSON.stringify(body),
  });
}

function cookieOf(res: Response): string {
  const match = /ac_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "");
  if (!match?.[1]) throw new Error("sin cookie de sesión");
  return match[1];
}

const withCookie = (value: string): RequestInit => ({ headers: { Cookie: `${SESSION_COOKIE}=${value}` } });

describe("T18-1: el límite de intentos no se desborda con peticiones en paralelo", () => {
  it("50 intentos fallidos simultáneos de una IP: exactamente 5 llegan a 401, el resto 429", async () => {
    const h = await createHarness();
    const responses = await Promise.all(Array.from({ length: 50 }, () => login(h, bad)));
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(45);
    for (const r of responses.filter((r) => r.status === 429)) expect(Number(r.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("una ráfaga que incluye la contraseña correcta no da más de 5 intentos en total", async () => {
    const h = await createHarness();
    const bodies = [...Array.from({ length: 24 }, () => bad), good, ...Array.from({ length: 25 }, () => bad)];
    const responses = await Promise.all(bodies.map((b) => login(h, b)));
    // Solo 5 peticiones se evalúan (las demás son 429 sin mirar la contraseña).
    expect(responses.filter((r) => r.status !== 429)).toHaveLength(5);
  });

  it("tras el bloqueo el contador no crece sin límite y la ventana sigue siendo la del primer fallo", async () => {
    const h = await createHarness();
    await Promise.all(Array.from({ length: 30 }, () => login(h, bad)));
    const rows = h.d1.sql.prepare("SELECT failures, window_start FROM login_attempts").all();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]?.["failures"])).toBeLessThanOrEqual(6);
    expect(Number(rows[0]?.["window_start"])).toBe(NOW_MS);
  });

  it("un acierto antes del límite sigue reiniciando el contador (4 fallos + acierto + 4 fallos)", async () => {
    const h = await createHarness();
    for (let i = 0; i < 4; i++) expect((await login(h, bad)).status).toBe(401);
    expect((await login(h, good)).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login(h, bad)).status).toBe(401);
  });
});

describe("T18-2: cerrar sesión invalida la cookie robada", () => {
  it("después del logout la misma cookie ya no autentica (me, rutas de administrador)", async () => {
    const h = await createHarness();
    const cookie = cookieOf(await login(h, good));
    expect((await h.request(`${ORIGIN}/api/world`, withCookie(cookie))).status).toBe(200);

    const out = await h.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(out.status).toBe(200);

    expect((await h.request(`${ORIGIN}/api/world`, withCookie(cookie))).status).toBe(401);
    const me = await h.request(`${ORIGIN}/api/auth/me`, withCookie(cookie));
    expect(await me.json()).toEqual({ authenticated: false });
  });

  it("solo se invalida ESA sesión: otra sesión del mismo usuario sigue viva", async () => {
    const h = await createHarness();
    const a = cookieOf(await login(h, good, "198.51.100.1"));
    const b = cookieOf(await login(h, good, "198.51.100.2"));
    await h.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${a}` } });
    expect((await h.request(`${ORIGIN}/api/world`, withCookie(a))).status).toBe(401);
    expect((await h.request(`${ORIGIN}/api/world`, withCookie(b))).status).toBe(200);
  });

  it("la sesión revocada se guarda hasta su caducidad y la fila se poda después", async () => {
    const h = await createHarness();
    const cookie = cookieOf(await login(h, good));
    await h.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(h.d1.sql.prepare("SELECT sid, exp FROM revoked_sessions").all()).toHaveLength(1);
    // Pasada la caducidad, otro logout poda las filas vencidas.
    vi.setSystemTime(NOW_MS + 13 * 3600_000);
    const fresh = cookieOf(await login(h, good, "198.51.100.9"));
    await h.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${fresh}` } });
    const left = h.d1.sql.prepare("SELECT sid FROM revoked_sessions").all();
    expect(left).toHaveLength(1);
  });

  it("logout sin sesión no escribe nada en la lista de revocadas", async () => {
    const h = await createHarness();
    await h.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN } });
    expect(h.d1.sql.prepare("SELECT sid FROM revoked_sessions").all()).toEqual([]);
  });
});

describe("T18-3: /api/audit incluye eventos de sesión y de servidores borrados", () => {
  function insertAudit(h: Harness, id: string, buildingId: string, kind: string): void {
    h.d1.sql
      .prepare("INSERT INTO audit_log (id, building_id, actor, kind, created_at) VALUES (?, ?, 'steve', ?, ?)")
      .run(id, buildingId, kind, new Date(NOW_MS).toISOString());
  }

  it("la lista global trae auth.* (_auth) y building.delete de un servidor que ya no existe", async () => {
    const h = await createHarness();
    const cookie = cookieOf(await login(h, good));
    await login(h, bad, "198.51.100.5");
    insertAudit(h, "gone-1", "servidor-borrado", "building.delete");
    const res = await h.request(`${ORIGIN}/api/audit?limit=50`, withCookie(cookie));
    expect(res.status).toBe(200);
    const entries = (await res.json()) as Array<{ kind: string; buildingId: string }>;
    const kinds = entries.map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["auth.login", "auth.fail", "building.delete"]));
    expect(entries.find((e) => e.kind === "auth.login")?.buildingId).toBe("_auth");
  });

  it("buildingId=<borrado> devuelve sus filas y buildingId=_auth las de sesión", async () => {
    const h = await createHarness();
    const cookie = cookieOf(await login(h, good));
    insertAudit(h, "gone-2", "servidor-borrado", "building.delete");
    const gone = await h.request(`${ORIGIN}/api/audit?buildingId=servidor-borrado`, withCookie(cookie));
    expect(((await gone.json()) as unknown[]).length).toBe(1);
    const auth = await h.request(`${ORIGIN}/api/audit?buildingId=_auth`, withCookie(cookie));
    expect(((await auth.json()) as Array<{ kind: string }>).map((e) => e.kind)).toContain("auth.login");
  });

  it("las filas de servidores de OTRO mundo siguen sin verse", async () => {
    const h = await createHarness();
    const cookie = cookieOf(await login(h, good));
    h.d1.sql.prepare("INSERT INTO worlds (id, name, owner_id) VALUES ('otro', 'otro', 'x')").run();
    h.d1.sql
      .prepare(
        "INSERT INTO buildings (id, world_id, name, host, provider, state, facade_color, accent_color, time_of_day, position_x, position_z, created_at) VALUES ('b-otro', 'otro', 'x', 'h', 'p', 'healthy', '#000000', '#ffffff', 'day', 0, 0, 't')",
      )
      .run();
    insertAudit(h, "other-1", "b-otro", "terminal.open");
    const res = await h.request(`${ORIGIN}/api/audit?limit=50`, withCookie(cookie));
    const ids = ((await res.json()) as Array<{ id: string }>).map((e) => e.id);
    expect(ids).not.toContain("other-1");
    const direct = await h.request(`${ORIGIN}/api/audit?buildingId=b-otro`, withCookie(cookie));
    expect(await direct.json()).toEqual([]);
  });
});
