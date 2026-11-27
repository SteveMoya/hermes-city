// Arquetipos de los edificios decorativos de fondo (puro: sin Three.js ni DOM, probado en Node).
// Cada solar recibe un arquetipo según su tamaño, la altura que permite la regla de la cámara
// (maxPropHeight) y la distancia a los servidores: tiendas, cafés, casitas y adosados cerca;
// bloques de pisos, hotel y cine a media distancia; torres de oficinas y art déco al fondo.
// Paletas claras y poco saturadas (ladrillo cálido, crema, terracota, verde azulado, pizarra…):
// nunca losas casi negras, y siempre por debajo del contraste de los edificios servidores.
import type { Rect2 } from "../../layout";

export type DecoArchetype =
  | "shop"
  | "cafe"
  | "apartments"
  | "townhouse"
  | "office"
  | "artdeco"
  | "house"
  | "warehouse"
  | "hotel"
  | "cinema"
  | "garage"
  | "gas"
  | "construction";

/** Lado del solar que da a la calle (donde van escaparate, toldo, rótulo o marquesina). */
export type FacingSide = "+x" | "-x" | "+z" | "-z";

/** Estilo de fachada (cada uno es una textura de ventanas con mipmaps y un draw call). */
export type FacadeStyle = "res" | "brick" | "office" | "glass" | "deco" | "industrial";
export const FACADE_STYLES: readonly FacadeStyle[] = ["res", "brick", "office", "glass", "deco", "industrial"];

export interface ArchetypeSpec {
  /** Altura del cuerpo (sin extras de azotea). */
  minH: number;
  maxH: number;
  /** Lado mínimo del cuerpo. */
  minSide: number;
  /** Distancia mínima (planta) a una huella de servidor. */
  minDistance: number;
  /** Distancia máxima (los locales pequeños no se ven en el horizonte). */
  maxDistance: number;
  style: FacadeStyle;
  /** Colores de fachada (sRGB). Para "brick" son tintes casi blancos del ladrillo de la textura. */
  palette: readonly string[];
  /** Altura de planta (fila de ventanas) y paso horizontal de ventana. */
  floorH: number;
  winU: number;
  weight: number;
}

/* Paletas (sRGB). Comprobadas en las pruebas: luminancia ≥ 0,42 (nada casi negro). */
const CREAM = ["#E8DCC4", "#EFE3CC", "#E2D3B5"];
const SAND = ["#D9C29A", "#CDB28A"];
const TERRACOTTA = ["#C9785A", "#D08A66", "#BF6E50"];
const TEAL = ["#6FA8A3", "#7DB5AE", "#5E9C98"];
const SLATE = ["#8C9BB0", "#97A5B8", "#7F90A8"];
const SAGE = ["#A3B795", "#9CB08E"];
const ROSE = ["#D4A5A0", "#C99A95"];
const BUTTER = ["#E6CF8A"];
const SKY = ["#A9C4D8"];
const BRICK_TINTS = ["#FFFFFF", "#F3E6DE", "#EAD7CC", "#F7EFE6", "#E6DCD4"];
const GLASS_TINTS = ["#8FB8C8", "#9DB4D6", "#C2CAD4", "#9CC4B4", "#A8BED0"];
const INDUSTRIAL = ["#8E9CAA", "#B07A5C", "#C9B48E", "#8FA396", "#A3A9B0"];
const CONCRETE = ["#B8B8B0", "#A9AEB2", "#C4C0B6"];

