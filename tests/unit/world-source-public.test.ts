// Fuente pública (Fase 4): solo URLs públicas, snapshot por WS, reconexión y sondeo de respaldo.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicWorld } from "../../src/lib/protocol";
import { createPublicSource, publicWebsocketUrl, type SocketLike } from "../../src/lib/world-source";

const WORLD: PublicWorld = {
  buildings: [{ id: "b-1", label: "Servidor 1", skin: { facadeColor: "#223344", accentColor: "#aabbcc", timeOfDay: "day" }, online: true, floors: [] }],
};
const WORLD2: PublicWorld = {
  buildings: [...WORLD.buildings, { id: "b-2", label: "Servidor 2", skin: { facadeColor: "#223344", accentColor: "#aabbcc", timeOfDay: "night" }, online: false, floors: [] }],
};

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  message(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

function setup() {
  const urls: string[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    urls.push(`${init?.method ?? "GET"} ${String(input)} ${init?.credentials ?? ""}`);
    return Promise.resolve(new Response(JSON.stringify(WORLD), { status: 200 }));
  };
  const source = createPublicSource({ fetchImpl, createSocket: (url) => new FakeSocket(url), page: { protocol: "https:", host: "agents.city" } });
  return { urls, source };
}

describe("publicWebsocketUrl", () => {
  it("hereda esquema y host de la página", () => {
    expect(publicWebsocketUrl("", { protocol: "https:", host: "a.city" })).toBe("wss://a.city/ws/public");
    expect(publicWebsocketUrl("", { protocol: "http:", host: "localhost:8787" })).toBe("ws://localhost:8787/ws/public");
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
});
afterEach(() => vi.useRealTimers());

describe("createPublicSource", () => {
  it("solo pide /api/public/world y /ws/public (nunca rutas de administración)", async () => {
    const { urls, source } = setup();
    const seen: number[] = [];
    // El oyente también se avisa en cada cambio de estado: se anotan solo los cambios de mundo.
    const stop = source.subscribe((world) => {
      if (seen[seen.length - 1] !== world.buildings.length) seen.push(world.buildings.length);
    });
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all[0]?.open();
    FakeSocket.all[0]?.message({ type: "public.snapshot", world: WORLD2 });
    await vi.advanceTimersByTimeAsync(25_000);
    stop();
    expect(urls.length).toBeGreaterThan(0);
    for (const entry of urls) expect(entry).toBe("GET /api/public/world same-origin");
    expect(FakeSocket.all.map((s) => s.url)).toEqual(["wss://agents.city/ws/public"]);
    expect(seen).toEqual([1, 2]);
  });

  it("el mundo emitido es neutro (publicToWorld) y el estado pasa a live", async () => {
    const { source } = setup();
    const statuses: string[] = [];
    let name = "";
    source.subscribe(
      (world, status) => {
        name = world.buildings[0]?.name ?? "";
        statuses.push(status);
      },
      (status) => statuses.push(`s:${status}`),
    );
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all[0]?.open();
    expect(name).toBe("Servidor 1");
    expect(statuses).toContain("live");
  });

  it("sondea cada 10 s mientras el socket no está abierto y reconecta con backoff", async () => {
    const { urls, source } = setup();
    source.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const first = urls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(urls.length).toBeGreaterThan(first);
    FakeSocket.all[0]?.onclose?.();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeSocket.all.length).toBeGreaterThanOrEqual(2);
  });

  it("con el socket abierto no sondea", async () => {
    const { urls, source } = setup();
    source.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all[0]?.open();
    const before = urls.length;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(urls.length).toBe(before);
  });

  it("ignora mensajes que no son del contrato público", async () => {
    const { source } = setup();
    const worlds: number[] = [];
    source.subscribe((w) => {
      if (worlds[worlds.length - 1] !== w.buildings.length) worlds.push(w.buildings.length);
    });
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all[0]?.open();
    FakeSocket.all[0]?.message({ type: "snapshot", world: { buildings: [] } });
    FakeSocket.all[0]?.message({ type: "public.snapshot", world: { nope: 1 } });
    expect(worlds).toEqual([1]);
  });

  it("al cancelar cierra el socket y para los temporizadores", async () => {
    const { urls, source } = setup();
    const stop = source.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    const count = urls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(urls.length).toBe(count);
    expect(FakeSocket.all[0]?.readyState).toBe(3);
  });
});
