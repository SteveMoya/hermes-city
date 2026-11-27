// Mobiliario urbano, detalles del parque y de la plaza (puro: sin Three.js ni DOM, probado en
// Node). Reglas que se comprueban al colocar cada pieza (y en tests/unit/city-decor.test.ts):
// - círculo de exclusión de radio KEEP_OUT_R alrededor de cada esquina de cruce (ahí van los
//   postes de los semáforos) y nada sobre los pasos de cebra (todo queda en la acera o dentro);
// - nada en la calzada (salvo las tapas de alcantarilla, planas), ni sobre una huella de servidor,
//   ni delante de una puerta (accesos y acera de entrada);
// - los recorridos de los peatones quedan libres (distancia mínima a la línea por la que andan);
// - ninguna pieza tapa un edificio servidor (altura ≤ maxPropHeight a su distancia);
// - sin solapes con farolas, árboles, bancos, papeleras, balizas ni entre sí.
import type { Rect2 } from "../../layout";
import { seededRandom } from "../../sprite-catalog";
import {
  LANE_OFFSET,
  ROAD_W,
  SIDEWALK_W,
  inset,
  maxPropHeight,
  pointRectDistance,
  rect,
  type CityBlock,
  type CityPlan,
  type CityPlanInput,
} from "../streets";

/** Radio de exclusión alrededor de cada esquina de cruce (postes de semáforo). */
export const KEEP_OUT_R = 0.8;
/** Holgura mínima entre una pieza y la línea por la que caminan los peatones. */
export const WALK_CLEARANCE = 0.2;

export type DecorKind =
  | "hydrant"
  | "mailbox"
  | "busStop"
  | "newsBox"
  | "foodCart"
  | "planter"
  | "bikeRack"
  | "streetSign"
  | "recycling"
  | "totem"
  | "manhole"
  | "picnicTable"
  | "flowerBed"
  | "hedge"
  | "chessTable"
  | "stringPole";

export interface DecorSpec {
  /** Radio del círculo que la contiene (planta). */
  radius: number;
  /** Medio fondo perpendicular a la acera (para la holgura de los peatones). */
  halfDepth: number;
  height: number;
}

export const DECOR_SPECS: Readonly<Record<DecorKind, DecorSpec>> = {
  hydrant: { radius: 0.09, halfDepth: 0.07, height: 0.27 },
  mailbox: { radius: 0.11, halfDepth: 0.08, height: 0.4 },
  busStop: { radius: 0.52, halfDepth: 0.19, height: 0.95 },
  newsBox: { radius: 0.09, halfDepth: 0.07, height: 0.26 },
  foodCart: { radius: 0.38, halfDepth: 0.2, height: 0.66 },
  planter: { radius: 0.21, halfDepth: 0.13, height: 0.36 },
  bikeRack: { radius: 0.27, halfDepth: 0.05, height: 0.2 },
  streetSign: { radius: 0.17, halfDepth: 0.06, height: 0.98 },
  recycling: { radius: 0.27, halfDepth: 0.09, height: 0.3 },
  totem: { radius: 0.08, halfDepth: 0.05, height: 0.62 },
  manhole: { radius: 0.13, halfDepth: 0.13, height: 0 },
  picnicTable: { radius: 0.38, halfDepth: 0.3, height: 0.25 },
  flowerBed: { radius: 0.44, halfDepth: 0.44, height: 0.14 },
  hedge: { radius: 0.42, halfDepth: 0.09, height: 0.25 },
  chessTable: { radius: 0.34, halfDepth: 0.34, height: 0.24 },
  stringPole: { radius: 0.05, halfDepth: 0.05, height: 1.32 },
};

export interface DecorProp {
  kind: DecorKind;
  x: number;
  z: number;
  /** Giro sobre y: el x local sigue la acera; el z local mira a la calle. */
  rotation: number;
  /** Variante (color/forma), 0..1. */
  variant: number;
  /** Largo (setos). */
  length?: number;
}

