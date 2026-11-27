// Edificios decorativos de fondo por arquetipo: tienda de esquina con toldo y rótulo, café con
// terraza, bloque de pisos con balcones, adosados de ladrillo, torre de vidrio, torre art déco
// escalonada, casitas con tejado a dos aguas y jardín, nave con cubierta en diente de sierra,
// hotel, cine con marquesina, aparcamiento en altura, gasolinera y solar en obras.
// Todo se fusiona en pocas mallas: fachadas con ventanas (una por estilo, textura con mipmaps),
// cuerpos y detalles (colores de vértice), escaparates (emisivo cálido de noche) y rótulos y
// bombillas ("glow": a pleno de noche). Sin rótulos de texto, sin picking, sin sombras móviles.
import * as THREE from "three";
import type { Rect2 } from "../../layout";
import { seededRandom } from "../../sprite-catalog";
import type { EnvKit } from "../kit";
import type { DecoBuilding } from "../streets";
import { FACADE_CELLS, createFacadeTextures } from "../textures";
import { ARCHETYPE_SPECS, FACADE_STYLES, type FacadeStyle, type FacingSide } from "./archetypes";
import { MergeBuilder } from "./merge";

/* ------------------------------------------------------------------ */
/* Paletas de detalle                                                   */
/* ------------------------------------------------------------------ */

const ROOFS = ["#A7ADB3", "#B5B0A6", "#9AA39C", "#ABA59A", "#9EA6AE"];
const SHOPFRONT = ["#3E6B66", "#7A4242", "#3D5A80", "#6B5B3E", "#4F6B45", "#5B4A6B"];
const AWNINGS = ["#C8553D", "#2A9D8F", "#3D7DCA", "#E0A030", "#8E5BA8", "#D1495B", "#4C956C"];
const NEON = ["#FFD166", "#FF6B8B", "#5CE1E6", "#9BF27A", "#FF9F43", "#C3A6FF"];
const DOORS = ["#2F5E8C", "#7A2E2E", "#2E6B4F", "#C9A227", "#5B3A6B", "#3B3B3B"];
const PITCHED = ["#B5563C", "#A65C45", "#6E7B8B", "#5E7F5A", "#8A5A40", "#7D6A8E"];
const CARS = ["#D9DEE4", "#C0392B", "#2E86DE", "#F1C40F", "#27AE60", "#8E44AD", "#7F8C8D", "#E67E22"];
const UMBRELLAS = ["#E85D4A", "#F4F1EA", "#2A9D8F", "#E9C46A"];
const WARM_BULB = "#FFE3A3";

function pick<T>(list: readonly T[], r: number, fallback: T): T {
  return list[Math.floor(r * list.length)] ?? fallback;
}

/** Oscurece o aclara un color sRGB (factor sobre RGB). */
function shade(hex: string, k: number): string {
  const c = new THREE.Color(hex);
  c.r = Math.min(1, c.r * k);
  c.g = Math.min(1, c.g * k);
  c.b = Math.min(1, c.b * k);
  return `#${c.getHexString()}`;
}

/* ------------------------------------------------------------------ */
/* Caras y marcos locales                                               */
/* ------------------------------------------------------------------ */

interface Face {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  /** Tangente unitaria (a→b) y normal hacia fuera. */
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  len: number;
  /** Giro sobre y de una caja cuyo x local sigue la tangente (z local = normal). */
  rot: number;
}

const SIDES: readonly FacingSide[] = ["+z", "+x", "-z", "-x"];

function faceOf(r: Rect2, side: FacingSide): Face {
  let ax: number;
  let az: number;
  let bx: number;
  let bz: number;
  switch (side) {
    case "+z":
      [ax, az, bx, bz] = [r.minX, r.maxZ, r.maxX, r.maxZ];
      break;
    case "+x":
      [ax, az, bx, bz] = [r.maxX, r.maxZ, r.maxX, r.minZ];
      break;
    case "-z":
      [ax, az, bx, bz] = [r.maxX, r.minZ, r.minX, r.minZ];
      break;
    case "-x":
      [ax, az, bx, bz] = [r.minX, r.minZ, r.minX, r.maxZ];
      break;
  }
  const len = Math.hypot(bx - ax, bz - az) || 1;
  const tx = (bx - ax) / len;
  const tz = (bz - az) / len;
  return { ax, az, bx, bz, tx, tz, nx: -tz, nz: tx, len, rot: Math.atan2(-tz, tx) };
}

/** Punto de una cara: a lo largo `s` (desde a) y hacia fuera `o`. */
function onFace(f: Face, s: number, o: number): [number, number] {
  return [f.ax + f.tx * s + f.nx * o, f.az + f.tz * s + f.nz * o];
}

/** Caja alineada con una cara: centro a `s` y `o`, base y0; w a lo largo, d hacia fuera. */
function faceBox(b: MergeBuilder, f: Face, s: number, o: number, y0: number, w: number, h: number, d: number, color: string): void {
  const [x, z] = onFace(f, s, o);
  b.boxOn(x, y0, z, w, h, d, color, f.rot);
}

/** Cuadrilátero vertical pegado a una cara (escaparate, puerta, cartel) a `o` por fuera. */
function facePanel(b: MergeBuilder, f: Face, s0: number, s1: number, y0: number, y1: number, o: number, color: string): void {
  const [ax, az] = onFace(f, s0, o);
  const [bx, bz] = onFace(f, s1, o);
  b.wall(ax, az, bx, bz, y0, y1, color);
}

const tmpM = new THREE.Matrix4();
const tmpR = new THREE.Matrix4();
const tmpS = new THREE.Matrix4();

/** Caja girada `rotY` e inclinada `tilt` sobre su x local (toldos, placas solares, rampas). */
function tiltBox(b: MergeBuilder, x: number, y: number, z: number, rotY: number, tilt: number, w: number, h: number, d: number, color: string): void {
  tmpM.makeTranslation(x, y, z);
  tmpM.multiply(tmpR.makeRotationY(rotY));
  tmpM.multiply(tmpR.makeRotationX(tilt));
  tmpM.multiply(tmpS.makeScale(w, h, d));
  b.boxMatrix(tmpM, color);
}

function width(r: Rect2): number {
  return r.maxX - r.minX;
}

function depth(r: Rect2): number {
  return r.maxZ - r.minZ;
}

function insetRect(r: Rect2, d: number): Rect2 {
  return { minX: r.minX + d, maxX: r.maxX - d, minZ: r.minZ + d, maxZ: r.maxZ - d };
}

