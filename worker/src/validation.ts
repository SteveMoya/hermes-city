// Validación manual de cuerpos JSON (sin dependencias). Todo entra como `unknown` y se
// estrecha campo a campo; los errores se devuelven en español para la API.
import type { AgentStateEvent, ConnectorTokenRequest, MetricsEvent, TerminalToggleRequest } from "../../src/lib/protocol";
import {
  AGENT_STATES,
  BUILDING_STYLES,
  FLOOR_KINDS,
  SERVER_STATES,
  SPRITE_PALETTES,
  type AgentState,
  type BuildingMetrics,
  type BuildingStyle,
  type FloorKind,
  type ServerState,
  type SpritePaletteName,
  type TimeOfDay,
} from "../../src/lib/types";
import { stripInvisible } from "./text-safety";

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = <T>(error: string): Result<T> => ({ ok: false, error });

/** Máximo desfase permitido hacia el futuro en marcas de tiempo recibidas (relojes desajustados). */
export const MAX_FUTURE_SKEW_MS = 5 * 60_000;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function includes<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

// --- Lectores de campos: devuelven undefined si el campo no viene, o un error ---

type Field<T> = { ok: true; value: T | undefined } | { ok: false; error: string };

function str(obj: Obj, key: string, max: number, opts: { required?: boolean; min?: number } = {}): Field<string> {
  const value = obj[key];
  if (value === undefined) return opts.required ? { ok: false, error: `${key} es obligatorio` } : { ok: true, value: undefined };
  if (typeof value !== "string") return { ok: false, error: `${key} debe ser texto` };
  // Sin controles bidi ni anchura cero (A9): un nombre no puede verse distinto de lo que es.
  const trimmed = stripInvisible(value).trim();
  const min = opts.min ?? (opts.required ? 1 : 0);
  if (trimmed.length < min) return { ok: false, error: `${key} no puede estar vacío` };
  if (trimmed.length > max) return { ok: false, error: `${key} supera ${max} caracteres` };
  return { ok: true, value: trimmed };
}

function nullableStr(obj: Obj, key: string, max: number): Field<string | null> {
  if (obj[key] === null) return { ok: true, value: null };
  return str(obj, key, max);
}

function num(obj: Obj, key: string, min: number, max: number, opts: { required?: boolean; integer?: boolean } = {}): Field<number> {
  const value = obj[key];
  if (value === undefined) return opts.required ? { ok: false, error: `${key} es obligatorio` } : { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, error: `${key} debe ser un número` };
  if (opts.integer && !Number.isInteger(value)) return { ok: false, error: `${key} debe ser un entero` };
  if (value < min || value > max) return { ok: false, error: `${key} debe estar entre ${min} y ${max}` };
  return { ok: true, value };
}

function enumField<T extends string>(obj: Obj, key: string, list: readonly T[], required = false): Field<T> {
  const value = obj[key];
  if (value === undefined) return required ? { ok: false, error: `${key} es obligatorio` } : { ok: true, value: undefined };
  if (!includes(list, value)) return { ok: false, error: `${key} debe ser uno de: ${list.join(", ")}` };
  return { ok: true, value };
}

function idField(obj: Obj, key: string, required: boolean): Field<string> {
  const value = obj[key];
  if (value === undefined) return required ? { ok: false, error: `${key} es obligatorio` } : { ok: true, value: undefined };
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    return { ok: false, error: `${key} debe ser un identificador (a-z, 0-9, guiones; máx. 64)` };
  }
  return { ok: true, value };
}

/** ISO 8601 con zona y fecha válida, no más de MAX_FUTURE_SKEW_MS en el futuro. */
export function validIsoTimestamp(value: unknown, now: number): value is string {
  if (typeof value !== "string" || !ISO_8601.test(value)) return false;
  const ms = Date.parse(value);
  if (Number.isNaN(ms) || ms > now + MAX_FUTURE_SKEW_MS) return false;
  // Date.parse desborda fechas imposibles (2026-02-31 → 2026-03-03): se comprueba el día.
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const parsed = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 0));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() + 1 === month && parsed.getUTCDate() === day;
}

