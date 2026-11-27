// A11 (T10): despacho del Durable Object. El tipo de socket sale SOLO de la cabecera interna
// X-AC-Route que fija el Worker (worker/src/ws-route.ts); la URL cruda no cuenta. Y al revocar
// un connector se cierran TODOS los sockets ligados a su id, sean del tipo que sean.
import { describe, expect, it, vi } from "vitest";
import { connectorTag, TAG_CONNECTOR, TAG_TERMINAL, TAG_WORLD, type SocketHub } from "../../worker/src/room-sockets";
import { buildRoomRequest, connectorSocketsToClose, resolveSocketRoute, socketTags } from "../../worker/src/ws-route";
import { sha256Hex } from "../../worker/src/crypto";
import type { Env } from "../../worker/src/env";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

function headers(values: Record<string, string>): Headers {
  return new Headers(values);
}

describe("resolveSocketRoute: el DO solo cree a X-AC-Route", () => {
  it("connector con ids → socket de connector", () => {
    expect(resolveSocketRoute(headers({ "X-AC-Route": "connector", "X-AC-Connector-Id": "c1", "X-AC-Building-Id": "b1" }))).toEqual({
      ok: true,
      route: { kind: "connector", connectorId: "c1", buildingId: "b1" },
    });
  });
  it("terminal con edificio y actor → socket de terminal", () => {
    expect(resolveSocketRoute(headers({ "X-AC-Route": "terminal", "X-AC-Building-Id": "b1", "X-AC-Actor": "steve@x" }))).toEqual({
      ok: true,
      route: { kind: "terminal", buildingId: "b1", actor: "steve@x" },
    });
  });
  it("world sin nada más → socket de mundo", () => {
    expect(resolveSocketRoute(headers({ "X-AC-Route": "world" }))).toEqual({ ok: true, route: { kind: "world" } });
  });
  it.each([
    ["sin X-AC-Route", {}],
    ["ruta desconocida", { "X-AC-Route": "admin" }],
    ["mayúsculas", { "X-AC-Route": "World" }],
    ["ruta codificada", { "X-AC-Route": "%63onnector" }],
    ["connector sin ids", { "X-AC-Route": "connector" }],
    ["connector sin edificio", { "X-AC-Route": "connector", "X-AC-Connector-Id": "c1" }],
    ["terminal sin actor", { "X-AC-Route": "terminal", "X-AC-Building-Id": "b1" }],
    // Una credencial de connector SOLO produce sockets de connector.
    ["world con id de connector", { "X-AC-Route": "world", "X-AC-Connector-Id": "c1" }],
    ["terminal con id de connector", { "X-AC-Route": "terminal", "X-AC-Building-Id": "b1", "X-AC-Actor": "a", "X-AC-Connector-Id": "c1" }],
  ])("rechaza %s", (_name, values) => {
    const result = resolveSocketRoute(headers(values));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(400);
  });
});

describe("buildRoomRequest: petición canónica hacia el DO", () => {
  it("URL canónica por tipo, sin query, sin credenciales y con X-AC-* solo del Worker", () => {
    const raw = new Request("https://city.example/ws/%63onnector?x=/ws/world", {
      headers: { Upgrade: "websocket", Authorization: "Bearer s", Cookie: "CF_Authorization=jwt", "Cf-Access-Jwt-Assertion": "jwt", "X-AC-Route": "world", "x-ac-actor": "evil" },
    });
    const req = buildRoomRequest(raw, "connector", { "X-AC-Connector-Id": "c1", "X-AC-Building-Id": "b1" });
    expect(req.url).toBe("https://city.example/ws/connector");
    expect(req.headers.get("Upgrade")).toBe("websocket");
    expect(req.headers.get("X-AC-Route")).toBe("connector");
    expect(req.headers.get("X-AC-Actor")).toBeNull();
    for (const name of ["Authorization", "Cookie", "Cf-Access-Jwt-Assertion"]) expect(req.headers.get(name)).toBeNull();
    expect(resolveSocketRoute(req.headers)).toEqual({ ok: true, route: { kind: "connector", connectorId: "c1", buildingId: "b1" } });
  });
  it("las cabeceras internas solo pueden ser X-AC-*", () => {
    const raw = new Request("https://city.example/ws/world", { headers: { Upgrade: "websocket" } });
    expect(() => buildRoomRequest(raw, "world", { Authorization: "x" })).toThrow();
  });
});

