// Tabla ruta → alcance de las claves de agente (fase 10). Función PURA sobre método + ruta.
//
// LISTA BLANCA Y FALLA CERRADO: lo que no esté aquí responde 403 con una clave, tenga los alcances
// que tenga. Una ruta nueva del Worker NO es accesible con clave hasta que alguien la añada aquí a
// propósito (y a la matriz de tests/unit/agent-keys-guard.test.ts).
//
// Lo que NUNCA entra en esta tabla (queda solo para la sesión humana): gestión de claves
// (KEY_ROUTES), alta/edición/borrado de servidores, pisos y agentes, exportación, ingesta, emitir o
// revocar tokens de connector, habilitar la PTY de un servidor, ajustes del servidor, marcar
// notificaciones y TODOS los WebSocket. `terminal:readonly` abre solo `POST …/terminal/exec` y
// `terminal:pty` las cuatro rutas de sesión PTY (que además exigen concesión humana por servidor).
import type { AgentKeyScope } from "../../src/lib/keys-protocol";

export interface KeyRouteRule {
  method: "GET" | "POST";
  /** Ruta tal como la registra Hono (para contrastarla con las rutas reales en las pruebas). */
  template: string;
  pattern: RegExp;
  /** Basta con UNO de estos alcances para pasar el guard. */
  scopes: readonly AgentKeyScope[];
  /** La ruta lleva `:id` de servidor (primer grupo del patrón): se aplica la restricción por servidor. */
  building: boolean;
  /** El alcance exacto depende del cuerpo: lo decide el manejador con `actionScope`/`storageScope`. */
  refine?: "action" | "storage";
}

const SEGMENT = "([^/]+)";
/** Id de sesión de terminal (UUID). Sin grupo de captura: el primer grupo es siempre el servidor. */
const SESSION = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Mismo formato que los ids del Worker (validation.ts). En la ruta se exige literal, sin decodificar. */
const CANONICAL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const KEY_ROUTE_RULES: readonly KeyRouteRule[] = [
  { method: "GET", template: "/api/world", pattern: /^\/api\/world$/, scopes: ["read"], building: false },
  { method: "GET", template: "/api/notifications", pattern: /^\/api\/notifications$/, scopes: ["read"], building: false },
  { method: "GET", template: "/api/audit", pattern: /^\/api\/audit$/, scopes: ["audit"], building: false },
  { method: "GET", template: "/api/buildings/:id/admin", pattern: new RegExp(`^/api/buildings/${SEGMENT}/admin$`), scopes: ["read"], building: true },
  { method: "GET", template: "/api/buildings/:id/actions/:actionId", pattern: new RegExp(`^/api/buildings/${SEGMENT}/actions/[^/]+$`), scopes: ["read"], building: true },
  { method: "POST", template: "/api/buildings/:id/actions", pattern: new RegExp(`^/api/buildings/${SEGMENT}/actions$`), scopes: ["read", "actions"], building: true, refine: "action" },
  { method: "POST", template: "/api/buildings/:id/storage", pattern: new RegExp(`^/api/buildings/${SEGMENT}/storage$`), scopes: ["read", "actions", "files:write"], building: true, refine: "storage" },
  // Entrega 3: UN comando de la lista cerrada de solo lectura, en petición/respuesta (key-terminal-route.ts).
  { method: "POST", template: "/api/buildings/:id/terminal/exec", pattern: new RegExp(`^/api/buildings/${SEGMENT}/terminal/exec$`), scopes: ["terminal:readonly"], building: true },
  // Entrega 3: sesiones PTY. El alcance es solo la PRIMERA condición: abrir exige además concesión humana
  // para ese servidor, terminal habilitada y --allow-pty (world-do.ts, `keyPtyOpen`). No hay ruta que liste sesiones.
  { method: "POST", template: "/api/buildings/:id/terminal/sessions", pattern: new RegExp(`^/api/buildings/${SEGMENT}/terminal/sessions$`), scopes: ["terminal:pty"], building: true },
  { method: "POST", template: "/api/buildings/:id/terminal/sessions/:sessionId/input", pattern: new RegExp(`^/api/buildings/${SEGMENT}/terminal/sessions/${SESSION}/input$`), scopes: ["terminal:pty"], building: true },
  { method: "GET", template: "/api/buildings/:id/terminal/sessions/:sessionId/output", pattern: new RegExp(`^/api/buildings/${SEGMENT}/terminal/sessions/${SESSION}/output$`), scopes: ["terminal:pty"], building: true },
  { method: "POST", template: "/api/buildings/:id/terminal/sessions/:sessionId/close", pattern: new RegExp(`^/api/buildings/${SEGMENT}/terminal/sessions/${SESSION}/close$`), scopes: ["terminal:pty"], building: true },
  // Parte B: delegar en otros servidores. Sin servidor en la ruta: el origen es el de la clave y el destino lo
  // valida el manejador (delegation-route.ts) contra «Colaboración», no contra `buildingIds`.
  { method: "GET", template: "/api/delegation/targets", pattern: /^\/api\/delegation\/targets$/, scopes: ["tasks:delegate"], building: false },
  { method: "POST", template: "/api/delegation/tasks", pattern: /^\/api\/delegation\/tasks$/, scopes: ["tasks:delegate"], building: false },
  { method: "GET", template: "/api/delegation/tasks/:taskId", pattern: /^\/api\/delegation\/tasks\/[^/]+$/, scopes: ["tasks:delegate"], building: false },
];

