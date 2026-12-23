// Lógica pura de la vista «Claves»: estado y orden de las filas, etiquetas, validación del
// formulario de alta, concesiones de terminal completa y ejemplo de uso. Sin React ni red: el
// componente pinta y el cliente REST (`keys-client.ts`) habla con el Worker.
import {
  AGENT_KEY_DEFAULT_EXPIRY_DAYS,
  AGENT_KEY_MAX_EXPIRY_DAYS,
  AGENT_KEY_NAME_MAX,
  AGENT_KEY_PTY_RECOMMENDED_EXPIRY_DAYS,
  AGENT_KEY_SCOPES,
  AGENT_KEY_SCOPE_LABELS,
  type AgentKeyCreateRequest,
  type AgentKeyInfo,
  type AgentKeyKind,
  type AgentKeyScope,
  type AgentKeyStatus,
} from "../../lib/keys-protocol";
import { relativeTime } from "../../lib/notifications-model";
import type { SearchField } from "../../lib/text-search";

/** Lo mínimo que la vista necesita de un servidor. */
export interface KeyBuilding {
  id: string;
  name: string;
}

/* ------------------------------------------------------------------ */
/* Estado y orden                                                       */
/* ------------------------------------------------------------------ */

export const KEY_STATUS_LABELS: Record<AgentKeyStatus, string> = { active: "Activa", expired: "Caducada", revoked: "Revocada" };
export const KEY_KIND_LABELS: Record<AgentKeyKind, string> = { api: "API", mcp: "MCP" };

/** Qué permite cada alcance, en una línea, para el formulario de alta. */
export const KEY_SCOPE_HINTS: Record<AgentKeyScope, string> = {
  read: "Estado del mundo, administración de un servidor, procesos y notificaciones.",
  actions: "Acciones de servidor y lectura del contenido de archivos.",
  "files:write": "Permite modificar archivos del servidor; en hosts con escritura habilitada equivale a ejecutar código.",
  "terminal:readonly": "Los comandos de la lista cerrada de solo lectura.",
  "terminal:pty": "Un shell en el servidor, solo donde lo permitas servidor a servidor.",
  audit: "El registro de auditoría.",
  "tasks:delegate": "Encargar tareas a agentes de otros servidores con «Colaboración» activa, desde el servidor de origen que elijas.",
};

/**
 * Estado que se muestra: el del Worker, salvo que una clave «activa» ya haya pasado su caducidad
 * mientras el panel estaba abierto. Una clave revocada lo sigue estando aunque también caduque.
 */
export function effectiveStatus(key: Pick<AgentKeyInfo, "status" | "expiresAt">, now: number): AgentKeyStatus {
  if (key.status !== "active") return key.status;
  const expires = Date.parse(key.expiresAt);
  return !Number.isNaN(expires) && expires <= now ? "expired" : "active";
}

const STATUS_ORDER: Record<AgentKeyStatus, number> = { active: 0, expired: 1, revoked: 2 };

/** Activas primero (más recientes arriba); caducadas y revocadas al final. No muta la entrada. */
export function sortKeys(keys: readonly AgentKeyInfo[], now: number): AgentKeyInfo[] {
  return [...keys].sort((a, b) => {
    const byStatus = STATUS_ORDER[effectiveStatus(a, now)] - STATUS_ORDER[effectiveStatus(b, now)];
    if (byStatus !== 0) return byStatus;
    const byCreated = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return Number.isNaN(byCreated) || byCreated === 0 ? a.id.localeCompare(b.id) : byCreated;
  });
}

export function activeKeyCount(keys: readonly AgentKeyInfo[], now: number): number {
  return keys.filter((key) => effectiveStatus(key, now) === "active").length;
}

/** Sustituye la clave por su versión nueva; si no estaba (recién creada), la pone al principio. */
export function replaceKey(keys: readonly AgentKeyInfo[], next: AgentKeyInfo): AgentKeyInfo[] {
  return keys.some((key) => key.id === next.id) ? keys.map((key) => (key.id === next.id ? next : key)) : [next, ...keys];
}

/** Quita la clave eliminada de la lista, sin mover las demás. */
export function removeKey(keys: readonly AgentKeyInfo[], id: string): AgentKeyInfo[] {
  return keys.filter((key) => key.id !== id);
}

/* ------------------------------------------------------------------ */
/* Etiquetas                                                            */
/* ------------------------------------------------------------------ */

