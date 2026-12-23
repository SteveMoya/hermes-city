// Validación manual de cuerpos JSON (sin dependencias). Todo entra como `unknown` y se
// estrecha campo a campo; los errores se devuelven en español para la API.
import {
  CONFIRMED_ACTIONS,
  CROWDSEC_ENROLL_KEY_PATTERN,
  PROCESS_SIGNALS,
  SERVER_ACTIONS,
  STORAGE_MAX_READ_BYTES,
  STORAGE_OPS,
  type ActionArgs,
  type ProcessSignal,
  type ServerAction,
  type ServerSettings,
  type StorageRequest,
} from "../../src/lib/admin-protocol";
import {
  AGENT_KEY_DEFAULT_EXPIRY_DAYS,
  AGENT_KEY_KINDS,
  AGENT_KEY_MAX_EXPIRY_DAYS,
  AGENT_KEY_NAME_MAX,
  AGENT_KEY_SCOPES,
  type AgentKeyKind,
  type AgentKeyPtyGrantRequest,
  type AgentKeyScope,
} from "../../src/lib/keys-protocol";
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

// --- Fase 5: acciones de administración, ajustes y notificaciones ---

/** Pid máximo que acepta Linux (PID_MAX_LIMIT en 64 bits: 4 194 304). */
export const MAX_PID = 4_194_304;
export const MAX_SCAN_PATHS_REQUEST = 20;
const MAX_SCAN_PATH_LENGTH = 512;

export type ActionRequest = { action: ServerAction; args: ActionArgs | null };
export type ActionParse = { ok: true; value: ActionRequest } | { ok: false; status: 400 | 422; error: string };

const deny = (status: 400 | 422, error: string): ActionParse => ({ ok: false, status, error });

/** Ruta absoluta, sin NUL ni controles, sin segmentos `..` y de longitud acotada. */
function validScanPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SCAN_PATH_LENGTH) return false;
  if (!value.startsWith("/") || /[\u0000-\u001f\u007f]/.test(value) || stripInvisible(value) !== value) return false;
  return !value.split("/").includes("..");
}

/**
 * POST /api/buildings/:id/actions {action, args?, confirm?}. 400 = forma del cuerpo o acción desconocida;
 * 422 = argumentos inválidos o `confirm` distinto del nombre del servidor (comparación EXACTA, sin
 * recortar ni normalizar) en las acciones de CONFIRMED_ACTIONS.
 */
export function parseActionRequest(body: unknown, buildingName: string): ActionParse {
  if (!isObject(body)) return deny(400, "El cuerpo debe ser un objeto JSON");
  const action = body["action"];
  if (typeof action !== "string" || !(SERVER_ACTIONS as readonly string[]).includes(action)) {
    return deny(400, `action debe ser una de: ${SERVER_ACTIONS.join(", ")}`);
  }
  const kind = action as ServerAction;
  const rawArgs = body["args"];
  const argsObject = rawArgs === undefined || rawArgs === null ? null : rawArgs;
  if (argsObject !== null && !isObject(argsObject)) return deny(422, "args debe ser un objeto");
  const keys = argsObject === null ? [] : Object.keys(argsObject);

  let args: ActionArgs | null = null;
  if (kind === "proc.signal") {
    if (argsObject === null || keys.some((k) => k !== "pid" && k !== "signal")) return deny(422, "proc.signal exige args {pid, signal}");
    const pid = argsObject["pid"];
    const signal = argsObject["signal"];
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_PID) return deny(422, `pid debe ser un entero entre 2 y ${MAX_PID}`);
    if (typeof signal !== "string" || !(PROCESS_SIGNALS as readonly string[]).includes(signal)) return deny(422, `signal debe ser una de: ${PROCESS_SIGNALS.join(", ")}`);
    args = { pid, signal: signal as ProcessSignal };
  } else if (kind === "av.scan") {
    if (keys.some((k) => k !== "paths")) return deny(422, "av.scan solo admite args {paths}");
    const paths = argsObject?.["paths"];
    if (paths !== undefined) {
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_SCAN_PATHS_REQUEST) return deny(422, `paths debe ser una lista de 1 a ${MAX_SCAN_PATHS_REQUEST} rutas`);
      if (!paths.every(validScanPath)) return deny(422, "Cada ruta debe ser absoluta, sin «..» ni caracteres de control");
      args = { paths: [...paths] };
    }
  } else if (kind === "crowdsec.enroll") {
    // La clave es un secreto: el mensaje de error nunca la repite.
    if (argsObject === null || keys.length !== 1 || keys[0] !== "key") return deny(422, "crowdsec.enroll exige args {key}");
    const key = argsObject["key"];
    if (typeof key !== "string" || !CROWDSEC_ENROLL_KEY_PATTERN.test(key)) {
      return deny(422, "La clave de inscripción no tiene el formato de la CrowdSec Console (10 a 64 letras, dígitos, «-» o «_», empezando por letra o dígito)");
    }
    args = { key };
  } else if (keys.length > 0) {
    // Acciones sin parámetros (reboot, connector.update, clamav.install…): cualquier `args` se rechaza.
    return deny(422, `${kind} no admite argumentos`);
  }

  if ((CONFIRMED_ACTIONS as readonly string[]).includes(kind)) {
    const confirm = body["confirm"];
    if (typeof confirm !== "string" || confirm !== buildingName) return deny(422, "Escribe el nombre del servidor para confirmar la acción");
  }
  return { ok: true, value: { action: kind, args } };
}