/**
 * Recorre una lista de lecturas: al primer error lo devuelve. Asigna solo los campos
 * presentes (compatible con exactOptionalPropertyTypes).
 */
function collect<T extends object>(fields: { [K in keyof T]-?: Field<T[K]> }): Result<T> {
  const out: Partial<Record<keyof T, unknown>> = {};
  for (const key of Object.keys(fields) as Array<keyof T>) {
    const field = fields[key];
    if (!field.ok) return fail(field.error);
    if (field.value !== undefined) out[key] = field.value;
  }
  return ok(out as T);
}

// --- Edificios ---

export interface SkinInput {
  facadeColor?: string;
  accentColor?: string;
  timeOfDay?: TimeOfDay;
  style?: BuildingStyle;
}

/** Piso inicial al crear un servidor: la posición sale del orden (0 = planta baja). */
export interface FloorTemplate {
  name: string;
  kind: FloorKind;
  capacity?: number;
}

export const MAX_INITIAL_FLOORS = 20;

export interface BuildingInput {
  id?: string;
  name?: string;
  host?: string;
  provider?: string;
  region?: string;
  os?: string;
  state?: ServerState;
  skin?: SkinInput;
  position?: { x: number; z: number };
  /** Solo al crear. */
  floors?: FloorTemplate[];
}

function skinField(obj: Obj): Field<SkinInput> {
  const value = obj["skin"];
  if (value === undefined) return { ok: true, value: undefined };
  if (!isObject(value)) return { ok: false, error: "skin debe ser un objeto" };
  const skin: SkinInput = {};
  for (const key of ["facadeColor", "accentColor"] as const) {
    const color = value[key];
    if (color === undefined) continue;
    if (typeof color !== "string" || !HEX_COLOR.test(color)) return { ok: false, error: `skin.${key} debe ser un color #RRGGBB` };
    skin[key] = color;
  }
  const tod = value["timeOfDay"];
  if (tod !== undefined) {
    if (tod !== "day" && tod !== "night") return { ok: false, error: "skin.timeOfDay debe ser day o night" };
    skin.timeOfDay = tod;
  }
  const style = value["style"];
  if (style !== undefined) {
    if (!includes(BUILDING_STYLES, style)) return { ok: false, error: `skin.style debe ser uno de: ${BUILDING_STYLES.join(", ")}` };
    skin.style = style;
  }
  return { ok: true, value: skin };
}

function floorsField(obj: Obj): Field<FloorTemplate[]> {
  const value = obj["floors"];
  if (value === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(value)) return { ok: false, error: "floors debe ser una lista" };
  if (value.length > MAX_INITIAL_FLOORS) return { ok: false, error: `floors admite como máximo ${MAX_INITIAL_FLOORS} pisos` };
  const floors: FloorTemplate[] = [];
  for (const [index, raw] of value.entries()) {
    if (!isObject(raw)) return { ok: false, error: `floors[${index}] debe ser un objeto` };
    const name = str(raw, "name", 64, { required: true });
    if (!name.ok) return { ok: false, error: `floors[${index}].${name.error}` };
    const kind = enumField(raw, "kind", FLOOR_KINDS, true);
    if (!kind.ok) return { ok: false, error: `floors[${index}].${kind.error}` };
    const capacity = num(raw, "capacity", 1, 50, { integer: true });
    if (!capacity.ok) return { ok: false, error: `floors[${index}].${capacity.error}` };
    if (name.value === undefined || kind.value === undefined) return { ok: false, error: `floors[${index}] incompleto` };
    floors.push(capacity.value === undefined ? { name: name.value, kind: kind.value } : { name: name.value, kind: kind.value, capacity: capacity.value });
  }
  return { ok: true, value: floors };
}

