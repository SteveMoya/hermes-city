// API simulada de las claves de agente para los E2E. Se registra DESPUÉS de `installMockApi`: en
// Playwright la última ruta registrada tiene prioridad, así que estas rutas ganan a su «404 no
// simulada». Guarda cada petición para comprobar rutas y cuerpos.
import type { Page, Route } from "@playwright/test";
import {
  AGENT_KEY_DEFAULT_EXPIRY_DAYS,
  AGENT_KEY_DISPLAY_PREFIX_LENGTH,
  AGENT_KEY_SECRET_PREFIX,
  type AgentKeyCreateRequest,
  type AgentKeyInfo,
} from "../../../src/lib/keys-protocol";
import type { MockApi, Recorded } from "./mock-api";

const DAY = 86_400_000;
const at = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();

export interface KeysMock {
  keys: AgentKeyInfo[];
  /** Peticiones a /api/keys…, en orden. */
  requests: Recorded[];
  /** Secretos emitidos por el alta simulada, en orden. */
  secrets: string[];
  /** Respuestas forzadas de la lista (p. ej. 500), consumidas en orden. */
  listFailures: number[];
}

/**
 * Secreto de prueba: cumple `AGENT_KEY_SECRET_PATTERN` y es obviamente falso (relleno de «A» más
 * un contador de dos cifras). Nunca tiene aspecto de credencial real.
 */
export function fakeSecret(kind: "api" | "mcp", index: number): string {
  return `${AGENT_KEY_SECRET_PREFIX[kind]}${"A".repeat(41)}${String(index % 100).padStart(2, "0")}`;
}

export function makeKey(index: number, over: Partial<AgentKeyInfo> = {}): AgentKeyInfo {
  const kind = over.kind ?? "api";
  return {
    id: `key-${index}`,
    name: `clave-${index}`,
    kind,
    prefix: fakeSecret(kind, index).slice(0, AGENT_KEY_DISPLAY_PREFIX_LENGTH),
    scopes: ["read"],
    buildingIds: null,
    ptyBuildingIds: [],
    originBuildingId: null,
    status: "active",
    createdAt: at(-index * DAY),
    createdBy: "steve",
    expiresAt: at(60 * DAY),
    revokedAt: null,
    lastUsedAt: null,
    ...over,
  };
}

function json(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

export async function installKeysMock(page: Page, api: MockApi, init: { keys?: AgentKeyInfo[] } = {}): Promise<KeysMock> {
  const mock: KeysMock = { keys: init.keys ?? [], requests: [], secrets: [], listFailures: [] };
  let counter = 100;

  await page.route(/\/api\/keys(\/|$|\?)/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const raw = request.postData();
    const body: unknown = raw ? (JSON.parse(raw) as unknown) : null;
    mock.requests.push({ method, path, body });
    if (!api.authed) return json(route, 401, { error: "No autorizado" });

    if (path === "/api/keys" && method === "GET") {
      const forced = mock.listFailures.shift();
      if (forced !== undefined) return json(route, forced, { error: "D1 no responde" });
      return json(route, 200, { keys: mock.keys });
    }
    if (path === "/api/keys" && method === "POST") {
      const input = body as AgentKeyCreateRequest;
      const index = ++counter;
      const secret = fakeSecret(input.kind, index);
      const key = makeKey(index, {
        name: input.name,
        kind: input.kind,
        prefix: secret.slice(0, AGENT_KEY_DISPLAY_PREFIX_LENGTH),
        scopes: input.scopes,
        buildingIds: input.buildingIds,
        originBuildingId: input.originBuildingId ?? null,
        createdAt: at(0),
        expiresAt: at((input.expiresInDays ?? AGENT_KEY_DEFAULT_EXPIRY_DAYS) * DAY),
      });
      mock.keys.push(key);
      mock.secrets.push(secret);
      return json(route, 201, { key, secret });
    }
    const revoke = /^\/api\/keys\/([^/]+)\/revoke$/.exec(path);
    if (revoke && method === "POST") {
      const key = mock.keys.find((k) => k.id === decodeURIComponent(revoke[1] ?? ""));
      if (!key) return json(route, 404, { error: "Clave no encontrada" });
      key.status = "revoked";
      key.revokedAt = at(0);
      key.ptyBuildingIds = [];
      return json(route, 200, { key });
    }
    const grant = /^\/api\/keys\/([^/]+)\/pty\/([^/]+)$/.exec(path);
    if (grant && method === "PUT") {
      const key = mock.keys.find((k) => k.id === decodeURIComponent(grant[1] ?? ""));
      const buildingId = decodeURIComponent(grant[2] ?? "");
      if (!key) return json(route, 404, { error: "Clave no encontrada" });
      if (!key.scopes.includes("terminal:pty")) return json(route, 409, { error: "La clave no tiene el alcance de terminal completa" });
      const enabled = (body as { enabled?: unknown } | null)?.enabled === true;
      key.ptyBuildingIds = enabled ? [...new Set([...key.ptyBuildingIds, buildingId])] : key.ptyBuildingIds.filter((id) => id !== buildingId);
      return json(route, 200, { key });
    }
    const remove = /^\/api\/keys\/([^/]+)$/.exec(path);
    if (remove && method === "DELETE") {
      const id = decodeURIComponent(remove[1] ?? "");
      if (!mock.keys.some((k) => k.id === id)) return json(route, 404, { error: "Clave no encontrada" });
      mock.keys = mock.keys.filter((k) => k.id !== id);
      return json(route, 200, { id });
    }
    return json(route, 404, { error: "Ruta de claves no simulada" });
  });

  return mock;
}