/**
 * Forma de los argumentos que se GUARDAN (server_actions.args) y se AUDITAN. El connector recibe los
 * originales; aquí la clave de inscripción de CrowdSec queda como «…» + sus 4 últimos caracteres, para
 * que el administrador reconozca cuál usó sin que el secreto quede en D1 ni en la auditoría.
 */
export function storedActionArgs(action: ServerAction, args: ActionArgs | null): ActionArgs | null {
  if (action !== "crowdsec.enroll" || args === null || args.key === undefined) return args;
  return { key: `…${args.key.slice(-4)}` };
}

/** PUT /api/buildings/:id/settings {autoUpdate, autoUpdateHour}: ambos obligatorios y sin campos extra. */
export function parseServerSettings(body: unknown): Result<ServerSettings> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const extra = Object.keys(body).find((k) => k !== "autoUpdate" && k !== "autoUpdateHour");
  if (extra !== undefined) return fail(`Campo no admitido: ${extra}`);
  const autoUpdate = body["autoUpdate"];
  const hour = body["autoUpdateHour"];
  if (typeof autoUpdate !== "boolean") return fail("autoUpdate es obligatorio y debe ser true o false");
  if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) return fail("autoUpdateHour es obligatorio y debe ser un entero entre 0 y 23");
  return ok({ autoUpdate, autoUpdateHour: hour });
}

export const NOTIFICATIONS_DEFAULT_LIMIT = 50;
export const NOTIFICATIONS_MAX_LIMIT = 200;
export const NOTIFICATIONS_MAX_IDS = 200;
const NOTIFICATION_ID = /^[A-Za-z0-9-]{1,64}$/;

/** GET /api/notifications?unread=1&limit=50. */
export function parseNotificationsQuery(unread: string | undefined, limit: string | undefined): Result<{ unreadOnly: boolean; limit: number }> {
  let n = NOTIFICATIONS_DEFAULT_LIMIT;
  if (limit !== undefined && limit !== "") {
    if (!/^\d{1,4}$/.test(limit) || Number(limit) < 1 || Number(limit) > NOTIFICATIONS_MAX_LIMIT) {
      return fail(`limit debe ser un entero entre 1 y ${NOTIFICATIONS_MAX_LIMIT}`);
    }
    n = Number(limit);
  }
  return ok({ unreadOnly: unread === "1" || unread === "true", limit: n });
}

/** POST /api/notifications/read {ids?: string[], all?: boolean}: una de las dos. */
export function parseNotificationsRead(body: unknown): Result<{ ids: string[]; all: boolean }> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const all = body["all"];
  const ids = body["ids"];
  if (all !== undefined && typeof all !== "boolean") return fail("all debe ser true o false");
  if (ids !== undefined) {
    if (!Array.isArray(ids) || ids.length > NOTIFICATIONS_MAX_IDS || !ids.every((i): i is string => typeof i === "string" && NOTIFICATION_ID.test(i))) {
      return fail(`ids debe ser una lista de hasta ${NOTIFICATIONS_MAX_IDS} identificadores`);
    }
  }
  if (all !== true && (ids === undefined || ids.length === 0)) return fail("Indica ids o all: true");
  return ok({ ids: ids ?? [], all: all === true });
}

/** POST /api/notifications/clear-read: cuerpo `{}` sin campos (borra todas las leídas del mundo). */
export function parseNotificationsClearRead(body: unknown): Result<Record<string, never>> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const extra = Object.keys(body)[0];
  if (extra !== undefined) return fail(`Campo no admitido: ${extra}`);
  return ok({});
}

/** Id de acción o de notificación en una ruta (el de acción nace de crypto.randomUUID()). */
export function isValidActionId(value: unknown): value is string {
  return typeof value === "string" && NOTIFICATION_ID.test(value);
}

// --- Fase 7: canal de almacenamiento (POST /api/buildings/:id/storage) ---

/** Longitud máxima de una ruta absoluta tal como llega (no se recorta ni se normaliza). */
export const MAX_STORAGE_PATH_LENGTH = 4096;
/**
 * Tope del `base64` de `storage.write`: 4 MiB de contenido son ~5,6 MB en base64 (los mismos 4 MiB
 * de STORAGE_MAX_READ_BYTES; subir y descargar comparten límite).
 */
