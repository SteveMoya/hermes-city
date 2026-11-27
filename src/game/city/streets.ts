// Plano de la ciudad (S3): cuadrícula de calles alrededor de la manzana de los servidores,
// manzanas decorativas, parque, plaza, aparcamiento, árboles, farolas, bancos, recorridos de
// vehículos y de peatones. Puro (sin Three.js ni DOM) y determinista: el mismo layout produce
// siempre la misma ciudad. Garantías (probadas en tests/unit/city-streets.test.ts):
// - nada del entorno pisa la huella de un edificio servidor;
// - los vehículos circulan solo por calzada (nunca por manzanas, edificios ni el parque);
// - ningún objeto alto tapa un edificio servidor desde la cámara (~19° de elevación).
import type { CityLayout, Rect2 } from "../layout";
import { seededRandom } from "../sprite-catalog";
import {
  archetypeHeight,
  chooseArchetype,
  facingSide,
  shrinkSide,
  type DecoArchetype,
  type FacingSide,
} from "./decor/archetypes";
import { LoopPath, type PathRect } from "./paths";

export type { DecoArchetype, FacingSide } from "./decor/archetypes";

/* ------------------------------------------------------------------ */
/* Medidas                                                              */
/* ------------------------------------------------------------------ */

export const ROAD_W = 2.6;
/** Centro del carril respecto al bordillo (dos carriles por calle). */
export const LANE_OFFSET = ROAD_W / 4;
export const SIDEWALK_W = 1.3;
/** La calzada está por debajo de las aceras: el canto de la manzana hace de bordillo. */
export const ROAD_Y = -0.07;
export const BLOCK_W = 10.4;
export const BLOCK_D = 8.6;
/** Radio de la ciudad alrededor de los servidores (más allá, la niebla lo oculta todo). */
export const CITY_EXTENT = 58;
/** Acera de la manzana de servidores respecto a la unión de huellas. */
export const SERVER_FRONT = 1.6;
export const SERVER_BACK = 1.3;
export const SERVER_SIDE = 1.4;
export const VEHICLE_CORNER_R = 0.9;
export const WALK_CORNER_R = 0.35;
/** Altura de una farola y de una baliza (deben cumplir maxPropHeight donde se colocan). */
export const LAMP_H = 1.45;
export const BOLLARD_H = 0.42;
const LOT_TARGET = 4.3;
const MAX_VEHICLES = 34;
const MAX_WALKERS = 54;
const MAX_VISITORS = 6;
const SEED = 0x5eed_c17;

/**
 * Altura máxima de un objeto del entorno a una distancia en planta `d` del edificio servidor más
 * cercano. La cámara mira con ~19° de elevación (tan ≈ 0,346): un objeto de altura h a distancia
 * d tapa como mucho h − 0,346·d del edificio. Con este límite nunca pasa del zócalo (0,3) desde
 * ningún ángulo de la cámara giratoria.
 */
export function maxPropHeight(d: number): number {
  return 0.34 * Math.max(0, d) + 0.3;
}

/* ------------------------------------------------------------------ */
/* Tipos                                                                */
/* ------------------------------------------------------------------ */

export interface EntranceInput {
  /** Puerta del vestíbulo (fachada +z, a ras de suelo). */
  x: number;
  z: number;
  /** Punto de la acera delante de la puerta. */
  streetX: number;
  streetZ: number;
}

export interface CityPlanInput {
  bounds: Rect2;
  footprints: readonly Rect2[];
  entrances: readonly EntranceInput[];
}

export type BlockKind = "server" | "park" | "plaza" | "parking" | "garden" | "buildings";

export interface CityBlock {
  index: number;
  col: number;
  row: number;
  rect: Rect2;
  kind: BlockKind;
  /** Distancia en planta a la huella de servidor más cercana (0 = la manzana de servidores). */
  distance: number;
}

/** Calle: `axis` = eje por el que discurre ("x" = horizontal, centro en z). */
export interface Road {
  axis: "x" | "z";
  center: number;
  from: number;
  to: number;
}

export interface DecoBuilding {
  /** Cuerpo construido (volumen principal). */
  rect: Rect2;
  /** Altura del cuerpo, tejado incluido (≤ maxPropHeight a su distancia). */
  height: number;
  /** Semilla estable (ventanas encendidas, color, azotea). */
  seed: number;
  /** Arquetipo (tienda, café, bloque de pisos, torre de oficinas…). */
  archetype: DecoArchetype;
  /** Lado que da a la calle (escaparate, toldo, rótulo, marquesina). */
  front: FacingSide;
  /** Solar completo (jardín, terraza, explanada de la gasolinera…). */
  lot: Rect2;
  /** Altura extra permitida sobre `height` (depósitos, antenas): height + roofExtra ≤ tope. */
  roofExtra: number;
}

export type TreeSpecies = "round" | "conifer" | "poplar" | "palm";
export const TREE_SPECIES: readonly TreeSpecies[] = ["round", "conifer", "poplar", "palm"];
/** Altura de referencia de cada especie (se escala por ejemplar). */
export const TREE_BASE_HEIGHT: Readonly<Record<TreeSpecies, number>> = { round: 1.55, conifer: 1.8, poplar: 2.0, palm: 2.2 };
/** Radio de copa de referencia (para separar del edificio). */
const TREE_CANOPY: Readonly<Record<TreeSpecies, number>> = { round: 0.5, conifer: 0.42, poplar: 0.32, palm: 0.6 };

export interface TreeSpot {
  x: number;
  z: number;
  species: TreeSpecies;
  height: number;
  rotation: number;
}

/** Objeto puntual orientado (farola, banco, papelera…). `rotation` en radianes sobre el eje y. */
export interface Spot {
  x: number;
  z: number;
  rotation: number;
}

export interface ParkPlan {
  /** Césped (interior de la manzana, sin la acera). */
  lawn: Rect2;
  paths: Rect2[];
  fountain: { x: number; z: number; radius: number };
  playground: Rect2 | null;
  /** Paseo central (ida y vuelta) para paseantes. */
  walkLine: [number, number][];
}

