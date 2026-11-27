// Layout de la ciudad: dónde va cada edificio, a qué altura está cada piso, dónde se colocan
// los agentes, el vestíbulo (planta baja) y el hueco del ascensor. Es la fuente única de medidas
// que comparten el núcleo de la escena y los módulos (ciudad, vida del edificio).
//
// Convenciones (unidades de Three.js, y hacia arriba):
// - El origen de cada edificio es el centro de su planta tipo, a nivel del suelo.
// - Nivel 0 = vestíbulo (no es un piso de datos); los pisos del mundo van del nivel 1 en adelante,
//   ordenados por `floor.position`.
// - La fachada abierta inicial mira a +z (calle) y a +x; el ascensor está en el lado +x, al fondo.
import * as THREE from "three";
import type { Building, World } from "../lib/types";

/* ------------------------------------------------------------------ */
/* Medidas                                                              */
/* ------------------------------------------------------------------ */

export const FLOOR_W = 4.4; // ancho del piso (eje x)
export const FLOOR_D = 3.0; // fondo del piso (eje z)
export const FLOOR_H = 1.4; // altura entre losas de los pisos de datos
// El vestíbulo es más alto: a ~19° de elevación se ve más fondo bajo la losa del primer piso
// (el recepcionista cabe entero a ~1,5 del borde frontal).
export const LOBBY_H = 1.8;
export const SLAB_T = 0.14; // grosor de la losa
export const WALL_T = 0.1;
export const ROOF_T = 0.24;

export const SHAFT_W = 0.9; // hueco del ascensor (eje x)
export const SHAFT_D = 1.0; // hueco del ascensor (eje z)
export const SHAFT_GAP = 0.04; // holgura entre la losa y el hueco
/** Remate (cuarto de máquinas) del hueco por encima de la azotea. */
export const SHAFT_CAP = 0.5;
export const CABIN_W = 0.74;
export const CABIN_H = 1.08; // < FLOOR_H - SLAB_T: cabe en cualquier nivel
export const CABIN_D = 0.84;

/** Margen del zócalo alrededor de la huella construida. */
export const PLINTH_MARGIN = 0.3;
/** Separación mínima entre zócalos de edificios vecinos. */
export const BUILDING_GAP = 0.5;

/** Distancia del borde a la que se colocan los agentes (el forjado superior no los tapa). */
const AGENT_EDGE_INSET = 0.28;
const AGENT_SIDE_INSET = 0.3;

/** Coordenadas locales del hueco del ascensor (centro). */
export const SHAFT_X = FLOOR_W / 2 + SHAFT_GAP + SHAFT_W / 2;
export const SHAFT_Z = -FLOOR_D / 2 + SHAFT_D / 2 + 0.05;
/** Puerta de entrada del vestíbulo (fachada +z): centro x y ancho. */
export const ENTRANCE_X = 0.75;
export const ENTRANCE_W = 1.0;
/**
 * Mostrador de recepción (lo amuebla el módulo del edificio; aquí solo se reserva el sitio).
 * Cerca de la fachada: más al fondo, la losa del primer piso taparía al recepcionista.
 */
const LOBBY_DESK_X = -0.9;
const LOBBY_DESK_Z = 0.6;
/** El recepcionista se coloca detrás del mostrador (hacia −z), mirando a la calle. */
const LOBBY_ANCHOR_BACK = 0.5;

/* ------------------------------------------------------------------ */
/* Tipos públicos                                                       */
/* ------------------------------------------------------------------ */

/**
 * Borde del piso que mira a la cámara y donde el núcleo coloca a los agentes en reposo:
 * front = +z, right = +x, left = −x. (−z no se usa: ahí está el mobiliario).
 */
export type FacingEdge = "front" | "right" | "left";
export const FACING_EDGES: readonly FacingEdge[] = ["front", "right", "left"];

