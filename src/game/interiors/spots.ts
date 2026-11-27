// Puntos de actividad de cada interior (T11, S11): dónde puede sentarse, bailar, brindar o
// trabajar un agente en cada tipo de piso. Datos PUROS (sin three ni DOM): los usan los
// constructores de muebles (src/game/interiors/*.ts, para colocar el mueble en el mismo sitio)
// y el comportamiento del edificio (src/game/building/**, para elegir y reservar sitio).
//
// Coordenadas LOCALES del edificio (x, z; origen en el centro de la planta, +z = fachada a la
// calle) sobre el pavimento del piso. Zonas que se respetan en todos los pisos:
//   - fila de puestos (z > 0,95) y pasillo (z ≈ 0,72): libres, ahí están y pasan los agentes;
//   - columna de la puerta del ascensor (x > 1,55 con z < 0,9): libre (cola y paso);
//   - columna izquierda (x < −1,5 con z > −0,6): libre (puestos cuando la cámara mira por −x);
//   - muebles altos al fondo (z < −0,6): a ~19° la losa de arriba tapa lo profundo, así que lo
//     que identifica el piso es bajo y va delante, y los sitios de actividad, en la mitad frontal.
import type { FloorKind } from "../../lib/types";
import type { FacingEdge } from "../layout";
import type { CharacterAction } from "../sprite-catalog";

export type SpotKind =
  | "desk"
  | "standing_desk"
  | "console"
  | "rack"
  | "board"
  | "camera"
  | "presenter"
  | "meeting_seat"
  | "sofa"
  | "lounge"
  | "beanbag"
  | "stool"
  | "table"
  | "bartender"
  | "coffee"
  | "dance"
  | "dj"
  | "pingpong"
  | "arcade"
  | "yoga"
  | "reading";

/**
 * Orientación en la vista frontal del piso (cámara mirando hacia −z): "right" = hacia +x,
 * "left" = hacia −x, "front" = de cara a la cámara. La vista la traduce según el giro.
 */
export type SpotFacing = "left" | "right" | "front";

/** Quién usa el sitio: los del propio piso (trabajo/descanso en casa), los visitantes o ambos. */
export type SpotUse = "home" | "visit" | "both";

export interface Point2 {
  readonly x: number;
  readonly z: number;
}

export interface ActivitySpot {
  /** Id estable dentro del tipo de piso (p. ej. "bar:stool:2"). */
  readonly id: string;
  readonly kind: SpotKind;
  readonly x: number;
  readonly z: number;
  readonly facing: SpotFacing;
  /** Agentes a la vez (1 = asiento). */
  readonly capacity: number;
  /** Acciones que se hacen aquí (la vista alterna entre ellas). */
  readonly actions: readonly [CharacterAction, ...CharacterAction[]];
  readonly use: SpotUse;
  /** Sitio compañero (mesa de ping-pong, mesa para dos, sofá): forma pareja con este. */
  readonly pair?: string;
  /** Punto de paso (local) para llegar sin atravesar el mueble. */
  readonly via?: Point2;
}

/* ------------------------------------------------------------------ */
/* Anclajes de los muebles (los constructores los leen de aquí)          */
/* ------------------------------------------------------------------ */

export const INFRA = {
  racks: [-1.45, -0.8, -0.15, 0.5] as const,
  rackZ: -1.05,
  console: { x: 1.15, z: 0.12 },
  cooling: { x: -1.85, z: -1.0 },
  ups: { x: 1.15, z: -1.15 },
} as const;

export const WORKSPACE = {
  desks: [-0.95, 0.45] as const,
  deskZ: 0.3,
  cooler: { x: 1.2, z: -0.6 },
  board: { x: -0.5 },
  shelf: { x: -2.02, z: -1.0 },
} as const;

export const MARKETING = {
  backdrop: { x: 0.65, z: -1.32 },
  tripod: { x: 0.65, z: -0.32 },
  ringLight: { x: 1.15, z: -0.5 },
  moodBoard: { x: -0.9 },
  standingDesk: { x: -1.22, z: 0.25 },
  couch: { x: -0.15, z: -0.2 },
} as const;

export const MANAGEMENT = {
  table: { x: -0.4, z: -0.2 },
  backSeats: [-0.9, -0.4, 0.1] as const,
  screen: { x: -0.4 },
  execDesk: { x: 1.05, z: 0.27 },
  shelf: { x: -2.02, z: -1.0 },
} as const;

export const BAR = {
  counter: { x: -0.25, z: -0.42 },
  stools: [-1.1, -0.55, 0.0, 0.55] as const,
  stoolZ: -0.06,
  table: { x: 1.2, z: 0.22 },
  coffee: { x: 0.62, z: -0.5 },
  lamps: [-1.0, -0.25, 0.5] as const,
} as const;