export const MAX_STORAGE_REMOVE_PATHS = 20;
export const MAX_STORAGE_BASE64_LENGTH = Math.ceil(STORAGE_MAX_READ_BYTES / 3) * 4;
const STORAGE_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Ruta de almacenamiento: absoluta, ≤ 4096 caracteres, sin caracteres de control ni segmentos `..`.
 * NO se recorta ni se normaliza (nada de `trim`, `//` o `.`): la resolución real y la comprobación
 * de prefijo viven en el connector, que es quien conoce sus raíces declaradas.
 */
export function isValidStoragePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_STORAGE_PATH_LENGTH) return false;
  if (!value.startsWith("/")) return false;
  if (/[\u0000-\u001f\u007f]/.test(value) || stripInvisible(value) !== value) return false;
  return !value.split("/").includes("..");
}

export type StorageParse = { ok: true; value: StorageRequest } | { ok: false; status: 400 | 422; error: string };

const denyStorage = (status: 400 | 422, error: string): StorageParse => ({ ok: false, status, error });

/**
 * POST /api/buildings/:id/storage: `{op, ...}` con la forma de `StorageRequest`. 400 = cuerpo o `op`
 * desconocidos; 422 = campos de la operación inválidos o `confirm` distinto del nombre del servidor
 * (comparación EXACTA, solo en `write`). Los campos no admitidos se rechazan: nada viaja de más.
 */
export function parseStorageRequest(body: unknown, buildingName: string): StorageParse {
  if (!isObject(body)) return denyStorage(400, "El cuerpo debe ser un objeto JSON");
  const op = body["op"];
  if (typeof op !== "string" || !(STORAGE_OPS as readonly string[]).includes(op)) {
    return denyStorage(400, `op debe ser una de: ${STORAGE_OPS.join(", ")}`);
  }
  const keys = Object.keys(body);
  const extra = (allowed: readonly string[]): string | null => keys.find((k) => !allowed.includes(k)) ?? null;

  if (op === "audit") {
    const unknown = extra(["op"]);
    if (unknown !== null) return denyStorage(422, `storage.audit no admite el campo ${unknown}`);
    return { ok: true, value: { op: "audit" } };
  }

  if (op === "remove") {
    const unknown = extra(["op", "paths", "confirm"]);
    if (unknown !== null) return denyStorage(422, `storage.remove no admite el campo ${unknown}`);
    const paths = body["paths"];
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_STORAGE_REMOVE_PATHS) {
      return denyStorage(422, `paths debe ser una lista de 1 a ${MAX_STORAGE_REMOVE_PATHS} rutas`);
    }
    for (const candidate of paths) {
      if (!isValidStoragePath(candidate)) return denyStorage(422, "paths solo admite rutas absolutas, sin «..» ni caracteres de control");
    }
    // Borrar es definitivo: se confirma escribiendo el nombre del servidor, igual que la escritura.
    const removeConfirm = body["confirm"];
    if (typeof removeConfirm !== "string" || removeConfirm !== buildingName) {
      return denyStorage(422, "Escribe el nombre del servidor para confirmar el borrado");
    }
    return { ok: true, value: { op: "remove", paths: paths as string[] } };
  }

  // El resto de operaciones llevan la ruta tal cual; solo `write` lleva contenido y confirmación.
  const path = body["path"];
  if (!isValidStoragePath(path)) return denyStorage(422, "path debe ser una ruta absoluta, sin «..» ni caracteres de control");

  if (op === "write") {
    const unknown = extra(["op", "path", "base64", "backup", "confirm"]);
    if (unknown !== null) return denyStorage(422, `storage.write no admite el campo ${unknown}`);
    const base64 = body["base64"];
    if (typeof base64 !== "string" || base64.length > MAX_STORAGE_BASE64_LENGTH || !STORAGE_BASE64.test(base64)) {
      return denyStorage(422, `base64 debe ser texto base64 de hasta ${MAX_STORAGE_BASE64_LENGTH} caracteres`);
    }
    const backup = body["backup"];
    if (backup !== undefined && typeof backup !== "boolean") return denyStorage(422, "backup debe ser true o false");
    // Como las acciones que modifican algo: se confirma escribiendo el nombre del servidor.
    const confirm = body["confirm"];
    if (typeof confirm !== "string" || confirm !== buildingName) return denyStorage(422, "Escribe el nombre del servidor para confirmar la escritura");
    return { ok: true, value: backup === undefined ? { op: "write", path, base64 } : { op: "write", path, base64, backup } };
  }


  const unknown = extra(["op", "path"]);
  if (unknown !== null) return denyStorage(422, `storage.${op} no admite el campo ${unknown}`);
  // Quedan solo las consultas con ruta (la lista cerrada ya se comprobó arriba).
  return { ok: true, value: { op: op as Exclude<StorageRequest["op"], "audit" | "write" | "remove">, path } };
}

