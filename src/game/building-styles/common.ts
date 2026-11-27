// Piezas comunes de los estilos (T14): contexto de construcción, medidas derivadas del layout y
// ayudas para pilares de esquina, impostas en el canto de las losas, pretiles de la azotea y el
// revestimiento del hueco del ascensor. Todo en coordenadas LOCALES del edificio (origen en el
// centro de la planta, y = 0 en el suelo).
//
// Contratos que respetan todos los estilos:
// - Misma huella y mismos niveles: nada sale del zócalo (PLINTH_MARGIN) salvo en la azotea.
// - Nada por encima de la losa en los cantos que miran a la cámara (taparía a los agentes): las
//   impostas cuelgan bajo la losa o quedan dentro de su canto, y bajo el rótulo RECEPCIÓN del
//   vestíbulo nunca cuelgan más de 0,04.
// - Baliza de estado: ninguna pieza ancha de la azotea sube por encima del cono de visión de la
//   cámara (~19°) hacia la bombilla (`beaconClearHeight`).
import type { Building, BuildingSkin } from "../../lib/types";
import {
  FLOOR_D,
  FLOOR_H,
  FLOOR_W,
  LOBBY_H,
  ROOF_T,
  SHAFT_D,
  SHAFT_W,
  SHAFT_X,
  SHAFT_Z,
  SLAB_T,
  type BuildingLayout,
} from "../layout";
import { mixHex } from "../sprites";
import type { Paint, Pen, StyleBuilder, StyleSide } from "./kit";

// Medidas del layout que usan los estilos (reexportadas para importar todo de un sitio).
export { FLOOR_W, SHAFT_X, SHAFT_Z, SLAB_T } from "../layout";

/* ------------------------------------------------------------------ */
/* Medidas                                                              */
/* ------------------------------------------------------------------ */

export const HALF_W = FLOOR_W / 2;
export const HALF_D = FLOOR_D / 2;
/** Media huella de la losa de la azotea (sobresale 0,07 por lado). */
export const ROOF_HALF_W = HALF_W + 0.07;
export const ROOF_HALF_D = HALF_D + 0.07;
/** Caras del hueco del ascensor. */
export const SHAFT_MIN_X = SHAFT_X - SHAFT_W / 2;
export const SHAFT_MAX_X = SHAFT_X + SHAFT_W / 2;
export const SHAFT_MIN_Z = SHAFT_Z - SHAFT_D / 2;
export const SHAFT_MAX_Z = SHAFT_Z + SHAFT_D / 2;
/** El lateral derecho de cada piso solo está libre por delante del hueco del ascensor. */
export const RIGHT_FREE_MIN_Z = SHAFT_MAX_Z + 0.03;
/** Puerta del vestíbulo (fachada +z). */
export const DOOR_MIN_X = 0.25;
export const DOOR_MAX_X = 1.25;
/** Bajo el rótulo RECEPCIÓN (y ≈ 1,47–1,75) nada cuelga del primer forjado más de esto. */
export const SIGN_SAFE_HANG = 0.04;
/** Baliza de estado (la coloca buildings.ts): x, z locales y altura de la bombilla sobre la azotea. */
export const BEACON_X = FLOOR_W / 2 - 0.55;
export const BEACON_Z = -FLOOR_D / 2 + 0.55;
export const BEACON_LIFT = 0.6;
const BEACON_RADIUS = 0.13;
/** tan(19°): pendiente de la línea de visión de la cámara. */
const VIEW_SLOPE = 0.346;

/**
 * Altura máxima (sobre la azotea) de una pieza ancha a distancia `d` (en planta) de la baliza para
 * no taparla desde ningún acimut: queda por debajo de la visual a la base de la bombilla.
 */
export function beaconClearHeight(d: number): number {
  return BEACON_LIFT - BEACON_RADIUS + VIEW_SLOPE * Math.max(0, d);
}

/** Distancia en planta desde la baliza al rectángulo [x0,x1]×[z0,z1]. */
export function beaconDistance(x0: number, x1: number, z0: number, z1: number): number {
  const dx = Math.max(x0 - BEACON_X, 0, BEACON_X - x1);
  const dz = Math.max(z0 - BEACON_Z, 0, BEACON_Z - z1);
  return Math.hypot(dx, dz);
}