function shrink(r: Rect2, side: FacingSide, amount: number): Rect2 {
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

/* ------------------------------------------------------------------ */
/* Constructores compartidos                                            */
/* ------------------------------------------------------------------ */

interface Builders {
  walls: Map<FacadeStyle, MergeBuilder>;
  /** Cuerpos sin ventanas, azoteas y detalles (lambert con colores de vértice, "soft"). */
  solid: MergeBuilder;
  /** Escaparates y vidrieras: color de vidrio de día, cálidos de noche (emisivo). */
  glass: MergeBuilder;
  /** Rótulos, neones y bombillas ("glow"). */
  glow: MergeBuilder;
}

function wallsFor(B: Builders, style: FacadeStyle): MergeBuilder {
  let w = B.walls.get(style);
  if (!w) {
    w = new MergeBuilder(true);
    B.walls.set(style, w);
  }
  return w;
}

interface Grid {
  floorH: number;
  winU: number;
  uOff: number;
  vOff: number;
}

/**
 * Caja con ventanas en las caras (salvo `blank`): las celdas de la textura encajan exactas en
 * cada cara (número entero de columnas y plantas) y no quedan ventanas cortadas en las esquinas.
 */
function windowedBox(B: Builders, style: FacadeStyle, r: Rect2, y0: number, y1: number, color: string, grid: Grid, roof: string | null, blank: readonly FacingSide[] = []): void {
  const walls = wallsFor(B, style);
  const rows = Math.max(1, Math.round((y1 - y0) / grid.floorH));
  let u = grid.uOff;
  for (const side of SIDES) {
    const f = faceOf(r, side);
    const bottom = y0 < 0.01 ? 0.8 : 1;
    if (blank.includes(side)) {
      B.solid.wall(f.ax, f.az, f.bx, f.bz, y0, y1, color, undefined, bottom);
      continue;
    }
    const cols = Math.max(1, Math.round(f.len / grid.winU));
    walls.wall(f.ax, f.az, f.bx, f.bz, y0, y1, color, [u / FACADE_CELLS, grid.vOff / FACADE_CELLS, (u + cols) / FACADE_CELLS, (grid.vOff + rows) / FACADE_CELLS], bottom);
    u += cols;
  }
  if (roof) B.solid.top(r.minX, r.maxX, r.minZ, r.maxZ, y1, roof);
}

/** Caja maciza (sin ventanas) con tapa. */
function solidBox(B: Builders, r: Rect2, y0: number, y1: number, color: string, top: string | null): void {
  for (const side of SIDES) {
    const f = faceOf(r, side);
    B.solid.wall(f.ax, f.az, f.bx, f.bz, y0, y1, color, undefined, y0 < 0.01 ? 0.8 : 1);
  }
  if (top) B.solid.top(r.minX, r.maxX, r.minZ, r.maxZ, y1, top);
}

function parapet(b: MergeBuilder, r: Rect2, y: number, h: number, t: number, color: string): void {
  const w = width(r);
  const d = depth(r);
  const cx = (r.minX + r.maxX) / 2;
  const cz = (r.minZ + r.maxZ) / 2;
  b.boxOn(cx, y, r.maxZ - t / 2, w, h, t, color);
  b.boxOn(cx, y, r.minZ + t / 2, w, h, t, color);
  b.boxOn(r.minX + t / 2, y, cz, t, h, d - 2 * t, color);
  b.boxOn(r.maxX - t / 2, y, cz, t, h, d - 2 * t, color);
}

/** Cornisa: listón que sobresale en todo el perímetro. */
function cornice(b: MergeBuilder, r: Rect2, y: number, color: string, out = 0.04, h = 0.06): void {
  const w = width(r) + out * 2;
  const d = depth(r) + out * 2;
  const cx = (r.minX + r.maxX) / 2;
  const cz = (r.minZ + r.maxZ) / 2;
  b.boxOn(cx, y, cz, w, h, d, color);
}

interface RoofOptions {
  tank?: boolean;
  antenna?: boolean;
  solar?: boolean;
  garden?: boolean;
  billboard?: FacingSide | null;
}

/** Equipos de azotea dentro de `r` sin pasar de y + extra. */
function roofKit(B: Builders, random: () => number, r: Rect2, y: number, extra: number, opts: RoofOptions): void {
  const w = width(r);
  const d = depth(r);
  if (w < 0.7 || d < 0.7 || extra < 0.12) return;
  const s = B.solid;
  const spot = (sw: number, sd: number): [number, number] => [
    r.minX + 0.12 + sw / 2 + random() * Math.max(0, w - sw - 0.24),
    r.minZ + 0.12 + sd / 2 + random() * Math.max(0, d - sd - 0.24),
  ];
  // Climatización.
  const nAc = 1 + Math.floor(random() * 3);
  for (let k = 0; k < nAc; k++) {
    const aw = 0.18 + random() * 0.16;
    const ad = 0.16 + random() * 0.14;
    const ah = Math.min(extra, 0.1 + random() * 0.08);
    const [x, z] = spot(aw, ad);
    s.boxOn(x, y, z, aw, ah, ad, "#BAC1C9");
    if (ah + 0.02 <= extra) s.cylinder(x, y + ah, z, 0.05, 0.05, 0.015, 8, "#7D8792");
  }
  if (opts.solar && w > 1.3 && d > 1.1 && extra >= 0.16) {
    const rows = Math.min(3, Math.floor((d - 0.3) / 0.36));
    const cols = Math.min(4, Math.floor((w - 0.3) / 0.5));
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        const x = r.minX + 0.25 + 0.2 + i * 0.5;
        const z = r.minZ + 0.3 + j * 0.36;
        tiltBox(s, x, y + 0.08, z, 0, -0.42, 0.42, 0.02, 0.28, "#3E5F93");
        s.boxOn(x, y, z + 0.05, 0.03, 0.06, 0.03, "#8B949E");
      }
    }
  }
  if (opts.tank && extra >= 0.55 && w > 0.9 && d > 0.9) {
    const [x, z] = spot(0.36, 0.36);
    for (const [lx, lz] of [[-0.11, -0.11], [0.11, -0.11], [-0.11, 0.11], [0.11, 0.11]] as const) s.boxOn(x + lx, y, z + lz, 0.03, 0.16, 0.03, "#6B5A4A");
    s.cylinder(x, y + 0.16, z, 0.16, 0.16, 0.28, 12, "#9A7656");
    s.cylinder(x, y + 0.2, z, 0.165, 0.165, 0.02, 12, "#6E5642");
    s.cylinder(x, y + 0.36, z, 0.165, 0.165, 0.02, 12, "#6E5642");
    s.cylinder(x, y + 0.44, z, 0.02, 0.17, 0.09, 12, "#7A5E46");
  }
  if (opts.antenna && extra >= 0.3) {
    const h = Math.min(extra, 0.85) - 0.03;
    const [x, z] = spot(0.1, 0.1);
    s.cylinder(x, y, z, 0.012, 0.018, h, 6, "#A7B0BA");
    s.boxOn(x, y + h * 0.55, z, 0.16, 0.012, 0.012, "#A7B0BA");
    s.boxOn(x, y + h * 0.75, z, 0.11, 0.012, 0.012, "#A7B0BA");
    B.glow.box(x, y + h + 0.015, z, 0.03, 0.03, 0.03, "#FF4D4D");
  }
  if (opts.garden && w > 1 && d > 1) {
    const g = insetRect(r, 0.15);
    s.boxOn((g.minX + g.maxX) / 2, y, g.maxZ - 0.09, width(g), 0.08, 0.16, "#7A5C44");
    s.boxOn((g.minX + g.maxX) / 2, y + 0.08, g.maxZ - 0.09, width(g) - 0.04, 0.02, 0.13, "#5E9A5A");
    for (let k = 0; k < 3; k++) {
      const bx = g.minX + 0.2 + random() * Math.max(0, width(g) - 0.4);
      const bz = g.minZ + 0.2 + random() * Math.max(0, depth(g) - 0.5);
      const br = 0.09 + random() * 0.07;
      if (br * 2 <= extra) s.blob(bx, y + br, bz, br, br, br, pick(["#4E9A4F", "#5BA85A", "#3F8A4A"], random(), "#4E9A4F"));
    }
  }
  if (opts.billboard && extra >= 0.6) {
    const f = faceOf(r, opts.billboard);
    const bw = Math.min(f.len * 0.7, 1.4);
    const bh = Math.min(0.42, extra - 0.2);
    const s0 = f.len / 2;
    for (const off of [-bw * 0.35, bw * 0.35]) faceBox(s, f, s0 + off, -0.25, y, 0.035, 0.18, 0.035, "#6B737C");
    faceBox(s, f, s0, -0.25, y + 0.16, bw + 0.04, bh + 0.04, 0.03, "#5A626B");
    // Anuncio: dos bandas de color y una franja clara (iluminado de noche).
    const [ax, az] = onFace(f, s0 - bw / 2, -0.23);
    const [bx, bz] = onFace(f, s0 + bw / 2, -0.23);
    const c1 = pick(AWNINGS, random(), "#2A9D8F");
    B.glow.wall(ax, az, bx, bz, y + 0.18, y + 0.18 + bh * 0.62, c1);
    B.glow.wall(ax, az, bx, bz, y + 0.18 + bh * 0.62, y + 0.18 + bh, "#F4F1EA");
  }
}

