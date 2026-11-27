// Fachadas de los edificios-servidor por estilo (T14): textura de día (material de la pared) y de
// noche (mapa emisivo: ventanas encendidas y la fachada al ~30 %, como el brillo de la Fase 1).
// Se pintan en canvas y se cachean por contenido en la caché de sprites.ts (se liberan con la
// escena). La cámara ve la cara interior de las paredes del fondo a través del corte abierto: el
// patrón de la fachada es lo que se lee en cada piso.
//
// Tamaños a ~48 px por unidad de mundo, para que las ventanas no se deformen entre paredes:
//   long   pared delantera/trasera (4,4 × 1,26)     short  izquierda (3,0 × 1,26)
//   right  derecha junto al ascensor (≈2 × 1,26)    lobby* vestíbulo (1,66 de alto)
import type * as THREE from "three";
import type { BuildingStyle, TimeOfDay } from "../../lib/types";
import { cachedCanvasTexture, mixHex, seededRandom } from "../sprites";

export type WallKind = "long" | "short" | "right" | "lobbyLong" | "lobbyShort";

interface WallDims {
  readonly w: number;
  readonly h: number;
  readonly lobby: boolean;
}

const DIMS: Readonly<Record<WallKind, WallDims>> = {
  long: { w: 212, h: 60, lobby: false },
  short: { w: 144, h: 60, lobby: false },
  right: { w: 96, h: 60, lobby: false },
  lobbyLong: { w: 212, h: 80, lobby: true },
  lobbyShort: { w: 144, h: 80, lobby: true },
};

/** Variantes del patrón de luces (cada piso usa una): las ventanas no se repiten entre pisos. */
export const LIGHT_VARIANTS = 4;

export interface FacadeColors {
  facade: string;
  accent: string;
  timeOfDay: TimeOfDay;
}

export interface WallTextures {
  map: THREE.Texture;
  lights: THREE.Texture;
}

type Mode = "day" | "night";

interface PaintArgs {
  c: CanvasRenderingContext2D;
  d: WallDims;
  colors: FacadeColors;
  mode: Mode;
  /** Azar determinista para las luces (depende de la variante). */
  lit: () => number;
  /** Azar determinista para el dibujo de día (no depende de la variante). */
  grain: () => number;
}

/* ------------------------------------------------------------------ */
/* Utilidades de pintado                                                */
/* ------------------------------------------------------------------ */

function rect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string): void {
  if (w <= 0 || h <= 0) return;
  c.fillStyle = color;
  c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
}

function vgrad(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, top: string, bottom: string): void {
  if (w <= 0 || h <= 0) return;
  const g = c.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, top);
  g.addColorStop(1, bottom);
  c.fillStyle = g;
  c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
}

/** Aclara (t > 0) u oscurece (t < 0) un color. */
export function shade(hex: string, t: number): string {
  return t >= 0 ? mixHex(hex, "#FFFFFF", t) : mixHex(hex, "#000000", -t);
}

/** Color de fondo nocturno: la fachada al 30 % (se sigue leyendo de noche y al alejar el zoom). */
function nightBase(day: string): string {
  return mixHex(day, "#000000", 0.7);
}

/** Reparte `n` huecos de ancho `w` en el ancho total con márgenes iguales. */
function bays(total: number, n: number, w: number): number[] {
  const gap = (total - n * w) / (n + 1);
  return Array.from({ length: n }, (_, i) => Math.round(gap + i * (w + gap)));
}

function pick<T>(random: () => number, list: readonly T[]): T {
  const v = list[Math.floor(random() * list.length)];
  return v ?? (list[0] as T);
}

/** Luz de una ventana: encendida (lit), a media luz (dim) o apagada. */
function lightOf(random: () => number, on: number, dim: number): "lit" | "dim" | "off" {
  const r = random();
  return r < on ? "lit" : r < on + dim ? "dim" : "off";
}

/* ------------------------------------------------------------------ */
/* Torre de cristal: muro cortina con montantes                         */
/* ------------------------------------------------------------------ */