function positionField(obj: Obj): Field<{ x: number; z: number }> {
  const value = obj["position"];
  if (value === undefined) return { ok: true, value: undefined };
  if (!isObject(value)) return { ok: false, error: "position debe ser un objeto {x, z}" };
  const x = num(value, "x", -1000, 1000, { required: true });
  if (!x.ok) return { ok: false, error: `position.${x.error}` };
  const z = num(value, "z", -1000, 1000, { required: true });
  if (!z.ok) return { ok: false, error: `position.${z.error}` };
  return { ok: true, value: { x: x.value ?? 0, z: z.value ?? 0 } };
}

function buildingFields(body: Obj, creating: boolean): Result<BuildingInput> {
  return collect<BuildingInput>({
    id: creating ? idField(body, "id", false) : { ok: true, value: undefined },
    name: str(body, "name", 64, { required: creating, min: 1 }),
    host: str(body, "host", 255),
    provider: str(body, "provider", 64),
    region: str(body, "region", 64),
    os: str(body, "os", 64),
    state: enumField(body, "state", SERVER_STATES),
    skin: skinField(body),
    position: positionField(body),
    floors: creating ? floorsField(body) : { ok: true, value: undefined },
  });
}

export function parseCreateBuilding(body: unknown): Result<BuildingInput & { name: string }> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const result = buildingFields(body, true);
  if (!result.ok) return result;
  const { name } = result.value;
  if (name === undefined) return fail("name es obligatorio");
  return ok({ ...result.value, name });
}

export function parsePatchBuilding(body: unknown): Result<BuildingInput> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  if ("id" in body) return fail("id no se puede modificar");
  if ("floors" in body) return fail("floors solo se admite al crear (usa /api/floors para editar pisos)");
  const result = buildingFields(body, false);
  if (result.ok && Object.keys(result.value).length === 0) return fail("No hay campos que actualizar");
  return result;
}

// --- Pisos ---

export interface FloorInput {
  id?: string;
  buildingId?: string;
  name?: string;
  kind?: FloorKind;
  position?: number;
  capacity?: number;
}

export function parseCreateFloor(body: unknown): Result<FloorInput & { buildingId: string; name: string; kind: FloorKind; position: number }> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const result = collect<FloorInput>({
    id: idField(body, "id", false),
    buildingId: idField(body, "buildingId", true),
    name: str(body, "name", 64, { required: true }),
    kind: enumField(body, "kind", FLOOR_KINDS, true),
    position: num(body, "position", 0, 99, { required: true, integer: true }),
    capacity: num(body, "capacity", 1, 50, { integer: true }),
  });
  if (!result.ok) return result;
  const { buildingId, name, kind, position } = result.value;
  if (buildingId === undefined || name === undefined || kind === undefined || position === undefined) {
    return fail("Faltan campos obligatorios");
  }
  return ok({ ...result.value, buildingId, name, kind, position });
}

export function parsePatchFloor(body: unknown): Result<FloorInput> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  if ("id" in body || "buildingId" in body) return fail("id y buildingId no se pueden modificar");
  const result = collect<FloorInput>({
    id: { ok: true, value: undefined },
    buildingId: { ok: true, value: undefined },
    name: str(body, "name", 64, { min: 1 }),
    kind: enumField(body, "kind", FLOOR_KINDS),
    position: num(body, "position", 0, 99, { integer: true }),
    capacity: num(body, "capacity", 1, 50, { integer: true }),
  });
  if (result.ok && Object.keys(result.value).length === 0) return fail("No hay campos que actualizar");
  return result;
}

// --- Agentes ---

export interface AgentInput {
  id?: string;
  floorId?: string;
  name?: string;
  role?: string;
  state?: AgentState;
  model?: string;
  task?: string | null;
  sprite?: { pack?: string; palette?: SpritePaletteName };
  tokensToday?: number;
}

