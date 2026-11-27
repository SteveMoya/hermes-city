// Vista pública (Fase 4): validación de lo que llega por /api/public/world y /ws/public, y el
// adaptador PublicWorld → World para la escena. Importable en Node (sin `window`).
//
// La validación RECONSTRUYE cada objeto solo con los campos de la lista blanca: si el servidor
// enviara un campo de más (nombre, host…), nunca llegaría a la escena ni a la memoria de la app.
import {
  BUILDING_STYLES,
  FLOOR_KINDS,
  SPRITE_PALETTES,
  type Agent,
  type Building,
  type BuildingSkin,
  type Floor,
  type World,
} from "./types";
import {
  PUBLIC_AGENT_STATES,
  type PongMessage,
  type PublicAgent,
  type PublicBuilding,
  type PublicFloor,
  type PublicServerMessage,
  type PublicWorld,
} from "./protocol";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return isString(value) && (list as readonly string[]).includes(value);
}

function parseAgent(value: unknown): PublicAgent | null {
  if (!isRecord(value)) return null;
  const sprite = value["sprite"];
  if (!isString(value["id"]) || !isRecord(sprite) || !isString(sprite["pack"]) || !oneOf(SPRITE_PALETTES, sprite["palette"])) return null;
  if (!oneOf(PUBLIC_AGENT_STATES, value["state"])) return null;
  return { id: value["id"], sprite: { pack: sprite["pack"], palette: sprite["palette"] }, state: value["state"] };
}

function parseFloor(value: unknown): PublicFloor | null {
  if (!isRecord(value) || !Array.isArray(value["agents"])) return null;
  if (!isString(value["id"]) || !oneOf(FLOOR_KINDS, value["kind"]) || !isNumber(value["position"]) || !isNumber(value["capacity"])) return null;
  const agents: PublicAgent[] = [];
  for (const raw of value["agents"]) {
    const agent = parseAgent(raw);
    if (!agent) return null;
    agents.push(agent);
  }
  return { id: value["id"], kind: value["kind"], position: value["position"], capacity: value["capacity"], agents };
}

function parseSkin(value: unknown): PublicBuilding["skin"] | null {
  if (!isRecord(value)) return null;
  const { facadeColor, accentColor, timeOfDay, style } = value;
  if (!isString(facadeColor) || !isString(accentColor) || (timeOfDay !== "day" && timeOfDay !== "night")) return null;
  // Un estilo desconocido (versión futura) se descarta: la escena elige uno estable.
  return { facadeColor, accentColor, timeOfDay, ...(oneOf(BUILDING_STYLES, style) ? { style } : {}) };
}

function parseBuilding(value: unknown): PublicBuilding | null {
  if (!isRecord(value) || !Array.isArray(value["floors"])) return null;
  const skin = parseSkin(value["skin"]);
  if (!isString(value["id"]) || !isString(value["label"]) || typeof value["online"] !== "boolean" || !skin) return null;
  const floors: PublicFloor[] = [];
  for (const raw of value["floors"]) {
    const floor = parseFloor(raw);
    if (!floor) return null;
    floors.push(floor);
  }
  return { id: value["id"], label: value["label"], skin, online: value["online"], floors };
}

/** Mundo público validado y reconstruido con lista blanca; cualquier forma inesperada → null. */
export function parsePublicWorld(value: unknown): PublicWorld | null {
  if (!isRecord(value) || !Array.isArray(value["buildings"])) return null;
  const buildings: PublicBuilding[] = [];
  for (const raw of value["buildings"]) {
    const building = parseBuilding(raw);
    if (!building) return null;
    buildings.push(building);
  }
  return { buildings };
}

/** Mensaje de /ws/public: snapshot público o pong; todo lo demás se ignora (null). */
export function parsePublicMessage(value: unknown): PublicServerMessage | null {
  if (!isRecord(value)) return null;
  if (value["type"] === "public.snapshot") {
    const world = parsePublicWorld(value["world"]);
    return world ? { type: "public.snapshot", world } : null;
  }
  if (value["type"] === "pong" && isString(value["at"])) {
    const pong: PongMessage = { type: "pong", at: value["at"] };
    return pong;
  }
  return null;
}

/** Separación entre edificios en el mundo público (la escena la reajusta si hace falta). */
const SLOT_SPACING = 6.5;

/**
 * Rellena el `World` de la escena con marcadores neutros: el nombre es la etiqueta genérica y
 * todo lo demás (host, métricas, conector, tareas, tokens) queda vacío o en null.
 */
export function publicToWorld(world: PublicWorld): World {
  const count = world.buildings.length;
  const buildings = world.buildings.map((pb, index): Building => {
    const skin: BuildingSkin = {
      facadeColor: pb.skin.facadeColor,
      accentColor: pb.skin.accentColor,
      timeOfDay: pb.skin.timeOfDay,
      ...(pb.skin.style === undefined ? {} : { style: pb.skin.style }),
    };
    return {
      id: pb.id,
      name: pb.label,
      host: "",
      provider: "",
      region: "",
      os: "",
      state: pb.online ? "healthy" : "offline",
      publicView: true,
      skin,
      position: { x: (index - (count - 1) / 2) * SLOT_SPACING, z: 0 },
      metrics: null,
      connector: null,
      floors: pb.floors.map(
        (pf): Floor => ({
          id: pf.id,
          name: "",
          kind: pf.kind,
          position: pf.position,
          capacity: pf.capacity,
          agents: pf.agents.map(
            (pa): Agent => ({
              id: pa.id,
              name: "",
              role: "",
              state: pa.state,
              model: "",
              task: null,
              sprite: { pack: pa.sprite.pack, palette: pa.sprite.palette },
              tokensToday: 0,
              lastSeenAt: "",
            }),
          ),
        }),
      ),
    };
  });
  return { id: "public", name: "", ownerId: "", buildings };
}