/* ------------------------------------------------------------------ */
/* Contexto                                                             */
/* ------------------------------------------------------------------ */

export interface LevelInfo {
  /** 0 = vestíbulo, 1..n = pisos de datos. */
  readonly level: number;
  /** Y local de la base de la losa. */
  readonly base: number;
  /** Distancia hasta la losa siguiente. */
  readonly height: number;
}

export interface StyleContext {
  readonly b: StyleBuilder;
  readonly building: Building;
  readonly layout: BuildingLayout;
  readonly facade: string;
  readonly accent: string;
  /** Vestíbulo y pisos, de abajo arriba. */
  readonly levels: readonly LevelInfo[];
  /** Nivel de la azotea (= número de niveles). */
  readonly roofLevel: number;
  readonly roofBase: number;
  readonly roofTop: number;
  /** Remate del hueco del ascensor (cuarto de máquinas). */
  readonly shaftTop: number;
}

export function createStyleContext(b: StyleBuilder, building: Building, layout: BuildingLayout): StyleContext {
  const levels: LevelInfo[] = [];
  for (let level = 0; level < layout.levelCount; level++) {
    levels.push({ level, base: layout.levelBaseY(level), height: level === 0 ? LOBBY_H : FLOOR_H });
  }
  return {
    b,
    building,
    layout,
    facade: building.skin.facadeColor,
    accent: building.skin.accentColor,
    levels,
    roofLevel: layout.levelCount,
    roofBase: layout.roofBaseY,
    roofTop: layout.roofTopY,
    shaftTop: layout.elevator.topY,
  };
}

/** Colores del núcleo que cambian con el estilo (zócalo, escaparate, vidrio del hueco…). */
export interface StylePalette {
  plinth: string;
  /** Marco del escaparate del vestíbulo. */
  storefront: string;
  /** Losa de la azotea. */
  roof: string;
  /** Rugosidad de las paredes con fachada. */
  wallRoughness: number;
  /** Intensidad del mapa de luces de noche (las ventanas). */
  windowGlow: number;
  shaftGlass: { color: string; opacity: number };
}

export interface StyleDefinition {
  palette(skin: BuildingSkin): StylePalette;
  build(ctx: StyleContext): void;
}

/* ------------------------------------------------------------------ */
/* Ayudas de color                                                      */
/* ------------------------------------------------------------------ */

export function tint(base: string, skin: string, amount: number): string {
  return mixHex(base, skin, amount);
}

export function lighten(hex: string, t: number): string {
  return mixHex(hex, "#FFFFFF", t);
}

export function darken(hex: string, t: number): string {
  return mixHex(hex, "#000000", t);
}

/* ------------------------------------------------------------------ */
/* Marco de cada nivel                                                  */
/* ------------------------------------------------------------------ */

/** Pluma del marco (o de una pared) para un nivel. */
export function framePen(ctx: StyleContext, level: number): Pen {
  return ctx.b.pen("frame", level);
}

/** Cuatro pilares de esquina (lado `s`) de la base del nivel a la losa siguiente. */
export function cornerPosts(ctx: StyleContext, lv: LevelInfo, s: number, paint: Paint): void {
  const pen = framePen(ctx, lv.level);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      pen.block(s, lv.height, s, sx * (HALF_W - s / 2), lv.base, sz * (HALF_D - s / 2), paint);
    }
  }
}

export interface BandOptions {
  /** Saliente respecto al canto de la losa. */
  out: number;
  /** Lados (por defecto los cuatro). */
  sides?: readonly ("front" | "back" | "left" | "right")[];
}

/**
 * Imposta a lo largo del canto de la losa de un nivel, entre `y0` e `y1` (relativos a la base del
 * nivel; negativo = cuelga bajo la losa). En el primer piso, la delantera no cuelga más de
 * SIGN_SAFE_HANG (rótulo RECEPCIÓN).
 */