/* ------------------------------------------------------------------ */
/* Planta baja comercial                                                */
/* ------------------------------------------------------------------ */

/** Escaparate, puerta, toldo a rayas y rótulo en la cara `front` de `r` (planta baja hasta gf). */
function shopfront(B: Builders, random: () => number, r: Rect2, front: FacingSide, gf: number, opts: { awning: boolean; sign: boolean; awningColor?: string }): void {
  const f = faceOf(r, front);
  const frame = pick(SHOPFRONT, random(), "#3E6B66");
  const margin = Math.min(0.14, f.len * 0.08);
  // Vidriera (cálida de noche) y marco.
  facePanel(B.glass, f, margin, f.len - margin, 0.06, gf - 0.12, 0.008, "#5D7389");
  faceBox(B.solid, f, f.len / 2, 0.012, 0.02, f.len - margin * 2 + 0.06, 0.05, 0.03, frame);
  faceBox(B.solid, f, f.len / 2, 0.012, gf - 0.13, f.len - margin * 2 + 0.06, 0.04, 0.03, frame);
  const mullions = Math.max(1, Math.round((f.len - margin * 2) / 0.42));
  for (let k = 0; k <= mullions; k++) {
    const s = margin + ((f.len - margin * 2) * k) / mullions;
    faceBox(B.solid, f, s, 0.014, 0.06, 0.03, gf - 0.18, 0.028, frame);
  }
  // Puerta (algo por delante del vidrio).
  const doorS = margin + 0.18 + random() * Math.max(0, f.len - margin * 2 - 0.5);
  facePanel(B.solid, f, doorS - 0.11, doorS + 0.11, 0.02, gf - 0.16, 0.016, shade(frame, 0.8));
  if (opts.awning) {
    const color = opts.awningColor ?? pick(AWNINGS, random(), "#C8553D");
    const aw = f.len - margin * 2 + 0.08;
    const stripes = Math.max(3, Math.round(aw / 0.15));
    const sw = aw / stripes;
    const tilt = 0.5;
    const depthA = 0.34;
    const yA = gf - 0.05 - (Math.sin(tilt) * depthA) / 2;
    for (let k = 0; k < stripes; k++) {
      const s = margin - 0.04 + sw * (k + 0.5);
      const [x, z] = onFace(f, s, (Math.cos(tilt) * depthA) / 2 + 0.01);
      tiltBox(B.solid, x, yA, z, f.rot, tilt, sw + 0.002, 0.022, depthA, k % 2 === 0 ? color : "#F4F1EA");
    }
    // Faldón delantero.
    const [vx, vz] = onFace(f, f.len / 2, Math.cos(tilt) * depthA + 0.012);
    B.solid.boxOn(vx, gf - 0.05 - Math.sin(tilt) * depthA - 0.05, vz, aw, 0.06, 0.012, color, f.rot);
  }
  if (opts.sign) {
    const sw = Math.min(f.len * 0.62, 1.6);
    const neon = pick(NEON, random(), "#FFD166");
    faceBox(B.solid, f, f.len / 2, 0.03, gf + 0.01, sw + 0.04, 0.15, 0.04, "#3A4048");
    const [ax, az] = onFace(f, f.len / 2 - sw / 2, 0.052);
    const [bx, bz] = onFace(f, f.len / 2 + sw / 2, 0.052);
    B.glow.wall(ax, az, bx, bz, gf + 0.03, gf + 0.14, neon);
  }
}

/** Mesas con sombrilla en la franja entre la fachada `front` del cuerpo y el borde del solar. */
function terrace(B: Builders, random: () => number, body: Rect2, lot: Rect2, front: FacingSide): void {
  const f = faceOf(body, front);
  const room = front === "+z" ? lot.maxZ - body.maxZ : front === "-z" ? body.minZ - lot.minZ : front === "+x" ? lot.maxX - body.maxX : body.minX - lot.minX;
  if (room < 0.35) return;
  const o = room / 2;
  // Tarima de madera.
  const [ax, az] = onFace(f, 0, 0.01);
  const [bx, bz] = onFace(f, f.len, room - 0.02);
  B.solid.top(Math.min(ax, bx), Math.max(ax, bx), Math.min(az, bz), Math.max(az, bz), 0.018, "#B08F6A");
  const n = Math.min(4, Math.max(1, Math.floor((f.len - 0.2) / 0.62)));
  for (let k = 0; k < n; k++) {
    const s = (f.len * (k + 0.5)) / n;
    const [x, z] = onFace(f, s, o);
    B.solid.cylinder(x, 0.018, z, 0.014, 0.02, 0.19, 6, "#3B3F46");
    B.solid.cylinder(x, 0.2, z, 0.1, 0.1, 0.018, 12, "#EDE7DA");
    for (const side of [-1, 1]) {
      const [cx, cz] = onFace(f, s + side * 0.16, o);
      B.solid.boxOn(cx, 0.018, cz, 0.08, 0.11, 0.08, "#6B4E3A", f.rot);
      const [kx, kz] = onFace(f, s + side * 0.2, o);
      B.solid.boxOn(kx, 0.12, kz, 0.015, 0.1, 0.08, "#6B4E3A", f.rot);
    }
    if (room >= 0.5) {
      B.solid.cylinder(x, 0.22, z, 0.008, 0.008, 0.24, 5, "#D8D8D8");
      B.solid.cylinder(x, 0.42, z, 0.012, Math.min(0.26, room * 0.5), 0.09, 10, pick(UMBRELLAS, random(), "#E85D4A"));
    }
  }
  // Guirnalda de bombillas a lo largo del borde del toldo.
  const bulbs = Math.floor(f.len / 0.14);
  for (let k = 0; k <= bulbs; k++) {
    const [x, z] = onFace(f, (f.len * k) / Math.max(1, bulbs), 0.37);
    B.glow.box(x, 0.47 - Math.sin((k / Math.max(1, bulbs)) * Math.PI) * 0.025, z, 0.022, 0.022, 0.022, WARM_BULB);
  }
}