export interface PlazaPlan {
  paving: Rect2;
  statue: { x: number; z: number };
  kiosk: Rect2 | null;
}

export interface ParkingStall extends Spot {
  occupied: boolean;
  seed: number;
}

export interface ParkingPlan {
  lot: Rect2;
  stalls: ParkingStall[];
  /** Líneas pintadas de las plazas. */
  lines: Rect2[];
}

export interface VehicleLoop {
  /** Rectángulo del carril (manzana o grupo de manzanas + LANE_OFFSET). */
  rect: PathRect;
  radius: number;
  vehicles: number;
  /** Vuelta a la manzana de servidores (lleva el autobús). */
  serverLoop: boolean;
}

export interface WalkLoop {
  rect: PathRect;
  radius: number;
  blockIndex: number;
  walkers: number;
}

export interface EntranceAccess {
  buildingIndex: number;
  /** Del punto del recorrido de la acera a la puerta: [anclaje, acera delante, puerta]. */
  points: [number, number][];
  /** Recorrido de peatones donde se ancla (la acera de la manzana de servidores). */
  loopIndex: number;
  /** Distancia s del anclaje en ese recorrido. */
  anchor: number;
}

export interface CityPlan {
  center: { x: number; z: number };
  /** Borde exterior de la ciudad (incluida la ronda exterior). */
  extent: Rect2;
  serverBlock: CityBlock;
  blocks: CityBlock[];
  roads: Road[];
  intersections: Rect2[];
  deco: DecoBuilding[];
  trees: TreeSpot[];
  lamps: Spot[];
  /** Balizas bajas de la acera de los servidores. */
  bollards: Spot[];
  benches: Spot[];
  bins: Spot[];
  park: ParkPlan | null;
  plaza: PlazaPlan | null;
  parking: ParkingPlan | null;
  vehicleLoops: VehicleLoop[];
  walkLoops: WalkLoop[];
  /** Paseantes del parque (ida y vuelta por el paseo central). */
  parkWalkers: number;
  entrances: EntranceAccess[];
  /** Franjas de los pasos de cebra. */
  crosswalkStripes: Rect2[];
  /** Trazos discontinuos del eje de las calles. */
  dashes: Rect2[];
  /** Pavimento de acceso desde cada puerta hasta el bordillo. */
  entryWalks: Rect2[];
}

/* ------------------------------------------------------------------ */
/* Geometría de rectángulos                                             */
/* ------------------------------------------------------------------ */

export function rect(minX: number, maxX: number, minZ: number, maxZ: number): Rect2 {
  return { minX, maxX, minZ, maxZ };
}

export function inset(r: Rect2, d: number): Rect2 {
  return { minX: r.minX + d, maxX: r.maxX - d, minZ: r.minZ + d, maxZ: r.maxZ - d };
}

/** Distancia en planta entre dos rectángulos (0 si se tocan o solapan). */
export function rectDistance(a: Rect2, b: Rect2): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dz = Math.max(0, a.minZ - b.maxZ, b.minZ - a.maxZ);
  return Math.hypot(dx, dz);
}

export function pointRectDistance(x: number, z: number, r: Rect2): number {
  const dx = Math.max(0, r.minX - x, x - r.maxX);
  const dz = Math.max(0, r.minZ - z, z - r.maxZ);
  return Math.hypot(dx, dz);
}

/** Solape con área positiva (tocarse por el borde no cuenta). */
export function rectsOverlap(a: Rect2, b: Rect2, eps = 1e-6): boolean {
  return a.minX < b.maxX - eps && b.minX < a.maxX - eps && a.minZ < b.maxZ - eps && b.minZ < a.maxZ - eps;
}

export function pointInRect(x: number, z: number, r: Rect2, eps = 0): boolean {
  return x > r.minX + eps && x < r.maxX - eps && z > r.minZ + eps && z < r.maxZ - eps;
}

function union(a: Rect2, b: Rect2): Rect2 {
  return rect(Math.min(a.minX, b.minX), Math.max(a.maxX, b.maxX), Math.min(a.minZ, b.minZ), Math.max(a.maxZ, b.maxZ));
}

function width(r: Rect2): number {
  return r.maxX - r.minX;
}

function depth(r: Rect2): number {
  return r.maxZ - r.minZ;
}

/** Distancia a la huella más cercana (Infinity si no hay edificios). */
function nearestFootprint(footprints: readonly Rect2[], r: Rect2): number {
  let best = Infinity;
  for (const fp of footprints) best = Math.min(best, rectDistance(r, fp));
  return best;
}

function nearestFootprintPoint(footprints: readonly Rect2[], x: number, z: number): number {
  let best = Infinity;
  for (const fp of footprints) best = Math.min(best, pointRectDistance(x, z, fp));
  return best;
}

