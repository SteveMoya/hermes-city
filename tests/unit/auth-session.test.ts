// T16: sesión de administrador (worker/src/session.ts, módulo PURO). Cookie firmada con HMAC,
// comparaciones en tiempo constante, hash PBKDF2 y configuración que falla CERRADA.
import { describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  SESSION_TTL_SEC,
  checkCredentials,
  clearSessionCookie,
  constantTimeEqual,
  hashPassword,
  loadAdminConfig,
  parsePasswordHash,
  parseSecret,
  sessionCookie,
  signSession,
  verifySession,
  type AdminConfig,
} from "../../worker/src/session";

const SECRET_B64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const SECRET_HEX = "ab".repeat(32);
const NOW = 1_800_000_000;

function secretBytes(): Uint8Array<ArrayBuffer> {
  const bytes = parseSecret(SECRET_B64);
  if (!bytes) throw new Error("secreto de prueba inválido");
  return bytes;
}

describe("parseSecret: SESSION_SECRET ≥ 32 bytes en base64 o hex", () => {
  it("acepta 32 bytes en base64, base64url y hex", () => {
    expect(parseSecret(SECRET_B64)?.length).toBe(32);
    expect(parseSecret(SECRET_B64.replace(/\+/g, "-").replace(/\//g, "_"))?.length).toBe(32);
    expect(parseSecret(SECRET_HEX)?.length).toBe(32);
    expect(parseSecret(` ${SECRET_HEX}\n`)?.length).toBe(32);
  });
  it.each([
    ["vacío", ""],
    ["undefined", undefined],
    ["31 bytes hex", "ab".repeat(31)],
    ["31 bytes base64", btoa("x".repeat(31))],
    ["no es base64 ni hex", "%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%"],
    ["contraseña corta", "hunter2"],
  ])("rechaza %s", (_name, raw) => {
    expect(parseSecret(raw)).toBeNull();
  });
});

describe("constantTimeEqual", () => {
  it("iguales → true; distintos o de distinta longitud → false", async () => {
    expect(await constantTimeEqual("steve", "steve")).toBe(true);
    expect(await constantTimeEqual("steve", "Steve")).toBe(false);
    expect(await constantTimeEqual("steve", "steve ")).toBe(false);
    expect(await constantTimeEqual("", "x")).toBe(false);
    expect(await constantTimeEqual("", "")).toBe(true);
  });
});

describe("cookie de sesión: base64url(payload).base64url(HMAC-SHA256)", () => {
  const payload = { u: "steve", iat: NOW, exp: NOW + SESSION_TTL_SEC, sid: "sid-1" };

  it("la duración es de 12 h", () => {
    expect(SESSION_TTL_SEC).toBe(12 * 3600);
  });

  it("firma y verifica; la forma es payload.firma en base64url", async () => {
    const value = await signSession(secretBytes(), payload);
    expect(value).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const [p] = value.split(".") as [string, string];
    expect(JSON.parse(atob(p.replace(/-/g, "+").replace(/_/g, "/")))).toEqual(payload);
    expect(await verifySession(secretBytes(), value, NOW + 10)).toEqual(payload);
  });

  it("no contiene el secreto", async () => {
    const value = await signSession(secretBytes(), payload);
    expect(value).not.toContain(SECRET_B64);
  });

  it("caducada → null (también justo en exp)", async () => {
    const value = await signSession(secretBytes(), payload);
    expect(await verifySession(secretBytes(), value, payload.exp - 1)).not.toBeNull();
    expect(await verifySession(secretBytes(), value, payload.exp)).toBeNull();
    expect(await verifySession(secretBytes(), value, payload.exp + 3600)).toBeNull();
  });

  it("otra clave → null", async () => {
    const value = await signSession(secretBytes(), payload);
    const other = parseSecret("cd".repeat(32));
    expect(other).not.toBeNull();
    expect(await verifySession(other as Uint8Array<ArrayBuffer>, value, NOW)).toBeNull();
  });

  it("manipulada (payload o firma) → null", async () => {
    const value = await signSession(secretBytes(), payload);
    const [p, s] = value.split(".") as [string, string];
    const forgedPayload = btoa(JSON.stringify({ ...payload, exp: NOW + 10 * SESSION_TTL_SEC })).replace(/=+$/, "");
    expect(await verifySession(secretBytes(), `${forgedPayload}.${s}`, NOW)).toBeNull();
    const flipped = `${s.slice(0, -2)}${s.endsWith("AA") ? "BB" : "AA"}`;
    expect(await verifySession(secretBytes(), `${p}.${flipped}`, NOW)).toBeNull();
    expect(await verifySession(secretBytes(), `${p}.`, NOW)).toBeNull();
    expect(await verifySession(secretBytes(), `.${s}`, NOW)).toBeNull();
  });

  it.each([
    undefined,
    "",
    "garbage",
    "a.b.c",
    "....",
    "e30.e30", // {} firmado con nada
    "none",
    "ñ.ñ",
  ])("basura %j → null", async (cookie) => {
    expect(await verifySession(secretBytes(), cookie, NOW)).toBeNull();
  });

  it("payload firmado pero con forma inválida → null", async () => {
    for (const bad of [
      { u: 1, iat: NOW, exp: NOW + 10, sid: "s" },
      { u: "a", iat: NOW, exp: "x", sid: "s" },
      { u: "a", iat: NOW, exp: NOW + 10 },
      { u: "a", iat: NOW, exp: NOW + 10 * SESSION_TTL_SEC, sid: "s" }, // vida absurda
      { u: "a", iat: NOW + 3600, exp: NOW + 7200, sid: "s" }, // emitida en el futuro
    ]) {
      const value = await signSession(secretBytes(), bad as never);
      expect(await verifySession(secretBytes(), value, NOW)).toBeNull();
    }
  });
});

describe("atributos de la cookie", () => {
  it("HttpOnly; Secure; SameSite=Strict; Path=/ y Max-Age", () => {
    const header = sessionCookie("v", SESSION_TTL_SEC, true);
    expect(header).toBe(`${SESSION_COOKIE}=v; Max-Age=${SESSION_TTL_SEC}; Path=/; HttpOnly; Secure; SameSite=Strict`);
  });
  it("sin Secure solo cuando se pide (localhost http)", () => {
    expect(sessionCookie("v", 5, false)).not.toContain("Secure");
    expect(sessionCookie("v", 5, false)).toContain("HttpOnly");
    expect(sessionCookie("v", 5, false)).toContain("SameSite=Strict");
  });
  it("borrado: valor vacío, Max-Age=0 y mismos atributos", () => {
    const header = clearSessionCookie(true);
    expect(header).toBe(`${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`);
  });
});

describe("hash de contraseña pbkdf2-sha256$iter$salt$hash", () => {
  it("hashPassword → parsePasswordHash → verifica la contraseña correcta y no otra", async () => {
    const stored = await hashPassword("correcto-caballo-9", { iterations: 100_000 });
    expect(stored).toMatch(/^pbkdf2-sha256\$100000\$[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*$/);
    expect(stored).not.toContain("correcto");
    const parsed = parsePasswordHash(stored);
    expect(parsed?.iterations).toBe(100_000);
    const config: AdminConfig = { username: "steve", password: { kind: "hash", ...(parsed as NonNullable<typeof parsed>) }, secret: secretBytes() };
    expect(await checkCredentials(config, "steve", "correcto-caballo-9")).toBe(true);
    expect(await checkCredentials(config, "steve", "correcto-caballo-8")).toBe(false);
    expect(await checkCredentials(config, "Steve", "correcto-caballo-9")).toBe(false);
  }, 20_000);

  it("dos hashes de la misma contraseña usan sales distintas", async () => {
    expect(await hashPassword("x".repeat(12), { iterations: 100_000 })).not.toBe(await hashPassword("x".repeat(12), { iterations: 100_000 }));
  }, 20_000);

  it.each([
    "",
    "plain",
    "pbkdf2-sha256$99999$c2FsdHNhbHRzYWx0c2FsdA==$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g=", // pocas iteraciones
    "pbkdf2-sha256$abc$c2FsdHNhbHRzYWx0c2FsdA==$aGFzaA==",
    "pbkdf2-sha1$100000$c2FsdHNhbHRzYWx0c2FsdA==$aGFzaA==",
    "pbkdf2-sha256$100000$$aGFzaA==",
    "pbkdf2-sha256$100000$c2FsdA==$", // salt corta y hash vacío
    "pbkdf2-sha256$100000$c2FsdHNhbHRzYWx0c2FsdA==$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g=$extra",
  ])("rechaza el formato %j", (raw) => {
    expect(parsePasswordHash(raw)).toBeNull();
  });
});

describe("loadAdminConfig: falla cerrada", () => {
  const good = { ADMIN_USERNAME: "steve", ADMIN_PASSWORD: "una-clave-larga-1", SESSION_SECRET: SECRET_HEX };

  it("usuario + contraseña en claro + secreto → configuración válida", async () => {
    const config = await loadAdminConfig(good);
    expect(config?.username).toBe("steve");
    expect(config?.password.kind).toBe("plain");
    expect(config && (await checkCredentials(config, "steve", "una-clave-larga-1"))).toBe(true);
    expect(config && (await checkCredentials(config, "steve", "una-clave-larga-2"))).toBe(false);
    expect(config && (await checkCredentials(config, "otro", "una-clave-larga-1"))).toBe(false);
    expect(config && (await checkCredentials(config, "", ""))).toBe(false);
  });

  it("si hay hash Y contraseña en claro, gana el hash", async () => {
    const hash = await hashPassword("la-del-hash-123", { iterations: 100_000 });
    const config = await loadAdminConfig({ ...good, ADMIN_PASSWORD_HASH: hash });
    expect(config?.password.kind).toBe("hash");
    expect(config && (await checkCredentials(config, "steve", "la-del-hash-123"))).toBe(true);
    expect(config && (await checkCredentials(config, "steve", "una-clave-larga-1"))).toBe(false);
  }, 20_000);

  it("un hash inválido NO cae a la contraseña en claro: login deshabilitado", async () => {
    expect(await loadAdminConfig({ ...good, ADMIN_PASSWORD_HASH: "pbkdf2-sha256$10$x$y" })).toBeNull();
  });

  it.each([
    ["sin usuario", { ...good, ADMIN_USERNAME: undefined }],
    ["usuario vacío", { ...good, ADMIN_USERNAME: "  " }],
    ["sin contraseña", { ...good, ADMIN_PASSWORD: undefined }],
    ["contraseña vacía", { ...good, ADMIN_PASSWORD: "" }],
    ["contraseña corta (<8)", { ...good, ADMIN_PASSWORD: "1234567" }],
    ["sin SESSION_SECRET", { ...good, SESSION_SECRET: undefined }],
    ["SESSION_SECRET débil", { ...good, SESSION_SECRET: "abc" }],
    ["nada", {}],
  ])("%s → null", async (_name, env) => {
    expect(await loadAdminConfig(env)).toBeNull();
  });
});