function spriteField(obj: Obj): Field<{ pack?: string; palette?: SpritePaletteName }> {
  const value = obj["sprite"];
  if (value === undefined) return { ok: true, value: undefined };
  if (!isObject(value)) return { ok: false, error: "sprite debe ser un objeto {pack, palette}" };
  const sprite: { pack?: string; palette?: SpritePaletteName } = {};
  const pack = value["pack"];
  if (pack !== undefined) {
    if (typeof pack !== "string" || !ID_PATTERN.test(pack)) return { ok: false, error: "sprite.pack debe ser un identificador" };
    sprite.pack = pack;
  }
  const palette = value["palette"];
  if (palette !== undefined) {
    if (!includes(SPRITE_PALETTES, palette)) return { ok: false, error: `sprite.palette debe ser uno de: ${SPRITE_PALETTES.join(", ")}` };
    sprite.palette = palette;
  }
  return { ok: true, value: sprite };
}

function agentFields(body: Obj, creating: boolean): Result<AgentInput> {
  return collect<AgentInput>({
    id: creating ? idField(body, "id", false) : { ok: true, value: undefined },
    floorId: creating ? idField(body, "floorId", true) : { ok: true, value: undefined },
    name: str(body, "name", 64, { required: creating, min: 1 }),
    role: str(body, "role", 64),
    state: enumField(body, "state", AGENT_STATES),
    model: str(body, "model", 64),
    task: nullableStr(body, "task", 500),
    sprite: spriteField(body),
    tokensToday: num(body, "tokensToday", 0, Number.MAX_SAFE_INTEGER, { integer: true }),
  });
}

export function parseCreateAgent(body: unknown): Result<AgentInput & { floorId: string; name: string }> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const result = agentFields(body, true);
  if (!result.ok) return result;
  const { floorId, name } = result.value;
  if (floorId === undefined || name === undefined) return fail("Faltan campos obligatorios");
  return ok({ ...result.value, floorId, name });
}

export function parsePatchAgent(body: unknown): Result<AgentInput> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  if ("id" in body) return fail("id no se puede modificar");
  if ("floorId" in body) return fail("Para cambiar de piso usa POST /api/agents/:id/move");
  const result = agentFields(body, false);
  if (result.ok && Object.keys(result.value).length === 0) return fail("No hay campos que actualizar");
  return result;
}

/**
 * Campos de un agente de Hermes que el connector reescribe en cada sincronización (nombre, rol,
 * modelo) o que vienen de su estado en vivo. Cambiarlos por REST se perdería sin avisar: se rechaza.
 */
export function touchesHermesManaged(input: AgentInput): boolean {
  return (
    input.name !== undefined ||
    input.role !== undefined ||
    input.model !== undefined ||
    input.state !== undefined ||
    input.task !== undefined ||
    input.tokensToday !== undefined
  );
}

export function parseMoveAgent(body: unknown): Result<{ floorId: string }> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const floorId = idField(body, "floorId", true);
  if (!floorId.ok) return fail(floorId.error);
  if (floorId.value === undefined) return fail("floorId es obligatorio");
  return ok({ floorId: floorId.value });
}

// --- Ingesta (S3: ninguna métrica sin measuredAt) ---

export function parseMetricsEvent(body: unknown, now: number): Result<MetricsEvent> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const buildingId = idField(body, "buildingId", true);
  if (!buildingId.ok || buildingId.value === undefined) return fail(buildingId.ok ? "buildingId es obligatorio" : buildingId.error);
  const raw = body["metrics"];
  if (!isObject(raw)) return fail("metrics es obligatorio y debe ser un objeto");
  if (raw["measuredAt"] === undefined || raw["measuredAt"] === null) {
    return fail("metrics.measuredAt es obligatorio: ninguna métrica sin hora de medición");
  }
  if (!validIsoTimestamp(raw["measuredAt"], now)) {
    return fail("metrics.measuredAt debe ser ISO 8601 con zona y no estar en el futuro");
  }
  const fields = collect<Omit<BuildingMetrics, "measuredAt">>({
    cpu: num(raw, "cpu", 0, 100, { required: true }),
    ram: num(raw, "ram", 0, 100, { required: true }),
    disk: num(raw, "disk", 0, 100, { required: true }),
    load: num(raw, "load", 0, 10_000, { required: true }),
    uptimeDays: num(raw, "uptimeDays", 0, 100_000, { required: true }),
  });
  if (!fields.ok) return fail(`metrics.${fields.error}`);
  return ok({
    buildingId: buildingId.value,
    metrics: { ...fields.value, measuredAt: new Date(Date.parse(raw["measuredAt"])).toISOString() },
  });
}