// --- Fase 10: claves de agente (src/lib/keys-protocol.ts) ---

/** Servidores que se pueden nombrar en una clave (lista explícita; `null` = todos). */
export const AGENT_KEY_MAX_BUILDINGS = 100;
const AGENT_KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** Id de una clave en la URL (UUID en minúsculas, el que genera el Worker). */
export function isValidAgentKeyId(value: unknown): value is string {
  return typeof value === "string" && AGENT_KEY_ID.test(value);
}

export interface AgentKeyCreateInput {
  name: string;
  kind: AgentKeyKind;
  scopes: AgentKeyScope[];
  buildingIds: string[] | null;
  /** Solo con `tasks:delegate` (y entonces obligatorio). */
  originBuildingId: string | null;
  expiresInDays: number;
}

/**
 * POST /api/keys. Todo de la lista cerrada: nombre visible, tipo, alcances (no vacíos, sin repetir),
 * servidores (`null` = todos, o una lista no vacía y sin repetir: una lista vacía sería una clave que
 * no sirve para nada y se presta a confusión) y caducidad obligatoria (por omisión, la del contrato).
 * Que los servidores existan lo comprueba la ruta contra D1.
 */
export function parseAgentKeyCreate(body: unknown): Result<AgentKeyCreateInput> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const name = str(body, "name", AGENT_KEY_NAME_MAX, { required: true });
  if (!name.ok) return fail(name.error);
  if (name.value === undefined || CONTROL_CHARS.test(name.value)) return fail("name no puede llevar caracteres de control");
  const kind = enumField(body, "kind", AGENT_KEY_KINDS, true);
  if (!kind.ok) return fail(kind.error);
  if (kind.value === undefined) return fail("kind es obligatorio");

  const rawScopes = body["scopes"];
  if (!Array.isArray(rawScopes) || rawScopes.length === 0) return fail("scopes debe ser una lista con al menos un alcance");
  const scopes: AgentKeyScope[] = [];
  for (const scope of rawScopes) {
    if (!includes(AGENT_KEY_SCOPES, scope)) return fail(`scopes solo admite: ${AGENT_KEY_SCOPES.join(", ")}`);
    if (scopes.includes(scope)) return fail("scopes no puede repetir alcances");
    scopes.push(scope);
  }

  const rawBuildings = body["buildingIds"];
  let buildingIds: string[] | null = null;
  if (rawBuildings !== null) {
    if (!Array.isArray(rawBuildings)) return fail("buildingIds es obligatorio: null (todos los servidores) o una lista de ids");
    if (rawBuildings.length === 0 || rawBuildings.length > AGENT_KEY_MAX_BUILDINGS) return fail(`buildingIds debe tener entre 1 y ${AGENT_KEY_MAX_BUILDINGS} servidores (o ser null)`);
    buildingIds = [];
    for (const id of rawBuildings) {
      if (!isValidId(id)) return fail("buildingIds debe contener identificadores de servidor válidos");
      if (buildingIds.includes(id)) return fail("buildingIds no puede repetir servidores");
      buildingIds.push(id);
    }
  }

  // Parte B: el origen de una delegación lo fija aquí una persona; nunca lo elige el agente al delegar.
  const rawOrigin = body["originBuildingId"];
  const hasOrigin = rawOrigin !== undefined && rawOrigin !== null && rawOrigin !== "";
  let originBuildingId: string | null = null;
  if (scopes.includes("tasks:delegate")) {
    if (!hasOrigin) return fail("tasks:delegate exige originBuildingId: el servidor desde el que delega la clave");
    if (!isValidId(rawOrigin)) return fail("originBuildingId debe ser un identificador de servidor válido");
    originBuildingId = rawOrigin;
  } else if (hasOrigin) {
    return fail("originBuildingId solo se admite con el alcance tasks:delegate");
  }

  const days = num(body, "expiresInDays", 1, AGENT_KEY_MAX_EXPIRY_DAYS, { integer: true });
  if (!days.ok) return fail(days.error);
  return ok({ name: name.value, kind: kind.value, scopes, buildingIds, originBuildingId, expiresInDays: days.value ?? AGENT_KEY_DEFAULT_EXPIRY_DAYS });
}

/** PUT /api/keys/:id/pty/:buildingId { enabled }. */
export function parseAgentKeyPtyGrant(body: unknown): Result<AgentKeyPtyGrantRequest> {
  if (!isObject(body)) return fail("El cuerpo debe ser un objeto JSON");
  const enabled = body["enabled"];
  if (typeof enabled !== "boolean") return fail("enabled es obligatorio y debe ser true o false");
  return ok({ enabled });
}