function paintGlass({ c, d, colors, mode, lit, grain }: PaintArgs): void {
  const { w, h } = d;
  const mullion = mixHex("#C3CED9", colors.facade, 0.22);
  const spandrel = mixHex("#1A2433", colors.facade, 0.35);
  const top = d.lobby ? 6 : 4;
  const bottom = d.lobby ? 5 : 4;
  const n = Math.max(2, Math.round(w / 24));
  const pw = (w - (n + 1) * 2) / n;
  const transom = Math.round(h * (d.lobby ? 0.7 : 0.64));
  if (mode === "day") {
    rect(c, 0, 0, w, h, mullion);
    rect(c, 0, 0, w, top, spandrel);
    rect(c, 0, h - bottom, w, bottom, spandrel);
    for (let i = 0; i < n; i++) {
      const x = 2 + i * (pw + 2);
      vgrad(c, x, top, pw, h - top - bottom, mixHex("#A9CFEE", colors.facade, 0.2), mixHex("#3C6A93", colors.facade, 0.3));
      // Reflejo diagonal en algunos paneles.
      if (grain() < 0.55) {
        c.fillStyle = "rgba(255,255,255,0.16)";
        const rx = x + pw * (0.2 + grain() * 0.4);
        for (let y = top; y < h - bottom; y++) c.fillRect(Math.round(rx + (y - top) * 0.35), y, 3, 1);
      }
    }
    rect(c, 0, transom, w, 1, mullion);
    // Remate de la losa (canto metálico).
    rect(c, 0, top - 1, w, 1, shade(mullion, 0.25));
    return;
  }
  rect(c, 0, 0, w, h, nightBase(spandrel));
  for (let i = 0; i < n; i++) {
    const x = 2 + i * (pw + 2);
    const state = lightOf(lit, 0.62, 0.18);
    if (state === "off") {
      rect(c, x, top, pw, h - top - bottom, "#0C1724");
      continue;
    }
    const light = state === "lit" ? pick(lit, ["#E2F1FF", "#CFE6FF", "#F1F7FF", "#BFE3FF"]) : "#4B6580";
    // Oficina: más luz arriba (luminarias) que junto al suelo.
    vgrad(c, x, top, pw, h - top - bottom, light, shade(light, -0.35));
  }
  rect(c, 0, transom, w, 1, "#0B1320");
}

/* ------------------------------------------------------------------ */
/* Loft de ladrillo: ventanas recortadas con dintel y alféizar          */
/* ------------------------------------------------------------------ */

