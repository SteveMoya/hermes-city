// Verificación de JWT de Cloudflare Access (worker/src/jwt.ts) y modo de auth (fallo cerrado).
import { beforeAll, describe, expect, it } from "vitest";
import { extractAccessToken, normalizeTeamDomain, resolveAuthMode, verifyAccessJwt, type Jwk } from "../../worker/src/jwt";

const TEAM = "steve.cloudflareaccess.com";
const AUD = "aud-tag-123";
const NOW_S = Math.floor(Date.parse("2026-11-26T12:00:00Z") / 1000);
const config = { teamDomain: TEAM, aud: AUD };

let keys: CryptoKeyPair;
let otherKeys: CryptoKeyPair;
let jwks: Jwk[];

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(
  payload: Record<string, unknown>,
  opts: { kid?: string; alg?: string; key?: CryptoKey } = {},
): Promise<string> {
  const header = b64url(JSON.stringify({ alg: opts.alg ?? "RS256", kid: opts.kid ?? "k1", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.key ?? keys.privateKey, new TextEncoder().encode(`${header}.${body}`));
  return `${header}.${body}.${b64url(new Uint8Array(signature))}`;
}

const validClaims = () => ({ aud: [AUD], iss: `https://${TEAM}`, exp: NOW_S + 600, nbf: NOW_S - 10, email: "steve@example.com" });
const getKeys = async () => jwks;

beforeAll(async () => {
  const params = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  keys = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  otherKeys = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  jwks = [{ kid: "k1", kty: "RSA", alg: "RS256", n: pub.n ?? "", e: pub.e ?? "" }];
});

describe("verifyAccessJwt", () => {
  it("acepta un token válido", async () => {
    const r = await verifyAccessJwt(await sign(validClaims()), config, getKeys, NOW_S);
    expect(r.ok).toBe(true);
  });
  it("acepta aud como texto", async () => {
    const r = await verifyAccessJwt(await sign({ ...validClaims(), aud: AUD }), config, getKeys, NOW_S);
    expect(r.ok).toBe(true);
  });
  it.each([
    ["aud", { aud: ["otra"] }],
    ["iss", { iss: "https://evil.cloudflareaccess.com" }],
    ["exp", { exp: NOW_S - 120 }],
    ["nbf", { nbf: NOW_S + 120 }],
  ])("rechaza %s incorrecto", async (reason, override) => {
    const r = await verifyAccessJwt(await sign({ ...validClaims(), ...override }), config, getKeys, NOW_S);
    expect(r).toEqual({ ok: false, reason });
  });
  it("rechaza token sin exp", async () => {
    const { exp: _omit, ...claims } = validClaims();
    expect((await verifyAccessJwt(await sign(claims), config, getKeys, NOW_S)).ok).toBe(false);
  });
  it("rechaza firma de otra clave con el mismo kid", async () => {
    const r = await verifyAccessJwt(await sign(validClaims(), { key: otherKeys.privateKey }), config, getKeys, NOW_S);
    expect(r).toEqual({ ok: false, reason: "firma" });
  });
  it("rechaza alg distinto de RS256 (none, HS256)", async () => {
    const header = b64url(JSON.stringify({ alg: "none", kid: "k1" }));
    const none = `${header}.${b64url(JSON.stringify(validClaims()))}.`;
    expect((await verifyAccessJwt(none, config, getKeys, NOW_S)).ok).toBe(false);
    expect(await verifyAccessJwt(await sign(validClaims(), { alg: "HS256" }), config, getKeys, NOW_S)).toEqual({ ok: false, reason: "algoritmo" });
  });
  it("kid desconocido: refresca JWKS una vez y rechaza si sigue sin estar", async () => {
    const calls: boolean[] = [];
    const r = await verifyAccessJwt(await sign(validClaims(), { kid: "k9" }), config, async (force) => (calls.push(force), jwks), NOW_S);
    expect(r).toEqual({ ok: false, reason: "clave" });
    expect(calls).toEqual([false, true]);
  });
  it("rechaza basura", async () => {
    for (const token of ["", "a.b", "a.b.c", "x".repeat(50)]) {
      expect((await verifyAccessJwt(token, config, getKeys, NOW_S)).ok).toBe(false);
    }
  });
});

describe("resolveAuthMode (fallo cerrado)", () => {
  it("Access configurado → access, aunque haya bypass", () => {
    expect(resolveAuthMode({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, DEV_AUTH_BYPASS: "true" })).toBe("access");
  });
  it("sin Access: bypass solo con el texto exacto 'true'", () => {
    expect(resolveAuthMode({ ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", DEV_AUTH_BYPASS: "true" })).toBe("dev-bypass");
    for (const v of [undefined, "", "TRUE", "1", "yes", "false"]) {
      const env = v === undefined ? { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" } : { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", DEV_AUTH_BYPASS: v };
      expect(resolveAuthMode(env)).toBe("deny");
    }
  });
  it("Access a medias → misconfigured (se deniega incluso con bypass)", () => {
    expect(resolveAuthMode({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "", DEV_AUTH_BYPASS: "true" })).toBe("misconfigured");
    expect(resolveAuthMode({ ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: AUD })).toBe("misconfigured");
  });
});

describe("utilidades", () => {
  it("normaliza el dominio del equipo", () => {
    expect(normalizeTeamDomain(" https://steve.cloudflareaccess.com/ ")).toBe(TEAM);
  });
  it("token: cabecera antes que cookie; vacío = null", () => {
    expect(extractAccessToken("h", "c")).toBe("h");
    expect(extractAccessToken(undefined, "c")).toBe("c");
    expect(extractAccessToken(undefined, undefined)).toBeNull();
    expect(extractAccessToken("  ", undefined)).toBeNull();
  });
});
