// Geometría de los paseos dentro de un nivel, en coordenadas LOCALES del edificio (x, z; el
// origen es el centro de la planta). Sin three: solo números, se prueba en Node.
//
// Cada nivel tiene un pasillo paralelo a la fachada (+z) libre de muebles y la puerta del
// ascensor al fondo del lateral +x, a la que se llega por la columna x = DOOR_X (también libre:
// los altavoces de la discoteca y las plantas dejan ese paso). Una ruta va del punto de salida
// al pasillo, recorre el pasillo y baja/sube hasta el destino. Los puestos pegados a un lateral
// dan antes un paso hacia dentro para no atravesar a sus vecinos de columna.
import { ENTRANCE_W, ENTRANCE_X, FLOOR_D, FLOOR_W, SLAB_T } from "../layout";
import type { FacingEdge } from "../layout";

export interface Point2 {
  x: number;
  z: number;
}

/** Pasillo de los pisos de datos: medio paso por detrás de la fila de puestos frontal. */
export const CORRIDOR_Z = 0.72;
/** Pasillo del vestíbulo: entre el mostrador y la fachada de vidrio. */
export const LOBBY_AISLE_Z = 1.05;
/** Columna de acceso a la puerta del ascensor (= x de `elevator.door`, local). */
export const DOOR_X = FLOOR_W / 2 - 0.25;
/** Separación entre turnos de la cola delante del ascensor. */
export const QUEUE_GAP = 0.32;
/** |x| a partir del cual un punto está pegado a un lateral. */
const SIDE_LIMIT = FLOOR_W / 2 - 0.42;
/** Paso hacia dentro desde un lateral. */
const SIDE_STEP = 0.3;
/** Por detrás de esta z, el lateral +x es la zona de la puerta del ascensor. */
const DOOR_ZONE_Z = -0.3;
/** Por debajo de esta distancia se va en línea recta. */
const DIRECT = 0.45;

/** Puntos máximos de una ruta (la vista reserva este tamaño). */
export const MAX_ROUTE_POINTS = 6;

export interface RouteEnd extends Point2 {
  /** El punto es la puerta del ascensor (se llega por su columna, sin paso lateral). */
  door?: boolean;
}

function isSide(p: RouteEnd): boolean {
  if (p.door === true || Math.abs(p.x) <= SIDE_LIMIT) return false;
  // Al fondo del lateral +x está la puerta del ascensor (y su cola): ahí se sube por la columna.
  return !(p.x > 0 && p.z < DOOR_ZONE_Z);
}

/**
 * Ruta local de `from` a `to` por el pasillo `corridorZ`. Escribe los puntos (sin el de
 * salida) en `out` —que debe tener MAX_ROUTE_POINTS elementos— y devuelve cuántos son.
 */
export function routeOnLevel(from: RouteEnd, to: RouteEnd, corridorZ: number, out: Point2[]): number {
  let n = 0;
  let lastX = from.x;
  let lastZ = from.z;
  const push = (x: number, z: number): void => {
    if (Math.abs(x - lastX) + Math.abs(z - lastZ) < 0.02) return;
    const p = out[n];
    if (!p) return;
    p.x = x;
    p.z = z;
    lastX = x;
    lastZ = z;
    n++;
  };
  if (Math.hypot(to.x - from.x, to.z - from.z) <= DIRECT) {
    push(to.x, to.z);
    return n;
  }
  const ax = isSide(from) ? from.x - Math.sign(from.x) * SIDE_STEP : from.x;
  const bx = isSide(to) ? to.x - Math.sign(to.x) * SIDE_STEP : to.x;
  push(ax, from.z);
  push(ax, corridorZ);
  push(bx, corridorZ);
  push(bx, to.z);
  push(to.x, to.z);
  return n;
}