export const ARCHETYPE_SPECS: Readonly<Record<DecoArchetype, ArchetypeSpec>> = {
  shop: { minH: 1.0, maxH: 1.75, minSide: 1.5, minDistance: 0, maxDistance: 34, style: "res", palette: [...CREAM, ...TERRACOTTA, ...TEAL, ...SAGE, ...BUTTER], floorH: 0.78, winU: 0.62, weight: 3 },
  cafe: { minH: 1.0, maxH: 1.6, minSide: 1.6, minDistance: 0, maxDistance: 30, style: "res", palette: [...CREAM, ...ROSE, ...SAGE, ...TEAL], floorH: 0.78, winU: 0.62, weight: 2.4 },
  apartments: { minH: 2.2, maxH: 5.4, minSide: 2.2, minDistance: 5, maxDistance: Infinity, style: "res", palette: [...CREAM, ...SAND, ...ROSE, ...SLATE, ...BUTTER], floorH: 0.78, winU: 0.66, weight: 3 },
  townhouse: { minH: 1.4, maxH: 2.6, minSide: 1.1, minDistance: 0, maxDistance: 40, style: "brick", palette: BRICK_TINTS, floorH: 0.78, winU: 0.58, weight: 3 },
  office: { minH: 4.0, maxH: 10.5, minSide: 2.3, minDistance: 18, maxDistance: Infinity, style: "glass", palette: GLASS_TINTS, floorH: 0.62, winU: 0.5, weight: 3 },
  artdeco: { minH: 4.4, maxH: 10, minSide: 2.6, minDistance: 20, maxDistance: Infinity, style: "deco", palette: [...CREAM, ...SAND, "#D9A98A"], floorH: 0.74, winU: 0.5, weight: 2 },
  house: { minH: 0.95, maxH: 1.35, minSide: 1.3, minDistance: 0, maxDistance: 36, style: "res", palette: [...CREAM, ...BUTTER, ...ROSE, ...SAGE, ...SKY], floorH: 0.7, winU: 0.6, weight: 2.4 },
  warehouse: { minH: 1.2, maxH: 2.0, minSide: 2.4, minDistance: 0, maxDistance: Infinity, style: "industrial", palette: INDUSTRIAL, floorH: 1.0, winU: 0.7, weight: 2 },
  hotel: { minH: 3.2, maxH: 7.6, minSide: 2.5, minDistance: 10, maxDistance: Infinity, style: "res", palette: [...CREAM, ...TERRACOTTA, ...SLATE], floorH: 0.8, winU: 0.56, weight: 1.6 },
  cinema: { minH: 1.6, maxH: 2.6, minSide: 2.4, minDistance: 3, maxDistance: 36, style: "deco", palette: ["#C05A50", ...CREAM, ...TEAL], floorH: 0.8, winU: 0.6, weight: 1.2 },
  garage: { minH: 1.8, maxH: 3.2, minSide: 2.6, minDistance: 5, maxDistance: Infinity, style: "res", palette: CONCRETE, floorH: 0.62, winU: 1, weight: 1.2 },
  gas: { minH: 0.85, maxH: 0.95, minSide: 2.6, minDistance: 3, maxDistance: 34, style: "res", palette: ["#F1F2F4"], floorH: 0.8, winU: 0.6, weight: 1 },
  construction: { minH: 0.3, maxH: 0.6, minSide: 1.2, minDistance: 0, maxDistance: 40, style: "res", palette: ["#E8B04A"], floorH: 1, winU: 1, weight: 0 },
};

/** Máximo de ejemplares por ciudad (únicos: un cine, una gasolinera…). */
export const ARCHETYPE_LIMITS: Readonly<Partial<Record<DecoArchetype, number>>> = { cinema: 2, gas: 2, hotel: 3, garage: 3, construction: 3 };

export interface ArchetypeQuery {
  /** Lados del cuerpo disponible. */
  w: number;
  d: number;
  /** Altura máxima permitida (maxPropHeight a su distancia). */
  cap: number;
  /** Distancia en planta a la huella de servidor más cercana. */
  distance: number;
  /** Ejemplares ya colocados (para los límites). */
  counts: Readonly<Partial<Record<DecoArchetype, number>>>;
  /** Preferencias del solar (p. ej. una fila estrecha favorece adosados). */
  favor?: readonly DecoArchetype[];
  /** Tirada en [0, 1). */
  roll: number;
}

/** ¿Puede este arquetipo ocupar el solar? */
export function archetypeFits(a: DecoArchetype, q: Omit<ArchetypeQuery, "roll" | "favor">): boolean {
  const s = ARCHETYPE_SPECS[a];
  if (s.weight <= 0) return false;
  if (Math.min(q.w, q.d) < s.minSide - 1e-9) return false;
  if (q.distance < s.minDistance || q.distance > s.maxDistance) return false;
  if (s.minH > q.cap + 1e-9) return false;
  const limit = ARCHETYPE_LIMITS[a];
  if (limit !== undefined && (q.counts[a] ?? 0) >= limit) return false;
  return true;
}

