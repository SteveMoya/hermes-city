// Enrutado de sockets Worker → WorldRoom (T10, bloqueante B1 del verificador T9).
//
// El Worker decide el TIPO de socket DESPUÉS del enrutado de Hono (que casa la ruta ya
// decodificada: /ws/%63onnector llega al manejador de /ws/connector) y de la autenticación, y
// se lo dice al Durable Object con la cabecera interna X-AC-Route sobre una petición CANÓNICA
// reconstruida aquí (URL /ws/<tipo>, sin query ni credenciales). El DO solo cree a esa cabecera:
// nunca mira la URL cruda, así una ruta codificada no puede convertir el secreto de un
// connector en un socket de mundo. Las X-AC-* del cliente se borran en TODA petición reenviada.
// Módulo PURO (Request/Headers estándar): se prueba en Node (tests/unit/worker-*.test.ts).
import {
  attachmentOf,
  connectorBuildingTag,
  connectorTag,
  TAG_CONNECTOR,
  TAG_TERMINAL,
  TAG_WORLD,
  terminalBuildingTag,
  terminalSessionTag,
  type SocketHub,
} from "./room-sockets";

export const SOCKET_ROUTES = ["world", "terminal", "connector"] as const;
export type SocketRouteKind = (typeof SOCKET_ROUTES)[number];

/** Cabeceras internas Worker → DO. Solo las fija el Worker (las del cliente se borran). */
export const ROUTE_HEADER = "X-AC-Route";
export const CONNECTOR_ID_HEADER = "X-AC-Connector-Id";
export const BUILDING_ID_HEADER = "X-AC-Building-Id";
export const ACTOR_HEADER = "X-AC-Actor";

const INTERNAL_PREFIX = "x-ac-";
/** Credenciales del navegador o del connector: nunca viajan al Durable Object. */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["authorization", "cookie", "cf-access-jwt-assertion"]);

export type SocketRoute =
  | { kind: "world" }
  | { kind: "terminal"; buildingId: string; actor: string }
  | { kind: "connector"; connectorId: string; buildingId: string };

export type RouteResolution = { ok: true; route: SocketRoute } | { ok: false; status: 400; error: string };

/**
 * Petición canónica hacia el DO: misma cabecera Upgrade/Sec-WebSocket-*, URL /ws/<tipo> sin
 * query, sin credenciales y con X-AC-* SOLO del Worker (`internal` + X-AC-Route).
 */
export function buildRoomRequest(raw: Request, kind: SocketRouteKind, internal: Readonly<Record<string, string>> = {}): Request {
  const headers = new Headers(raw.headers);
  for (const name of [...headers.keys()]) {
    if (name.startsWith(INTERNAL_PREFIX) || CREDENTIAL_HEADERS.has(name)) headers.delete(name);
  }
  for (const [name, value] of Object.entries(internal)) {
    const lower = name.toLowerCase();
    // Programación defensiva: por aquí solo pasan cabeceras internas, y X-AC-Route la fija `kind`.
    if (!lower.startsWith(INTERNAL_PREFIX) || lower === ROUTE_HEADER.toLowerCase()) {
      throw new Error(`cabecera interna no permitida: ${name}`);
    }
    headers.set(name, value);
  }
  headers.set(ROUTE_HEADER, kind);
  const url = new URL(`/ws/${kind}`, raw.url);
  return new Request(url.toString(), { method: "GET", headers });
}

const bad = (error: string): RouteResolution => ({ ok: false, status: 400, error });

/** Despacho del DO: el tipo sale SOLO de X-AC-Route. Desconocido o incompleto → 400. */
export function resolveSocketRoute(headers: Headers): RouteResolution {
  const kind = headers.get(ROUTE_HEADER);
  const connectorId = headers.get(CONNECTOR_ID_HEADER);
  const buildingId = headers.get(BUILDING_ID_HEADER);
  const actor = headers.get(ACTOR_HEADER);
  switch (kind) {
    case "connector":
      if (!connectorId || !buildingId) return bad("Petición de connector incompleta");
      return { ok: true, route: { kind: "connector", connectorId, buildingId } };
    case "terminal":
      // Una credencial de connector SOLO produce sockets de connector.
      if (connectorId !== null) return bad("Una sesión de terminal no lleva credencial de connector");
      if (!buildingId || !actor) return bad("Petición de terminal incompleta");
      return { ok: true, route: { kind: "terminal", buildingId, actor } };
    case "world":
      if (connectorId !== null) return bad("Un socket de mundo no lleva credencial de connector");
      return { ok: true, route: { kind: "world" } };
    default:
      return bad("Tipo de socket desconocido");
  }
}

/** Etiquetas de hibernación por tipo. La de id del connector solo la llevan sus sockets. */
export function socketTags(route: SocketRoute, sessionId: string): string[] {
  switch (route.kind) {
    case "connector":
      return [TAG_CONNECTOR, connectorTag(route.connectorId), connectorBuildingTag(route.buildingId)];
    case "terminal":
      return [TAG_TERMINAL, terminalBuildingTag(route.buildingId), terminalSessionTag(sessionId)];
    case "world":
      return [TAG_WORLD];
  }
}

/**
 * Revocación (defensa en profundidad): TODOS los sockets ligados al connector, sean del tipo
 * que sean — por etiqueta y por adjunto.
 */
export function connectorSocketsToClose(hub: SocketHub, connectorId: string): WebSocket[] {
  const selected = new Set<WebSocket>(hub.getWebSockets(connectorTag(connectorId)));
  for (const ws of hub.getWebSockets()) {
    const att = attachmentOf(ws);
    if (att.kind === "connector" && att.connectorId === connectorId) selected.add(ws);
  }
  return [...selected];
}