export interface Rect2 {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface FloorLayout {
  floorId: string;
  /** Nivel en el edificio: 1 = primer piso de datos (0 es el vestíbulo). */
  level: number;
  /** Y (mundo) de la cara inferior de la losa. */
  baseY: number;
  /** Y (mundo) donde se apoyan los pies de los agentes. */
  slabTopY: number;
  height: number;
  /** Centro del volumen del piso (mundo, sin el hueco del ascensor). */
  center: THREE.Vector3;
  /** Puestos de los agentes (mundo) por borde visible, en el orden de `floor.agents`. */
  slots: Readonly<Record<FacingEdge, readonly THREE.Vector3[]>>;
}

export interface LobbyLayout {
  level: 0;
  baseY: number;
  slabTopY: number;
  height: number;
  /** Centro del mostrador de recepción (mundo, a la altura del pavimento). */
  deskPosition: THREE.Vector3;
  /** Donde se coloca el recepcionista: detrás del mostrador, mirando a la calle (+z). */
  deskAnchor: THREE.Vector3;
  /** Puerta de entrada en la fachada +z (mundo, a ras de suelo). */
  entrance: THREE.Vector3;
  /** Punto de la acera justo delante de la puerta. */
  street: THREE.Vector3;
  /** Grupo del vestíbulo (coordenadas locales del edificio): el módulo del edificio lo amuebla aquí. */
  group: THREE.Group;
}

export interface ElevatorLayout {
  /** Centro del hueco (mundo). */
  x: number;
  z: number;
  width: number;
  depth: number;
  bottomY: number;
  topY: number;
  /** Y (mundo) del suelo de la cabina parada en el nivel indicado (0 = vestíbulo). */
  stopY: (level: number) => number;
  /** Punto (mundo) delante de la puerta del ascensor en ese nivel, dentro del piso. Compartido: no mutar. */
  door: (level: number) => THREE.Vector3;
  /**
   * Cabina: hija del grupo del edificio. Su `position.y` es la Y del suelo de la cabina
   * (igual en local y en mundo); el módulo del edificio la anima. x/z son locales.
   */
  cabin: THREE.Group;
  cabinSize: { width: number; height: number; depth: number };
}

export interface BuildingLayout {
  buildingId: string;
  index: number;
  /** Centro de la planta tipo a nivel del suelo (mundo). */
  origin: THREE.Vector3;
  width: number;
  depth: number;
  lobbyHeight: number;
  floorHeight: number;
  slabThickness: number;
  /** Huella construida (mundo) incluyendo hueco del ascensor y zócalo. */
  footprint: Rect2;
  /** z (mundo) del borde frontal (fachada a la calle). */
  frontZ: number;
  /** Número de niveles incluido el vestíbulo. */
  levelCount: number;
  /** Pisos de datos ordenados por nivel (1..n). */
  floors: readonly FloorLayout[];
  floorById: ReadonlyMap<string, FloorLayout>;
  /** Y (mundo) de la base del nivel (0 = vestíbulo, n = azotea). */
  levelBaseY: (level: number) => number;
  /** Atajo de `elevator.stopY`: Y del suelo de la cabina parada en el nivel (0 = vestíbulo). */
  elevatorStopY: (level: number) => number;
  roofBaseY: number;
  roofTopY: number;
  lobby: LobbyLayout;
  elevator: ElevatorLayout;
}

export interface CityLayout {
  buildings: readonly BuildingLayout[];
  byId: ReadonlyMap<string, BuildingLayout>;
  /** Unión de las huellas (mundo). El entorno construye calles alrededor con su propio margen. */
  bounds: Rect2;
  /** Centro de `bounds` a nivel del suelo. */
  center: THREE.Vector3;
  /** Altura máxima (azotea más alta). */
  maxHeight: number;
}

/* ------------------------------------------------------------------ */
/* Firma estructural                                                    */
/* ------------------------------------------------------------------ */

/**
 * Firma de todo lo que define la geometría: ids y orden de edificios, pisos (por posición) y
 * agentes, además de posiciones, skins y tipo de piso. Si coincide, setWorld actualiza en sitio.
 */
export function worldStructureKey(world: World): string {
  const parts: string[] = [];
  for (const b of world.buildings) {
    const s = b.skin;
    parts.push(`B:${b.id}|${b.position.x},${b.position.z}|${s.facadeColor},${s.accentColor},${s.timeOfDay},${s.style ?? ""}`);
    for (const f of sortedFloors(b)) {
      parts.push(`F:${f.id}|${f.position}|${f.kind}`);
      for (const a of f.agents) parts.push(`A:${a.id}`);
    }
  }
  return parts.join("\n");
}

export function sortedFloors(building: Building): Building["floors"] {
  return [...building.floors].sort((a, b) => a.position - b.position);
}

/* ------------------------------------------------------------------ */
/* Colocación de edificios                                              */
/* ------------------------------------------------------------------ */

// Extensiones de la huella respecto al origen (el hueco sobresale por +x).
const EXT_LEFT = FLOOR_W / 2 + PLINTH_MARGIN;
const EXT_RIGHT = FLOOR_W / 2 + SHAFT_GAP + SHAFT_W + PLINTH_MARGIN;
const EXT_Z = FLOOR_D / 2 + PLINTH_MARGIN;
const NEED_X = EXT_LEFT + EXT_RIGHT + BUILDING_GAP;
const NEED_Z = EXT_Z * 2 + BUILDING_GAP;
/** Por encima de este factor se descarta escalar y se usa la cuadrícula automática. */
const MAX_SPREAD = 3;

/**
 * Orígenes de los edificios: se respetan las posiciones del mundo y, si alguna pareja se solapa,
 * se separan todas escalando alrededor del centroide (conserva la composición). Si hay posiciones
 * coincidentes (p. ej. edificios nuevos en 0,0), se reparte en una cuadrícula ordenada.
 */
function placeBuildings(buildings: readonly Building[]): THREE.Vector3[] {
  const n = buildings.length;
  if (n === 0) return [];
  let cx = 0;
  let cz = 0;
  for (const b of buildings) {
    cx += b.position.x;
    cz += b.position.z;
  }
  cx /= n;
  cz /= n;
  let spread = 1;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = buildings[i];
      const b = buildings[j];
      if (!a || !b) continue;
      const dx = Math.abs(b.position.x - a.position.x);
      const dz = Math.abs(b.position.z - a.position.z);
      const sx = dx > 1e-6 ? NEED_X / dx : Infinity;
      const sz = dz > 1e-6 ? NEED_Z / dz : Infinity;
      spread = Math.max(spread, Math.min(sx, sz));
    }
  }
  if (spread <= MAX_SPREAD) {
    return buildings.map((b) => new THREE.Vector3(cx + (b.position.x - cx) * spread, 0, cz + (b.position.z - cz) * spread));
  }
  // Cuadrícula de respaldo: filas a lo largo de x, con hueco para una calle entre filas.
  const cols = n <= 5 ? n : Math.ceil(Math.sqrt(n * 1.6));
  const rows = Math.ceil(n / cols);
  const stepX = NEED_X;
  const stepZ = NEED_Z + 2.4;
  return buildings.map((_, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    return new THREE.Vector3((col - (cols - 1) / 2) * stepX, 0, (row - (rows - 1) / 2) * stepZ);
  });
}