export const DISCO = {
  tilesX: [-1.35, -0.75, -0.15, 0.45] as const,
  tilesZ: [-0.55, 0.05, 0.62] as const,
  tile: 0.56,
  booth: { x: -0.45, z: -1.12 },
  ball: { x: -0.45, z: -0.05 },
  speakers: [
    { x: -1.85, z: -1.1 },
    { x: 1.2, z: -1.15 },
  ] as const,
  lounge: { x: 1.22, z: -0.38 },
} as const;

export const RECREATION = {
  pingpong: { x: 0.45, z: -0.3 },
  arcade: { x: 1.25, z: -1.2 },
  beanbags: [
    { x: -1.05, z: 0.22 },
    { x: -0.45, z: 0.28 },
  ] as const,
  sofa: { x: -0.95, z: -1.08 },
  mats: [0.2, 0.8] as const,
  matZ: 0.42,
  shelf: { x: 0.6, z: -1.36 },
  plants: [
    { x: -1.95, z: -1.25, size: 1.15 },
    { x: -0.15, z: -1.3, size: 0.8 },
  ] as const,
} as const;

/* ------------------------------------------------------------------ */
/* Sitios por tipo de piso                                              */
/* ------------------------------------------------------------------ */

function spot(
  id: string,
  kind: SpotKind,
  x: number,
  z: number,
  facing: SpotFacing,
  actions: readonly [CharacterAction, ...CharacterAction[]],
  use: SpotUse,
  extra: { pair?: string; via?: Point2; capacity?: number } = {},
): ActivitySpot {
  return {
    id,
    kind,
    x,
    z,
    facing,
    capacity: extra.capacity ?? 1,
    actions,
    use,
    ...(extra.pair !== undefined ? { pair: extra.pair } : {}),
    ...(extra.via !== undefined ? { via: extra.via } : {}),
  };
}

const DESK_VIA: Point2 = { x: -0.25, z: -0.02 };