/** El prefijo identifica la clave; los puntos suspensivos dicen que el resto no se guarda. */
export function displayPrefix(prefix: string): string {
  return `${prefix}…`;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function span(ms: number): string {
  if (ms < HOUR_MS) return "menos de 1 h";
  if (ms < DAY_MS) return `${Math.floor(ms / HOUR_MS)} h`;
  // Redondeo al día más cercano: una clave recién creada a 7 días se lee «en 7 días», no «en 6».
  const days = Math.round(ms / DAY_MS);
  return `${days} ${days === 1 ? "día" : "días"}`;
}

/** Caducidad relativa: «en 80 días», «en 5 h», «hace 3 días». */
export function expiryLabel(expiresAt: string, now: number): string {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return "fecha desconocida";
  return at > now ? `en ${span(at - now)}` : `hace ${span(now - at)}`;
}

/** Último uso registrado; «Nunca» si el Worker no tiene ninguno (no se inventa una fecha). */
export function lastUsedLabel(lastUsedAt: string | null, now: number): string {
  return lastUsedAt === null ? "Nunca" : relativeTime(lastUsedAt, now);
}

export interface KeyServerItem {
  buildingId: string;
  name: string;
  /** false si el servidor ya no existe: se muestra su id, marcado. */
  known: boolean;
}

export interface KeyServers {
  /** Sin restricción: la clave vale para todos los servidores. */
  all: boolean;
  items: KeyServerItem[];
}

export function keyServers(key: Pick<AgentKeyInfo, "buildingIds">, buildings: readonly KeyBuilding[]): KeyServers {
  if (key.buildingIds === null) return { all: true, items: [] };
  return {
    all: false,
    items: key.buildingIds.map((buildingId) => {
      const building = buildings.find((b) => b.id === buildingId);
      return { buildingId, name: building?.name ?? buildingId, known: building !== undefined };
    }),
  };
}

export function scopeLabels(scopes: readonly AgentKeyScope[]): string[] {
  return AGENT_KEY_SCOPES.filter((scope) => scopes.includes(scope)).map((scope) => AGENT_KEY_SCOPE_LABELS[scope]);
}

/**
 * Campos en los que busca el campo de la vista «Claves»: nombre, prefijo, tipo, alcances, estado
 * efectivo, servidores (o «Todos») y quién la creó. Lo que se lee en la fila y en su detalle.
 */
export function keySearchFields(key: AgentKeyInfo, buildings: readonly KeyBuilding[], now: number): SearchField[] {
  const servers = keyServers(key, buildings);
  return [
    key.name,
    key.prefix,
    KEY_KIND_LABELS[key.kind],
    ...scopeLabels(key.scopes),
    KEY_STATUS_LABELS[effectiveStatus(key, now)],
    ...(servers.all ? ["Todos"] : servers.items.map((item) => item.name)),
    key.createdBy,
  ];
}

/* ------------------------------------------------------------------ */
/* Formulario de alta                                                   */
/* ------------------------------------------------------------------ */

export interface KeyDraft {
  name: string;
  kind: AgentKeyKind;
  scopes: AgentKeyScope[];
  /** true = todos los servidores (`buildingIds: null`). */
  allServers: boolean;
  buildingIds: string[];
  /** Servidor desde el que delega (solo con `tasks:delegate`); "" = sin elegir. */
  originBuildingId: string;
  /** Texto del campo: se valida como entero de días. */
  expiryDays: string;
}

export const DEFAULT_KEY_DRAFT: KeyDraft = {
  name: "",
  kind: "api",
  scopes: [],
  allServers: true,
  buildingIds: [],
  originBuildingId: "",
  expiryDays: String(AGENT_KEY_DEFAULT_EXPIRY_DAYS),
};

export type KeyDraftField = "name" | "scopes" | "servers" | "origin" | "expiry";
export type KeyDraftErrors = Partial<Record<KeyDraftField, string>>;

/** Días de caducidad del borrador, o null si no es un entero dentro de los límites del contrato. */
function parseExpiryDays(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,4}$/.test(trimmed)) return null;
  const days = Number(trimmed);
  return days >= 1 && days <= AGENT_KEY_MAX_EXPIRY_DAYS ? days : null;
}

function selectedBuildings(draft: KeyDraft, knownBuildingIds: readonly string[] | undefined): string[] {
  if (!knownBuildingIds) return [...draft.buildingIds];
  return knownBuildingIds.filter((id) => draft.buildingIds.includes(id));
}

/** Mismos límites que el contrato; un objeto vacío significa que se puede enviar. */
export function validateKeyDraft(draft: KeyDraft, knownBuildingIds: readonly string[]): KeyDraftErrors {
  const errors: KeyDraftErrors = {};
  const name = draft.name.trim();
  if (name.length === 0) errors.name = "Escribe un nombre para reconocer la clave.";
  else if (name.length > AGENT_KEY_NAME_MAX) errors.name = `El nombre admite como máximo ${AGENT_KEY_NAME_MAX} caracteres.`;
  if (draft.scopes.length === 0) errors.scopes = "Marca al menos un alcance.";
  if (!draft.allServers && selectedBuildings(draft, knownBuildingIds).length === 0) errors.servers = "Selecciona al menos un servidor o elige «Todos».";
  if (draft.scopes.includes("tasks:delegate") && !knownBuildingIds.includes(draft.originBuildingId)) errors.origin = "Elige el servidor desde el que delega la clave.";
  if (parseExpiryDays(draft.expiryDays) === null) errors.expiry = `Indica un número entero de días entre 1 y ${AGENT_KEY_MAX_EXPIRY_DAYS}.`;
  return errors;
}