/** ¿El segmento horizontal o vertical (x0,z0)→(x1,z1) cruza alguna huella (ampliada en `pad`)? */
function segmentHitsFootprint(footprints: readonly Rect2[], x0: number, z0: number, x1: number, z1: number, pad: number): boolean {
  const seg = rect(Math.min(x0, x1), Math.max(x0, x1), Math.min(z0, z1), Math.max(z0, z1));
  for (const fp of footprints) {
    const f = inset(fp, -pad);
    if (seg.minX <= f.maxX && f.minX <= seg.maxX && seg.minZ <= f.maxZ && f.minZ <= seg.maxZ) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Entrada desde el layout                                              */
/* ------------------------------------------------------------------ */

export function planInputFromLayout(layout: CityLayout): CityPlanInput {
  return {
    bounds: { ...layout.bounds },
    footprints: layout.buildings.map((b) => ({ ...b.footprint })),
    entrances: layout.buildings.map((b) => ({
      x: b.lobby.entrance.x,
      z: b.lobby.entrance.z,
      streetX: b.lobby.street.x,
      streetZ: b.lobby.street.z,
    })),
  };
}

/** Firma del plano: si no cambia, el entorno no se reconstruye. */
export function planKey(input: CityPlanInput): string {
  const r = (n: number): string => n.toFixed(3);
  const parts = [`${r(input.bounds.minX)},${r(input.bounds.maxX)},${r(input.bounds.minZ)},${r(input.bounds.maxZ)}`];
  for (const f of input.footprints) parts.push(`${r(f.minX)},${r(f.maxX)},${r(f.minZ)},${r(f.maxZ)}`);
  for (const e of input.entrances) parts.push(`${r(e.x)},${r(e.z)},${r(e.streetX)},${r(e.streetZ)}`);
  return parts.join("|");
}

/* ------------------------------------------------------------------ */
/* Plano                                                                */
/* ------------------------------------------------------------------ */

/** Intervalos de manzana a lo largo de un eje: la de servidores y bloques regulares a cada lado. */
function axisIntervals(min: number, max: number, block: number): { list: [number, number][]; server: number } {
  const center = (min + max) / 2;
  const list: [number, number][] = [[min, max]];
  let server = 0;
  for (let a = max + ROAD_W; a < center + CITY_EXTENT; a += block + ROAD_W) list.push([a, a + block]);
  for (let b = min - ROAD_W; b > center - CITY_EXTENT; b -= block + ROAD_W) {
    list.unshift([b - block, b]);
    server++;
  }
  return { list, server };
}

export function buildCityPlan(input: CityPlanInput): CityPlan {
  const random = seededRandom(SEED);
  const fps = input.footprints;
  const b = input.bounds;
  const sbRect = rect(b.minX - SERVER_SIDE, b.maxX + SERVER_SIDE, b.minZ - SERVER_BACK, b.maxZ + SERVER_FRONT);
  const center = { x: (sbRect.minX + sbRect.maxX) / 2, z: (sbRect.minZ + sbRect.maxZ) / 2 };

  const cols = axisIntervals(sbRect.minX, sbRect.maxX, BLOCK_W);
  const rows = axisIntervals(sbRect.minZ, sbRect.maxZ, BLOCK_D);
  const firstCol = cols.list[0] ?? [sbRect.minX, sbRect.maxX];
  const lastCol = cols.list[cols.list.length - 1] ?? firstCol;
  const firstRow = rows.list[0] ?? [sbRect.minZ, sbRect.maxZ];
  const lastRow = rows.list[rows.list.length - 1] ?? firstRow;
  const extent = rect(firstCol[0] - ROAD_W, lastCol[1] + ROAD_W, firstRow[0] - ROAD_W, lastRow[1] + ROAD_W);

  // Calles: ronda exterior + una entre cada par de manzanas.
  const roads: Road[] = [];
  const vCenters: number[] = [firstCol[0] - ROAD_W / 2];
  for (const c of cols.list) vCenters.push(c[1] + ROAD_W / 2);
  const hCenters: number[] = [firstRow[0] - ROAD_W / 2];
  for (const r of rows.list) hCenters.push(r[1] + ROAD_W / 2);
  for (const x of vCenters) roads.push({ axis: "z", center: x, from: extent.minZ, to: extent.maxZ });
  for (const z of hCenters) roads.push({ axis: "x", center: z, from: extent.minX, to: extent.maxX });
  const intersections: Rect2[] = [];
  for (const x of vCenters) {
    for (const z of hCenters) intersections.push(rect(x - ROAD_W / 2, x + ROAD_W / 2, z - ROAD_W / 2, z + ROAD_W / 2));
  }

  // Manzanas y su uso.
  const blocks: CityBlock[] = [];
  const grid: CityBlock[][] = [];
  cols.list.forEach((c, i) => {
    const column: CityBlock[] = [];
    rows.list.forEach((r, j) => {
      const blockRect = rect(c[0], c[1], r[0], r[1]);
      const isServer = i === cols.server && j === rows.server;
      let kind: BlockKind = "buildings";
      if (isServer) kind = "server";
      else if (i === cols.server && j === rows.server + 1) kind = "park";
      else if (i === cols.server + 1 && j === rows.server) kind = "plaza";
      else if (i === cols.server - 1 && j === rows.server) kind = "parking";
      const distance = isServer ? 0 : fps.length > 0 ? nearestFootprint(fps, blockRect) : rectDistance(blockRect, sbRect);
      if (kind === "buildings" && distance > 14 && random() < 0.09) kind = "garden";
      const block: CityBlock = { index: blocks.length, col: i, row: j, rect: blockRect, kind, distance };
      blocks.push(block);
      column.push(block);
    });
    grid.push(column);
  });
  const serverBlock = grid[cols.server]?.[rows.server] ?? blocks[0];
  if (!serverBlock) throw new Error("plano sin manzanas");

  const heightAt = (x: number, z: number, radius: number): number =>
    fps.length > 0 ? maxPropHeight(nearestFootprintPoint(fps, x, z) - radius) : maxPropHeight(pointRectDistance(x, z, sbRect) + 4);
  const distFromCenter = (r: Rect2): number => pointRectDistance(center.x, center.z, r);

  const deco: DecoBuilding[] = [];
  const trees: TreeSpot[] = [];
  const lamps: Spot[] = [];
  const bollards: Spot[] = [];
  const benches: Spot[] = [];
  const bins: Spot[] = [];

  const addTree = (x: number, z: number, species: TreeSpecies, scale: number): boolean => {
    const h = Math.min(TREE_BASE_HEIGHT[species] * scale, heightAt(x, z, TREE_CANOPY[species]));
    if (h < 0.75) return false;
    trees.push({ x, z, species, height: h, rotation: random() * Math.PI * 2 });
    return true;
  };
  const pickSpecies = (weights: readonly [TreeSpecies, number][]): TreeSpecies => {
    let total = 0;
    for (const w of weights) total += w[1];
    let roll = random() * total;
    for (const w of weights) {
      roll -= w[1];
      if (roll < 0) return w[0];
    }
    return weights[0]?.[0] ?? "round";
  };
  /** Dispersión con separación mínima dentro de un rectángulo, evitando zonas. */
  const scatterTrees = (area: Rect2, count: number, avoid: readonly Rect2[], weights: readonly [TreeSpecies, number][], minGap = 1.05): void => {
    const local: [number, number][] = [];
    for (let attempt = 0; attempt < count * 12 && local.length < count; attempt++) {
      const x = area.minX + random() * width(area);
      const z = area.minZ + random() * depth(area);
      if (avoid.some((a) => pointRectDistance(x, z, a) < 0.45)) continue;
      if (local.some(([px, pz]) => Math.hypot(px - x, pz - z) < minGap)) continue;
      if (addTree(x, z, pickSpecies(weights), 0.8 + random() * 0.4)) local.push([x, z]);
    }
  };

  // Acera perimetral: farolas cada 5,2 y árboles de alineación entre ellas (en la manzana de
  // servidores, balizas cada 2,6).
  const edgeFurniture = (block: CityBlock, withTrees: boolean): void => {
    const r = block.rect;
    const lampsOn = distFromCenter(r) < 40;
    const treesOn = withTrees && distFromCenter(r) < 46;
    if (!lampsOn && !treesOn) return;
    const step = 2.6;
    const edgeInset = 0.3;
    const edges: { x0: number; z0: number; x1: number; z1: number; nx: number; nz: number }[] = [
      { x0: r.minX, z0: r.maxZ - edgeInset, x1: r.maxX, z1: r.maxZ - edgeInset, nx: 0, nz: 1 },
      { x0: r.minX, z0: r.minZ + edgeInset, x1: r.maxX, z1: r.minZ + edgeInset, nx: 0, nz: -1 },
      { x0: r.minX + edgeInset, z0: r.minZ, x1: r.minX + edgeInset, z1: r.maxZ, nx: -1, nz: 0 },
      { x0: r.maxX - edgeInset, z0: r.minZ, x1: r.maxX - edgeInset, z1: r.maxZ, nx: 1, nz: 0 },
    ];
    for (const e of edges) {
      const len = Math.hypot(e.x1 - e.x0, e.z1 - e.z0);
      const n = Math.floor((len - 2.4) / step);
      if (n < 1) continue;
      const start = (len - n * step) / 2;
      for (let k = 0; k <= n; k++) {
        const t = (start + k * step) / len;
        const x = e.x0 + (e.x1 - e.x0) * t;
        const z = e.z0 + (e.z1 - e.z0) * t;
        if (block.kind === "server") {
          // Junto a los servidores, balizas bajas: una farola taparía el vestíbulo.
          const clearOfDoors = !input.entrances.some((en) => Math.abs(en.x - x) < 0.95 && Math.abs(en.streetZ - z) < 2.2);
          if (clearOfDoors && heightAt(x, z, 0.1) >= BOLLARD_H) bollards.push({ x, z, rotation: 0 });
          continue;
        }
        if (k % 2 === 0) {
          if (lampsOn && heightAt(x, z, 0.3) >= LAMP_H) {
            lamps.push({ x, z, rotation: Math.atan2(-e.nz, e.nx) });
            if (k % 6 === 2) bins.push({ x: x + e.nz * 0.4, z: z - e.nx * 0.4, rotation: 0 });
          }
        } else if (treesOn && random() < 0.85) {
          addTree(x, z, pickSpecies([["round", 5], ["poplar", 3], ["palm", 2]]), 0.85 + random() * 0.3);
        }
      }
    }
  };

  let park: ParkPlan | null = null;
  let plaza: PlazaPlan | null = null;
  let parking: ParkingPlan | null = null;
  const archetypeCounts: Partial<Record<DecoArchetype, number>> = {};

  for (const block of blocks) {
    const interior = inset(block.rect, SIDEWALK_W);
    switch (block.kind) {
      case "server":
        edgeFurniture(block, false);
        break;
      case "park":
        park = planPark(interior, benches, bins, lamps, scatterTrees);
        edgeFurniture(block, true);
        break;
      case "plaza":
        plaza = planPlaza(interior, benches, addTree);
        edgeFurniture(block, true);
        break;
      case "parking":
        parking = planParking(interior, random);
        edgeFurniture(block, true);
        break;
      case "garden":
        if (distFromCenter(block.rect) < 50) {
          scatterTrees(interior, Math.round((width(interior) * depth(interior)) / 4.5), [], [["round", 4], ["conifer", 3], ["poplar", 2]]);
        }
        edgeFurniture(block, true);
        break;
      case "buildings":
        planLots(block, interior, random, fps, sbRect, deco, archetypeCounts, scatterTrees);
        edgeFurniture(block, true);
        break;
    }
  }

  const vehicleLoops = planVehicleLoops(grid, sbRect, random);
  const { walkLoops, entrances, parkWalkers } = planWalkers(blocks, serverBlock, input, park !== null);
  const crosswalkStripes = planCrosswalks(vCenters, hCenters, extent, center, input.entrances, sbRect);
  const dashes = planDashes(roads, vCenters, hCenters);
  const entryWalks: Rect2[] = [];
  for (const access of entrances) {
    const en = input.entrances[access.buildingIndex];
    const anchor = access.points[0];
    if (!en || !anchor || Math.abs(anchor[0] - en.streetX) > 1e-6 || anchor[1] < en.streetZ) continue;
    // Solo accesos de frente (+z): pavimento de la puerta al bordillo.
    entryWalks.push(rect(en.x - 0.48, en.x + 0.48, en.z + 0.3, sbRect.maxZ));
  }

  return {
    center,
    extent,
    serverBlock,
    blocks,
    roads,
    intersections,
    deco,
    trees,
    lamps,
    bollards,
    benches,
    bins,
    park,
    plaza,
    parking,
    vehicleLoops,
    walkLoops,
    parkWalkers,
    entrances,
    crosswalkStripes,
    dashes,
    entryWalks,
  };
}

/* ------------------------------------------------------------------ */
/* Manzanas decorativas                                                 */
/* ------------------------------------------------------------------ */

/** Reparto de una manzana en solares. */
type LotLayout = "pair" | "quad" | "row" | "single";

/** Arquetipos que favorece cada reparto (fila estrecha → adosados, solar único → grandes). */
const LAYOUT_FAVOR: Readonly<Record<LotLayout, readonly DecoArchetype[]>> = {
  pair: ["apartments", "office", "artdeco"],
  quad: ["shop", "cafe", "house", "townhouse"],
  row: ["townhouse", "shop", "cafe", "house"],
  single: ["warehouse", "hotel", "office", "artdeco", "garage", "cinema", "gas"],
};

function planLots(
  block: CityBlock,
  interior: Rect2,
  random: () => number,
  fps: readonly Rect2[],
  sbRect: Rect2,
  deco: DecoBuilding[],
  counts: Partial<Record<DecoArchetype, number>>,
  scatterTrees: (area: Rect2, count: number, avoid: readonly Rect2[], weights: readonly [TreeSpecies, number][]) => void,
): void {
  const longX = width(interior) >= depth(interior);
  const along = longX ? width(interior) : depth(interior);
  const across = longX ? depth(interior) : width(interior);
  const distOf = (r: Rect2): number => (fps.length > 0 ? nearestFootprint(fps, r) : rectDistance(r, sbRect) + 4);
  // Cerca, solares pequeños y variados; lejos, pares y solares únicos (torres del horizonte).
  const dBlock = distOf(interior);
  const roll = random();
  let layout: LotLayout;
  if (dBlock > 34) layout = roll < 0.55 ? "pair" : roll < 0.85 ? "single" : "quad";
  else if (dBlock > 20) layout = roll < 0.3 ? "pair" : roll < 0.6 ? "quad" : roll < 0.75 ? "row" : "single";
  else layout = roll < 0.2 ? "pair" : roll < 0.55 ? "quad" : roll < 0.8 ? "row" : "single";
  const splitAcross = across > 4.8;
  const n = layout === "single" ? 1 : layout === "row" ? 3 : Math.max(1, Math.round(along / LOT_TARGET));
  const m = (layout === "quad" || layout === "row") && splitAcross ? 2 : 1;
  for (let a = 0; a < n; a++) {
    for (let c = 0; c < m; c++) {
      const a0 = (along * a) / n;
      const a1 = (along * (a + 1)) / n;
      const c0 = (across * c) / m;
      const c1 = (across * (c + 1)) / m;
      const lot = longX
        ? rect(interior.minX + a0, interior.minX + a1, interior.minZ + c0, interior.minZ + c1)
        : rect(interior.minX + c0, interior.minX + c1, interior.minZ + a0, interior.minZ + a1);
      const front = facingSide(lot, interior);
      const seed = Math.floor(random() * 1e6) + block.index * 7919;
      if (random() < 0.08) {
        // Solar sin edificio: obra (vallas, conos, materiales) o arbolado.
        const site = inset(lot, 0.18);
        if (dBlock < 30 && (counts.construction ?? 0) < 3 && random() < 0.6) {
          counts.construction = (counts.construction ?? 0) + 1;
          deco.push({ rect: site, lot, height: 0.55, seed, archetype: "construction", front, roofExtra: 0 });
        } else {
          scatterTrees(inset(lot, 0.3), 2, [], [["round", 3], ["conifer", 2], ["poplar", 2]]);
        }
        continue;
      }
      const pad = (): number => 0.18 + random() * 0.28;
      const body0 = rect(lot.minX + pad(), lot.maxX - pad(), lot.minZ + pad(), lot.maxZ - pad());
      const d = distOf(body0);
      const cap = maxPropHeight(d);
      const archetype = chooseArchetype({
        w: width(body0),
        d: depth(body0),
        cap,
        distance: d,
        counts,
        favor: LAYOUT_FAVOR[layout],
        roll: random(),
      });
      const hRoll = random();
      if (!archetype) {
        if (cap >= 0.9) scatterTrees(inset(lot, 0.3), 2, [], [["round", 3], ["conifer", 2]]);
        continue;
      }
      // Cuerpo según el arquetipo: el café deja sitio a la terraza; la casa, al jardín.
      let body = body0;
      const frontDepth = front === "+x" || front === "-x" ? width(body0) : depth(body0);
      if (archetype === "cafe") body = shrinkSide(body0, front, Math.min(0.7, frontDepth * 0.28));
      else if (archetype === "house") body = inset(lot, Math.min(0.75, Math.min(width(lot), depth(lot)) * 0.2));
      else if (archetype === "gas") body = inset(lot, 0.16);
      // El tope se recalcula con el cuerpo definitivo (la gasolinera se acerca un poco al bordillo).
      const dBody = distOf(body);
      const capBody = maxPropHeight(dBody);
      const height = archetypeHeight(archetype, capBody, dBody, hRoll);
      counts[archetype] = (counts[archetype] ?? 0) + 1;
      deco.push({ rect: body, lot, height, seed, archetype, front, roofExtra: Math.max(0, Math.min(0.9, capBody - height)) });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Parque, plaza y aparcamiento                                         */
/* ------------------------------------------------------------------ */

function planPark(
  lawn: Rect2,
  benches: Spot[],
  bins: Spot[],
  lamps: Spot[],
  scatterTrees: (area: Rect2, count: number, avoid: readonly Rect2[], weights: readonly [TreeSpecies, number][], minGap?: number) => void,
): ParkPlan {
  const cx = (lawn.minX + lawn.maxX) / 2;
  const cz = (lawn.minZ + lawn.maxZ) / 2;
  const longX = width(lawn) >= depth(lawn);
  const along = longX ? width(lawn) : depth(lawn);
  const across = longX ? depth(lawn) : width(lawn);
  const pw = 0.9;
  const paths: Rect2[] = [];
  // Paseo central a lo largo y cruces perpendiculares (en el centro y, si es largo, a 1/4 y 3/4).
  paths.push(longX ? rect(lawn.minX, lawn.maxX, cz - pw / 2, cz + pw / 2) : rect(cx - pw / 2, cx + pw / 2, lawn.minZ, lawn.maxZ));
  const crossAt: number[] = [0.5];
  if (along >= 22) crossAt.push(0.2, 0.8);
  for (const f of crossAt) {
    const p = (longX ? lawn.minX : lawn.minZ) + along * f;
    paths.push(longX ? rect(p - pw / 2, p + pw / 2, lawn.minZ, lawn.maxZ) : rect(lawn.minX, lawn.maxX, p - pw / 2, p + pw / 2));
  }
  const fountain = { x: cx, z: cz, radius: Math.max(0.6, Math.min(1.3, across / 2 - 1.1)) };
  const fountainZone = rect(cx - fountain.radius - 0.5, cx + fountain.radius + 0.5, cz - fountain.radius - 0.5, cz + fountain.radius + 0.5);

  // Parque infantil junto al paseo, entre el centro y un extremo.
  let playground: Rect2 | null = null;
  if (along >= 12) {
    const size = Math.min(3.2, along * 0.18);
    const side = Math.min(2.4, across / 2 - pw / 2 - 0.5);
    if (side > 1.2) {
      const p = (longX ? lawn.minX : lawn.minZ) + along * (along >= 22 ? 0.35 : 0.27);
      playground = longX
        ? rect(p - size / 2, p + size / 2, cz + pw / 2 + 0.35, cz + pw / 2 + 0.35 + side)
        : rect(cx + pw / 2 + 0.35, cx + pw / 2 + 0.35 + side, p - size / 2, p + size / 2);
    }
  }

  // Bancos a ambos lados del paseo central mirando al paseo, papelera cada dos y farolas.
  const benchStep = 3.3;
  const nb = Math.floor((along - 2) / benchStep);
  for (let k = 0; k < nb; k++) {
    const t = (longX ? lawn.minX : lawn.minZ) + 1 + benchStep * (k + 0.5);
    for (const sideSign of [-1, 1]) {
      const off = pw / 2 + 0.28;
      const x = longX ? t : cx + sideSign * off;
      const z = longX ? cz + sideSign * off : t;
      const zone = rect(x - 0.5, x + 0.5, z - 0.5, z + 0.5);
      if (rectsOverlap(zone, fountainZone) || (playground && rectsOverlap(zone, inset(playground, -0.3)))) continue;
      if (paths.slice(1).some((p) => rectsOverlap(zone, p))) continue;
      // El banco mira al paseo: dirección (−side) en el eje transversal.
      const rotation = longX ? Math.atan2(0, -sideSign) : Math.atan2(-sideSign, 0);
      benches.push({ x, z, rotation });
      if ((k + (sideSign > 0 ? 1 : 0)) % 2 === 0) {
        bins.push({ x: longX ? x + 0.75 : x, z: longX ? z : z + 0.75, rotation: 0 });
      }
    }
    if (k % 2 === 1) {
      const lx = longX ? t + benchStep / 2 : cx - pw / 2 - 0.2;
      const lz = longX ? cz - pw / 2 - 0.2 : t + benchStep / 2;
      // El brazo (+x local) apunta al paseo.
      if (pointRectDistance(lx, lz, fountainZone) > 0.3) lamps.push({ x: lx, z: lz, rotation: longX ? -Math.PI / 2 : 0 });
    }
  }

  // Árboles en el césped, fuera de paseos, fuente y parque infantil.
  // La fuente queda despejada: ninguna copa la tapa desde la cámara.
  const avoid: Rect2[] = [...paths.map((p) => inset(p, -0.25)), inset(fountainZone, -0.9)];
  if (playground) avoid.push(inset(playground, -0.35));
  const area = width(lawn) * depth(lawn);
  scatterTrees(inset(lawn, 0.35), Math.round(area / 5.5), avoid, [["round", 5], ["conifer", 2], ["poplar", 2], ["palm", 3]]);

  const walkLine: [number, number][] = longX
    ? [[lawn.minX + 0.3, cz], [lawn.maxX - 0.3, cz]]
    : [[cx, lawn.minZ + 0.3], [cx, lawn.maxZ - 0.3]];
  return { lawn, paths, fountain, playground, walkLine };
}

function planPlaza(paving: Rect2, benches: Spot[], addTree: (x: number, z: number, species: TreeSpecies, scale: number) => boolean): PlazaPlan {
  const cx = (paving.minX + paving.maxX) / 2;
  const cz = (paving.minZ + paving.maxZ) / 2;
  const statue = { x: cx, z: cz };
  // Bancos alrededor de la estatua, mirándola.
  const ring = Math.min(width(paving), depth(paving)) / 2 - 0.6;
  if (ring > 0.9) {
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 2 + Math.PI / 4;
      const x = cx + Math.cos(a) * ring;
      const z = cz + Math.sin(a) * ring;
      benches.push({ x, z, rotation: Math.atan2(cx - x, cz - z) });
    }
  }
  // Palmeras y árboles en alcorques en las cuatro esquinas.
  const qx = width(paving) / 2 - 0.7;
  const qz = depth(paving) / 2 - 0.7;
  if (qx > 0.6 && qz > 0.6) {
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) addTree(cx + sx * qx, cz + sz * qz, sx < 0 ? "palm" : "round", 0.95);
    }
  }
  // Quiosco en el lado −x, junto al borde.
  let kiosk: Rect2 | null = null;
  if (width(paving) > 5 && depth(paving) > 2.2) {
    const kx = paving.minX + 1.6;
    kiosk = rect(kx - 0.45, kx + 0.45, cz - 0.4, cz + 0.4);
  }
  return { paving, statue, kiosk };
}

function planParking(lot: Rect2, random: () => number): ParkingPlan {
  const stalls: ParkingStall[] = [];
  const lines: Rect2[] = [];
  const longX = width(lot) >= depth(lot);
  const along = longX ? width(lot) : depth(lot);
  const across = longX ? depth(lot) : width(lot);
  const stallW = 0.95;
  const stallD = Math.min(1.9, across / 2 - 0.5);
  if (stallD < 1.4) return { lot, stalls, lines };
  const n = Math.floor((along - 0.4) / stallW);
  const start = (along - n * stallW) / 2;
  for (const side of [0, 1]) {
    for (let k = 0; k <= n; k++) {
      const a = start + k * stallW;
      // Línea de separación (de 0,04 de ancho, a lo largo de la profundidad de la plaza).
      const c0 = side === 0 ? 0 : across - stallD;
      const c1 = c0 + stallD;
      lines.push(
        longX
          ? rect(lot.minX + a - 0.02, lot.minX + a + 0.02, lot.minZ + c0, lot.minZ + c1)
          : rect(lot.minX + c0, lot.minX + c1, lot.minZ + a - 0.02, lot.minZ + a + 0.02),
      );
      if (k === n) continue;
      const am = a + stallW / 2;
      const cm = c0 + stallD / 2;
      // El coche aparcado mira al pasillo central.
      const facing = side === 0 ? 1 : -1;
      stalls.push({
        x: longX ? lot.minX + am : lot.minX + cm,
        z: longX ? lot.minZ + cm : lot.minZ + am,
        // Convención de vehículos: el frente es +x local; rotación = atan2(−dz, dx).
        rotation: longX ? Math.atan2(-facing, 0) : Math.atan2(0, facing),
        occupied: random() < 0.68,
        seed: Math.floor(random() * 1e6),
      });
    }
  }
  return { lot, stalls, lines };
}

/* ------------------------------------------------------------------ */
/* Vehículos                                                            */
/* ------------------------------------------------------------------ */

/**
 * Partición de las manzanas en rectángulos (1×1, 2×1 o 1×2); cada uno es una vuelta con la
 * manzana a la derecha por el carril más cercano. Dos vueltas distintas nunca comparten carril
 * (cada tramo de carril pertenece a la manzana de su derecha) y los giros quedan en su esquina:
 * no hay choques sin necesidad de semáforos ni colas.
 */
function planVehicleLoops(grid: readonly (readonly CityBlock[])[], sbRect: Rect2, random: () => number): VehicleLoop[] {
  const taken = new Set<number>();
  const loops: VehicleLoop[] = [];
  const mergeable = (block: CityBlock | undefined): block is CityBlock =>
    block !== undefined && !taken.has(block.index) && (block.kind === "buildings" || block.kind === "garden");
  let total = 0;
  const nCols = grid.length;
  const nRows = grid[0]?.length ?? 0;
  const candidates: { r: Rect2; server: boolean }[] = [];
  for (let j = 0; j < nRows; j++) {
    for (let i = 0; i < nCols; i++) {
      const block = grid[i]?.[j];
      if (!block || taken.has(block.index)) continue;
      taken.add(block.index);
      let r = block.rect;
      if (block.kind === "buildings" || block.kind === "garden") {
        const right = grid[i + 1]?.[j];
        const below = grid[i]?.[j + 1];
        const roll = random();
        if (roll < 0.35 && mergeable(right)) {
          taken.add(right.index);
          r = union(r, right.rect);
        } else if (roll < 0.55 && mergeable(below)) {
          taken.add(below.index);
          r = union(r, below.rect);
        }
      }
      candidates.push({ r, server: block.kind === "server" });
    }
  }
  // Primero la vuelta de los servidores y las cercanas: son las que se ven.
  candidates.sort((a, b) => rectDistance(a.r, sbRect) - rectDistance(b.r, sbRect));
  for (const c of candidates) {
    const laneRect = inset(c.r, -LANE_OFFSET);
    const length = new LoopPath(laneRect, VEHICLE_CORNER_R).length;
    const d = rectDistance(c.r, sbRect);
    let n = 0;
    if (c.server) n = Math.max(2, Math.min(5, Math.floor(length / 9)));
    else if (d <= ROAD_W + 0.01) n = length > 24 ? 2 : 1;
    else if (d < 22) n = 1;
    else if (d < 40 && random() < 0.5) n = 1;
    n = Math.min(n, MAX_VEHICLES - total);
    total += n;
    loops.push({ rect: laneRect, radius: VEHICLE_CORNER_R, vehicles: n, serverLoop: c.server });
  }
  return loops;
}

/* ------------------------------------------------------------------ */
/* Peatones                                                             */
/* ------------------------------------------------------------------ */

function planWalkers(
  blocks: readonly CityBlock[],
  serverBlock: CityBlock,
  input: CityPlanInput,
  hasPark: boolean,
): { walkLoops: WalkLoop[]; entrances: EntranceAccess[]; parkWalkers: number } {
  const walkLoops: WalkLoop[] = [];
  const s = serverBlock.rect;
  const serverLoopRect = rect(s.minX + SERVER_SIDE / 2, s.maxX - SERVER_SIDE / 2, s.minZ + SERVER_BACK / 2, s.maxZ - SERVER_FRONT / 2);
  const serverWalkers = Math.max(12, Math.min(22, 10 + input.footprints.length * 2));
  walkLoops.push({ rect: serverLoopRect, radius: WALK_CORNER_R, blockIndex: serverBlock.index, walkers: serverWalkers });
  let total = serverWalkers;
  // Manzanas vecinas (al otro lado de una calle) y, si queda cupo, las diagonales.
  const near = blocks
    .filter((b) => b.kind !== "server" && rectDistance(b.rect, s) < ROAD_W * 1.5 + 0.01)
    .sort((a, b) => rectDistance(a.rect, s) - rectDistance(b.rect, s));
  for (const block of near) {
    const adjacent = rectDistance(block.rect, s) <= ROAD_W + 0.01;
    const n = Math.min(adjacent ? (block.kind === "park" ? 5 : 4) : 2, MAX_WALKERS - 4 - total);
    if (n <= 0) break;
    walkLoops.push({ rect: inset(block.rect, SIDEWALK_W / 2), radius: WALK_CORNER_R, blockIndex: block.index, walkers: n });
    total += n;
  }
  const parkWalkers = hasPark ? Math.min(4, MAX_WALKERS - total) : 0;

  // Accesos a los vestíbulos: tramo recto libre desde la acera delante de la puerta hasta el
  // recorrido perimetral (de frente si se puede; si no, hacia un lateral o el fondo).
  const loop = new LoopPath(serverLoopRect, WALK_CORNER_R);
  const lr = serverLoopRect;
  const r = WALK_CORNER_R + 0.05;
  const entrances: EntranceAccess[] = [];
  input.entrances.forEach((en, buildingIndex) => {
    if (entrances.length >= MAX_VISITORS) return;
    const sx = en.streetX;
    const sz = en.streetZ;
    const clampX = Math.min(lr.maxX - r, Math.max(lr.minX + r, sx));
    const clampZ = Math.min(lr.maxZ - r, Math.max(lr.minZ + r, sz));
    const options: [number, number][] = [
      [clampX, lr.maxZ],
      [lr.minX, clampZ],
      [lr.maxX, clampZ],
      [clampX, lr.minZ],
    ];
    let best: [number, number] | null = null;
    let bestLen = Infinity;
    for (const [ex, ez] of options) {
      // Primero en el eje del punto (sx o sz fijo) y luego, si hiciera falta, un quiebro corto.
      if (Math.abs(ex - sx) > 1e-6 && Math.abs(ez - sz) > 1e-6) continue;
      if (segmentHitsFootprint(input.footprints, sx, sz, ex, ez, 0.12)) continue;
      const len = Math.hypot(ex - sx, ez - sz);
      if (len < bestLen) {
        best = [ex, ez];
        bestLen = len;
      }
    }
    if (!best) return;
    entrances.push({
      buildingIndex,
      points: [best, [sx, sz], [en.x, en.z]],
      loopIndex: 0,
      anchor: loop.paramOf(best[0], best[1]),
    });
  });
  return { walkLoops, entrances, parkWalkers };
}

/* ------------------------------------------------------------------ */
/* Marcas viales                                                        */
/* ------------------------------------------------------------------ */

const STRIPE_W = 0.2;
const STRIPE_GAP = 0.17;
const CROSSWALK_DEPTH = 0.75;

/** Franjas de un paso de cebra sobre una calle: largas en el sentido de la circulación. */
function stripesAcross(axis: "x" | "z", roadCenter: number, a0: number, a1: number, out: Rect2[]): void {
  const half = ROAD_W / 2 - 0.12;
  for (let c = -half; c + STRIPE_W <= half + 1e-6; c += STRIPE_W + STRIPE_GAP) {
    if (axis === "x") out.push(rect(a0, a1, roadCenter + c, roadCenter + c + STRIPE_W));
    else out.push(rect(roadCenter + c, roadCenter + c + STRIPE_W, a0, a1));
  }
}

function planCrosswalks(
  vCenters: readonly number[],
  hCenters: readonly number[],
  extent: Rect2,
  center: { x: number; z: number },
  entrances: readonly EntranceInput[],
  sbRect: Rect2,
): Rect2[] {
  const out: Rect2[] = [];
  const near = ROAD_W / 2 + 0.12;
  for (const x of vCenters) {
    for (const z of hCenters) {
      if (Math.hypot(x - center.x, z - center.z) > 34) continue;
      // Brazos de la calle horizontal (a ±x) y de la vertical (a ±z) que existan.
      if (x + near + CROSSWALK_DEPTH < extent.maxX) stripesAcross("x", z, x + near, x + near + CROSSWALK_DEPTH, out);
      if (x - near - CROSSWALK_DEPTH > extent.minX) stripesAcross("x", z, x - near - CROSSWALK_DEPTH, x - near, out);
      if (z + near + CROSSWALK_DEPTH < extent.maxZ) stripesAcross("z", x, z + near, z + near + CROSSWALK_DEPTH, out);
      if (z - near - CROSSWALK_DEPTH > extent.minZ) stripesAcross("z", x, z - near - CROSSWALK_DEPTH, z - near, out);
    }
  }
  // Paso de peatones frente a cada puerta: une el vestíbulo con el parque de enfrente.
  const frontRoad = sbRect.maxZ + ROAD_W / 2;
  for (const en of entrances) {
    if (en.x - 0.5 < sbRect.minX + 0.3 || en.x + 0.5 > sbRect.maxX - 0.3) continue;
    const half = ROAD_W / 2 - 0.12;
    for (let c = -0.45; c + STRIPE_W <= 0.45 + 1e-6; c += STRIPE_W + STRIPE_GAP) {
      out.push(rect(en.x + c, en.x + c + STRIPE_W, frontRoad - half, frontRoad + half));
    }
  }
  return out;
}

function planDashes(roads: readonly Road[], vCenters: readonly number[], hCenters: readonly number[]): Rect2[] {
  const out: Rect2[] = [];
  const dash = 0.55;
  const period = 1.3;
  const skip = ROAD_W / 2 + 1.0;
  for (const road of roads) {
    const crossings = road.axis === "x" ? vCenters : hCenters;
    for (let a = road.from + skip; a + dash < road.to - skip; a += period) {
      const mid = a + dash / 2;
      if (crossings.some((c) => Math.abs(c - mid) < skip)) continue;
      if (road.axis === "x") out.push(rect(a, a + dash, road.center - 0.035, road.center + 0.035));
      else out.push(rect(road.center - 0.035, road.center + 0.035, a, a + dash));
    }
  }
  return out;
}
