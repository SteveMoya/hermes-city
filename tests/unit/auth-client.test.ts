// Cliente de sesión (Fase 4): estado, login, logout y mensajes en español.
import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/lib/api-client";
import { fetchAuthState, login, loginErrorMessage, logout, parseAuthState } from "../../src/lib/auth-client";

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return Promise.resolve(new Response(body === null ? null : JSON.stringify(body), { status, headers }));
  };
  return { fetchImpl, calls };
}

function headerOf(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

describe("parseAuthState", () => {
  it("válido → estado; inválido → no autenticado", () => {
    expect(parseAuthState({ authenticated: true, username: "steve", expiresAt: "2026-11-26T20:00:00.000Z" })).toEqual({
      authenticated: true,
      username: "steve",
      expiresAt: "2026-11-26T20:00:00.000Z",
    });
    expect(parseAuthState({ authenticated: false })).toEqual({ authenticated: false });
    expect(parseAuthState({ authenticated: true })).toEqual({ authenticated: false });
    expect(parseAuthState("x")).toEqual({ authenticated: false });
  });
});

describe("fetchAuthState", () => {
  it("GET /api/auth/me con cookie del mismo origen", async () => {
    const { fetchImpl, calls } = fakeFetch(200, { authenticated: true, username: "steve", expiresAt: "2026-11-26T20:00:00.000Z" });
    const state = await fetchAuthState({ fetchImpl });
    expect(state).toEqual({ authenticated: true, username: "steve", expiresAt: "2026-11-26T20:00:00.000Z" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/auth/me");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.credentials).toBe("same-origin");
  });

  it("cualquier fallo de red o de servidor = no autenticado (vista pública)", async () => {
    expect(await fetchAuthState({ fetchImpl: fakeFetch(500, { error: "x" }).fetchImpl })).toEqual({ authenticated: false });
    const failing: typeof fetch = () => Promise.reject(new TypeError("net"));
    expect(await fetchAuthState({ fetchImpl: failing })).toEqual({ authenticated: false });
  });
});

describe("login", () => {
  it("POST /api/auth/login con cabecera X-AC-Client, JSON y cookie del mismo origen", async () => {
    const { fetchImpl, calls } = fakeFetch(200, { authenticated: true, username: "steve", expiresAt: "2026-11-26T20:00:00.000Z" });
    const state = await login("steve", "secreto", { fetchImpl });
    expect(state.authenticated).toBe(true);
    const call = calls[0];
    expect(call?.url).toBe("/api/auth/login");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.credentials).toBe("same-origin");
    expect(headerOf(call, "X-AC-Client")).toBe("web");
    expect(headerOf(call, "content-type")).toBe("application/json");
    expect(JSON.parse(String(call?.init.body))).toEqual({ username: "steve", password: "secreto" });
  });

  it("401 → ApiError con 'Credenciales no válidas'", async () => {
    const error = await login("a", "b", { fetchImpl: fakeFetch(401, { error: "x" }).fetchImpl }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect((error as ApiError).message).toBe("Credenciales no válidas");
  });

  it("429 con Retry-After → minutos redondeados hacia arriba", async () => {
    const error = await login("a", "b", { fetchImpl: fakeFetch(429, { error: "x" }, { "Retry-After": "600" }).fetchImpl }).catch((e: unknown) => e);
    expect((error as ApiError).message).toBe("Demasiados intentos. Prueba de nuevo en 10 minutos");
    const one = await login("a", "b", { fetchImpl: fakeFetch(429, null, { "Retry-After": "30" }).fetchImpl }).catch((e: unknown) => e);
    expect((one as ApiError).message).toBe("Demasiados intentos. Prueba de nuevo en 1 minuto");
  });

  it("503 → 'Administración no configurada'; red caída → status 0", async () => {
    const e503 = await login("a", "b", { fetchImpl: fakeFetch(503, { error: "x" }).fetchImpl }).catch((e: unknown) => e);
    expect((e503 as ApiError).message).toBe("Administración no configurada");
    const failing: typeof fetch = () => Promise.reject(new TypeError("net"));
    const e0 = await login("a", "b", { fetchImpl: failing }).catch((e: unknown) => e);
    expect((e0 as ApiError).status).toBe(0);
  });

  it("200 con cuerpo no autenticado → error de credenciales", async () => {
    const error = await login("a", "b", { fetchImpl: fakeFetch(200, { authenticated: false }).fetchImpl }).catch((e: unknown) => e);
    expect((error as ApiError).message).toBe("Credenciales no válidas");
  });
});

describe("loginErrorMessage", () => {
  it("Retry-After ausente o inválido usa un texto genérico", () => {
    expect(loginErrorMessage(429, null)).toBe("Demasiados intentos. Prueba de nuevo más tarde");
    expect(loginErrorMessage(429, "abc")).toBe("Demasiados intentos. Prueba de nuevo más tarde");
    expect(loginErrorMessage(500, null)).toBe("Error del servidor (500)");
  });
});

describe("logout", () => {
  it("POST /api/auth/logout con cabecera de cliente; errores de red no lanzan", async () => {
    const { fetchImpl, calls } = fakeFetch(204, null);
    await logout({ fetchImpl });
    expect(calls[0]?.url).toBe("/api/auth/logout");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.credentials).toBe("same-origin");
    expect(headerOf(calls[0], "X-AC-Client")).toBe("web");
    const failing: typeof fetch = () => Promise.reject(new TypeError("net"));
    await expect(logout({ fetchImpl: failing })).resolves.toBeUndefined();
  });
});