/** Balcones en la cara `front` desde la planta `fromRow`, a cuadros o corridos. */
function balconies(B: Builders, random: () => number, wallRect: Rect2, front: FacingSide, y0: number, y1: number, grid: Grid, slab: string, rail: string, fromRow: number): void {
  const f = faceOf(wallRect, front);
  const rows = Math.max(1, Math.round((y1 - y0) / grid.floorH));
  const fh = (y1 - y0) / rows;
  const cols = Math.max(1, Math.round(f.len / grid.winU));
  const cw = f.len / cols;
  const continuous = random() < 0.3;
  for (let row = fromRow; row < rows; row++) {
    const yb = y0 + row * fh + 0.01;
    if (continuous) {
      faceBox(B.solid, f, f.len / 2, 0.1, yb, f.len - 0.06, 0.035, 0.2, slab);
      faceBox(B.solid, f, f.len / 2, 0.19, yb + 0.035, f.len - 0.06, 0.12, 0.016, rail);
      continue;
    }
    for (let c = 0; c < cols; c++) {
      if ((c + row) % 2 === 1) continue;
      const s = cw * (c + 0.5);
      const bw = Math.min(cw * 0.86, 0.5);
      faceBox(B.solid, f, s, 0.1, yb, bw, 0.035, 0.2, slab);
      faceBox(B.solid, f, s, 0.19, yb + 0.035, bw, 0.12, 0.016, rail);
      faceBox(B.solid, f, s - bw / 2 + 0.008, 0.1, yb + 0.035, 0.016, 0.12, 0.18, rail);
      faceBox(B.solid, f, s + bw / 2 - 0.008, 0.1, yb + 0.035, 0.016, 0.12, 0.18, rail);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Arquetipos                                                           */
/* ------------------------------------------------------------------ */

function gridFor(b: DecoBuilding, random: () => number): Grid {
  const spec = ARCHETYPE_SPECS[b.archetype];
  return { floorH: spec.floorH, winU: spec.winU, uOff: Math.floor(random() * FACADE_CELLS), vOff: Math.floor(random() * FACADE_CELLS) };
}

function buildShop(B: Builders, b: DecoBuilding, random: () => number, color: string, cafe: boolean): void {
  const r = b.rect;
  const grid = gridFor(b, random);
  const gf = 0.62;
  const fascia = 0.16;
  const top = b.height;
  solidBox(B, r, 0, gf + fascia, shade(color, 0.9), top <= gf + fascia + 0.05 ? pick(ROOFS, random(), "#A7ADB3") : null);
  shopfront(B, random, r, b.front, gf, { awning: true, sign: true });
  if (top > gf + fascia + 0.25) {
    windowedBox(B, "res", r, gf + fascia, top, color, grid, pick(ROOFS, random(), "#A7ADB3"));
    cornice(B.solid, r, top - 0.03, shade(color, 1.12));
    parapet(B.solid, r, top + 0.03, 0.06, 0.04, shade(color, 0.92));
  }
  roofKit(B, random, insetRect(r, 0.05), b.height, b.roofExtra, { tank: random() < 0.25, antenna: random() < 0.3, solar: random() < 0.25, garden: cafe && random() < 0.4, billboard: !cafe && random() < 0.25 ? b.front : null });
  if (cafe) terrace(B, random, r, b.lot, b.front);
}

function buildApartments(B: Builders, b: DecoBuilding, random: () => number, color: string, hotel: boolean): void {
  const r = b.rect;
  const grid = gridFor(b, random);
  // Los balcones sobresalen 0,2 por delante de la fachada sin salir del cuerpo.
  const wallRect = shrink(r, b.front, 0.2);
  const podium = hotel ? 0.78 : 0;
  if (hotel) {
    solidBox(B, wallRect, 0, podium, shade(color, 0.88), null);
    shopfront(B, random, wallRect, b.front, podium - 0.02, { awning: false, sign: false });
    // Marquesina de la entrada con borde luminoso.
    const f = faceOf(wallRect, b.front);
    faceBox(B.solid, f, f.len / 2, 0.17, podium - 0.12, Math.min(1.1, f.len * 0.5), 0.05, 0.34, "#E8E2D6");
    const [ax, az] = onFace(f, f.len / 2 - Math.min(0.55, f.len * 0.25), 0.345);
    const [bx, bz] = onFace(f, f.len / 2 + Math.min(0.55, f.len * 0.25), 0.345);
    B.glow.wall(ax, az, bx, bz, podium - 0.12, podium - 0.07, WARM_BULB);
  }
  windowedBox(B, "res", wallRect, podium, b.height, color, grid, pick(ROOFS, random(), "#A7ADB3"));
  balconies(B, random, wallRect, b.front, podium, b.height, grid, shade(color, 1.1), random() < 0.5 ? "#F2F2F2" : "#5E6B78", hotel ? 0 : 1);
  if (!hotel) {
    // Portal con marquesina pequeña.
    const f = faceOf(wallRect, b.front);
    const s = f.len * (0.3 + random() * 0.4);
    facePanel(B.glass, f, s - 0.13, s + 0.13, 0.02, 0.5, 0.008, "#5D7389");
    faceBox(B.solid, f, s, 0.12, 0.52, 0.4, 0.035, 0.24, shade(color, 0.85));
  }
  cornice(B.solid, wallRect, b.height - 0.04, shade(color, 1.1));
  parapet(B.solid, wallRect, b.height + 0.02, 0.07, 0.05, shade(color, 0.9));
  if (hotel) {
    // Rótulo vertical luminoso en la esquina de la fachada.
    const f = faceOf(wallRect, b.front);
    const sh = Math.min(1.4, (b.height - podium) * 0.5);
    const ys = b.height - sh - 0.25;
    faceBox(B.solid, f, 0.22, 0.12, ys, 0.04, sh, 0.22, "#3A4048");
    const neon = pick(["#FF6B8B", "#5CE1E6", "#FFD166"], random(), "#FF6B8B");
    for (const sgn of [-1, 1]) {
      const [x, z] = onFace(f, 0.22 + sgn * 0.023, 0.12);
      B.glow.boxOn(x, ys + 0.04, z, 0.004, sh - 0.08, 0.17, neon, f.rot);
    }
  }
  roofKit(B, random, insetRect(wallRect, 0.08), b.height, b.roofExtra, { tank: random() < 0.65, antenna: random() < 0.5, solar: random() < 0.3, garden: random() < 0.25 });
}

function buildTownhouses(B: Builders, b: DecoBuilding, random: () => number): void {
  const r = b.rect;
  const fr = faceOf(r, b.front);
  const units = Math.max(1, Math.round(fr.len / 1.15));
  const along = b.front === "+z" || b.front === "-z" ? "x" : "z";
  const spec = ARCHETYPE_SPECS.townhouse;
  for (let i = 0; i < units; i++) {
    const t0 = i / units;
    const t1 = (i + 1) / units;
    const unit: Rect2 =
      along === "x"
        ? { minX: r.minX + width(r) * t0, maxX: r.minX + width(r) * t1, minZ: r.minZ, maxZ: r.maxZ }
        : { minX: r.minX, maxX: r.maxX, minZ: r.minZ + depth(r) * t0, maxZ: r.minZ + depth(r) * t1 };
    const tint = pick(spec.palette, random(), "#FFFFFF");
    const pitched = random() < 0.45 && b.height > 1.6;
    const roofH = pitched ? 0.32 : 0;
    const h = (b.height - roofH) * (0.84 + random() * 0.16);
    // Escalinata delante de la puerta: la fachada retrocede 0,12.
    const wall = shrink(unit, b.front, 0.12);
    const grid: Grid = { floorH: spec.floorH, winU: spec.winU, uOff: Math.floor(random() * FACADE_CELLS), vOff: Math.floor(random() * FACADE_CELLS) };
    const blank: FacingSide[] = [];
    // Medianeras ciegas entre unidades.
    if (along === "x") {
      if (i > 0) blank.push("-x");
      if (i < units - 1) blank.push("+x");
    } else {
      if (i > 0) blank.push("-z");
      if (i < units - 1) blank.push("+z");
    }
    windowedBox(B, "brick", wall, 0, h, tint, grid, pitched ? null : "#9C9A94", blank);
    const trim = random() < 0.5 ? "#F2EEE6" : "#D9CDBB";
    cornice(B.solid, wall, h - 0.05, trim, 0.03, 0.05);
    const f = faceOf(wall, b.front);
    const ds = f.len * (random() < 0.5 ? 0.28 : 0.72);
    facePanel(B.solid, f, ds - 0.09, ds + 0.09, 0.1, 0.52, 0.01, pick(DOORS, random(), "#2F5E8C"));
    faceBox(B.solid, f, ds, 0.06, 0, 0.26, 0.05, 0.12, "#BDB6AA");
    faceBox(B.solid, f, ds, 0.03, 0.05, 0.26, 0.05, 0.06, "#C9C2B6");
    // Farolillo junto a la puerta (luz cálida).
    const [lx, lz] = onFace(f, ds + 0.16, 0.025);
    B.glow.box(lx, 0.46, lz, 0.035, 0.05, 0.035, WARM_BULB);
    if (pitched) {
      const ridgeAlongX = along === "x" ? false : true;
      const cx = (wall.minX + wall.maxX) / 2;
      const cz = (wall.minZ + wall.maxZ) / 2;
      // Cumbrera paralela a la calle cuando la fachada es estrecha.
      if (ridgeAlongX) B.solid.gable(cx, h, cz, width(wall) + 0.06, depth(wall) + 0.06, roofH, pick(PITCHED, random(), "#B5563C"), 0, "#AE5F47");
      else B.solid.gable(cx, h, cz, depth(wall) + 0.06, width(wall) + 0.06, roofH, pick(PITCHED, random(), "#B5563C"), Math.PI / 2, "#AE5F47");
    } else {
      parapet(B.solid, wall, h, 0.05, 0.04, "#B9B1A6");
      // Chimenea.
      if (b.height + b.roofExtra - h > 0.3) B.solid.boxOn(wall.minX + 0.2 + random() * Math.max(0, width(wall) - 0.4), h, wall.minZ + 0.2 + random() * Math.max(0, depth(wall) - 0.4), 0.12, 0.26, 0.12, "#A9583F");
    }
  }
}

function buildOffice(B: Builders, b: DecoBuilding, random: () => number, color: string): void {
  const r = b.rect;
  const grid = gridFor(b, random);
  const lobby = 0.55;
  const setback = b.height > 5 && random() < 0.55;
  const split = setback ? b.height * (0.62 + random() * 0.15) : b.height;
  // Vestíbulo acristalado algo retranqueado bajo la torre.
  const base = insetRect(r, 0.08);
  solidBox(B, base, 0, lobby, "#D8DDE2", null);
  for (const side of SIDES) {
    const f = faceOf(base, side);
    facePanel(B.glass, f, 0.08, f.len - 0.08, 0.04, lobby - 0.04, 0.006, "#5D7389");
  }
  windowedBox(B, "glass", r, lobby, split, color, grid, "#C4CACF");
  // Franjas de forjado claras cada pocas plantas.
  cornice(B.solid, r, lobby - 0.02, "#E4E9EE", 0.025, 0.04);
  let topRect = r;
  if (setback) {
    topRect = insetRect(r, Math.min(width(r), depth(r)) * 0.18);
    windowedBox(B, "glass", topRect, split, b.height, color, { ...grid, uOff: grid.uOff + 3 }, "#C4CACF");
    cornice(B.solid, r, split - 0.02, "#E4E9EE", 0.02, 0.05);
  }
  cornice(B.solid, topRect, b.height - 0.05, "#E4E9EE", 0.02, 0.06);
  // Cuarto de máquinas y mástil.
  const pr = insetRect(topRect, Math.min(width(topRect), depth(topRect)) * 0.28);
  const ph = Math.min(0.3, b.roofExtra);
  if (ph > 0.12) solidBox(B, pr, b.height, b.height + ph, "#B9C0C7", "#A9B0B7");
  roofKit(B, random, insetRect(topRect, 0.06), b.height, b.roofExtra, { antenna: true, solar: false });
  // Corona luminosa (cálida o fría) en lo alto.
  const crown = random() < 0.5 ? "#9FD3FF" : WARM_BULB;
  for (const side of SIDES) {
    const f = faceOf(topRect, side);
    facePanel(B.glow, f, 0.04, f.len - 0.04, b.height - 0.09, b.height - 0.06, 0.03, crown);
  }
}

function buildArtDeco(B: Builders, b: DecoBuilding, random: () => number, color: string): void {
  const r = b.rect;
  const grid = gridFor(b, random);
  const h1 = b.height * 0.58;
  const h2 = b.height * 0.84;
  const h3 = b.height * 0.94;
  const m = Math.min(width(r), depth(r));
  const t2 = insetRect(r, m * 0.16);
  const t3 = insetRect(r, m * 0.3);
  const trim = shade(color, 1.12);
  windowedBox(B, "deco", r, 0, h1, color, grid, pick(ROOFS, random(), "#ABA59A"));
  cornice(B.solid, r, h1 - 0.04, trim, 0.03, 0.08);
  windowedBox(B, "deco", t2, h1, h2, color, { ...grid, uOff: grid.uOff + 2 }, pick(ROOFS, random(), "#ABA59A"));
  cornice(B.solid, t2, h2 - 0.04, trim, 0.03, 0.07);
  windowedBox(B, "deco", t3, h2, h3, shade(color, 1.05), { ...grid, uOff: grid.uOff + 5 }, null);
  // Remate: corona escalonada y aguja.
  const crown = insetRect(t3, Math.min(width(t3), depth(t3)) * 0.18);
  solidBox(B, crown, h3, b.height, trim, trim);
  for (const side of SIDES) {
    const f = faceOf(t3, side);
    facePanel(B.glow, f, 0.06, f.len - 0.06, h3 - 0.12, h3 - 0.08, 0.02, "#FFD27A");
  }
  // Pilastras en las esquinas del cuerpo bajo.
  for (const [x, z] of [[r.minX, r.minZ], [r.maxX, r.minZ], [r.minX, r.maxZ], [r.maxX, r.maxZ]] as const) {
    B.solid.boxOn(x, 0, z, 0.1, h1 + 0.06, 0.1, trim);
  }
  const spire = Math.min(0.85, b.roofExtra) - 0.02;
  if (spire > 0.15) {
    const cx = (crown.minX + crown.maxX) / 2;
    const cz = (crown.minZ + crown.maxZ) / 2;
    B.solid.cylinder(cx, b.height, cz, 0.0, 0.07, spire, 8, "#D9C9A4");
    B.glow.box(cx, b.height + spire * 0.35, cz, 0.05, 0.05, 0.05, "#FFD27A");
  }
  // Entrada con vidriera.
  const f = faceOf(r, b.front);
  facePanel(B.glass, f, f.len / 2 - 0.25, f.len / 2 + 0.25, 0.02, 0.62, 0.012, "#5D7389");
  faceBox(B.solid, f, f.len / 2, 0.05, 0.62, 0.64, 0.08, 0.1, trim);
}

function buildHouse(B: Builders, b: DecoBuilding, random: () => number, color: string): void {
  const r = b.rect;
  const lot = b.lot;
  const grid = gridFor(b, random);
  const roofH = Math.min(0.42, Math.max(0.24, b.height * 0.32));
  const wallH = b.height - roofH;
  // Jardín: césped, seto con hueco para el camino, flores y un arbusto.
  const g = insetRect(lot, 0.04);
  B.solid.top(g.minX, g.maxX, g.minZ, g.maxZ, 0.02, "#5F9E55");
  const fr = faceOf(r, b.front);
  const fl = faceOf(g, b.front);
  const hedge = "#3F7F4A";
  const pathS = fl.len / 2;
  // Seto perimetral (frente con hueco central).
  for (const side of SIDES) {
    const f = faceOf(g, side);
    if (side === b.front) {
      faceBox(B.solid, f, (pathS - 0.18) / 2, -0.07, 0.02, pathS - 0.18, 0.16, 0.12, hedge);
      faceBox(B.solid, f, (pathS + 0.18 + f.len) / 2, -0.07, 0.02, f.len - pathS - 0.18, 0.16, 0.12, hedge);
    } else {
      faceBox(B.solid, f, f.len / 2, -0.07, 0.02, f.len, 0.16, 0.12, hedge);
    }
  }
  // Camino de losas de la puerta a la calle.
  const doorS = fr.len / 2;
  const [p0x, p0z] = onFace(fr, doorS, 0);
  const [p1x, p1z] = onFace(fl, pathS, 0);
  B.solid.top(Math.min(p0x, p1x) - 0.09, Math.max(p0x, p1x) + 0.09, Math.min(p0z, p1z) - 0.09, Math.max(p0z, p1z) + 0.09, 0.026, "#CFC6B5");
  // Macizos de flores junto a la fachada.
  const flowers = ["#F28AB2", "#FFD166", "#E85D4A", "#C3A6FF", "#FFFFFF"];
  for (let k = 0; k < 6; k++) {
    const s = 0.12 + random() * (fr.len - 0.24);
    if (Math.abs(s - doorS) < 0.18) continue;
    const [x, z] = onFace(fr, s, 0.1);
    B.solid.boxOn(x, 0.02, z, 0.07, 0.06, 0.07, pick(flowers, random(), "#F28AB2"));
  }
  windowedBox(B, "res", r, 0, wallH, color, grid, null);
  facePanel(B.solid, fr, doorS - 0.09, doorS + 0.09, 0.02, Math.min(0.5, wallH - 0.1), 0.01, pick(DOORS, random(), "#2F5E8C"));
  const [lx, lz] = onFace(fr, doorS + 0.15, 0.03);
  B.glow.box(lx, Math.min(0.48, wallH - 0.12), lz, 0.035, 0.05, 0.035, WARM_BULB);
  // Tejado a dos aguas con alero; cumbrera a lo largo del lado mayor.
  const roofColor = pick(PITCHED, random(), "#B5563C");
  const cx = (r.minX + r.maxX) / 2;
  const cz = (r.minZ + r.maxZ) / 2;
  if (width(r) >= depth(r)) B.solid.gable(cx, wallH, cz, width(r) + 0.1, depth(r) + 0.12, roofH, roofColor, 0, color);
  else B.solid.gable(cx, wallH, cz, depth(r) + 0.1, width(r) + 0.12, roofH, roofColor, Math.PI / 2, color);
  // Chimenea.
  B.solid.boxOn(r.minX + width(r) * 0.25, wallH + roofH * 0.35, cz + (random() < 0.5 ? -0.12 : 0.12), 0.1, roofH * 0.75, 0.1, "#9E5B45");
  // Arbusto y buzón.
  const [bx, bz] = onFace(fl, fl.len * (random() < 0.5 ? 0.15 : 0.85), -0.3);
  B.solid.blob(bx, 0.16, bz, 0.15, 0.14, 0.15, "#4C9A52");
  const [mx, mz] = onFace(fl, pathS + 0.28, -0.12);
  B.solid.boxOn(mx, 0.02, mz, 0.025, 0.2, 0.025, "#5A5F66");
  B.solid.boxOn(mx, 0.2, mz, 0.09, 0.07, 0.06, pick(["#D1495B", "#3D7DCA", "#4C956C"], random(), "#D1495B"), fl.rot);
}

function buildWarehouse(B: Builders, b: DecoBuilding, random: () => number, color: string): void {
  const r = b.rect;
  const grid = gridFor(b, random);
  const tooth = Math.min(0.34, Math.max(0.18, b.height * 0.2));
  const wallH = b.height - tooth;
  windowedBox(B, "industrial", r, 0, wallH, color, grid, null);
  // Cubierta en diente de sierra: lucernarios verticales (cálidos de noche) y faldones.
  const alongX = width(r) >= depth(r);
  const len = alongX ? width(r) : depth(r);
  const n = Math.max(2, Math.round(len / 0.7));
  const t = len / n;
  const roofC = shade(color, 0.85);
  const P = (u: number, y: number, v: number): [number, number, number] => (alongX ? [r.minX + u, y, r.minZ + v] : [r.minX + v, y, r.minZ + u]);
  const N = (nu: number, ny: number, nv: number): [number, number, number] => (alongX ? [nu, ny, nv] : [nv, ny, nu]);
  const across = alongX ? depth(r) : width(r);
  const sl = Math.hypot(t, tooth);
  for (let i = 0; i < n; i++) {
    const u0 = i * t;
    const u1 = u0 + t;
    // El cambio de ejes refleja la geometría: se invierte el orden de los vértices.
    const quad = (a: number[], b2: number[], c: number[], d: number[], nn: number[], col: string, glass = false): void => {
      const target = glass ? B.glass : B.solid;
      if (alongX) target.quad(a, b2, c, d, nn, col);
      else target.quad(a, d, c, b2, nn, col);
    };
    quad(P(u0, wallH, 0), P(u0, wallH, across), P(u1, wallH + tooth, across), P(u1, wallH + tooth, 0), N(-tooth / sl, t / sl, 0), roofC);
    quad(P(u1, wallH, across), P(u1, wallH, 0), P(u1, wallH + tooth, 0), P(u1, wallH + tooth, across), N(1, 0, 0), "#8FB3CC", true);
    const triA = [P(u0, wallH, across), P(u1, wallH, across), P(u1, wallH + tooth, across)];
    const triB = [P(u1, wallH, 0), P(u0, wallH, 0), P(u1, wallH + tooth, 0)];
    if (alongX) {
      B.solid.tri(triA[0] ?? [], triA[1] ?? [], triA[2] ?? [], N(0, 0, 1), roofC);
      B.solid.tri(triB[0] ?? [], triB[1] ?? [], triB[2] ?? [], N(0, 0, -1), roofC);
    } else {
      B.solid.tri(triA[0] ?? [], triA[2] ?? [], triA[1] ?? [], N(0, 0, 1), roofC);
      B.solid.tri(triB[0] ?? [], triB[2] ?? [], triB[1] ?? [], N(0, 0, -1), roofC);
    }
  }
  // Muelles de carga: persianas, topes y palés con cajas.
  const f = faceOf(r, b.front);
  const docks = Math.max(1, Math.min(3, Math.floor(f.len / 0.9)));
  for (let k = 0; k < docks; k++) {
    const s = (f.len * (k + 0.5)) / docks;
    facePanel(B.solid, f, s - 0.22, s + 0.22, 0.02, Math.min(0.62, wallH - 0.15), 0.008, "#C9CDD2");
    for (let j = 1; j < 6; j++) facePanel(B.solid, f, s - 0.22, s + 0.22, 0.02 + j * 0.1, 0.03 + j * 0.1, 0.012, "#AEB3B9");
    faceBox(B.solid, f, s, 0.05, 0.64, 0.5, 0.04, 0.1, "#E0A030");
  }
  const crates = 2 + Math.floor(random() * 3);
  for (let k = 0; k < crates; k++) {
    const [x, z] = onFace(f, 0.2 + random() * Math.max(0, f.len - 0.4), 0.14 + random() * 0.05);
    B.solid.boxOn(x, 0, z, 0.2, 0.04, 0.16, "#A98B6A", f.rot);
    B.solid.boxOn(x, 0.04, z, 0.16, 0.12, 0.13, pick(["#C9A27A", "#8FA396", "#B07A5C"], random(), "#C9A27A"), f.rot);
  }
  // Rótulo de la empresa.
  const sw = Math.min(1.2, f.len * 0.5);
  const [ax, az] = onFace(f, f.len / 2 - sw / 2, 0.012);
  const [bx, bz] = onFace(f, f.len / 2 + sw / 2, 0.012);
  B.glow.wall(ax, az, bx, bz, wallH - 0.2, wallH - 0.06, pick(NEON, random(), "#5CE1E6"));
  roofKit(B, random, insetRect(r, 0.1), b.height, b.roofExtra, { billboard: random() < 0.35 ? b.front : null });
}

function buildCinema(B: Builders, b: DecoBuilding, random: () => number, color: string): void {
  const r = b.rect;
  const grid = gridFor(b, random);
  const trim = shade(color, 1.15);
  windowedBox(B, "deco", r, 0, b.height, color, grid, pick(ROOFS, random(), "#ABA59A"));
  cornice(B.solid, r, b.height - 0.06, trim, 0.04, 0.08);
  const f = faceOf(r, b.front);
  // Vestíbulo acristalado y marquesina con bombillas.
  facePanel(B.glass, f, f.len * 0.2, f.len * 0.8, 0.02, 0.56, 0.014, "#5D7389");
  const mw = f.len * 0.78;
  faceBox(B.solid, f, f.len / 2, 0.24, 0.62, mw, 0.16, 0.48, "#2F3440");
  const [ax, az] = onFace(f, f.len / 2 - mw / 2, 0.485);
  const [bx, bz] = onFace(f, f.len / 2 + mw / 2, 0.485);
  B.glow.wall(ax, az, bx, bz, 0.65, 0.75, "#FFF3C4");
  const bulbs = Math.floor(mw / 0.09);
  for (let k = 0; k <= bulbs; k++) {
    const [x, z] = onFace(f, f.len / 2 - mw / 2 + (mw * k) / Math.max(1, bulbs), 0.49);
    B.glow.box(x, 0.635, z, 0.025, 0.025, 0.025, k % 2 === 0 ? "#FFD166" : "#FF6B8B");
    B.glow.box(x, 0.785, z, 0.025, 0.025, 0.025, k % 2 === 0 ? "#FF6B8B" : "#FFD166");
  }
  // Cartel vertical "CINE" (bandas de neón) y carteleras a los lados.
  const sh = Math.min(b.height - 0.9, 1.3);
  if (sh > 0.3) {
    faceBox(B.solid, f, f.len / 2, 0.16, 0.82, 0.18, sh, 0.24, "#2F3440");
    for (let k = 0; k < 4; k++) {
      const [x, z] = onFace(f, f.len / 2, 0.285);
      B.glow.boxOn(x, 0.86 + (k * (sh - 0.08)) / 4, z, 0.13, (sh - 0.16) / 4 - 0.03, 0.01, k % 2 === 0 ? "#FF4F6D" : "#FFD166", f.rot);
    }
  }
  for (const s of [f.len * 0.1, f.len * 0.9]) {
    const [px, pz] = onFace(f, s, 0.012);
    B.glow.boxOn(px, 0.12, pz, 0.2, 0.32, 0.012, pick(["#5CE1E6", "#C3A6FF", "#9BF27A", "#FF9F43"], random(), "#5CE1E6"), f.rot);
  }
  roofKit(B, random, insetRect(r, 0.1), b.height, b.roofExtra, { antenna: random() < 0.5 });
}

function buildGarage(B: Builders, b: DecoBuilding, random: () => number, color: string): void {
  const r = b.rect;
  const levels = Math.max(2, Math.floor(b.height / 0.62));
  const lh = b.height / levels;
  const parapetC = shade(color, 1.08);
  for (let k = 0; k <= levels; k++) {
    const y = Math.min(b.height - 0.06, k * lh);
    if (k > 0) B.solid.boxOn((r.minX + r.maxX) / 2, y, (r.minZ + r.maxZ) / 2, width(r), 0.06, depth(r), shade(color, 0.92));
    else B.solid.top(r.minX, r.maxX, r.minZ, r.maxZ, 0.02, shade(color, 0.85));
    if (k > 0) parapet(B.solid, r, y + 0.06, 0.16, 0.05, parapetC);
    // Coches aparcados en cada planta (asoman entre los antepechos).
    const cars = 2 + Math.floor(random() * 3);
    for (let c = 0; c < cars; c++) {
      const x = r.minX + 0.35 + random() * Math.max(0, width(r) - 0.7);
      const z = r.minZ + 0.3 + random() * Math.max(0, depth(r) - 0.6);
      const yc = k === 0 ? 0.02 : y + 0.06;
      if (yc + 0.2 > b.height + b.roofExtra) continue;
      const rot = random() < 0.5 ? 0 : Math.PI / 2;
      B.solid.boxOn(x, yc + 0.03, z, 0.42, 0.1, 0.22, pick(CARS, random(), "#D9DEE4"), rot);
      B.solid.boxOn(x, yc + 0.13, z, 0.24, 0.07, 0.19, "#4A5A70", rot);
    }
  }
  // Pilares.
  for (const [x, z] of [[r.minX + 0.05, r.minZ + 0.05], [r.maxX - 0.05, r.minZ + 0.05], [r.minX + 0.05, r.maxZ - 0.05], [r.maxX - 0.05, r.maxZ - 0.05]] as const) {
    B.solid.boxOn(x, 0, z, 0.1, b.height, 0.1, parapetC);
  }
  // Rótulo "P" azul.
  const f = faceOf(r, b.front);
  const [px, pz] = onFace(f, 0.3, 0.03);
  B.glow.boxOn(px, Math.min(b.height - 0.5, lh + 0.1), pz, 0.3, 0.3, 0.03, "#2F7DE1", f.rot);
  const [qx, qz] = onFace(f, 0.3, 0.05);
  B.glow.boxOn(qx, Math.min(b.height - 0.5, lh + 0.1) + 0.07, qz, 0.06, 0.18, 0.01, "#F4F8FF", f.rot);
  // Farolas de la cubierta.
  if (b.roofExtra >= 0.35) {
    for (const t of [0.25, 0.75]) {
      const x = r.minX + width(r) * t;
      const z = (r.minZ + r.maxZ) / 2;
      B.solid.cylinder(x, b.height, z, 0.012, 0.015, 0.3, 6, "#7D8792");
      B.glow.box(x, b.height + 0.31, z, 0.07, 0.03, 0.05, WARM_BULB);
    }
  }
}

function buildGas(B: Builders, b: DecoBuilding, random: () => number): void {
  const r = b.rect;
  const brand = pick(["#E63946", "#2A9D8F", "#3D7DCA", "#F4A261"], random(), "#E63946");
  const f = faceOf(r, b.front);
  const deep = b.front === "+x" || b.front === "-x" ? width(r) : depth(r);
  // Tienda al fondo del solar.
  const shopDepth = Math.min(0.75, deep * 0.32);
  const shop = shrink(r, b.front, deep - shopDepth);
  solidBox(B, shop, 0, 0.6, "#ECEDEF", "#B9BEC4");
  facePanel(B.glass, faceOf(shop, b.front), 0.1, faceOf(shop, b.front).len - 0.1, 0.04, 0.46, 0.008, "#5D7389");
  const sf = faceOf(shop, b.front);
  const [sx0, sz0] = onFace(sf, sf.len * 0.2, 0.015);
  const [sx1, sz1] = onFace(sf, sf.len * 0.8, 0.015);
  B.glow.wall(sx0, sz0, sx1, sz1, 0.49, 0.58, brand);
  // Marquesina sobre los surtidores.
  const canopyDepth = Math.max(0.6, deep - shopDepth - 0.3);
  const ch = Math.min(0.86, b.height - 0.06);
  const cw = f.len * 0.82;
  faceBox(B.solid, f, f.len / 2, -canopyDepth / 2 - 0.12, ch, cw, 0.06, canopyDepth, "#F4F5F7");
  // Franja luminosa de la marca en el canto delantero.
  const [ax, az] = onFace(f, f.len / 2 - cw / 2, -0.11);
  const [bx, bz] = onFace(f, f.len / 2 + cw / 2, -0.11);
  B.glow.wall(ax, az, bx, bz, ch, ch + 0.06, brand);
  // Pilares y surtidores.
  const pumps = Math.max(2, Math.min(3, Math.floor(cw / 0.6)));
  for (let k = 0; k < pumps; k++) {
    const s = f.len / 2 - cw / 2 + (cw * (k + 0.5)) / pumps;
    const [x, z] = onFace(f, s, -canopyDepth / 2 - 0.12);
    B.solid.cylinder(x, 0, z, 0.03, 0.03, ch, 8, "#D9DCE0");
    B.solid.boxOn(x, 0, z, 0.5, 0.04, 0.16, "#C9CDD2", f.rot);
    const [p1x, p1z] = onFace(f, s - 0.16, -canopyDepth / 2 - 0.12);
    const [p2x, p2z] = onFace(f, s + 0.16, -canopyDepth / 2 - 0.12);
    for (const [px, pz] of [[p1x, p1z], [p2x, p2z]] as const) {
      B.solid.boxOn(px, 0.04, pz, 0.09, 0.2, 0.07, "#F4F5F7", f.rot);
      B.glow.boxOn(px, 0.2, pz, 0.092, 0.04, 0.072, brand, f.rot);
    }
  }
  // Monolito de precios en la esquina del solar.
  const [mx, mz] = onFace(f, 0.12, -0.12);
  const mh = Math.min(0.88, b.height);
  B.solid.boxOn(mx, 0, mz, 0.06, mh, 0.06, "#5A626B");
  B.glow.boxOn(mx, mh - 0.36, mz, 0.2, 0.32, 0.05, "#F4F8FF", f.rot);
  B.glow.boxOn(mx, mh - 0.12, mz, 0.21, 0.1, 0.055, brand, f.rot);
}

function buildConstruction(B: Builders, b: DecoBuilding, random: () => number): void {
  const r = b.rect;
  const s = B.solid;
  // Losa de cimentación con esperas de armadura.
  const slab = insetRect(r, Math.min(width(r), depth(r)) * 0.2);
  s.boxOn((slab.minX + slab.maxX) / 2, 0, (slab.minZ + slab.maxZ) / 2, width(slab), 0.05, depth(slab), "#A9A9A2");
  for (let x = slab.minX + 0.15; x < slab.maxX - 0.1; x += 0.4) {
    for (let z = slab.minZ + 0.15; z < slab.maxZ - 0.1; z += 0.4) s.cylinder(x, 0.05, z, 0.01, 0.01, 0.28, 4, "#8A6F5A");
  }
  // Valla perimetral con hueco de acceso en el frente.
  const fence = "#C9CED4";
  for (const side of SIDES) {
    const f = faceOf(r, side);
    if (side === b.front) {
      const gap = Math.min(0.7, f.len * 0.3);
      const a = (f.len - gap) / 2;
      faceBox(s, f, a / 2, -0.02, 0, a, 0.36, 0.025, fence);
      faceBox(s, f, f.len - a / 2, -0.02, 0, a, 0.36, 0.025, fence);
      faceBox(s, f, a / 2, -0.035, 0.3, a, 0.04, 0.01, "#F28C28");
      faceBox(s, f, f.len - a / 2, -0.035, 0.3, a, 0.04, 0.01, "#F28C28");
      // Balizas luminosas en la entrada.
      const [lx, lz] = onFace(f, a, -0.02);
      B.glow.box(lx, 0.4, lz, 0.04, 0.04, 0.04, "#FF9F43");
      const [rx, rz] = onFace(f, f.len - a, -0.02);
      B.glow.box(rx, 0.4, rz, 0.04, 0.04, 0.04, "#FF9F43");
    } else {
      faceBox(s, f, f.len / 2, -0.02, 0, f.len, 0.36, 0.025, fence);
      faceBox(s, f, f.len / 2, -0.035, 0.3, f.len, 0.04, 0.01, "#F28C28");
    }
  }
  // Caseta de obra, montón de arena, palés de ladrillo y una miniexcavadora.
  const f = faceOf(r, b.front);
  const [cx, cz] = onFace(f, 0.4, -0.3);
  s.boxOn(cx, 0, cz, 0.5, 0.32, 0.3, "#E9C46A", f.rot);
  facePanel(B.glass, faceOf({ minX: cx - 0.25, maxX: cx + 0.25, minZ: cz - 0.15, maxZ: cz + 0.15 }, "+z"), 0.12, 0.3, 0.14, 0.26, 0.006, "#5D7389");
  const [sx, sz] = onFace(f, f.len - 0.45, -depth(r) * 0.5 + 0.2);
  s.cylinder(sx, 0, sz, 0.03, 0.3, 0.22, 10, "#D8B878");
  const [px, pz] = onFace(f, f.len * 0.5, -0.25);
  s.boxOn(px, 0, pz, 0.26, 0.04, 0.2, "#A98B6A", f.rot);
  s.boxOn(px, 0.04, pz, 0.22, 0.14, 0.17, "#B5654A", f.rot);
  const [ex, ez] = onFace(f, f.len * 0.65, -depth(r) * 0.45);
  s.boxOn(ex, 0.03, ez, 0.3, 0.08, 0.2, "#4A4F57", f.rot);
  s.boxOn(ex, 0.11, ez, 0.24, 0.12, 0.18, "#F2B632", f.rot);
  s.boxOn(ex - 0.03, 0.23, ez, 0.12, 0.13, 0.15, "#F2B632", f.rot);
  tiltBox(s, ex + 0.16, 0.3, ez, f.rot, 0, 0.3, 0.05, 0.05, "#E0A020");
  // Conos.
  for (let k = 0; k < 4; k++) {
    const [kx, kz] = onFace(f, f.len * (0.3 + k * 0.13), 0.1 + random() * 0.05);
    s.cylinder(kx, 0, kz, 0.01, 0.045, 0.12, 8, "#F28C28");
    s.cylinder(kx, 0.05, kz, 0.03, 0.035, 0.025, 8, "#F4F4F4");
  }
}

/* ------------------------------------------------------------------ */
/* Ensamblado                                                           */
/* ------------------------------------------------------------------ */

export interface DecoBuildingsHandle {
  /** 0 = día, 1 = noche: ventanas y escaparates encendidos. */
  setNight(night: number): void;
}

/**
 * Construye todos los edificios de fondo. Los detalles sólidos se añaden al constructor `solid`
 * (lo vuelca quien llama) y los rótulos al `glow`; las fachadas con ventanas y los escaparates
 * se vuelcan aquí (una malla por estilo + una de vidrieras).
 */
export function buildDecoBuildings(kit: EnvKit, deco: readonly DecoBuilding[], solid: MergeBuilder, glow: MergeBuilder): DecoBuildingsHandle {
  const B: Builders = { walls: new Map(), solid, glass: new MergeBuilder(), glow };
  for (const b of deco) {
    const random = seededRandom(b.seed);
    const spec = ARCHETYPE_SPECS[b.archetype];
    const color = pick(spec.palette, random(), "#E8DCC4");
    switch (b.archetype) {
      case "shop":
        buildShop(B, b, random, color, false);
        break;
      case "cafe":
        buildShop(B, b, random, color, true);
        break;
      case "apartments":
        buildApartments(B, b, random, color, false);
        break;
      case "hotel":
        buildApartments(B, b, random, color, true);
        break;
      case "townhouse":
        buildTownhouses(B, b, random);
        break;
      case "office":
        buildOffice(B, b, random, color);
        break;
      case "artdeco":
        buildArtDeco(B, b, random, color);
        break;
      case "house":
        buildHouse(B, b, random, color);
        break;
      case "warehouse":
        buildWarehouse(B, b, random, color);
        break;
      case "cinema":
        buildCinema(B, b, random, color);
        break;
      case "garage":
        buildGarage(B, b, random, color);
        break;
      case "gas":
        buildGas(B, b, random);
        break;
      case "construction":
        buildConstruction(B, b, random);
        break;
    }
  }

  const wallMaterials: THREE.MeshLambertMaterial[] = [];
  for (const style of FACADE_STYLES) {
    const builder = B.walls.get(style);
    if (!builder || builder.isEmpty) continue;
    const { map, emissiveMap } = createFacadeTextures(style);
    kit.texture(map);
    kit.texture(emissiveMap);
    const material = kit.lambert("#FFFFFF", { map, emissiveMap, emissive: "#FFFFFF", emissiveIntensity: 0, vertexColors: true }, "soft");
    wallMaterials.push(material);
    kit.mesh(kit.geometry(builder.build()), material, { castShadow: true, name: `deco-walls-${style}` });
  }
  const glassMaterial = kit.lambert("#FFFFFF", { vertexColors: true, emissive: "#FFC98A", emissiveIntensity: 0 }, "soft");
  if (!B.glass.isEmpty) kit.mesh(kit.geometry(B.glass.build()), glassMaterial, { name: "deco-shopfronts" });

  return {
    setNight(night: number) {
      for (const m of wallMaterials) m.emissiveIntensity = 1.05 * night;
      glassMaterial.emissiveIntensity = 0.95 * night;
    },
  };
}