/** Guirnalda de bombillas entre dos postes (catenaria con flecha `sag`). */
export interface StringLine {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  sag: number;
}

export interface DecorPlan {
  props: DecorProp[];
  strings: StringLine[];
}

/** Esquinas (x, z) de todos los cruces. */
export function intersectionCorners(intersections: readonly Rect2[]): [number, number][] {
  const out: [number, number][] = [];
  for (const r of intersections) {
    out.push([r.minX, r.minZ], [r.maxX, r.minZ], [r.minX, r.maxZ], [r.maxX, r.maxZ]);
  }
  return out;
}

/** ¿El círculo (x, z, r) queda fuera de todos los círculos de exclusión de las esquinas? */
export function keepOutClear(x: number, z: number, r: number, corners: readonly (readonly [number, number])[]): boolean {
  const min = KEEP_OUT_R + r;
  for (const [cx, cz] of corners) {
    const dx = x - cx;
    const dz = z - cz;
    if (dx * dx + dz * dz < min * min) return false;
  }
  return true;
}

/** Distancia de un punto al contorno de un rectángulo (dentro o fuera). */
export function distanceToRectEdge(x: number, z: number, r: Rect2): number {
  const inside = x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ;
  if (!inside) return pointRectDistance(x, z, r);
  return Math.min(x - r.minX, r.maxX - x, z - r.minZ, r.maxZ - z);
}

/** Rectángulos de calzada (para probar que nada se sale a la calle). */
export function roadRects(plan: CityPlan): Rect2[] {
  return plan.roads.map((r) =>
    r.axis === "x" ? rect(r.from, r.to, r.center - ROAD_W / 2, r.center + ROAD_W / 2) : rect(r.center - ROAD_W / 2, r.center + ROAD_W / 2, r.from, r.to),
  );
}

interface Obstacle {
  x: number;
  z: number;
  r: number;
}

interface Edge {
  /** Punto inicial, dirección unitaria a lo largo y normal hacia la calle. */
  x0: number;
  z0: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  len: number;
}

function blockEdges(r: Rect2): Edge[] {
  const w = r.maxX - r.minX;
  const d = r.maxZ - r.minZ;
  return [
    { x0: r.minX, z0: r.maxZ, tx: 1, tz: 0, nx: 0, nz: 1, len: w },
    { x0: r.maxX, z0: r.minZ, tx: -1, tz: 0, nx: 0, nz: -1, len: w },
    { x0: r.minX, z0: r.minZ, tx: 0, tz: 1, nx: -1, nz: 0, len: d },
    { x0: r.maxX, z0: r.maxZ, tx: 0, tz: -1, nx: 1, nz: 0, len: d },
  ];
}

/** Giro para que el x local siga la acera y el z local mire a la calle (normal n). */
function facing(nx: number, nz: number): number {
  return Math.atan2(nx, nz);
}