export function hasErrors(errors: KeyDraftErrors): boolean {
  return Object.keys(errors).length > 0;
}

/** Cuerpo de `POST /api/keys` a partir de un borrador ya validado. */
export function keyCreateRequest(draft: KeyDraft, knownBuildingIds?: readonly string[]): AgentKeyCreateRequest {
  return {
    name: draft.name.trim(),
    kind: draft.kind,
    scopes: AGENT_KEY_SCOPES.filter((scope) => draft.scopes.includes(scope)),
    buildingIds: draft.allServers ? null : selectedBuildings(draft, knownBuildingIds),
    ...(draft.scopes.includes("tasks:delegate") ? { originBuildingId: draft.originBuildingId } : {}),
    expiresInDays: parseExpiryDays(draft.expiryDays) ?? AGENT_KEY_DEFAULT_EXPIRY_DAYS,
  };
}

/** Marca o desmarca un alcance conservando el orden del contrato. */
export function toggleScope(scopes: readonly AgentKeyScope[], scope: AgentKeyScope): AgentKeyScope[] {
  const next = scopes.includes(scope) ? scopes.filter((s) => s !== scope) : [...scopes, scope];
  return AGENT_KEY_SCOPES.filter((s) => next.includes(s));
}

export function toggleBuilding(buildingIds: readonly string[], buildingId: string): string[] {
  return buildingIds.includes(buildingId) ? buildingIds.filter((id) => id !== buildingId) : [...buildingIds, buildingId];
}

/** Con terminal completa, ¿la caducidad pedida supera la recomendada? (inválida → no se avisa aquí). */
export function ptyExpiryAboveRecommended(draft: KeyDraft): boolean {
  if (!draft.scopes.includes("terminal:pty")) return false;
  const days = parseExpiryDays(draft.expiryDays);
  return days !== null && days > AGENT_KEY_PTY_RECOMMENDED_EXPIRY_DAYS;
}

/* ------------------------------------------------------------------ */
/* Terminal completa por servidor                                       */
/* ------------------------------------------------------------------ */

export interface PtyGrantRow {
  buildingId: string;
  name: string;
  granted: boolean;
}

/**
 * Servidores donde se puede conceder la terminal completa a la clave. null = no hay sección: la
 * clave no tiene el alcance `terminal:pty` o ya no está viva.
 */
export function ptyGrantRows(key: AgentKeyInfo, buildings: readonly KeyBuilding[], now: number): PtyGrantRow[] | null {
  if (!key.scopes.includes("terminal:pty") || effectiveStatus(key, now) !== "active") return null;
  const allowed = key.buildingIds;
  return buildings
    .filter((building) => allowed === null || allowed.includes(building.id))
    .map((building) => ({ buildingId: building.id, name: building.name, granted: key.ptyBuildingIds.includes(building.id) }));
}

/* ------------------------------------------------------------------ */
/* Ejemplo de uso                                                       */
/* ------------------------------------------------------------------ */

export interface UsageExample {
  title: string;
  code: string;
  note: string | null;
}

const SECRET_PLACEHOLDER = "<pega aquí la clave>";

/** Nota del ejemplo de una clave MCP: el endpoint existe y la guía por cliente está en docs/MCP.md. */
export const MCP_USAGE_NOTE = "Transporte HTTP (Streamable HTTP): el cliente envía POST a esa URL con la cabecera Authorization: Bearer y la clave. La guía de cada cliente está en docs/MCP.md.";

/**
 * Cómo usar la clave recién creada. El ejemplo nunca lleva el secreto incrustado: así el secreto
 * solo existe en su bloque y no se copia sin querer junto al comando.
 */
export function usageExample(kind: AgentKeyKind, origin: string, scopes: readonly AgentKeyScope[]): UsageExample {
  const base = origin.replace(/\/+$/, "");
  if (kind === "mcp") {
    return {
      title: "Configuración del servidor MCP",
      code: JSON.stringify({ mcpServers: { "agents-city": { type: "http", url: `${base}/mcp`, headers: { Authorization: `Bearer ${SECRET_PLACEHOLDER}` } } } }, null, 2),
      note: MCP_USAGE_NOTE,
    };
  }
  return {
    title: "Ejemplo con curl",
    code: `export AGENTS_CITY_KEY="${SECRET_PLACEHOLDER}"\ncurl -H "Authorization: Bearer $AGENTS_CITY_KEY" ${base}/api/world`,
    note: scopes.includes("read") ? null : `Este ejemplo lee el estado del mundo, que exige el alcance «${AGENT_KEY_SCOPE_LABELS.read}».`,
  };
}
