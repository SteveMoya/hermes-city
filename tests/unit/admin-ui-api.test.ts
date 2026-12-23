// Cliente admin-api con fetch simulado: rutas, cabeceras, validación, errores 409/422/429 y sondeo.
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, setUnauthorizedHandler } from "../../src/lib/api-client";
import type { ActionRecord } from "../../src/lib/admin-protocol";
import {
  backoffDelay,
  getAction,
  getServerAdmin,
  listNotifications,
  clearReadNotifications,
  markNotificationsRead,
  pollAction,
  requestAction,
  saveSettings,
} from "../../src/lib/admin-api";

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(...responses: Array<{ status: number; body: unknown }>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl: typeof fetch = (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    const r = responses[Math.min(i++, responses.length - 1)];
    return Promise.resolve(new Response(r?.body === null ? null : JSON.stringify(r?.body), { status: r?.status ?? 200 }));
  };
  return { fetchImpl, calls };
}

const record = (over: Partial<ActionRecord> = {}): ActionRecord => ({
  id: "act-1",
  buildingId: "b1",
  action: "updates.check",
  args: null,
  status: "pending",
  requestedAt: "2026-11-26T12:00:00.000Z",
  finishedAt: null,
  summary: null,
  ...over,
});

const bundle = {
  buildingId: "b1",
  capabilities: { allowActions: true, packageManager: "apt", clamav: true },
  settings: { autoUpdate: false, autoUpdateHour: 4 },
  updates: { manager: "apt", pending: [{ name: "curl", from: "8.0", to: "8.1" }], count: 1, securityCount: 1, rebootRequired: false, measuredAt: "2026-11-26T12:00:00.000Z" },
  security: null,
  processes: null,
  actions: [record()],
};

afterEach(() => {
  setUnauthorizedHandler(null);
});

describe("rutas y cabeceras", () => {
  it("GET admin con X-AC-Client y credenciales del mismo origen", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: bundle });
    const result = await getServerAdmin("b 1", { fetchImpl });
    expect(result.updates?.count).toBe(1);
    expect(calls[0]?.url).toBe("/api/buildings/b%201/admin");
    expect(new Headers(calls[0]?.init.headers).get("X-AC-Client")).toBe("web");
    expect(calls[0]?.init.credentials).toBe("same-origin");
  });
  it("POST actions envía action, args y confirm; devuelve el registro", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 202, body: { action: record({ action: "reboot" }) } });
    const result = await requestAction("b1", { action: "reboot", confirm: "vps-demo.example" }, { fetchImpl });
    expect(result.action).toBe("reboot");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.url).toBe("/api/buildings/b1/actions");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ action: "reboot", confirm: "vps-demo.example" });
  });
  it("GET action, PUT settings y notificaciones", async () => {
    const a = fakeFetch({ status: 200, body: record({ status: "ok" }) });
    expect((await getAction("b1", "act-1", { fetchImpl: a.fetchImpl })).status).toBe("ok");
    expect(a.calls[0]?.url).toBe("/api/buildings/b1/actions/act-1");

    const b = fakeFetch({ status: 200, body: { autoUpdate: true, autoUpdateHour: 3 } });
    expect(await saveSettings("b1", { autoUpdate: true, autoUpdateHour: 3 }, { fetchImpl: b.fetchImpl })).toEqual({ autoUpdate: true, autoUpdateHour: 3 });
    expect(b.calls[0]?.init.method).toBe("PUT");
    expect(b.calls[0]?.url).toBe("/api/buildings/b1/settings");

    const list = { notifications: [], unreadCount: 0 };
    const c = fakeFetch({ status: 200, body: list }, { status: 200, body: list }, { status: 200, body: list });
    await listNotifications({ unread: true, limit: 50 }, { fetchImpl: c.fetchImpl });
    expect(c.calls[0]?.url).toBe("/api/notifications?unread=1&limit=50");
    await markNotificationsRead({ all: true }, { fetchImpl: c.fetchImpl });
    expect(c.calls[1]?.url).toBe("/api/notifications/read");
    expect(c.calls[1]?.init.method).toBe("POST");
    expect(JSON.parse(String(c.calls[1]?.init.body))).toEqual({ all: true });
    expect(await clearReadNotifications({ fetchImpl: c.fetchImpl })).toEqual(list);
    expect(c.calls[2]?.url).toBe("/api/notifications/clear-read");
    expect(c.calls[2]?.init.method).toBe("POST");
    expect(JSON.parse(String(c.calls[2]?.init.body))).toEqual({});
  });
});