export function planDecor(plan: CityPlan, input: CityPlanInput): DecorPlan {
  const random = seededRandom(0xdec0a);
  const props: DecorProp[] = [];
  const strings: StringLine[] = [];
  const corners = intersectionCorners(plan.intersections);
  const roads = roadRects(plan);
  const fps = input.footprints;
  const obstacles: Obstacle[] = [];
  for (const l of plan.lamps) obstacles.push({ x: l.x, z: l.z, r: 0.14 });
  for (const t of plan.trees) obstacles.push({ x: t.x, z: t.z, r: 0.32 });
  for (const b of plan.benches) obstacles.push({ x: b.x, z: b.z, r: 0.44 });
  for (const b of plan.bins) obstacles.push({ x: b.x, z: b.z, r: 0.14 });
  for (const b of plan.bollards) obstacles.push({ x: b.x, z: b.z, r: 0.1 });
  // Zonas prohibidas: accesos a los vestíbulos y la acera delante de cada puerta.
  const doorZones: Rect2[] = [...plan.entryWalks.map((w) => inset(w, -0.35))];
  for (const en of input.entrances) doorZones.push(rect(en.streetX - 0.9, en.streetX + 0.9, en.streetZ - 0.9, en.streetZ + 0.9));
  const walkRects = plan.walkLoops.map((w) => w.rect);
  const nearestFp = (x: number, z: number): number => {
    let best = Infinity;
    for (const fp of fps) best = Math.min(best, pointRectDistance(x, z, fp));
    return best;
  };
  const center = plan.center;

  /** Comprueba todas las reglas para una pieza en (x, z). */
  const fits = (kind: DecorKind, x: number, z: number, extra: readonly Rect2[] = []): boolean => {
    const s = DECOR_SPECS[kind];
    if (!keepOutClear(x, z, s.radius, corners)) return false;
    if (kind !== "manhole") {
      for (const r of roads) if (pointRectDistance(x, z, r) < s.halfDepth - 1e-9 || (x > r.minX && x < r.maxX && z > r.minZ && z < r.maxZ)) return false;
    }
    if (fps.length > 0) {
      const d = nearestFp(x, z);
      if (d < s.radius + 0.3) return false;
      if (s.height > maxPropHeight(d - s.radius) + 1e-9) return false;
    }
    for (const zone of doorZones) if (pointRectDistance(x, z, zone) < s.radius) return false;
    for (const zone of extra) if (pointRectDistance(x, z, zone) < s.radius) return false;
    if (kind !== "manhole") {
      for (const w of walkRects) if (distanceToRectEdge(x, z, w) < s.halfDepth + WALK_CLEARANCE) return false;
    }
    for (const o of obstacles) {
      const min = o.r + s.radius + 0.06;
      if ((o.x - x) ** 2 + (o.z - z) ** 2 < min * min) return false;
    }
    return true;
  };
  const place = (kind: DecorKind, x: number, z: number, rotation: number, length?: number, extra: readonly Rect2[] = []): boolean => {
    if (!fits(kind, x, z, extra)) return false;
    const p: DecorProp = { kind, x, z, rotation, variant: random() };
    if (length !== undefined) p.length = length;
    props.push(p);
    obstacles.push({ x, z, r: DECOR_SPECS[kind].radius });
    return true;
  };

  /* --- Aceras de las manzanas visibles ------------------------------------------------- */
  const serverRect = plan.serverBlock.rect;
  const parkPlazaFacing = (block: CityBlock, e: Edge): boolean => {
    // Lado de la manzana que mira a la de servidores (parada de autobús junto a la vuelta del bus).
    const mx = e.x0 + (e.tx * e.len) / 2 + e.nx * (ROAD_W / 2 + 0.2);
    const mz = e.z0 + (e.tz * e.len) / 2 + e.nz * (ROAD_W / 2 + 0.2);
    return block.kind !== "server" && pointRectDistance(mx, mz, serverRect) < ROAD_W;
  };
  for (const block of plan.blocks) {
    if (block.kind === "server") continue;
    const dc = pointRectDistance(center.x, center.z, block.rect);
    if (dc > 40) continue;
    const near = dc < 26;
    for (const e of blockEdges(block.rect)) {
      const at = (s: number, o: number): [number, number] => [e.x0 + e.tx * s - e.nx * o, e.z0 + e.tz * s - e.nz * o];
      const rot = facing(e.nx, e.nz);
      // Candidatos a lo largo del borde (lejos de las esquinas: pasos de cebra y semáforos).
      const tryAlong = (kind: DecorKind, o: number, from: number, to: number, attempts = 6): boolean => {
        for (let k = 0; k < attempts; k++) {
          const s = from + random() * Math.max(0, to - from);
          const [x, z] = at(s, o);
          if (place(kind, x, z, rot)) return true;
        }
        return false;
      };
      const lo = 1.35;
      const hi = e.len - 1.35;
      if (hi <= lo) continue;
      // Bordillo (a 0,26 del canto): bocas de riego, señales, aparcabicis.
      if (random() < 0.65) tryAlong("hydrant", 0.26, lo, hi);
      if (random() < 0.5) {
        const sEnd = random() < 0.5 ? lo + 0.05 : hi - 0.05;
        const [x, z] = at(sEnd, 0.24);
        place("streetSign", x, z, rot);
      }
      if (random() < (near ? 0.35 : 0.2)) tryAlong("bikeRack", 0.24, lo, hi);
      // Fachada (a 1,1 del canto): parada, buzón, prensa, reciclaje, jardineras, tótems.
      const front = 1.1;
      if (parkPlazaFacing(block, e) || random() < 0.1) {
        const [x, z] = at(e.len / 2 + (random() - 0.5) * 1.4, front);
        if (!place("busStop", x, z, rot)) tryAlong("busStop", front, lo + 0.6, hi - 0.6, 8);
      }
      if (random() < 0.4) tryAlong("mailbox", front + 0.05, lo, hi);
      if (random() < 0.3) tryAlong("newsBox", front + 0.05, lo, hi);
      if (random() < 0.3) tryAlong("recycling", front + 0.03, lo, hi);
      if (random() < 0.22) tryAlong("totem", front + 0.07, lo, hi);
      const planters = random() < 0.55 ? 1 + Math.floor(random() * 2) : 0;
      for (let k = 0; k < planters; k++) tryAlong("planter", front, lo, hi);
      if (near && (block.kind === "park" || block.kind === "plaza") && random() < 0.5) tryAlong("foodCart", front - 0.05, lo + 0.5, hi - 0.5, 8);
    }
  }

  /* --- Parque: mesas de picnic, macizos de flores y setos ------------------------------ */
  const park = plan.park;
  if (park) {
    const f = park.fountain;
    const pathZones = park.paths.map((p) => inset(p, -0.12));
    const fountainZone = rect(f.x - f.radius - 0.7, f.x + f.radius + 0.7, f.z - f.radius - 0.7, f.z + f.radius + 0.7);
    const parkAvoid: Rect2[] = [...pathZones, fountainZone];
    if (park.playground) parkAvoid.push(inset(park.playground, -0.25));
    // Macizos en las cuatro diagonales de la plazoleta de la fuente.
    for (let k = 0; k < 4; k++) {
      const a = Math.PI / 4 + (k * Math.PI) / 2;
      const rr = f.radius + 1.35;
      place("flowerBed", f.x + Math.cos(a) * rr, f.z + Math.sin(a) * rr, 0, undefined, pathZones);
    }
    // Mesas de picnic en el césped.
    const lawn = inset(park.lawn, 0.5);
    let tables = 0;
    for (let k = 0; k < 160 && tables < 4; k++) {
      const x = lawn.minX + random() * (lawn.maxX - lawn.minX);
      const z = lawn.minZ + random() * (lawn.maxZ - lawn.minZ);
      if (place("picnicTable", x, z, random() < 0.5 ? 0 : Math.PI / 2, undefined, parkAvoid)) tables++;
    }
    // Setos bajos junto al borde del césped (con huecos donde llegan los paseos).
    const hl = inset(park.lawn, 0.22);
    for (const e of blockEdges(hl)) {
      for (let s = 0.6; s < e.len - 0.6; s += 0.85) {
        const x = e.x0 + e.tx * s;
        const z = e.z0 + e.tz * s;
        place("hedge", x, z, facing(e.nx, e.nz), 0.8, pathZones);
      }
    }
  }

  /* --- Plaza: mesas de ajedrez, puestos, jardineras y guirnaldas de bombillas ------------ */
  const plaza = plan.plaza;
  if (plaza) {
    const p = plaza.paving;
    const cx = (p.minX + p.maxX) / 2;
    const cz = (p.minZ + p.maxZ) / 2;
    const w = p.maxX - p.minX;
    const d = p.maxZ - p.minZ;
    const statueZone = rect(plaza.statue.x - 0.75, plaza.statue.x + 0.75, plaza.statue.z - 0.75, plaza.statue.z + 0.75);
    const plazaAvoid: Rect2[] = [statueZone];
    if (plaza.kiosk) plazaAvoid.push(inset(plaza.kiosk, -0.3));
    // Postes en las esquinas y en el centro de los lados largos (primero: el resto los rodea).
    const pi = inset(p, 0.3);
    const poleH = DECOR_SPECS.stringPole.height;
    const poles: [number, number][] = [];
    const candidates: [number, number][] = [
      [pi.minX, pi.minZ],
      [pi.maxX, pi.minZ],
      [pi.maxX, pi.maxZ],
      [pi.minX, pi.maxZ],
      [cx, pi.minZ],
      [cx, pi.maxZ],
    ];
    for (const [x, z] of candidates) if (place("stringPole", x, z, 0, undefined, [])) poles.push([x, z]);
    const has = (i: number): [number, number] | null => {
      const c = candidates[i];
      if (!c) return null;
      return poles.some(([x, z]) => x === c[0] && z === c[1]) ? c : null;
    };
    const link = (i: number, j: number): void => {
      const a = has(i);
      const b = has(j);
      if (!a || !b) return;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      strings.push({ ax: a[0], ay: poleH - 0.03, az: a[1], bx: b[0], by: poleH - 0.03, bz: b[1], sag: Math.min(0.28, 0.05 + len * 0.045) });
    };
    // Perímetro y zigzag (esquina → centro del lado opuesto → esquina).
    link(0, 4);
    link(4, 1);
    link(1, 2);
    link(2, 5);
    link(5, 3);
    link(3, 0);
    link(0, 5);
    link(5, 1);
    link(3, 4);
    link(4, 2);
    for (const [fx, fz] of [[0.3, -0.24], [0.3, 0.24], [0.16, 0]] as const) place("chessTable", cx + w * fx, cz + d * fz, 0, undefined, plazaAvoid);
    let carts = 0;
    for (let k = 0; k < 30 && carts < 2; k++) {
      const x = p.minX + 0.6 + random() * (w - 1.2);
      const z = p.minZ + 0.6 + random() * (d - 1.2);
      if (place("foodCart", x, z, random() < 0.5 ? 0 : Math.PI, undefined, plazaAvoid)) carts++;
    }
    for (let k = 0; k < 20; k++) {
      const x = p.minX + 0.35 + random() * (w - 0.7);
      const z = random() < 0.5 ? p.minZ + 0.32 : p.maxZ - 0.32;
      place("planter", x, z, 0, undefined, plazaAvoid);
    }
  }

  /* --- Tapas de alcantarilla en los carriles (planas, nunca sobre un paso de cebra) ----- */
  const stripes = plan.crosswalkStripes.map((s) => inset(s, -0.1));
  for (const road of plan.roads) {
    const crossings = road.axis === "x" ? plan.intersections.map((r) => (r.minX + r.maxX) / 2) : plan.intersections.map((r) => (r.minZ + r.maxZ) / 2);
    for (let a = road.from + 3; a < road.to - 3; a += 6.4) {
      if (crossings.some((c) => Math.abs(c - a) < ROAD_W / 2 + 1.6)) continue;
      const lane = random() < 0.5 ? -LANE_OFFSET : LANE_OFFSET;
      const x = road.axis === "x" ? a : road.center + lane;
      const z = road.axis === "x" ? road.center + lane : a;
      if (Math.hypot(x - center.x, z - center.z) > 38) continue;
      place("manhole", x, z, 0, undefined, stripes);
    }
  }

  return { props, strings };
}

/** Distancia mínima de un punto a la acera de la manzana (0 = sobre el canto). */
export function sidewalkInset(x: number, z: number, block: Rect2): number {
  return distanceToRectEdge(x, z, block);
}

export { SIDEWALK_W };