// --- Fase 3: connectors, terminal y auditoría ---

/** POST /api/connectors/token { buildingId }. */
export function parseConnectorTokenRequest(body: unknown): Result<ConnectorTokenRequest> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const buildingId = idField(body, "buildingId", true);
  if (!buildingId.ok || buildingId.value === undefined) return fail(buildingId.ok ? "buildingId es obligatorio" : buildingId.error);
  return ok({ buildingId: buildingId.value });
}

/** PATCH /api/buildings/:id/terminal { enabled }. */
export function parseTerminalToggle(body: unknown): Result<TerminalToggleRequest> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const enabled = body["enabled"];
  if (typeof enabled !== "boolean") return fail("enabled es obligatorio y debe ser true o false");
  return ok({ enabled });
}

/** Identificador de la URL (buildingId en query o :id en la ruta). */
export function isValidId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

export const AUDIT_DEFAULT_LIMIT = 50;
export const AUDIT_MAX_LIMIT = 200;

/** GET /api/audit?buildingId=&limit= (limit por defecto 50, máximo 200). */
export function parseAuditQuery(buildingId: string | undefined, limit: string | undefined): Result<{ buildingId: string | null; limit: number }> {
  // "_auth" es el "servidor" virtual de los eventos de sesión (login, fallos, bloqueos, logout).
  if (buildingId !== undefined && buildingId !== "" && buildingId !== "_auth" && !isValidId(buildingId)) {
    return fail("buildingId no es un identificador válido");
  }
  let n = AUDIT_DEFAULT_LIMIT;
  if (limit !== undefined && limit !== "") {
    if (!/^\d{1,4}$/.test(limit)) return fail(`limit debe ser un entero entre 1 y ${AUDIT_MAX_LIMIT}`);
    n = Number(limit);
    if (n < 1 || n > AUDIT_MAX_LIMIT) return fail(`limit debe ser un entero entre 1 y ${AUDIT_MAX_LIMIT}`);
  }
  return ok({ buildingId: buildingId ? buildingId : null, limit: n });
}

/** Evento de estado normalizado: `at` siempre presente (por defecto, la hora de recepción). */
export type NormalizedAgentStateEvent = Required<Pick<AgentStateEvent, "agentId" | "state" | "at">> & {
  task?: string | null;
  tokensToday?: number;
};

export function parseAgentStateEvent(body: unknown, now: number): Result<NormalizedAgentStateEvent> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const agentId = idField(body, "agentId", true);
  if (!agentId.ok || agentId.value === undefined) return fail(agentId.ok ? "agentId es obligatorio" : agentId.error);
  const state = enumField(body, "state", AGENT_STATES, true);
  if (!state.ok || state.value === undefined) return fail(state.ok ? "state es obligatorio" : state.error);
  const task = nullableStr(body, "task", 500);
  if (!task.ok) return fail(task.error);
  const tokens = num(body, "tokensToday", 0, Number.MAX_SAFE_INTEGER, { integer: true });
  if (!tokens.ok) return fail(tokens.error);
  let at = new Date(now).toISOString();
  if (body["at"] !== undefined) {
    if (!validIsoTimestamp(body["at"], now)) return fail("at debe ser ISO 8601 con zona y no estar en el futuro");
    at = new Date(Date.parse(body["at"])).toISOString();
  }
  const event: NormalizedAgentStateEvent = { agentId: agentId.value, state: state.value, at };
  if (task.value !== undefined) event.task = task.value;
  if (tokens.value !== undefined) event.tokensToday = tokens.value;
  return ok(event);
}