describe("validación de respuestas", () => {
  it("rechaza formas inesperadas con un error en español", async () => {
    const { fetchImpl } = fakeFetch({ status: 200, body: { nope: true } });
    await expect(getServerAdmin("b1", { fetchImpl })).rejects.toThrow(/inesperada/);
    await expect(listNotifications({}, { fetchImpl })).rejects.toBeInstanceOf(ApiError);
  });
  it("descarta notificaciones inválidas pero conserva las buenas", async () => {
    const good = { id: "n1", buildingId: "b1", buildingName: "x", kind: "server.offline", severity: "critical", title: "t", body: "b", createdAt: "2026-11-26T12:00:00.000Z", readAt: null };
    const { fetchImpl } = fakeFetch({ status: 200, body: { notifications: [good, { id: 3 }], unreadCount: 1 } });
    const list = await listNotifications({}, { fetchImpl });
    expect(list.notifications.map((n) => n.id)).toEqual(["n1"]);
    expect(list.unreadCount).toBe(1);
  });
});

describe("errores HTTP", () => {
  it("409: connector sin conexión o sin allowActions", async () => {
    const { fetchImpl } = fakeFetch({ status: 409, body: {} });
    const error = await requestAction("b1", { action: "reboot", confirm: "x" }, { fetchImpl }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).message).toMatch(/«Permisos»/);
  });
  it("422: usa el texto del Worker si lo hay y, si no, uno genérico", async () => {
    const a = fakeFetch({ status: 422, body: { error: "El nombre no coincide" } });
    await expect(requestAction("b1", { action: "reboot", confirm: "x" }, { fetchImpl: a.fetchImpl })).rejects.toThrow("El nombre no coincide");
    const b = fakeFetch({ status: 422, body: {} });
    await expect(requestAction("b1", { action: "reboot", confirm: "x" }, { fetchImpl: b.fetchImpl })).rejects.toThrow(/no válid/i);
  });
  it("429: ya hay una acción en curso", async () => {
    const { fetchImpl } = fakeFetch({ status: 429, body: {} });
    await expect(requestAction("b1", { action: "updates.check" }, { fetchImpl })).rejects.toThrow(/en curso/);
  });
  it("401 avisa a la sesión", async () => {
    let called = 0;
    setUnauthorizedHandler(() => {
      called++;
    });
    const { fetchImpl } = fakeFetch({ status: 401, body: {} });
    await expect(getServerAdmin("b1", { fetchImpl })).rejects.toThrow("Tu sesión caducó");
    expect(called).toBe(1);
  });
  it("sin red: status 0", async () => {
    const fetchImpl: typeof fetch = () => Promise.reject(new TypeError("fail"));
    const error = await getServerAdmin("b1", { fetchImpl }).catch((e: unknown) => e);
    expect((error as ApiError).status).toBe(0);
  });
});

describe("sondeo de acciones", () => {
  it("backoff creciente con tope", () => {
    expect(backoffDelay(0)).toBe(1000);
    expect(backoffDelay(1)).toBeGreaterThan(backoffDelay(0));
    expect(backoffDelay(50)).toBe(10_000);
  });
  it("consulta hasta un estado final y avisa de cada cambio", async () => {
    const { fetchImpl, calls } = fakeFetch(
      { status: 200, body: record({ status: "pending" }) },
      { status: 200, body: record({ status: "running" }) },
      { status: 200, body: record({ status: "ok", finishedAt: "2026-11-26T12:00:05.000Z", summary: "listo" }) },
    );
    const delays: number[] = [];
    const seen: string[] = [];
    const final = await pollAction("b1", "act-1", {
      fetchImpl,
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
      onUpdate: (r) => seen.push(r.status),
    });
    expect(final.status).toBe("ok");
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([backoffDelay(0), backoffDelay(1)]);
    expect(seen).toEqual(["pending", "running", "ok"]);
  });
  it("se detiene si se cancela", async () => {
    const controller = new AbortController();
    const { fetchImpl } = fakeFetch({ status: 200, body: record({ status: "running" }) });
    const promise = pollAction("b1", "act-1", {
      fetchImpl,
      signal: controller.signal,
      sleep: () => {
        controller.abort();
        return Promise.resolve();
      },
    });
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  });
  it("un error de red durante el sondeo se propaga", async () => {
    const fetchImpl: typeof fetch = () => Promise.reject(new TypeError("x"));
    await expect(pollAction("b1", "a", { fetchImpl, sleep: () => Promise.resolve() })).rejects.toBeInstanceOf(ApiError);
  });
});