export function slabBand(ctx: StyleContext, lv: LevelInfo, y0: number, y1: number, paint: Paint, opts: BandOptions): void {
  const pen = framePen(ctx, lv.level);
  const p = opts.out;
  const sides = opts.sides ?? ["front", "back", "left", "right"];
  for (const side of sides) {
    let a = y0;
    if (lv.level === 1 && side === "front") a = Math.max(a, -SIGN_SAFE_HANG);
    if (lv.level === 1 && side === "right") a = Math.max(a, -0.1);
    if (a >= y1) continue;
    const h = y1 - a;
    const y = lv.base + a + h / 2;
    if (side === "front") pen.box(FLOOR_W + 2 * p, h, p, 0, y, HALF_D + p / 2, paint);
    else if (side === "back") pen.box(FLOOR_W + 2 * p, h, p, 0, y, -HALF_D - p / 2, paint);
    else if (side === "left") pen.box(p, h, FLOOR_D, -HALF_W - p / 2, y, 0, paint);
    else {
      const z0 = RIGHT_FREE_MIN_Z;
      const z1 = HALF_D + p;
      pen.box(p, h, z1 - z0, HALF_W + p / 2, y, (z0 + z1) / 2, paint);
    }
  }
}

/** Piezas repartidas a lo largo de un canto (dentículos, maceteros, focos): x o z según el lado. */
export function alongEdge(length: number, spacing: number, margin: number): number[] {
  const n = Math.max(1, Math.floor((length - 2 * margin) / spacing) + 1);
  const used = (n - 1) * spacing;
  return Array.from({ length: n }, (_, i) => -used / 2 + i * spacing);
}

export interface FinOptions {
  spacing: number;
  margin: number;
  /** Ancho (a lo largo de la pared) y saliente de cada aleta. */
  w: number;
  d: number;
  paint: Paint;
  /** Tramo vertical relativo a la base del nivel (por defecto, de la losa a la losa siguiente). */
  y0?: number;
  y1?: number;
}

/**
 * Aletas verticales por fuera de las paredes de un nivel. Cuelgan de su pared (hueco `side:*`):
 * se ocultan con ella cuando la pared se desvanece, así nunca tapan el interior.
 */
