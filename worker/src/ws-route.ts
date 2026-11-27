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
  publicIpTag,
  sessionTag,
  TAG_CONNECTOR,
  TAG_PUBLIC,
  TAG_TERMINAL,
  TAG_WORLD,
  terminalBuildingTag,
  terminalSessionTag,
  type SocketHub,
} from "./room-sockets";

export const SOCKET_ROUTES = ["world", "terminal", "connector", "public"] as const;
export type SocketRouteKind = (typeof SOCKET_ROUTES)[number];

/** Cabeceras internas Worker → DO. Solo las fija el Worker (las del cliente se borran). */
export const ROUTE_HEADER = "X-AC-Route";
export const CONNECTOR_ID_HEADER = "X-AC-Connector-Id";
export const BUILDING_ID_HEADER = "X-AC-Building-Id";
export const ACTOR_HEADER = "X-AC-Actor";
/** Fase 4: hash (hex) de la IP del visitante, solo para los topes del socket público. */
export const IP_HEADER = "X-AC-Ip";
/** Fase 4: sesión de login que abrió un socket de administrador (id y caducidad en segundos Unix). */
export const SESSION_ID_HEADER = "X-AC-Session-Id";
export const SESSION_EXP_HEADER = "X-AC-Session-Exp";

const INTERNAL_PREFIX = "x-ac-";
/** Credenciales del navegador o del connector: nunca viajan al Durable Object. */
/** La IP del visitante tampoco viaja en claro al DO: solo su HMAC (X-AC-Ip) para los topes. */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["authorization", "cookie", "cf-access-jwt-assertion", "cf-connecting-ip"]);

export interface RouteSession {
  sid: string;
  exp: number;
}

export type SocketRoute =
  | { kind: "world"; session?: RouteSession }
  | { kind: "terminal"; buildingId: string; actor: string; session?: RouteSession }
  | { kind: "connector"; connectorId: string; buildingId: string }
  | { kind: "public"; ipHash: string };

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

const SID_PATTERN = /^[0-9a-f]{32}$/;
const IP_HASH_PATTERN = /^[0-9a-f]{16,64}$/;

/** sid y exp van juntos o ausentes y con forma estricta; si no, la petición es inconsistente. */
function readRouteSession(headers: Headers): { ok: true; session?: RouteSession } | { ok: false } {
  const sid = headers.get(SESSION_ID_HEADER);
  const exp = headers.get(SESSION_EXP_HEADER);
  if (sid === null && exp === null) return { ok: true };
  if (sid === null || exp === null || !SID_PATTERN.test(sid) || !/^\d{1,12}$/.test(exp)) return { ok: false };
  return { ok: true, session: { sid, exp: Number(exp) } };
}

/** Despacho del DO: el tipo sale SOLO de X-AC-Route. Desconocido o incompleto → 400. */
export function resolveSocketRoute(headers: Headers): RouteResolution {
  const kind = headers.get(ROUTE_HEADER);
  const connectorId = headers.get(CONNECTOR_ID_HEADER);
  const buildingId = headers.get(BUILDING_ID_HEADER);
  const actor = headers.get(ACTOR_HEADER);
  const ip = headers.get(IP_HEADER);
  const session = readRouteSession(headers);
  // La IP solo la lleva el socket público, y este solo la lleva a ella.
  if (kind !== "public" && ip !== null) return bad("Cabecera de IP en un socket que no es público");
  switch (kind) {
    case "connector":
      if (!connectorId || !buildingId) return bad("Petición de connector incompleta");
      if (headers.has(SESSION_ID_HEADER) || headers.has(SESSION_EXP_HEADER)) return bad("Un connector no lleva sesión de login");
      return { ok: true, route: { kind: "connector", connectorId, buildingId } };
    case "terminal":
      // Una credencial de connector SOLO produce sockets de connector.
      if (connectorId !== null) return bad("Una sesión de terminal no lleva credencial de connector");
      if (!buildingId || !actor) return bad("Petición de terminal incompleta");
      if (!session.ok) return bad("Sesión de login no válida");
      return { ok: true, route: session.session ? { kind: "terminal", buildingId, actor, session: session.session } : { kind: "terminal", buildingId, actor } };
    case "world":
      if (connectorId !== null) return bad("Un socket de mundo no lleva credencial de connector");
      if (!session.ok) return bad("Sesión de login no válida");
      return { ok: true, route: session.session ? { kind: "world", session: session.session } : { kind: "world" } };
    case "public":
      // Un socket público es anónimo: ninguna identidad, credencial ni sesión.
      if (connectorId !== null || buildingId !== null || actor !== null || headers.has(SESSION_ID_HEADER) || headers.has(SESSION_EXP_HEADER)) {
        return bad("Un socket público no lleva identidad");
      }
      if (ip === null || !IP_HASH_PATTERN.test(ip)) return bad("Petición pública sin hash de IP");
      return { ok: true, route: { kind: "public", ipHash: ip } };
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
      return [TAG_TERMINAL, terminalBuildingTag(route.buildingId), terminalSessionTag(sessionId), ...(route.session ? [sessionTag(route.session.sid)] : [])];
    case "world":
      return route.session ? [TAG_WORLD, sessionTag(route.session.sid)] : [TAG_WORLD];
    case "public":
      return [TAG_PUBLIC, publicIpTag(route.ipHash)];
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