const PICKABLE: readonly DecoArchetype[] = ["shop", "cafe", "apartments", "townhouse", "office", "artdeco", "house", "warehouse", "hotel", "cinema", "garage", "gas"];

/** Elección ponderada y determinista (null si nada cabe: el solar queda como jardín). */
export function chooseArchetype(q: ArchetypeQuery): DecoArchetype | null {
  const options: [DecoArchetype, number][] = [];
  let total = 0;
  for (const a of PICKABLE) {
    if (!archetypeFits(a, q)) continue;
    const w = ARCHETYPE_SPECS[a].weight * (q.favor?.includes(a) ? 4 : 1);
    options.push([a, w]);
    total += w;
  }
  if (total <= 0) return null;
  let roll = Math.min(0.999999, Math.max(0, q.roll)) * total;
  for (const [a, w] of options) {
    roll -= w;
    if (roll < 0) return a;
  }
  return options[options.length - 1]?.[0] ?? null;
}

/**
 * Altura del cuerpo: dentro del rango del arquetipo, sin pasar del tope; más alta cuanto más
 * lejos (el horizonte se llena de torres que la niebla difumina).
 */
export function archetypeHeight(a: DecoArchetype, cap: number, distance: number, roll: number): number {
  const s = ARCHETYPE_SPECS[a];
  const far = Math.min(1, Math.max(0, (distance - 4) / 36));
  const f = Math.min(1, Math.max(0, roll * 0.65 + far * 0.45));
  const h = s.minH + (s.maxH - s.minH) * f;
  return Math.max(Math.min(h, cap), Math.min(s.minH, cap));
}

/**
 * Lado del solar que da a la calle: de los lados que tocan el borde de la manzana, el que antes
 * aparece en `prefer` (por defecto los que ve la cámara inicial: +z y +x).
 */
export function facingSide(lot: Rect2, interior: Rect2, prefer: readonly FacingSide[] = ["+z", "+x", "-x", "-z"]): FacingSide {
  const eps = 0.05;
  const touches: Record<FacingSide, boolean> = {
    "+z": Math.abs(lot.maxZ - interior.maxZ) < eps,
    "-z": Math.abs(lot.minZ - interior.minZ) < eps,
    "+x": Math.abs(lot.maxX - interior.maxX) < eps,
    "-x": Math.abs(lot.minX - interior.minX) < eps,
  };
  for (const side of prefer) if (touches[side]) return side;
  // Sin contacto (no debería pasar): el lado más cercano al borde.
  const gaps: [FacingSide, number][] = [
    ["+z", interior.maxZ - lot.maxZ],
    ["-z", lot.minZ - interior.minZ],
    ["+x", interior.maxX - lot.maxX],
    ["-x", lot.minX - interior.minX],
  ];
  gaps.sort((a, b) => a[1] - b[1]);
  return gaps[0]?.[0] ?? "+z";
}

/** Normal hacia fuera (x, z) de un lado. */
export function sideNormal(side: FacingSide): [number, number] {
  switch (side) {
    case "+x":
      return [1, 0];
    case "-x":
      return [-1, 0];
    case "+z":
      return [0, 1];
    case "-z":
      return [0, -1];
  }
}

/** Recorta el lado `side` de un rectángulo en `amount` (p. ej. terraza del café delante). */
export function shrinkSide(r: Rect2, side: FacingSide, amount: number): Rect2 {
  switch (side) {
    case "+x":
      return { ...r, maxX: r.maxX - amount };
    case "-x":
      return { ...r, minX: r.minX + amount };
    case "+z":
      return { ...r, maxZ: r.maxZ - amount };
    case "-z":
      return { ...r, minZ: r.minZ + amount };
  }
}

/** Luminancia aproximada (0..1) de un color sRGB "#RRGGBB" (pesos Rec. 709 sobre sRGB). */
export function hexLuminance(hex: string): number {
  const v = Number.parseInt(hex.slice(1), 16);
  const r = ((v >> 16) & 255) / 255;
  const g = ((v >> 8) & 255) / 255;
  const b = (v & 255) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