export const INTERIOR_SPOTS: Readonly<Record<FloorKind, readonly ActivitySpot[]>> = {
  infra: [
    ...INFRA.racks.map((x, i) => spot(`infra:rack:${i}`, "rack", x, -0.48, "front", ["inspect", "point"], "home")),
    spot("infra:console", "console", INFRA.console.x - 0.34, INFRA.console.z, "right", ["type_standing"], "home"),
  ],
  workspace: [
    ...WORKSPACE.desks.map((x, i) =>
      spot(`workspace:desk:${i}`, "desk", x, -0.02, "front", ["sit_type"], "home", { via: DESK_VIA }),
    ),
    spot("workspace:board", "board", WORKSPACE.board.x, -0.98, "front", ["present", "point"], "home"),
    spot("workspace:cooler", "coffee", WORKSPACE.cooler.x, -0.24, "front", ["drink", "coffee", "talk"], "home"),
  ],
  marketing: [
    spot("marketing:camera", "camera", MARKETING.backdrop.x, -0.95, "front", ["talk", "phone", "present", "wave"], "home"),
    spot("marketing:standing", "standing_desk", MARKETING.standingDesk.x + 0.36, MARKETING.standingDesk.z, "left", ["type_standing"], "home"),
    spot("marketing:board", "board", MARKETING.moodBoard.x, -0.98, "front", ["point", "present"], "home"),
    spot("marketing:sofa:0", "sofa", MARKETING.couch.x - 0.25, 0.04, "front", ["sit_chat", "sit_relax"], "home", { pair: "marketing:sofa:1" }),
    spot("marketing:sofa:1", "sofa", MARKETING.couch.x + 0.25, 0.04, "front", ["sit_chat", "sit_relax"], "home", { pair: "marketing:sofa:0" }),
  ],
  management: [
    ...MANAGEMENT.backSeats.map((x, i) => spot(`management:seat:${i}`, "meeting_seat", x, -0.56, "front", ["sit_chat"], "home")),
    spot("management:seat:3", "meeting_seat", MANAGEMENT.table.x - 0.95, MANAGEMENT.table.z, "right", ["sit_chat"], "home"),
    spot("management:seat:4", "meeting_seat", MANAGEMENT.table.x + 0.92, MANAGEMENT.table.z, "left", ["sit_chat"], "home"),
    spot("management:presenter", "presenter", MANAGEMENT.screen.x + 0.95, -1.0, "left", ["present", "point"], "home"),
    spot("management:desk", "desk", MANAGEMENT.execDesk.x, -0.02, "front", ["sit_type", "phone"], "home", {
      via: { x: MANAGEMENT.execDesk.x + 0.55, z: -0.02 },
    }),
  ],
  bar: [
    ...BAR.stools.map((x, i) => spot(`bar:stool:${i}`, "stool", x, 0.16, "front", ["drink", "coffee", "cheers", "talk", "laugh"], "visit")),
    spot("bar:table:0", "table", BAR.table.x - 0.27, BAR.table.z + 0.08, "right", ["drink", "cheers", "talk", "laugh"], "visit", { pair: "bar:table:1" }),
    spot("bar:table:1", "table", BAR.table.x + 0.27, BAR.table.z + 0.08, "left", ["drink", "cheers", "talk", "laugh"], "visit", { pair: "bar:table:0" }),
    spot("bar:bartender", "bartender", BAR.counter.x - 0.35, -0.86, "front", ["talk", "coffee", "wave", "cheers"], "home"),
  ],
  disco: [
    // Primero las baldosas delanteras (se ven sin foco), luego las del fondo.
    ...[DISCO.tilesZ[1], DISCO.tilesZ[2], DISCO.tilesZ[0]].flatMap((z, r) =>
      DISCO.tilesX.map((x, i) => spot(`disco:dance:${r * DISCO.tilesX.length + i}`, "dance", x, z, "front", ["dance_a", "dance_b", "dance_c"], "both")),
    ),
    spot("disco:dj", "dj", DISCO.booth.x, -1.36, "front", ["dj"], "both"),
    spot("disco:lounge:0", "lounge", DISCO.lounge.x - 0.24, -0.62, "left", ["sit_chat", "sit_relax"], "visit", { pair: "disco:lounge:1" }),
    spot("disco:lounge:1", "lounge", DISCO.lounge.x - 0.24, -0.14, "left", ["sit_chat", "sit_relax"], "visit", { pair: "disco:lounge:0" }),
  ],
  recreation: [
    spot("recreation:pingpong:0", "pingpong", RECREATION.pingpong.x - 0.66, RECREATION.pingpong.z, "right", ["play_pingpong"], "both", {
      pair: "recreation:pingpong:1",
    }),
    spot("recreation:pingpong:1", "pingpong", RECREATION.pingpong.x + 0.66, RECREATION.pingpong.z, "left", ["play_pingpong"], "both", {
      pair: "recreation:pingpong:0",
    }),
    ...RECREATION.beanbags.map((b, i) => spot(`recreation:beanbag:${i}`, "beanbag", b.x, b.z + 0.1, "front", ["sit_relax", "nap"], "both")),
    ...RECREATION.mats.map((x, i) => spot(`recreation:yoga:${i}`, "yoga", x, RECREATION.matZ, "front", ["yoga", "stretch"], "both")),
    spot("recreation:arcade", "arcade", RECREATION.arcade.x, -0.8, "front", ["play_arcade"], "both"),
    spot("recreation:sofa:0", "sofa", RECREATION.sofa.x - 0.3, -0.84, "front", ["sit_chat", "sit_relax", "nap"], "both", { pair: "recreation:sofa:1" }),
    spot("recreation:sofa:1", "sofa", RECREATION.sofa.x + 0.3, -0.84, "front", ["sit_chat", "sit_relax", "nap"], "both", { pair: "recreation:sofa:0" }),
    spot("recreation:reading", "reading", RECREATION.shelf.x, -0.98, "front", ["read", "stretch"], "both"),
  ],
};

/** Sitios de un tipo de piso para un uso (casa = trabajo/descanso propio; visita = ocio). */
export function spotsFor(kind: FloorKind, use: "home" | "visit"): ActivitySpot[] {
  return INTERIOR_SPOTS[kind].filter((s) => s.use === use || s.use === "both");
}

export function spotById(kind: FloorKind, id: string): ActivitySpot | undefined {
  return INTERIOR_SPOTS[kind].find((s) => s.id === id);
}

/**
 * Bordes desde los que el sitio se ve sin foco (la losa de arriba tapa lo profundo): sirve para
 * preferir sitios visibles con la cámara actual. Con foco en el piso se ve todo igualmente.
 */
export function visibleFrom(s: Pick<ActivitySpot, "x" | "z">, edge: FacingEdge): boolean {
  if (edge === "front") return s.z >= -0.3;
  return edge === "right" ? s.x >= 0.2 : s.x <= -0.2;
}

/** Los sitios de pareja enlazan en los dos sentidos y con un sitio del mismo piso. */
export function pairsAreSymmetric(kind: FloorKind): boolean {
  const spots = INTERIOR_SPOTS[kind];
  return spots.every((s) => s.pair === undefined || spots.find((o) => o.id === s.pair)?.pair === s.id);
}