/* ------------------------------------------------------------------ */
/* Puestos de los agentes                                               */
/* ------------------------------------------------------------------ */

/** Puestos en local (x, z) por borde para n agentes. */
function edgeSlots(edge: FacingEdge, n: number): { x: number; z: number }[] {
  const out: { x: number; z: number }[] = [];
  if (n <= 0) return out;
  if (edge === "front") {
    // Fila junto al borde +z, repartida en x sin solaparse (comportamiento de la Fase 1).
    const spacing = Math.min(0.95, (FLOOR_W - 0.9) / n);
    const z = FLOOR_D / 2 - AGENT_EDGE_INSET;
    for (let i = 0; i < n; i++) out.push({ x: -spacing * (n - 1) / 2 + i * spacing, z });
    return out;
  }
  // Columna junto a un lateral: deja libre el fondo (mobiliario y puerta del ascensor).
  const zMin = -0.5;
  const zMax = FLOOR_D / 2 - 0.25;
  const spacing = Math.min(0.85, (zMax - zMin) / n);
  const zc = (zMin + zMax) / 2;
  const x = edge === "right" ? FLOOR_W / 2 - AGENT_SIDE_INSET : -FLOOR_W / 2 + WALL_T + AGENT_SIDE_INSET;
  for (let i = 0; i < n; i++) out.push({ x, z: zc + spacing * (n - 1) / 2 - i * spacing });
  return out;
}

/* ------------------------------------------------------------------ */
/* Layout completo                                                      */
/* ------------------------------------------------------------------ */

export function computeCityLayout(world: World): CityLayout {
  const origins = placeBuildings(world.buildings);
  const buildings: BuildingLayout[] = [];
  const byId = new Map<string, BuildingLayout>();
  const bounds: Rect2 = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  let maxHeight = 0;

  world.buildings.forEach((building, index) => {
    const origin = origins[index] ?? new THREE.Vector3();
    const layout = computeBuildingLayout(building, index, origin);
    buildings.push(layout);
    byId.set(building.id, layout);
    bounds.minX = Math.min(bounds.minX, layout.footprint.minX);
    bounds.maxX = Math.max(bounds.maxX, layout.footprint.maxX);
    bounds.minZ = Math.min(bounds.minZ, layout.footprint.minZ);
    bounds.maxZ = Math.max(bounds.maxZ, layout.footprint.maxZ);
    maxHeight = Math.max(maxHeight, layout.elevator.topY);
  });
  if (!Number.isFinite(bounds.minX)) {
    bounds.minX = -4;
    bounds.maxX = 4;
    bounds.minZ = -4;
    bounds.maxZ = 4;
  }
  return {
    buildings,
    byId,
    bounds,
    center: new THREE.Vector3((bounds.minX + bounds.maxX) / 2, 0, (bounds.minZ + bounds.maxZ) / 2),
    maxHeight,
  };
}