/** Turno `index` de la cola delante de la puerta (local): se alinea hacia el pasillo. */
export function queuePoint(doorZ: number, index: number, out: Point2): Point2 {
  out.x = DOOR_X - Math.min(index, 3) * 0.03;
  out.z = doorZ + index * QUEUE_GAP;
  return out;
}

/* ------------------------------------------------------------------ */
/* Sitios de visita en los pisos de ocio                                */
/* ------------------------------------------------------------------ */

/**
 * Sitios para visitantes por borde visible: medio paso por dentro de los puestos (no tapan a
 * los de casa) y lejos de barras, bancos y altavoces.
 */
export const VISITOR_SPOTS: Readonly<Record<FacingEdge, readonly Point2[]>> = {
  front: [
    { x: 0.6, z: CORRIDOR_Z },
    { x: -0.6, z: CORRIDOR_Z },
    { x: 0, z: CORRIDOR_Z },
    { x: 1.25, z: CORRIDOR_Z },
    { x: -1.25, z: CORRIDOR_Z },
  ],
  right: [
    { x: FLOOR_W / 2 - 0.8, z: 1.05 },
    { x: FLOOR_W / 2 - 0.8, z: 0.5 },
    { x: FLOOR_W / 2 - 1.3, z: 0.78 },
    { x: FLOOR_W / 2 - 1.35, z: 1.3 },
    { x: FLOOR_W / 2 - 1.85, z: 0.95 },
  ],
  left: [
    { x: -FLOOR_W / 2 + 0.9, z: 1.05 },
    { x: -FLOOR_W / 2 + 0.9, z: 0.5 },
    { x: -FLOOR_W / 2 + 1.4, z: 0.78 },
    { x: -FLOOR_W / 2 + 1.45, z: 1.3 },
    { x: -FLOOR_W / 2 + 1.95, z: 0.95 },
  ],
};

/* ------------------------------------------------------------------ */
/* Vestíbulo                                                            */
/* ------------------------------------------------------------------ */

/** Banco del vestíbulo, junto a la pared izquierda (−x), mirando a la sala. */
export const BENCH = {
  x: -FLOOR_W / 2 + 0.27,
  z: 0.25,
  length: 1.5,
  depth: 0.36,
  seatH: 0.26,
} as const;

/** Donde se quedan los agentes offline: delante del banco (y dos de reserva junto a la planta). */
export const BENCH_SEATS: readonly Point2[] = [
  { x: BENCH.x + 0.31, z: 0.75 },
  { x: BENCH.x + 0.31, z: 0.25 },
  { x: BENCH.x + 0.31, z: -0.25 },
  { x: BENCH.x + 0.31, z: -0.72 },
  { x: BENCH.x + 0.62, z: 1.0 },
];

/** Sitios delante del mostrador (relativos a su centro), sobre el pasillo del vestíbulo. */
export function deskSpots(deskX: number): Point2[] {
  return [
    { x: deskX + 0.32, z: LOBBY_AISLE_Z },
    { x: deskX - 0.34, z: LOBBY_AISLE_Z },
    { x: deskX + 0.95, z: LOBBY_AISLE_Z + 0.05 },
  ];
}

/** Portero: fuera, junto a la puerta de entrada, sobre el zócalo. */
export const DOORMAN: Point2 = { x: ENTRANCE_X + ENTRANCE_W / 2 + 0.32, z: FLOOR_D / 2 + 0.2 };

/** Plantas del vestíbulo: posición y tamaño relativo. */
export const LOBBY_PLANTS: readonly (Point2 & { size: number })[] = [
  { x: FLOOR_W / 2 - 0.22, z: FLOOR_D / 2 - 0.2, size: 0.8 },
  { x: BENCH.x, z: BENCH.z - BENCH.length / 2 - 0.32, size: 1 },
  { x: 0.2, z: -FLOOR_D / 2 + 0.28, size: 0.9 },
];

/** Altura del pavimento (Y local de los pies). */
export const FLOOR_TOP = SLAB_T;
