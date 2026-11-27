// T16: POST /api/auth/login, /logout y GET /api/auth/me contra la app REAL del Worker (Hono) con
// D1 sobre SQLite real (migraciones reales) y un stub del WorldRoom. Cada prueba comprueba todos
// los efectos observables: estado, cabeceras, cuerpo y filas persistidas.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAuditRecord, type AuditRecord } from "../../worker/src/audit";
import { importAuditKey } from "../../worker/src/crypto";
import { hashPassword, parseSecret, SESSION_COOKIE, signSession, verifySession } from "../../worker/src/session";
import { ADMIN, AES_KEY, createHarness, SESSION_SECRET, type Harness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";
const LOGIN = `${ORIGIN}/api/auth/login`;
const NOW_MS = Date.UTC(2026, 10, 26, 12, 0, 0);
const GENERIC = { error: "Credenciales no válidas" };

function loginInit(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.7", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

const good = { username: "steve", password: "una-clave-larga-1" };

function rows(h: Harness, sqlText: string, ...params: Array<string | number>): Array<Record<string, unknown>> {
  return h.d1.sql.prepare(sqlText).all(...params);
}

async function auditRows(h: Harness): Promise<Array<{ record: AuditRecord; detail: string | null }>> {
  const key = await importAuditKey(AES_KEY);
  if (!key.ok) throw new Error("AES_KEY de prueba inválida");
  const out = [];
  for (const r of rows(h, "SELECT * FROM audit_log WHERE kind LIKE 'auth.%' ORDER BY rowid")) {
    const record: AuditRecord = {
      id: String(r["id"]),
      buildingId: String(r["building_id"]),
      sessionId: (r["session_id"] as string | null) ?? null,
      actor: String(r["actor"]),
      kind: r["kind"] as AuditRecord["kind"],
      mode: null,
      detailCiphertext: (r["detail_ciphertext"] as string | null) ?? null,
      detailIv: (r["detail_iv"] as string | null) ?? null,
      createdAt: String(r["created_at"]),
      aadVersion: Number(r["aad_version"]) as AuditRecord["aadVersion"],
    };
    out.push({ record, detail: (await openAuditRecord(key.key, record)).detail });
  }
  return out;
}

function cookieValue(res: Response): string {
  const header = res.headers.get("Set-Cookie") ?? "";
  const match = new RegExp(`^${SESSION_COOKIE}=([^;]*)`).exec(header);
  return match?.[1] ?? "";
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW_MS);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("login correcto (contraseña en claro)", () => {
  it("200 AuthState + cookie firmada con los atributos de seguridad; sin rastro de la contraseña", async () => {
    const h = await createHarness();
    const res = await h.request(LOGIN, loginInit(good));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { authenticated: boolean; username: string; expiresAt: string };
    expect(body).toEqual({ authenticated: true, username: "steve", expiresAt: new Date(NOW_MS + 12 * 3600_000).toISOString() });
    expect(res.headers.get("Cache-Control")).toBe("no-store");

    const setCookie = res.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toMatch(/^ac_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; Max-Age=43200; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
    const secret = parseSecret(SESSION_SECRET);
    const session = await verifySession(secret as Uint8Array<ArrayBuffer>, cookieValue(res), Math.floor(NOW_MS / 1000));
    expect(session).toMatchObject({ u: "steve", iat: Math.floor(NOW_MS / 1000), exp: Math.floor(NOW_MS / 1000) + 12 * 3600 });
    expect(session?.sid).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(body) + setCookie).not.toContain(good.password);
    expect(JSON.stringify(body) + setCookie).not.toContain(SESSION_SECRET);

    const audit = await auditRows(h);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.record).toMatchObject({ buildingId: "_auth", actor: "steve", kind: "auth.login", sessionId: session?.sid });
    expect(audit[0]?.detail).toMatch(/^ip=[0-9a-f]{12}$/);
    expect(JSON.stringify(audit)).not.toContain(good.password);
    expect(rows(h, "SELECT * FROM login_attempts")).toEqual([]);
  });

  it("en http://localhost la cookie va sin Secure; el resto de atributos se mantienen", async () => {
    const h = await createHarness();
    const res = await h.request("http://localhost:8790/api/auth/login", loginInit(good, { Origin: "http://localhost:8790" }));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("Set-Cookie") ?? "";
    expect(setCookie).not.toContain("Secure");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
  });

  it("cada login emite un sid distinto", async () => {
    const h = await createHarness();
    const a = cookieValue(await h.request(LOGIN, loginInit(good)));
    const b = cookieValue(await h.request(LOGIN, loginInit(good)));
    expect(a).not.toBe(b);
  });
});

describe("login con hash PBKDF2", () => {
  it("con ADMIN_PASSWORD_HASH entra con la contraseña del hash; si hay también contraseña en claro, esa NO sirve", async () => {
    const hash = await hashPassword("clave-del-hash-77", { iterations: 100_000 });
    const h = await createHarness({ ...ADMIN, ADMIN_PASSWORD_HASH: hash });
    const ok = await h.request(LOGIN, loginInit({ username: "steve", password: "clave-del-hash-77" }));
    expect(ok.status).toBe(200);
    const plain = await h.request(LOGIN, loginInit(good));
    expect(plain.status).toBe(401);
    expect(await plain.json()).toEqual(GENERIC);
    expect(plain.headers.get("Set-Cookie")).toBeNull();
  }, 30_000);

  it("un hash inválido deshabilita el login (503) aunque haya ADMIN_PASSWORD", async () => {
    const h = await createHarness({ ...ADMIN, ADMIN_PASSWORD_HASH: "pbkdf2-sha256$5$a$b" });
    const res = await h.request(LOGIN, loginInit(good));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Administración no configurada" });
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});

describe("errores genéricos: mismo cuerpo para usuario o contraseña incorrectos", () => {
  it("401 idéntico (cuerpo y cabeceras relevantes), sin cookie, y fila auth.fail sin la contraseña intentada", async () => {
    const h = await createHarness();
    const wrongPassword = await h.request(LOGIN, loginInit({ username: "steve", password: "equivocada-1234" }));
    const wrongUser = await h.request(LOGIN, loginInit({ username: "mallory", password: good.password }));
    const both = await h.request(LOGIN, loginInit({ username: "mallory", password: "equivocada-1234" }));
    for (const res of [wrongPassword, wrongUser, both]) {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(GENERIC);
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(res.headers.get("Retry-After")).toBeNull();
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    const audit = await auditRows(h);
    expect(audit.map((a) => a.record.kind)).toEqual(["auth.fail", "auth.fail", "auth.fail"]);
    for (const a of audit) {
      expect(a.record.buildingId).toBe("_auth");
      expect(a.record.actor).toBe("anónimo"); // el usuario intentado es texto del atacante: no se copia
      expect(a.detail).toMatch(/^ip=[0-9a-f]{12}$/);
    }
    const dump = JSON.stringify(rows(h, "SELECT * FROM audit_log")) + JSON.stringify(audit);
    expect(dump).not.toContain("equivocada");
    expect(dump).not.toContain("mallory");
    expect(dump).not.toContain("203.0.113.7");
  });
});

describe("peticiones mal formadas → 400", () => {
  it.each([
    ["sin cuerpo", ""],
    ["JSON inválido", "{nope"],
    ["array", "[]"],
    ["falta password", { username: "steve" }],
    ["falta username", { password: "x" }],
    ["tipos incorrectos", { username: 1, password: true }],
    ["usuario enorme", { username: "u".repeat(5000), password: "x" }],
    ["contraseña enorme", { username: "steve", password: "p".repeat(5000) }],
  ])("%s", async (_name, body) => {
    const h = await createHarness();
    const res = await h.request(LOGIN, loginInit(body));
    expect(res.status).toBe(400);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(rows(h, "SELECT * FROM login_attempts")).toEqual([]);
  });

  it("Content-Type distinto de application/json → 400 (defensa CSRF)", async () => {
    const h = await createHarness();
    const res = await h.request(LOGIN, { ...loginInit(good), headers: { "Content-Type": "text/plain", Origin: ORIGIN } });
    expect(res.status).toBe(400);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("Origin de otro sitio → 403; sin Origin (cliente que no es navegador) → permitido", async () => {
    const h = await createHarness();
    const evil = await h.request(LOGIN, loginInit(good, { Origin: "https://evil.example" }));
    expect(evil.status).toBe(403);
    expect(evil.headers.get("Set-Cookie")).toBeNull();
    expect(rows(h, "SELECT * FROM login_attempts")).toEqual([]);
    const noOrigin = await h.request(LOGIN, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(good) });
    expect(noOrigin.status).toBe(200);
  });
});

describe("límite de intentos: 5 fallos / 15 min por IP, comprobado ANTES de mirar la contraseña", () => {
  async function fail(h: Harness, ip = "203.0.113.7"): Promise<Response> {
    return h.request(LOGIN, loginInit({ username: "steve", password: "equivocada-1234" }, { "CF-Connecting-IP": ip }));
  }

  it("tras 5 fallos la IP queda bloqueada: 429 + Retry-After, incluso con la contraseña CORRECTA", async () => {
    const h = await createHarness();
    for (let i = 0; i < 5; i++) expect((await fail(h)).status).toBe(401);
    const row = rows(h, "SELECT * FROM login_attempts");
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ failures: 5, window_start: NOW_MS });
    // Solo un HMAC de la IP (64 hex), nunca la IP.
    expect(String(row[0]?.["ip_hash"])).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain("203.0.113.7");

    const locked = await h.request(LOGIN, loginInit(good));
    expect(locked.status).toBe(429);
    expect(await locked.json()).toEqual({ error: "Demasiados intentos. Inténtalo más tarde." });
    expect(Number(locked.headers.get("Retry-After"))).toBe(15 * 60);
    expect(locked.headers.get("Set-Cookie")).toBeNull();
    // No se registró éxito ni se contó otro fallo: el bloqueo no filtra si la contraseña era buena.
    const kinds = (await auditRows(h)).map((a) => a.record.kind);
    expect(kinds.filter((k) => k === "auth.login")).toEqual([]);
    expect(kinds.filter((k) => k === "auth.fail")).toHaveLength(5);
    expect(kinds.filter((k) => k === "auth.lockout")).toEqual(["auth.lockout"]);
    // El intento bloqueado satura el contador en MAX + 1 (6): no crece sin límite (T18-1).
    expect(rows(h, "SELECT failures FROM login_attempts")[0]).toMatchObject({ failures: 6 });
  });

  it("Retry-After baja con el tiempo y la ventana termina a los 15 min", async () => {
    const h = await createHarness();
    for (let i = 0; i < 5; i++) await fail(h);
    vi.setSystemTime(NOW_MS + 10 * 60_000);
    const mid = await h.request(LOGIN, loginInit(good));
    expect(mid.status).toBe(429);
    expect(Number(mid.headers.get("Retry-After"))).toBe(5 * 60);
    vi.setSystemTime(NOW_MS + 15 * 60_000);
    expect((await h.request(LOGIN, loginInit(good))).status).toBe(200);
  });

  it("otra IP no se ve afectada y un acierto solo reinicia SU contador", async () => {
    const h = await createHarness();
    for (let i = 0; i < 4; i++) await fail(h, "198.51.100.1");
    for (let i = 0; i < 3; i++) await fail(h, "198.51.100.2");
    expect(rows(h, "SELECT * FROM login_attempts")).toHaveLength(2);
    const ok = await h.request(LOGIN, loginInit(good, { "CF-Connecting-IP": "198.51.100.1" }));
    expect(ok.status).toBe(200);
    const left = rows(h, "SELECT failures FROM login_attempts");
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ failures: 3 });
    // La que falló 4 veces y acertó empieza de cero: 4 fallos más no la bloquean.
    for (let i = 0; i < 4; i++) expect((await fail(h, "198.51.100.1")).status).toBe(401);
  });

  it("sin CF-Connecting-IP todas comparten un cubo (falla del lado seguro)", async () => {
    const h = await createHarness();
    const noIp = (): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "steve", password: "equivocada-1234" }) });
    for (let i = 0; i < 5; i++) await h.request(LOGIN, noIp());
    expect((await h.request(LOGIN, noIp())).status).toBe(429);
  });

  it("los fallos de una ventana vieja no cuentan: la ventana se reinicia", async () => {
    const h = await createHarness();
    for (let i = 0; i < 4; i++) await fail(h);
    vi.setSystemTime(NOW_MS + 16 * 60_000);
    await fail(h);
    expect(rows(h, "SELECT * FROM login_attempts")[0]).toMatchObject({ failures: 1, window_start: NOW_MS + 16 * 60_000 });
  });
});

