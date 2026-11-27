// B1 (T10): la app REAL del Worker (worker/src/index.ts) decide el tipo de socket y se lo dice
// al Durable Object con una cabecera interna; el DO nunca lo deduce de la URL cruda.
// Se sustituye el DO por un stub que captura la petición reenviada y D1 por una falsa mínima.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { bytesToBase64, sha256Hex } from "../../worker/src/crypto";
import type { Env } from "../../worker/src/env";

// world-do.ts importa "cloudflare:workers" (solo existe en workerd): basta una clase vacía.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const SECRET = "k".repeat(43);
const CONNECTOR_ID = "c1";
const BUILDING_ID = "hermes-local";

interface Harness {
  env: Env;
  forwarded: Request[];
}

/** D1 falsa: solo responde a la búsqueda del connector por hash del secreto. */
function fakeDb(secretHash: string): Env["DB"] {
  const statement = (sql: string) => ({
    bind: (...args: unknown[]) => ({
      first: async () => {
        if (sql.includes("FROM connectors WHERE secret_hash = ?") && args[0] === secretHash) {
          return { id: CONNECTOR_ID, building_id: BUILDING_ID, revoked_at: null };
        }
        return null;
      },
    }),
  });
  return { prepare: statement } as unknown as Env["DB"];
}

async function harness(vars: Partial<Env>): Promise<Harness> {
  const forwarded: Request[] = [];
  const stub = {
    fetch: async (request: Request) => {
      forwarded.push(request);
      return new Response(JSON.stringify({ stub: true }), { status: 200 });
    },
  };
  const namespace = { idFromName: () => "room-id", get: () => stub };
  const env = {
    DB: fakeDb(await sha256Hex(SECRET)),
    WORLD_ROOM: namespace,
    WORLD_ID: "demo",
    ACCESS_TEAM_DOMAIN: "",
    ACCESS_AUD: "",
    ...vars,
  } as unknown as Env;
  return { env, forwarded };
}

const ACCESS = { ACCESS_TEAM_DOMAIN: "t10.cloudflareaccess.com", ACCESS_AUD: "aud-t10" };
const AES_KEY = bytesToBase64(new Uint8Array(32).fill(7));
const BYPASS = { DEV_AUTH_BYPASS: "true", AES_KEY };
const UPGRADE = { Upgrade: "websocket", Connection: "Upgrade" };

let app: { request: (path: string, init: RequestInit, env: Env) => Response | Promise<Response> };

beforeAll(async () => {
  app = (await import("../../worker/src/index")).default;
});

describe("B1: rutas codificadas de /ws/connector con un secreto válido", () => {
  it.each(["/ws/connector", "/ws/%63onnector", "/ws/connect%6Fr", "/ws/%63%6F%6E%6E%65%63%74%6F%72"])(
    "%s → el DO recibe una petición CANÓNICA de connector (nunca de mundo)",
    async (path) => {
      const h = await harness(ACCESS);
      const res = await app.request(path, { headers: { ...UPGRADE, Authorization: `Bearer ${SECRET}` } }, h.env);
      expect(res.status).toBe(200); // lo que devuelva el stub del DO
      expect(h.forwarded).toHaveLength(1);
      const req = h.forwarded[0] as Request;
      expect(new URL(req.url).pathname).toBe("/ws/connector");
      expect(req.headers.get("X-AC-Route")).toBe("connector");
      expect(req.headers.get("X-AC-Connector-Id")).toBe(CONNECTOR_ID);
      expect(req.headers.get("X-AC-Building-Id")).toBe(BUILDING_ID);
      expect(req.headers.get("Authorization")).toBeNull();
    },
  );

  it("doble codificación (/ws/%2563onnector) no es la ruta de máquina: Access → 401 y el DO no se toca", async () => {
    const h = await harness(ACCESS);
    const res = await app.request("/ws/%2563onnector", { headers: { ...UPGRADE, Authorization: `Bearer ${SECRET}` } }, h.env);
    expect(res.status).toBe(401);
    expect(h.forwarded).toHaveLength(0);
  });

  it("el secreto de un connector no abre /ws/world (Access → 401)", async () => {
    const h = await harness(ACCESS);
    const res = await app.request("/ws/world", { headers: { ...UPGRADE, Authorization: `Bearer ${SECRET}` } }, h.env);
    expect(res.status).toBe(401);
    expect(h.forwarded).toHaveLength(0);
  });
});

describe("B1/A10: las cabeceras X-AC-* del cliente se borran en TODAS las rutas reenviadas", () => {
  const SPOOF = {
    "X-AC-Route": "connector",
    "x-ac-connector-id": "evil",
    "X-AC-Building-Id": "dokploy-01",
    "X-AC-Actor": "root@evil",
    "X-AC-Anything": "1",
  };

  it("/ws/world: ruta 'world' fijada por el Worker y sin identidad de connector", async () => {
    const h = await harness(BYPASS);
    await app.request("/ws/world", { headers: { ...UPGRADE, ...SPOOF } }, h.env);
    expect(h.forwarded).toHaveLength(1);
    const req = h.forwarded[0] as Request;
    expect(new URL(req.url).pathname).toBe("/ws/world");
    expect(req.headers.get("X-AC-Route")).toBe("world");
    for (const name of ["X-AC-Connector-Id", "X-AC-Building-Id", "X-AC-Actor", "X-AC-Anything"]) expect(req.headers.get(name)).toBeNull();
  });

  it("/ws/terminal: ruta 'terminal', actor de Access (no el del cliente) y sin id de connector", async () => {
    const h = await harness(BYPASS);
    await app.request(`/ws/terminal?buildingId=${BUILDING_ID}`, { headers: { ...UPGRADE, ...SPOOF } }, h.env);
    expect(h.forwarded).toHaveLength(1);
    const req = h.forwarded[0] as Request;
    expect(new URL(req.url).pathname).toBe("/ws/terminal");
    expect(req.headers.get("X-AC-Route")).toBe("terminal");
    expect(req.headers.get("X-AC-Actor")).toBe("dev");
    expect(req.headers.get("X-AC-Building-Id")).toBe(BUILDING_ID);
    expect(req.headers.get("X-AC-Connector-Id")).toBeNull();
    expect(req.headers.get("X-AC-Anything")).toBeNull();
  });

  it("/ws/connector: una X-AC-Route falsificada no cambia el tipo", async () => {
    const h = await harness(ACCESS);
    await app.request("/ws/%63onnector", { headers: { ...UPGRADE, ...SPOOF, "X-AC-Route": "world", Authorization: `Bearer ${SECRET}` } }, h.env);
    expect(h.forwarded).toHaveLength(1);
    const req = h.forwarded[0] as Request;
    expect(req.headers.get("X-AC-Route")).toBe("connector");
    expect(req.headers.get("X-AC-Connector-Id")).toBe(CONNECTOR_ID);
    expect(req.headers.get("X-AC-Building-Id")).toBe(BUILDING_ID);
    expect(req.headers.get("X-AC-Actor")).toBeNull();
  });
});