export interface KeyRouteMatch {
  rule: KeyRouteRule;
  /** Segmento de servidor de la ruta, tal cual llegó (sin decodificar); null si la ruta no lleva. */
  buildingId: string | null;
}

/** Regla de la ruta, o null si una clave no puede usarla. HEAD se trata como GET (igual que Hono). */
export function matchKeyRoute(method: string, path: string): KeyRouteMatch | null {
  const effective = method === "HEAD" ? "GET" : method;
  for (const rule of KEY_ROUTE_RULES) {
    if (rule.method !== effective) continue;
    const match = rule.pattern.exec(path);
    if (match) return { rule, buildingId: rule.building ? (match[1] ?? "") : null };
  }
  return null;
}

/** Motivo de una negativa (para la auditoría): ruta fuera de la tabla, alcance o servidor. */
export type KeyRouteDenial = "route" | "scope" | "building";

export type KeyRouteDecision =
  | { ok: true; rule: KeyRouteRule; buildingId: string | null }
  | { ok: false; reason: KeyRouteDenial; error: string };

/**
 * ¿Puede una clave con estos alcances y esta lista de servidores (null = todos) usar la ruta?
 * Orden: ruta en la tabla → alcance → servidor. Un id de servidor no canónico se deniega a toda
 * clave: así el servidor que se compara es exactamente el que el manejador verá.
 */
export function authorizeKeyRoute(method: string, path: string, scopes: readonly AgentKeyScope[], buildingIds: readonly string[] | null): KeyRouteDecision {
  const match = matchKeyRoute(method, path);
  if (!match) return { ok: false, reason: "route", error: "Esta ruta no admite claves de agente" };
  if (!match.rule.scopes.some((s) => scopes.includes(s))) {
    return { ok: false, reason: "scope", error: `La clave no tiene el alcance necesario (${match.rule.scopes.join(" o ")})` };
  }
  if (match.buildingId !== null) {
    if (!CANONICAL_ID.test(match.buildingId)) return { ok: false, reason: "building", error: "id de servidor no válido" };
    if (buildingIds !== null && !buildingIds.includes(match.buildingId)) {
      return { ok: false, reason: "building", error: "La clave no tiene acceso a este servidor" };
    }
  }
  return { ok: true, rule: match.rule, buildingId: match.buildingId };
}

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>)[key] : undefined;
}

/** `POST …/actions`: solo `proc.list` es lectura; cualquier otra cosa (también lo no reconocido) exige `actions`. */
export function actionScope(body: unknown): AgentKeyScope {
  return field(body, "action") === "proc.list" ? "read" : "actions";
}

/**
 * `POST …/storage`: `audit` y `list` son navegación (`read`); `read` y `text` transportan contenido
 * (`actions`); `write`, `remove` y CUALQUIER operación no reconocida exigen `files:write`. `actions`
 * no permite escribir ni borrar: en un host con `--allow-files-write` eso equivale a ejecutar código.
 */
export function storageScope(body: unknown): AgentKeyScope {
  const op = field(body, "op");
  if (op === "audit" || op === "list") return "read";
  if (op === "read" || op === "text") return "actions";
  return "files:write";
}