describe("configuración ausente o débil: login deshabilitado (503), nunca una puerta abierta", () => {
  it.each([
    ["sin ADMIN_*", { AES_KEY }],
    ["sin SESSION_SECRET", { ADMIN_USERNAME: "steve", ADMIN_PASSWORD: "una-clave-larga-1" }],
    ["SESSION_SECRET débil", { ...ADMIN, SESSION_SECRET: "corto" }],
    ["contraseña débil", { ...ADMIN, ADMIN_PASSWORD: "1234" }],
  ])("%s", async (_name, vars) => {
    const h = await createHarness(vars);
    const res = await h.request(LOGIN, loginInit(good));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Administración no configurada" });
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect((await h.request(`${ORIGIN}/api/health`)).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/public/world`)).status).toBe(200);
    expect((await h.request(`${ORIGIN}/api/world`)).status).toBe(401);
    expect((await h.request(`${ORIGIN}/api/auth/me`)).status).toBe(200);
    expect(rows(h, "SELECT * FROM login_attempts")).toEqual([]);
  });

  it("DEV_AUTH_BYPASS=true se desactiva en cuanto hay ADMIN_*; sin ADMIN_* y con 'true' exacto sigue funcionando (actor dev)", async () => {
    const withAdmin = await createHarness({ ...ADMIN, DEV_AUTH_BYPASS: "true" });
    expect((await withAdmin.request(`${ORIGIN}/api/world`)).status).toBe(401);
    const bare = await createHarness({ DEV_AUTH_BYPASS: "true" });
    expect((await bare.request(`${ORIGIN}/api/world`)).status).toBe(200);
    for (const value of ["TRUE", "1", "yes", " true"]) {
      const h = await createHarness({ DEV_AUTH_BYPASS: value });
      expect((await h.request(`${ORIGIN}/api/world`)).status, `bypass con ${JSON.stringify(value)}`).toBe(401);
    }
  });
});

describe("GET /api/auth/me y POST /api/auth/logout", () => {
  it("me: sin cookie 200 {authenticated:false}; con sesión válida el usuario y la caducidad; manipulada → false", async () => {
    const h = await createHarness();
    const anon = await h.request(`${ORIGIN}/api/auth/me`);
    expect(anon.status).toBe(200);
    expect(await anon.json()).toEqual({ authenticated: false });
    const login = await h.request(LOGIN, loginInit(good));
    const cookie = cookieValue(login);
    const me = await h.request(`${ORIGIN}/api/auth/me`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ authenticated: true, username: "steve", expiresAt: new Date(NOW_MS + 12 * 3600_000).toISOString() });
    const forged = await h.request(`${ORIGIN}/api/auth/me`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie.slice(0, -3)}AAA` } });
    expect(forged.status).toBe(200);
    expect(await forged.json()).toEqual({ authenticated: false });
    vi.setSystemTime(NOW_MS + 12 * 3600_000 + 1000);
    const expired = await h.request(`${ORIGIN}/api/auth/me`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(await expired.json()).toEqual({ authenticated: false });
  });

  it("me con una sesión de otro usuario (usuario rotado en el entorno) → no autenticado", async () => {
    const h = await createHarness();
    const cookie = cookieValue(await h.request(LOGIN, loginInit(good)));
    const rotated = await createHarness({ ...ADMIN, ADMIN_USERNAME: "otro" });
    const me = await rotated.request(`${ORIGIN}/api/auth/me`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(await me.json()).toEqual({ authenticated: false });
  });

  it("logout: borra la cookie, cierra los sockets de ESA sesión, audita; sin sesión también funciona (200, sin auditoría)", async () => {
    const h = await createHarness();
    const login = await h.request(LOGIN, loginInit(good));
    const cookie = cookieValue(login);
    const secret = parseSecret(SESSION_SECRET) as Uint8Array<ArrayBuffer>;
    const session = await verifySession(secret, cookie, Math.floor(NOW_MS / 1000));
    const res = await h.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false });
    expect(res.headers.get("Set-Cookie")).toBe("ac_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict");
    expect(h.room.calls["closeSessionSockets"]).toEqual([[session?.sid]]);
    const kinds = (await auditRows(h)).map((a) => [a.record.kind, a.record.actor]);
    expect(kinds).toEqual([
      ["auth.login", "steve"],
      ["auth.logout", "steve"],
    ]);

    const h2 = await createHarness();
    const anon = await h2.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN } });
    expect(anon.status).toBe(200);
    expect(anon.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(h2.room.calls["closeSessionSockets"]).toBeUndefined();
    expect(await auditRows(h2)).toEqual([]);
  });

  it("logout con una cookie falsificada no cierra sockets de nadie", async () => {
    const h = await createHarness();
    const other = parseSecret("cd".repeat(32)) as Uint8Array<ArrayBuffer>;
    const forged = await signSession(other, { u: "steve", iat: Math.floor(NOW_MS / 1000), exp: Math.floor(NOW_MS / 1000) + 600, sid: "victima" });
    const res = await h.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${forged}` } });
    expect(res.status).toBe(200);
    expect(h.room.calls["closeSessionSockets"]).toBeUndefined();
  });

  it("logout desde otro origen → 403 y no toca nada", async () => {
    const h = await createHarness();
    const res = await h.request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});