function paintBrick({ c, d, colors, mode, lit, grain }: PaintArgs): void {
  const { w, h } = d;
  const brick = mixHex("#A34D35", colors.facade, 0.3);
  const mortar = mixHex(brick, "#E9DCCB", 0.42);
  const stone = mixHex("#DCD3C4", colors.facade, 0.12);
  const frame = mixHex("#1F2B25", colors.accent, 0.12);
  const n = Math.max(1, Math.round(w / 53));
  const ww = d.lobby ? 22 : 16;
  const wh = Math.round(h * (d.lobby ? 0.6 : 0.56));
  const y0 = Math.round(h * (d.lobby ? 0.22 : 0.2));
  const xs = bays(w, n, ww);
  if (mode === "day") {
    rect(c, 0, 0, w, h, mortar);
    // Hiladas de 3 px + 1 de mortero, juntas a matajunta cada 8 px.
    for (let row = 0, y = 0; y < h; row++, y += 4) {
      const offset = row % 2 === 0 ? 0 : 4;
      for (let x = -offset; x < w; x += 8) rect(c, x, y, 7, 3, shade(brick, (grain() - 0.5) * 0.16));
    }
    if (d.lobby) {
      // Rótulo pintado y desvaído sobre el ladrillo (fantasma de un antiguo almacén).
      rect(c, 8, 4, w - 16, 7, mixHex(brick, colors.accent, 0.35));
      rect(c, 10, 6, w - 20, 3, mixHex(brick, "#F5EBDD", 0.45));
    }
    for (const x of xs) {
      rect(c, x - 2, y0 - 4, ww + 4, 3, stone); // dintel
      rect(c, x - 2, y0 + wh, ww + 4, 2, stone); // alféizar
      rect(c, x, y0, ww, wh, frame);
      // Cuarterones 2 × 3 con un reflejo.
      const pw = (ww - 3) / 2;
      const ph = (wh - 4) / 3;
      for (let col = 0; col < 2; col++) {
        for (let r = 0; r < 3; r++) {
          const px = x + 1 + col * (pw + 1);
          const py = y0 + 1 + r * (ph + 1);
          vgrad(c, px, py, pw, ph, mixHex("#56708A", colors.facade, 0.2), mixHex("#2B3A4B", colors.facade, 0.2));
          if (r === 0) rect(c, px + 1, py + 1, 1, Math.max(1, ph - 2), "rgba(255,255,255,0.28)");
        }
      }
    }
    return;
  }
  rect(c, 0, 0, w, h, nightBase(brick));
  for (const x of xs) {
    const state = lightOf(lit, 0.5, 0.2);
    rect(c, x, y0, ww, wh, "#0D1014");
    if (state === "off") continue;
    const light = state === "lit" ? pick(lit, ["#FFD089", "#FFC66E", "#FFE0A6"]) : "#6B4F2E";
    const pw = (ww - 3) / 2;
    const ph = (wh - 4) / 3;
    // Persianas: a veces la fila de arriba queda a oscuras.
    const blind = lit() < 0.35 ? 1 : 0;
    for (let col = 0; col < 2; col++) {
      for (let r = blind; r < 3; r++) rect(c, x + 1 + col * (pw + 1), y0 + 1 + r * (ph + 1), pw, ph, light);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Art déco: pilastras estriadas, ventanas altas y antepechos dorados   */
/* ------------------------------------------------------------------ */

function paintArtdeco({ c, d, colors, mode, lit }: PaintArgs): void {
  const { w, h } = d;
  const stone = mixHex("#D7C69C", colors.facade, 0.38);
  const gold = mixHex("#D9A92E", colors.accent, 0.18);
  const glass = mixHex("#1D2938", colors.facade, 0.25);
  const n = Math.max(2, Math.round(w / 30));
  const bay = w / n;
  const pier = 6;
  const winTop = Math.round(h * (d.lobby ? 0.18 : 0.13));
  const winBottom = Math.round(h * (d.lobby ? 0.8 : 0.72));
  const spandrelBottom = Math.round(h * 0.9);
  if (mode === "day") {
    rect(c, 0, 0, w, h, stone);
    // Friso superior en zigzag.
    rect(c, 0, 0, w, 4, shade(stone, -0.3));
    for (let x = 0; x < w; x += 6) {
      rect(c, x, 1, 3, 1, gold);
      rect(c, x + 3, 2, 3, 1, gold);
    }
    for (let i = 0; i < n; i++) {
      const bx = i * bay;
      // Pilastra estriada.
      rect(c, bx, 4, pier, h - 4, shade(stone, 0.12));
      rect(c, bx + 2, 4, 1, h - 4, shade(stone, -0.12));
      rect(c, bx + 4, 4, 1, h - 4, shade(stone, -0.08));
      const wx = bx + pier + 2;
      const ww = bay - pier - 4;
      rect(c, wx, winTop, ww, winBottom - winTop, glass);
      rect(c, wx, winTop + Math.round((winBottom - winTop) / 3), ww, 1, gold);
      rect(c, wx + Math.round(ww / 2), winTop, 1, winBottom - winTop, shade(glass, -0.3));
      // Antepecho con chevrón dorado.
      rect(c, wx, winBottom + 1, ww, spandrelBottom - winBottom - 1, shade(stone, -0.28));
      const cx = wx + ww / 2;
      for (let k = 0; k < 4; k++) {
        const y = winBottom + 2 + k;
        rect(c, cx - 4 + k, y, 1, 1, gold);
        rect(c, cx + 3 - k, y, 1, 1, gold);
      }
    }
    rect(c, w - pier, 4, pier, h - 4, shade(stone, 0.12));
    return;
  }
  rect(c, 0, 0, w, h, nightBase(stone));
  for (let i = 0; i < n; i++) {
    const bx = i * bay;
    const wx = bx + pier + 2;
    const ww = bay - pier - 4;
    const state = lightOf(lit, 0.58, 0.2);
    const light = state === "lit" ? pick(lit, ["#FFE3A3", "#FFD27F", "#FFF0C7"]) : state === "dim" ? "#6E5528" : "#0E1218";
    // A veces solo está encendida la parte alta (lámpara de techo).
    if (state === "lit" && lit() < 0.3) {
      rect(c, wx, winTop, ww, winBottom - winTop, "#0E1218");
      rect(c, wx, winTop, ww, Math.round((winBottom - winTop) * 0.45), light);
    } else {
      rect(c, wx, winTop, ww, winBottom - winTop, light);
    }
    // Los chevrones brillan un poco: el oro se lee de noche.
    const cx = wx + ww / 2;
    for (let k = 0; k < 4; k++) {
      rect(c, cx - 4 + k, winBottom + 2 + k, 1, 1, shade(gold, -0.4));
      rect(c, cx + 3 - k, winBottom + 2 + k, 1, 1, shade(gold, -0.4));
    }
  }
  for (let x = 0; x < w; x += 6) rect(c, x, 1, 3, 1, shade(gold, -0.45));
}

/* ------------------------------------------------------------------ */
/* Centro de datos: hormigón, rejillas de ventilación y ventanas rasgadas */
/* ------------------------------------------------------------------ */

function paintDatacenter({ c, d, colors, mode, lit }: PaintArgs): void {
  const { w, h } = d;
  const concrete = mixHex("#A6AEB6", colors.facade, 0.28);
  const n = Math.max(1, Math.round(w / 44));
  const bay = w / n;
  const louverTop = Math.round(h * (d.lobby ? 0.3 : 0.26));
  const louverBottom = Math.round(h * (d.lobby ? 0.66 : 0.64));
  const slotTop = Math.round(h * 0.08);
  const slotH = d.lobby ? 5 : 4;
  if (mode === "day") {
    rect(c, 0, 0, w, h, concrete);
    // Juntas de los paneles prefabricados y berenjenos.
    rect(c, 0, Math.round(h * 0.5), w, 1, shade(concrete, -0.16));
    rect(c, 0, Math.round(h * 0.86), w, 1, shade(concrete, -0.16));
    for (let i = 0; i <= n; i++) rect(c, Math.round(i * bay), 0, 1, h, shade(concrete, -0.2));
    for (let i = 0; i < n; i++) {
      const x = i * bay + 6;
      const lw = bay - 12;
      // Ventana rasgada alta.
      rect(c, x, slotTop, lw, slotH, mixHex("#1B2632", colors.facade, 0.2));
      rect(c, x, slotTop, lw, 1, shade(concrete, -0.35));
      // Rejilla de lamas.
      rect(c, x - 1, louverTop - 1, lw + 2, louverBottom - louverTop + 2, shade(concrete, -0.32));
      for (let y = louverTop; y < louverBottom; y += 3) {
        rect(c, x, y, lw, 2, shade(concrete, -0.06));
        rect(c, x, y + 2, lw, 1, shade(concrete, -0.5));
      }
      // Cajas de los LED de estado bajo la rejilla.
      for (let k = 0; k < 4; k++) rect(c, x + 2 + k * 4, louverBottom + 3, 2, 2, shade(concrete, -0.55));
    }
    return;
  }
  rect(c, 0, 0, w, h, nightBase(concrete));
  for (let i = 0; i < n; i++) {
    const x = i * bay + 6;
    const lw = bay - 12;
    const state = lightOf(lit, 0.72, 0.1);
    rect(c, x, slotTop, lw, slotH, state === "lit" ? pick(lit, ["#A5D8FF", "#C7E7FF", "#8EC5FF"]) : state === "dim" ? "#2C4A66" : "#0A1118");
    for (let y = louverTop; y < louverBottom; y += 3) rect(c, x, y, lw, 1, "#14263A");
    // LED de estado en frío (nunca rojo, ámbar ni verde: son los colores de la baliza).
    for (let k = 0; k < 4; k++) {
      if (lit() < 0.7) rect(c, x + 2 + k * 4, louverBottom + 3, 2, 2, pick(lit, ["#67E8F9", "#60A5FA", "#E0F2FE", "#A5B4FC"]));
    }
  }
}

/* ------------------------------------------------------------------ */
/* Neón: paneles oscuros, ventanas corridas y tubos de color            */
/* ------------------------------------------------------------------ */

function paintNeon({ c, d, colors, mode, lit }: PaintArgs): void {
  const { w, h } = d;
  const panel = mixHex("#1D1932", colors.facade, 0.35);
  const accent = colors.accent;
  const n = Math.max(2, Math.round(w / 36));
  const bay = w / n;
  const bands: readonly (readonly [number, number])[] = d.lobby
    ? [[0.2, 0.72]]
    : [
        [0.16, 0.42],
        [0.5, 0.78],
      ];
  if (mode === "day") {
    rect(c, 0, 0, w, h, panel);
    for (let i = 0; i <= n; i++) rect(c, Math.round(i * bay), 0, 1, h, shade(panel, 0.1));
    for (const [a, b] of bands) {
      const y = Math.round(h * a);
      const bh = Math.round(h * (b - a));
      vgrad(c, 2, y, w - 4, bh, mixHex("#3A2F66", accent, 0.2), mixHex("#191433", accent, 0.1));
      for (let i = 1; i < n; i++) rect(c, Math.round(i * bay), y, 1, bh, shade(panel, -0.3));
      rect(c, 2, y, w - 4, 1, mixHex(accent, "#FFFFFF", 0.4));
    }
    // Tubos de neón pintados (apagados de día: color de acento apagado).
    rect(c, 0, Math.round(h * 0.08), w, 1, mixHex(accent, panel, 0.35));
    rect(c, 0, Math.round(h * 0.9), w, 1, mixHex(accent, panel, 0.35));
    return;
  }
  rect(c, 0, 0, w, h, mixHex(panel, "#000000", 0.75));
  const palette = [mixHex(accent, "#FFFFFF", 0.35), "#7DE3F4", "#C4B5FD", "#F0ABFC", "#A5B4FC"];
  for (const [a, b] of bands) {
    const y = Math.round(h * a);
    const bh = Math.round(h * (b - a));
    for (let i = 0; i < n; i++) {
      const x = Math.round(i * bay) + 1;
      const state = lightOf(lit, 0.68, 0.14);
      const color = state === "lit" ? pick(lit, palette) : state === "dim" ? "#3B2A55" : "#0A0814";
      vgrad(c, x + 1, y, bay - 3, bh, color, shade(color, -0.4));
    }
  }
  // Los tubos brillan de noche con el color de acento.
  rect(c, 0, Math.round(h * 0.08), w, 1, accent);
  rect(c, 0, Math.round(h * 0.9), w, 1, accent);
}

/* ------------------------------------------------------------------ */
/* Ecológico: listones de madera, grandes ventanales y plantas          */
/* ------------------------------------------------------------------ */

function paintEco({ c, d, colors, mode, lit, grain }: PaintArgs): void {
  const { w, h } = d;
  const timber = mixHex("#B27B48", colors.facade, 0.28);
  const n = Math.max(1, Math.round(w / 70));
  const ww = Math.round((w / n) * 0.62);
  const xs = bays(w, n, ww);
  const top = Math.round(h * (d.lobby ? 0.14 : 0.12));
  const bottom = Math.round(h * (d.lobby ? 0.82 : 0.76));
  const leaves = ["#4E8A3A", "#68A34A", "#3B6E2D", "#7DB65A"];
  if (mode === "day") {
    rect(c, 0, 0, w, h, shade(timber, -0.5));
    // Listones verticales: 3 px de madera + 1 px de junta.
    for (let x = 0; x < w; x += 4) rect(c, x, 0, 3, h, shade(timber, (grain() - 0.5) * 0.18));
    for (const x of xs) {
      rect(c, x - 2, top - 2, ww + 4, bottom - top + 4, mixHex("#EAE1CC", colors.facade, 0.1));
      vgrad(c, x, top, ww, bottom - top, mixHex("#8FB9B5", colors.facade, 0.18), mixHex("#3E6464", colors.facade, 0.2));
      rect(c, x + Math.round(ww / 2), top, 1, bottom - top, mixHex("#EAE1CC", colors.facade, 0.1));
      c.fillStyle = "rgba(255,255,255,0.18)";
      for (let y = top; y < bottom; y++) c.fillRect(Math.round(x + 4 + (y - top) * 0.4), y, 2, 1);
      // Jardinera en el alféizar con plantas que asoman sobre el vidrio.
      rect(c, x - 2, bottom + 2, ww + 4, 4, shade(timber, -0.45));
      for (let k = 0; k < ww; k += 3) {
        const lh = 2 + Math.floor(grain() * 5);
        rect(c, x + k, bottom + 2 - lh, 3, lh, pick(grain, leaves));
      }
    }
    // Hiedra que cuelga del canto superior.
    for (let x = 0; x < w; x += 2) {
      if (grain() < 0.4) rect(c, x, 0, 2, 1 + Math.floor(grain() * 4), pick(grain, leaves));
    }
    return;
  }
  rect(c, 0, 0, w, h, nightBase(timber));
  for (const x of xs) {
    const state = lightOf(lit, 0.6, 0.18);
    const light = state === "lit" ? pick(lit, ["#FFE3B0", "#FFD79A", "#FFF0D2"]) : state === "dim" ? "#5E4A2C" : "#0C1210";
    vgrad(c, x, top, ww, bottom - top, light, shade(light, -0.3));
    // Siluetas de las plantas contra la luz.
    for (let k = 0; k < ww; k += 3) {
      const lh = 2 + Math.floor(lit() * 6);
      rect(c, x + k, bottom - lh, 3, lh, "#0B120C");
    }
  }
}

/* ------------------------------------------------------------------ */
/* Clásico: sillería, pilastras y ventanas de medio punto               */
/* ------------------------------------------------------------------ */

/** Ventana de medio punto pixelada (rectángulo + semicírculo). */
function arch(c: CanvasRenderingContext2D, x: number, top: number, w: number, bottom: number, color: string): void {
  const r = w / 2;
  for (let y = 0; y < r; y++) {
    const dy = r - y - 0.5;
    const half = Math.sqrt(Math.max(0, r * r - dy * dy));
    rect(c, x + r - half, top + y, half * 2, 1, color);
  }
  rect(c, x, top + r, w, bottom - top - r, color);
}

function paintClassic({ c, d, colors, mode, lit }: PaintArgs): void {
  const { w, h } = d;
  const stone = mixHex("#E5D9C3", colors.facade, 0.3);
  const n = Math.max(1, Math.round(w / 50));
  const ww = d.lobby ? 20 : 14;
  const xs = bays(w, n, ww);
  const top = Math.round(h * (d.lobby ? 0.2 : 0.2));
  const bottom = Math.round(h * (d.lobby ? 0.84 : 0.78));
  if (mode === "day") {
    rect(c, 0, 0, w, h, stone);
    // Sillería: hiladas de 7 px con llagas a matajunta (más marcadas en el almohadillado del vestíbulo).
    const joint = shade(stone, d.lobby ? -0.22 : -0.1);
    for (let row = 0, y = 6; y < h; row++, y += 7) {
      rect(c, 0, y, w, 1, joint);
      for (let x = row % 2 === 0 ? 0 : 7; x < w; x += 14) rect(c, x, y - 6, 1, 6, joint);
    }
    // Pilastras con capitel entre ventanas.
    const step = w / n;
    for (let i = 0; i <= n; i++) {
      const px = Math.round(i * step) - 3;
      rect(c, px, 3, 6, h - 3, shade(stone, 0.1));
      rect(c, px - 1, 3, 8, 3, shade(stone, 0.18));
      rect(c, px + 5, 3, 1, h - 3, shade(stone, -0.12));
    }
    // Cornisa del piso.
    rect(c, 0, 0, w, 3, shade(stone, -0.18));
    for (const x of xs) {
      arch(c, x - 2, top - 2, ww + 4, bottom + 1, shade(stone, 0.16)); // jambas y rosca
      arch(c, x, top, ww, bottom, mixHex("#2C394C", colors.facade, 0.2));
      rect(c, x + Math.round(ww / 2), top + 1, 1, bottom - top - 1, shade(stone, 0.05)); // parteluz
      rect(c, x, top + Math.round(ww / 2) + 1, ww, 1, shade(stone, 0.05)); // imposta
      rect(c, x + Math.round(ww / 2) - 1, top - 4, 3, 4, shade(stone, 0.28)); // clave
      rect(c, x - 3, bottom + 1, ww + 6, 2, shade(stone, 0.2)); // alféizar
      rect(c, x + 2, top + 4, 1, Math.max(1, bottom - top - 8), "rgba(255,255,255,0.22)");
    }
    return;
  }
  rect(c, 0, 0, w, h, nightBase(stone));
  for (const x of xs) {
    const state = lightOf(lit, 0.6, 0.18);
    const light = state === "lit" ? pick(lit, ["#FFD9A0", "#FFE6B8", "#FFCB84"]) : state === "dim" ? "#634A2B" : "#0E1117";
    arch(c, x, top, ww, bottom, light);
    // Visillos: a veces solo luce el medio punto.
    if (state === "lit" && lit() < 0.3) rect(c, x, top + Math.round(ww / 2) + 2, ww, bottom - top - Math.round(ww / 2) - 2, shade(light, -0.55));
    rect(c, x + Math.round(ww / 2), top + 1, 1, bottom - top - 1, "#1A1512");
  }
}

const PAINTERS: Readonly<Record<BuildingStyle, (args: PaintArgs) => void>> = {
  glass: paintGlass,
  brick: paintBrick,
  artdeco: paintArtdeco,
  datacenter: paintDatacenter,
  neon: paintNeon,
  eco: paintEco,
  classic: paintClassic,
};

/* ------------------------------------------------------------------ */
/* Texturas cacheadas                                                   */
/* ------------------------------------------------------------------ */

function paint(style: BuildingStyle, kind: WallKind, colors: FacadeColors, mode: Mode, variant: number): HTMLCanvasElement {
  const d = DIMS[kind];
  const canvas = document.createElement("canvas");
  canvas.width = d.w;
  canvas.height = d.h;
  const c = canvas.getContext("2d");
  if (!c) throw new Error("Canvas 2D no disponible");
  // Semillas fijas por estilo/tipo de pared: el dibujo no cambia entre recargas.
  const base = (BUILDING_STYLE_SEEDS[style] * 31 + kind.length * 7 + d.w) >>> 0;
  PAINTERS[style]({
    c,
    d,
    colors,
    mode,
    lit: seededRandom(base * 13 + variant * 977 + 5),
    grain: seededRandom(base * 7 + 3),
  });
  return canvas;
}

const BUILDING_STYLE_SEEDS: Readonly<Record<BuildingStyle, number>> = {
  glass: 11,
  brick: 23,
  artdeco: 37,
  datacenter: 41,
  neon: 53,
  eco: 67,
  classic: 79,
};

/**
 * Texturas de una pared: mapa de día (compartido por todas las variantes) y luces de noche de la
 * variante indicada. Mipmaps + filtro lineal al alejar (sin aliasing), píxel nítido al acercar.
 */
export function wallTextures(style: BuildingStyle, kind: WallKind, colors: FacadeColors, variant: number): WallTextures {
  const v = ((variant % LIGHT_VARIANTS) + LIGHT_VARIANTS) % LIGHT_VARIANTS;
  const key = `t14-wall:${style}:${kind}:${colors.facade}:${colors.accent}:${colors.timeOfDay}`;
  return {
    map: cachedCanvasTexture(`${key}:day`, () => paint(style, kind, colors, "day", 0)),
    lights: cachedCanvasTexture(`${key}:night:${v}`, () => paint(style, kind, colors, "night", v)),
  };
}