function computeBuildingLayout(building: Building, index: number, origin: THREE.Vector3): BuildingLayout {
  const floors = sortedFloors(building);
  const levelBaseY = (level: number): number => (level <= 0 ? 0 : LOBBY_H + (level - 1) * FLOOR_H);
  const roofBaseY = levelBaseY(floors.length + 1);
  const roofTopY = roofBaseY + ROOF_T;
  const ox = origin.x;
  const oz = origin.z;

  const floorLayouts: FloorLayout[] = floors.map((floor, i) => {
    const level = i + 1;
    const baseY = levelBaseY(level);
    const slabTopY = baseY + SLAB_T;
    const n = floor.agents.length;
    const slotsFor = (edge: FacingEdge): THREE.Vector3[] =>
      edgeSlots(edge, n).map((p) => new THREE.Vector3(ox + p.x, slabTopY, oz + p.z));
    return {
      floorId: floor.id,
      level,
      baseY,
      slabTopY,
      height: FLOOR_H,
      center: new THREE.Vector3(ox, baseY + FLOOR_H / 2, oz),
      slots: { front: slotsFor("front"), right: slotsFor("right"), left: slotsFor("left") },
    };
  });
  const floorById = new Map<string, FloorLayout>();
  for (const f of floorLayouts) floorById.set(f.floorId, f);

  const clampLevel = (level: number): number => Math.max(0, Math.min(floors.length, Math.round(level)));
  const stopY = (level: number): number => levelBaseY(clampLevel(level)) + SLAB_T;
  // Puntos de embarque precalculados: door() no reserva memoria (se puede llamar cada frame).
  const doors: THREE.Vector3[] = [];
  for (let level = 0; level <= floors.length; level++) {
    doors.push(new THREE.Vector3(ox + FLOOR_W / 2 - 0.25, stopY(level), oz + SHAFT_Z));
  }
  const cabin = new THREE.Group();
  cabin.name = "elevator-cabin";
  cabin.position.set(SHAFT_X, stopY(0), SHAFT_Z);

  const lobbyGroup = new THREE.Group();
  lobbyGroup.name = "lobby";

  return {
    buildingId: building.id,
    index,
    origin: origin.clone(),
    width: FLOOR_W,
    depth: FLOOR_D,
    lobbyHeight: LOBBY_H,
    floorHeight: FLOOR_H,
    slabThickness: SLAB_T,
    footprint: { minX: ox - EXT_LEFT, maxX: ox + EXT_RIGHT, minZ: oz - EXT_Z, maxZ: oz + EXT_Z },
    frontZ: oz + FLOOR_D / 2,
    levelCount: floors.length + 1,
    floors: floorLayouts,
    floorById,
    levelBaseY,
    elevatorStopY: stopY,
    roofBaseY,
    roofTopY,
    lobby: {
      level: 0,
      baseY: 0,
      slabTopY: SLAB_T,
      height: LOBBY_H,
      deskPosition: new THREE.Vector3(ox + LOBBY_DESK_X, SLAB_T, oz + LOBBY_DESK_Z),
      deskAnchor: new THREE.Vector3(ox + LOBBY_DESK_X, SLAB_T, oz + LOBBY_DESK_Z - LOBBY_ANCHOR_BACK),
      entrance: new THREE.Vector3(ox + ENTRANCE_X, 0, oz + FLOOR_D / 2),
      street: new THREE.Vector3(ox + ENTRANCE_X, 0, oz + FLOOR_D / 2 + PLINTH_MARGIN + 0.6),
      group: lobbyGroup,
    },
    elevator: {
      x: ox + SHAFT_X,
      z: oz + SHAFT_Z,
      width: SHAFT_W,
      depth: SHAFT_D,
      bottomY: 0,
      topY: roofTopY + SHAFT_CAP,
      stopY,
      door: (level: number) => doors[clampLevel(level)] ?? new THREE.Vector3(ox, 0, oz),
      cabin,
      cabinSize: { width: CABIN_W, height: CABIN_H, depth: CABIN_D },
    },
  };
}