describe("socketTags: el id del connector viaja en la etiqueta, no en el tipo", () => {
  it("connector → etiquetas de connector (incluida la de su id); world/terminal sin ella", () => {
    expect(socketTags({ kind: "connector", connectorId: "c1", buildingId: "b1" }, "s")).toContain(connectorTag("c1"));
    expect(socketTags({ kind: "connector", connectorId: "c1", buildingId: "b1" }, "s")).toContain(TAG_CONNECTOR);
    expect(socketTags({ kind: "world" }, "s")).toEqual([TAG_WORLD]);
    const terminal = socketTags({ kind: "terminal", buildingId: "b1", actor: "a" }, "s1");
    expect(terminal).toContain(TAG_TERMINAL);
    expect(terminal.some((t) => t.startsWith("connector"))).toBe(false);
  });
});

/** Socket falso con etiquetas y adjunto (lo mínimo que usa la selección). */
function fakeSocket(tags: string[], attachment: unknown): WebSocket & { tags: string[] } {
  return { tags, deserializeAttachment: () => attachment } as unknown as WebSocket & { tags: string[] };
}

describe("revocación: se cierran TODOS los sockets ligados al connector", () => {
  it("por etiqueta (cualquier tipo) y por adjunto; los demás quedan abiertos", () => {
    const own = fakeSocket([TAG_CONNECTOR, connectorTag("c1")], { kind: "connector", connectorId: "c1", buildingId: "b1" });
    const taggedWorld = fakeSocket([TAG_WORLD, connectorTag("c1")], { kind: "world" });
    const untaggedButAttached = fakeSocket([TAG_CONNECTOR], { kind: "connector", connectorId: "c1", buildingId: "b1" });
    const other = fakeSocket([TAG_CONNECTOR, connectorTag("c2")], { kind: "connector", connectorId: "c2", buildingId: "b2" });
    const browser = fakeSocket([TAG_WORLD], { kind: "world" });
    const all = [own, taggedWorld, untaggedButAttached, other, browser];
    const hub: SocketHub = { getWebSockets: (tag?: string) => (tag === undefined ? all : all.filter((s) => s.tags.includes(tag))) };
    const selected = connectorSocketsToClose(hub, "c1");
    expect(new Set(selected)).toEqual(new Set([own, taggedWorld, untaggedButAttached]));
  });
});

describe("Worker → DO de punta a punta (en proceso)", () => {
  it("/ws/%63onnector con un secreto válido llega al DO como connector", async () => {
    const secret = "q".repeat(43);
    const hash = await sha256Hex(secret);
    const forwarded: Request[] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () => (sql.includes("secret_hash") && args[0] === hash ? { id: "c9", building_id: "b9", revoked_at: null } : null),
        }),
      }),
    };
    const env = {
      DB: db,
      WORLD_ROOM: { idFromName: () => "id", get: () => ({ fetch: async (r: Request) => (forwarded.push(r), new Response("{}")) }) },
      WORLD_ID: "demo",
      ACCESS_TEAM_DOMAIN: "t.cloudflareaccess.com",
      ACCESS_AUD: "aud",
    } as unknown as Env;
    const app = (await import("../../worker/src/index")).default;
    await app.request("/ws/%63onnector", { headers: { Upgrade: "websocket", Authorization: `Bearer ${secret}` } }, env);
    expect(forwarded).toHaveLength(1);
    expect(resolveSocketRoute((forwarded[0] as Request).headers)).toEqual({ ok: true, route: { kind: "connector", connectorId: "c9", buildingId: "b9" } });
  });
});