export function wallFins(ctx: StyleContext, lv: LevelInfo, sides: readonly StyleSide[], o: FinOptions): void {
  const y0 = lv.base + (o.y0 ?? SLAB_T);
  const h = lv.base + (o.y1 ?? lv.height) - y0;
  if (h <= 0) return;
  for (const side of sides) {
    const pen = ctx.b.pen(`side:${side}`, lv.level);
    if (side === "front" || side === "back") {
      const z = side === "front" ? HALF_D + o.d / 2 : -HALF_D - o.d / 2;
      for (const x of alongEdge(FLOOR_W, o.spacing, o.margin)) pen.block(o.w, h, o.d, x, y0, z, o.paint);
    } else if (side === "left") {
      for (const z of alongEdge(FLOOR_D, o.spacing, o.margin)) pen.block(o.d, h, o.w, -HALF_W - o.d / 2, y0, z, o.paint);
    } else {
      // El lateral derecho solo existe por delante del hueco del ascensor.
      const len = HALF_D - RIGHT_FREE_MIN_Z;
      const mid = RIGHT_FREE_MIN_Z + len / 2;
      for (const dz of alongEdge(len, o.spacing, o.margin)) pen.block(o.d, h, o.w, HALF_W + o.d / 2, y0, mid + dz, o.paint);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Azotea                                                               */
/* ------------------------------------------------------------------ */

export interface ParapetOptions {
  h: number;
  t: number;
  paint: Paint;
  /** Albardilla (remate) opcional: más ancha que el pretil. */
  coping?: { paint: Paint; h: number; over: number };
}

/**
 * Pretil en los cuatro bordes de la azotea. El derecho se corta delante del cuarto de máquinas
 * del ascensor (que sobresale por +x).
 */
export function parapet(ctx: StyleContext, o: ParapetOptions): void {
  const pen = ctx.b.pen("crown");
  const y0 = ctx.roofTop;
  const run = (w: number, d: number, x: number, z: number): void => {
    pen.block(w, o.h, d, x, y0, z, o.paint);
    if (o.coping) {
      const c = o.coping;
      pen.block(w + (w > d ? c.over * 2 : c.over * 2), c.h, d + c.over * 2, x, y0 + o.h, z, c.paint);
    }
  };
  run(ROOF_HALF_W * 2, o.t, 0, ROOF_HALF_D - o.t / 2);
  run(ROOF_HALF_W * 2, o.t, 0, -ROOF_HALF_D + o.t / 2);
  run(o.t, ROOF_HALF_D * 2 - o.t * 2, -ROOF_HALF_W + o.t / 2, 0);
  const z0 = SHAFT_MAX_Z + 0.06;
  const z1 = ROOF_HALF_D - o.t;
  run(o.t, z1 - z0, ROOF_HALF_W - o.t / 2, (z0 + z1) / 2);
}

/** Lámina superior de la azotea (grava, césped, tarima…) dentro del pretil. */
export function roofSurface(ctx: StyleContext, paint: Paint, inset: number, h = 0.03): void {
  ctx.b.pen("crown").block(ROOF_HALF_W * 2 - inset * 2, h, ROOF_HALF_D * 2 - inset * 2, 0, ctx.roofTop, 0, paint);
}

/** Mástil fino (antena) con travesaños y luz de punta fría (nunca roja/ámbar/verde). */
export function mast(ctx: StyleContext, x: number, z: number, h: number, metal: Paint, tip: Paint | null, bars = 2): void {
  const pen = ctx.b.pen("crown");
  const y0 = ctx.roofTop;
  pen.block(0.12, 0.05, 0.12, x, y0, z, metal);
  pen.cyl(0.025, h, x, y0, z, metal);
  for (let i = 1; i <= bars; i++) pen.box(0.26 - i * 0.05, 0.018, 0.018, x, y0 + h * (0.45 + i * 0.18), z, metal);
  if (tip) pen.ball(0.045, 0.045, 0.045, x, y0 + h + 0.03, z, tip);
}

/* ------------------------------------------------------------------ */
/* Hueco del ascensor                                                   */
/* ------------------------------------------------------------------ */

export interface ShaftCladding {
  /** Lado de los pilares de esquina. */
  pier: number;
  pierPaint: Paint;
  /** Anillos a la altura de cada losa (cara +z, −z y +x). */
  bandH: number;
  bandPaint: Paint;
  /** Panel trasero (−z): el lado opuesto a la puerta, nunca tapa la cabina desde la vista inicial. */
  backPaint: Paint | null;
  /** Cuarto de máquinas sobre la azotea. */
  capPaint: Paint;
  capTrim?: Paint;
}

/** Pilares, anillos, panel trasero y cuarto de máquinas del hueco. La cara +z y la +x quedan abiertas. */
export function shaftCladding(ctx: StyleContext, o: ShaftCladding): void {
  const pen = ctx.b.pen("shaft");
  const top = ctx.shaftTop;
  const s = o.pier;
  for (const x of [SHAFT_MIN_X + s / 2, SHAFT_MAX_X - s / 2]) {
    for (const z of [SHAFT_MIN_Z + s / 2, SHAFT_MAX_Z - s / 2]) pen.block(s, top, s, x, 0, z, o.pierPaint);
  }
  const ys = ctx.levels.map((lv) => lv.base + SLAB_T / 2);
  ys.push(ctx.roofBase + ROOF_T / 2);
  for (const y of ys) {
    pen.box(SHAFT_W, o.bandH, 0.05, SHAFT_X, y, SHAFT_MAX_Z - 0.025, o.bandPaint);
    pen.box(SHAFT_W, o.bandH, 0.05, SHAFT_X, y, SHAFT_MIN_Z + 0.025, o.bandPaint);
    pen.box(0.05, o.bandH, SHAFT_D, SHAFT_MAX_X - 0.025, y, SHAFT_Z, o.bandPaint);
  }
  if (o.backPaint) pen.block(SHAFT_W - s * 2 + 0.02, ctx.roofBase, 0.04, SHAFT_X, 0, SHAFT_MIN_Z + 0.03, o.backPaint);
  // Cuarto de máquinas: seleccionable como la azotea (nadie viaja por encima de él).
  const cap = ctx.b.pen("shaftCap");
  const capH = (top - ctx.roofBase) * 0.45;
  cap.block(SHAFT_W + 0.08, capH, SHAFT_D + 0.08, SHAFT_X, top - capH, SHAFT_Z, o.capPaint);
  if (o.capTrim) cap.block(SHAFT_W + 0.12, 0.04, SHAFT_D + 0.12, SHAFT_X, top, SHAFT_Z, o.capTrim);
}
