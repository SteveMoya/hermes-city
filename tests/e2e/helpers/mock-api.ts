// API y WebSockets simulados para las pruebas E2E de la Fase 4: no hace falta Worker.
// Guarda todo lo que el navegador pide (rutas y cuerpos) para comprobar qué toca cada rol.
import type { Page, Route, WebSocketRoute } from "@playwright/test";

const AT = "2026-11-26T12:00:00.000Z";

export interface MockBuilding {
  id: string;
  name: string;
  host: string;
  provider: string;
  state: "healthy" | "offline";
  style?: string;
  floors: Array<{ id: string; name: string; kind: string; position: number }>;
  connector: { id: string; status: "online" | "pending" | "offline" | "revoked" } | null;
}

export interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

export interface MockApi {
  buildings: MockBuilding[];
  authed: boolean;
  requests: Recorded[];
  sockets: Array<{ path: string; ws: WebSocketRoute }>;
  /** Credenciales aceptadas por el login simulado. */
  credentials: { username: string; password: string };
  /** Respuestas forzadas del login (p. ej. 429), consumidas en orden. */
  loginOverrides: Array<{ status: number; retryAfter?: string }>;
  pushToAdminSockets: (message: unknown) => void;
}

export function makeBuilding(index: number, overrides: Partial<MockBuilding> = {}): MockBuilding {
  return {
    id: `srv-${index}`,
    name: `server-${index}`,
    host: `10.0.0.${index}`,
    provider: "Hetzner",
    state: "healthy",
    floors: [
      { id: `srv-${index}-f0`, name: "Sala de máquinas", kind: "infra", position: 0 },
      { id: `srv-${index}-f1`, name: "Taller", kind: "workspace", position: 1 },
    ],
    connector: null,
    ...overrides,
  };
}

function fullBuilding(b: MockBuilding, index: number) {
  return {
    id: b.id,
    name: b.name,
    host: b.host,
    provider: b.provider,
    region: "eu",
    os: "linux",
    state: b.state,
    skin: { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "night", ...(b.style ? { style: b.style } : {}) },
    position: { x: (index - 1) * 7, z: 0 },
    metrics: null,
    connector: b.connector
      ? { id: b.connector.id, status: b.connector.status, version: "0.4.0", hostname: b.host, lastHeartbeatAt: AT, terminalEnabled: false }
      : null,
    floors: b.floors.map((f, i) => ({
      id: f.id,
      name: f.name,
      kind: f.kind,
      position: f.position,
      capacity: 4,
      agents:
        i === 0
          ? [
              {
                id: `${f.id}-a0`,
                name: `agente-${b.name}`,
                role: "ops",
                state: "working",
                model: "hermes-x",
                task: "secreto: revisar discos",
                sprite: { pack: "office-worker", palette: "cobalt" },
                tokensToday: 10,
                lastSeenAt: AT,
                source: "manual",
              },
            ]
          : [],
    })),
  };
}

function publicBuilding(b: MockBuilding, index: number) {
  return {
    id: `p-${index}`,
    label: `Servidor ${index + 1}`,
    skin: { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "night", ...(b.style ? { style: b.style } : {}) },
    online: b.state !== "offline",
    floors: b.floors.map((f, i) => ({
      id: `p-${index}-${i}`,
      kind: f.kind,
      position: f.position,
      capacity: 4,
      agents: i === 0 ? [{ id: `p-${index}-${i}-a`, sprite: { pack: "office-worker", palette: "cobalt" }, state: "working" }] : [],
    })),
  };
}

function json(route: Route, status: number, body: unknown, headers: Record<string, string> = {}): Promise<void> {
  return route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });
}

export async function installMockApi(page: Page, init: { authed?: boolean; buildings: MockBuilding[] }): Promise<MockApi> {
  const api: MockApi = {
    buildings: init.buildings,
    authed: init.authed ?? false,
    requests: [],
    sockets: [],
    credentials: { username: "steve", password: "pw-ok" },
    loginOverrides: [],
    pushToAdminSockets: (message) => {
      for (const s of api.sockets) if (s.path === "/ws/world") s.ws.send(JSON.stringify(message));
    },
  };
  let counter = 100;

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    let body: unknown = null;
    const raw = request.postData();
    if (raw) {
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        body = raw;
      }
    }
    api.requests.push({ method, path: url.pathname, body });
    const path = url.pathname;

    if (path === "/api/health") return json(route, 200, { ok: true });
    if (path === "/api/auth/me") {
      return json(route, 200, api.authed ? { authenticated: true, username: "steve", expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() } : { authenticated: false });
    }
    if (path === "/api/auth/login" && method === "POST") {
      const forced = api.loginOverrides.shift();
      if (forced) return json(route, forced.status, { error: "x" }, forced.retryAfter ? { "Retry-After": forced.retryAfter } : {});
      const credentials = body as { username?: string; password?: string } | null;
      if (credentials?.username === api.credentials.username && credentials.password === api.credentials.password) {
        api.authed = true;
        return json(route, 200, { authenticated: true, username: "steve", expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() });
      }
      return json(route, 401, { error: "Credenciales no válidas" });
    }
    if (path === "/api/auth/logout") {
      api.authed = false;
      return route.fulfill({ status: 204 });
    }
    if (path === "/api/public/world") return json(route, 200, { buildings: api.buildings.map(publicBuilding) });
    if (!api.authed) return json(route, 401, { error: "No autorizado" });

    if (path === "/api/world") {
      return json(route, 200, { id: "w", name: "Mi ciudad", ownerId: "o", buildings: api.buildings.map(fullBuilding), alerts: [] });
    }
    if (path === "/api/buildings" && method === "POST") {
      const input = body as { name: string; host?: string; provider?: string; skin?: { style?: string } };
      const id = `new-${++counter}`;
      api.buildings.push(makeBuilding(counter, { id, name: input.name, host: input.host ?? "", provider: input.provider ?? "", floors: [], ...(input.skin?.style ? { style: input.skin.style } : {}) }));
      return json(route, 201, { id });
    }
    if (path === "/api/floors" && method === "POST") {
      const input = body as { buildingId: string; name: string; kind: string; position: number };
      const building = api.buildings.find((b) => b.id === input.buildingId);
      const id = `fl-${++counter}`;
      building?.floors.push({ id, name: input.name, kind: input.kind, position: input.position });
      return json(route, 201, { id });
    }
    const del = /^\/api\/buildings\/([^/]+)$/.exec(path);
    if (del && method === "DELETE") {
      api.buildings = api.buildings.filter((b) => b.id !== decodeURIComponent(del[1] ?? ""));
      return route.fulfill({ status: 204 });
    }
    if (path === "/api/connectors/token" && method === "POST") {
      return json(route, 201, { token: "tok_E2E_123", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), installCommand: "unused" });
    }
    return json(route, 404, { error: "Ruta no simulada" });
  });

  await page.routeWebSocket(/\/ws\//, (ws) => {
    const path = new URL(ws.url()).pathname;
    api.sockets.push({ path, ws });
    api.requests.push({ method: "WS", path, body: null });
    if (path === "/ws/public") ws.send(JSON.stringify({ type: "public.snapshot", world: { buildings: api.buildings.map(publicBuilding) } }));
    ws.onMessage((message) => {
      if (typeof message === "string" && message.includes("ping")) ws.send(JSON.stringify({ type: "pong", at: AT }));
    });
  });

  return api;
}
