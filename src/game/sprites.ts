// Texturas procedurales en canvas: personajes pixel art, paredes con ventanas,
// rejilla del suelo, rótulos y halos. Todo se dibuja en tiempo de ejecución, sin assets.
// Las funciones de dibujo son puras (canvas → píxeles); las de textura cachean el resultado.
import * as THREE from "three";
import type { AgentState, SpritePaletteName, TimeOfDay } from "../lib/types";
import { AGENT_STATES, SPRITE_PALETTES } from "../lib/types";

/* ------------------------------------------------------------------ */
/* Paletas y animaciones (docs/IMPLEMENTATION.md §6)                    */
/* ------------------------------------------------------------------ */

export interface SpritePalette {
  skin: string;
  hair: string;
  shirt: string;
  accent: string;
  pants: string;
  shoe: string;
}

/** Tamaño de un frame en píxeles y punto de anclaje (los pies). */
export const SPRITE_TILE = { width: 16, height: 24 } as const;
export const SPRITE_ANCHOR = { x: 8, y: 24 } as const;

/** Paletas del pack "core". cobalt es la de referencia del documento; el resto, camisas muy distintas (RF-04). */
export const PALETTES: Record<SpritePaletteName, SpritePalette> = {
  cobalt: { skin: "#F3C9A5", hair: "#111827", shirt: "#2563EB", accent: "#93C5FD", pants: "#1E293B", shoe: "#0B1220" },
  ember: { skin: "#E0AC8A", hair: "#7C2D12", shirt: "#DC2626", accent: "#FCA5A5", pants: "#292524", shoe: "#0B1220" },
  moss: { skin: "#C68B63", hair: "#3F2A14", shirt: "#16A34A", accent: "#BBF7D0", pants: "#1F2937", shoe: "#0B1220" },
  violet: { skin: "#F3C9A5", hair: "#E7E5E4", shirt: "#7C3AED", accent: "#DDD6FE", pants: "#1E1B4B", shoe: "#0B1220" },
  amber: { skin: "#8D5A3B", hair: "#1C1917", shirt: "#F59E0B", accent: "#FEF3C7", pants: "#374151", shoe: "#0B1220" },
  rose: { skin: "#F1C27D", hair: "#4A1D1F", shirt: "#DB2777", accent: "#FBCFE8", pants: "#312E81", shoe: "#0B1220" },
  teal: { skin: "#E8B894", hair: "#FDE68A", shirt: "#0D9488", accent: "#99F6E4", pants: "#134E4A", shoe: "#0B1220" },
  slate: { skin: "#D8A47F", hair: "#EA580C", shirt: "#475569", accent: "#F8FAFC", pants: "#0F172A", shoe: "#0B1220" },
};

export interface AnimationInfo {
  row: number;
  frames: number;
  fps: number;
}

export const ANIMATIONS: Record<AgentState, AnimationInfo> = {
  idle: { row: 0, frames: 2, fps: 2 },
  working: { row: 1, frames: 4, fps: 6 },
  thinking: { row: 2, frames: 4, fps: 4 },
  error: { row: 3, frames: 2, fps: 6 },
  offline: { row: 4, frames: 1, fps: 1 },
};

/** Colores de los efectos (puntos de pensamiento, alerta, sueño). */
const FX_THINK = "#E2E8F0";
const FX_ERROR = "#F87171";
const FX_SLEEP = "#94A3B8";

/* ------------------------------------------------------------------ */
/* Utilidades de color                                                  */
/* ------------------------------------------------------------------ */

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const value = Number.parseInt(clean.length === 3 ? clean.replace(/(.)/g, "$1$1") : clean, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const to = (n: number): string => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`;
}

/** Mezcla lineal entre dos colores hex (t = 0 → a, t = 1 → b). */
export function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex(ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t);
}

/** Desatura un color hacia su gris de luminancia (para agentes offline). */
function desaturate(hex: string, amount: number, dim: number): string {
  const [r, g, b] = hexToRgb(hex);
  const grey = 0.299 * r + 0.587 * g + 0.114 * b;
  const mix = (c: number): number => (c + (grey - c) * amount) * dim;
  return rgbToHex(mix(r), mix(g), mix(b));
}

function offlinePalette(p: SpritePalette): SpritePalette {
  return {
    skin: desaturate(p.skin, 0.7, 0.85),
    hair: desaturate(p.hair, 0.7, 0.85),
    shirt: desaturate(p.shirt, 0.7, 0.85),
    accent: desaturate(p.accent, 0.7, 0.85),
    pants: desaturate(p.pants, 0.7, 0.85),
    shoe: p.shoe,
  };
}

/* ------------------------------------------------------------------ */
/* Dibujo del personaje: rejilla 16×24 + contorno automático            */
/* ------------------------------------------------------------------ */

type Cell = string | null;

/** Rejilla de píxeles: `body` recibe contorno; `fx` (efectos) no. */
interface PixelGrid {
  body: Cell[];
  fx: Cell[];
}

function createGrid(): PixelGrid {
  const size = SPRITE_TILE.width * SPRITE_TILE.height;
  return { body: new Array<Cell>(size).fill(null), fx: new Array<Cell>(size).fill(null) };
}

function rect(layer: Cell[], x: number, y: number, w: number, h: number, color: string): void {
  for (let j = y; j < y + h; j++) {
    for (let i = x; i < x + w; i++) {
      if (i < 0 || j < 0 || i >= SPRITE_TILE.width || j >= SPRITE_TILE.height) continue;
      layer[j * SPRITE_TILE.width + i] = color;
    }
  }
}

/** Dibuja cabeza + torso + brazos + piernas según el estado y el frame. */
function composeCharacter(grid: PixelGrid, p: SpritePalette, state: AgentState, frame: number): void {
  const b = grid.body;
  // Desplazamiento vertical del tronco superior (respiración / cabeceo).
  let lift = 0;
  if (state === "idle") lift = frame % 2;
  if (state === "working") lift = frame % 2 === 0 ? 0 : 1;
  if (state === "offline") lift = 1;

  // Piernas y zapatos (fijos: anclan los pies en la fila 23).
  rect(b, 5, 17, 3, 4, p.pants);
  rect(b, 8, 17, 3, 4, p.pants);
  rect(b, 4, 21, 4, 2, p.shoe);
  rect(b, 8, 21, 4, 2, p.shoe);

  const y0 = lift; // origen del tronco superior
  // Torso y cuello.
  rect(b, 4, 11 + y0, 8, 6 - y0, p.shirt);
  rect(b, 7, 10 + y0, 2, 1, p.skin);
  rect(b, 7, 11 + y0, 2, 1, p.accent); // cuello de la camisa
  rect(b, 5, 16, 6, 1, p.pants); // cinturón
  // Cabeza.
  rect(b, 5, 4 + y0, 6, 6, p.skin);
  rect(b, 5, 3 + y0, 6, 2, p.hair);
  rect(b, 5, 5 + y0, 1, 2, p.hair);
  rect(b, 10, 5 + y0, 1, 1, p.hair);

  // Ojos.
  if (state === "offline") {
    rect(b, 6, 7 + y0, 2, 1, p.hair);
    rect(b, 9, 7 + y0, 2, 1, p.hair);
  } else {
    rect(b, 6, 7 + y0, 1, 1, p.hair);
    rect(b, 9, 7 + y0, 1, 1, p.hair);
  }
  if (state === "error") rect(b, 7, 9 + y0, 2, 1, p.shoe); // boca abierta

  // Brazos según el estado.
  switch (state) {
    case "working": {
      // Brazos al frente sobre un portátil; las manos alternan (tecleo).
      rect(b, 3, 12 + y0, 1, 3, p.shirt);
      rect(b, 12, 12 + y0, 1, 3, p.shirt);
      rect(b, 4, 15, 8, 2, p.accent); // portátil
      const left = frame % 2 === 0 ? 5 : 6;
      const right = Math.floor(frame / 2) % 2 === 0 ? 10 : 9;
      rect(b, left, 14, 1, 1, p.skin);
      rect(b, right, 14, 1, 1, p.skin);
      break;
    }
    case "thinking": {
      // Mano en la barbilla.
      rect(b, 3, 12 + y0, 1, 4, p.shirt);
      rect(b, 3, 16, 1, 1, p.skin);
      rect(b, 12, 11 + y0, 1, 3, p.shirt);
      rect(b, 11, 10 + y0, 1, 1, p.skin);
      break;
    }
    case "error": {
      // Brazos en alto (pánico); las manos suben y bajan.
      const up = frame % 2;
      rect(b, 3, 8 + y0 - up, 1, 4 + up, p.shirt);
      rect(b, 12, 8 + y0 - up, 1, 4 + up, p.shirt);
      rect(b, 3, 7 + y0 - up, 1, 1, p.skin);
      rect(b, 12, 7 + y0 - up, 1, 1, p.skin);
      break;
    }
    default: {
      // idle / offline: brazos colgando.
      rect(b, 3, 12 + y0, 1, 4 - y0, p.shirt);
      rect(b, 12, 12 + y0, 1, 4 - y0, p.shirt);
      rect(b, 3, 16, 1, 1, p.skin);
      rect(b, 12, 16, 1, 1, p.skin);
    }
  }

  // Efectos (sin contorno), siempre visibles en el frame 0 para comunicar el estado sin animación.
  const fx = grid.fx;
  if (state === "thinking") {
    const dots = [1, 2, 3, 2][frame % 4] ?? 1;
    for (let i = 0; i < dots; i++) rect(fx, 8 + i * 3, 0, 2, 2, FX_THINK);
  } else if (state === "error" && frame % 2 === 0) {
    rect(fx, 13, 0, 2, 4, FX_ERROR);
    rect(fx, 13, 5, 2, 1, FX_ERROR);
  } else if (state === "offline") {
    rect(fx, 12, 0, 3, 1, FX_SLEEP);
    rect(fx, 13, 1, 1, 1, FX_SLEEP);
    rect(fx, 12, 2, 3, 1, FX_SLEEP);
  }
}

/** Contorno de 1 px (color de zapato) alrededor de la silueta del cuerpo. */
function outline(grid: PixelGrid, color: string): Cell[] {
  const { width, height } = SPRITE_TILE;
  const out = grid.body.slice();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (grid.body[i] !== null) continue;
      const n =
        (x > 0 && grid.body[i - 1] !== null) ||
        (x < width - 1 && grid.body[i + 1] !== null) ||
        (y > 0 && grid.body[i - width] !== null) ||
        (y < height - 1 && grid.body[i + width] !== null);
      if (n) out[i] = color;
    }
  }
  return out;
}

/**
 * Dibuja un frame de 16×24 en (ox, oy) del contexto. Función pura respecto al canvas:
 * máximo 7 colores visibles (6 de la paleta + 1 de efecto), fondo transparente.
 */
export function drawAgentFrame(
  ctx: CanvasRenderingContext2D,
  palette: SpritePalette,
  state: AgentState,
  frame: number,
  ox = 0,
  oy = 0,
): void {
  const p = state === "offline" ? offlinePalette(palette) : palette;
  const grid = createGrid();
  composeCharacter(grid, p, state, frame);
  const pixels = outline(grid, p.shoe);
  const { width, height } = SPRITE_TILE;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const color = grid.fx[i] ?? pixels[i] ?? null;
      if (color === null) continue;
      ctx.fillStyle = color;
      ctx.fillRect(ox + x, oy + y, 1, 1);
    }
  }
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function get2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D no disponible");
  return ctx;
}

/** Tira horizontal con todos los frames de un estado (16·frames × 24). */
export function createAgentSheetCanvas(paletteName: SpritePaletteName, state: AgentState): HTMLCanvasElement {
  const { frames } = ANIMATIONS[state];
  const canvas = makeCanvas(SPRITE_TILE.width * frames, SPRITE_TILE.height);
  const ctx = get2d(canvas);
  for (let f = 0; f < frames; f++) drawAgentFrame(ctx, PALETTES[paletteName], state, f, f * SPRITE_TILE.width, 0);
  return canvas;
}

/** Atlas completo del pack: una fila por estado (orden de ANIMATIONS.row), 4 columnas. */
export function createAgentAtlasCanvas(paletteName: SpritePaletteName): HTMLCanvasElement {
  const canvas = makeCanvas(SPRITE_TILE.width * 4, SPRITE_TILE.height * AGENT_STATES.length);
  const ctx = get2d(canvas);
  for (const state of AGENT_STATES) {
    const anim = ANIMATIONS[state];
    for (let f = 0; f < anim.frames; f++) {
      drawAgentFrame(ctx, PALETTES[paletteName], state, f, f * SPRITE_TILE.width, anim.row * SPRITE_TILE.height);
    }
  }
  return canvas;
}

/* ------------------------------------------------------------------ */
/* Pared con ventanas, suelo, rótulos, halo                             */
/* ------------------------------------------------------------------ */

/** PRNG determinista (mulberry32) para que las ventanas no parpadeen entre renders. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface WindowTextureOptions {
  facadeColor: string;
  accentColor: string;
  timeOfDay: TimeOfDay;
  /** Variante (0..n) para que cada piso tenga un patrón distinto de luces. */
  seed: number;
}

/** Pared trasera: fachada con una fila de ventanas encendidas (128×64, pixelado). */
export function createWindowCanvas(opts: WindowTextureOptions): HTMLCanvasElement {
  const canvas = makeCanvas(128, 64);
  const ctx = get2d(canvas);
  const random = rng(opts.seed * 7919 + 17);
  const night = opts.timeOfDay === "night";
  ctx.fillStyle = opts.facadeColor;
  ctx.fillRect(0, 0, 128, 64);
  // Zócalo y cornisa en tono más oscuro.
  ctx.fillStyle = mixHex(opts.facadeColor, "#000000", 0.35);
  ctx.fillRect(0, 56, 128, 8);
  ctx.fillRect(0, 0, 128, 4);
  // Juntas de paneles.
  ctx.fillStyle = mixHex(opts.facadeColor, "#000000", 0.18);
  for (let x = 0; x < 128; x += 32) ctx.fillRect(x, 4, 1, 52);

  const cols = 6;
  const winW = 14;
  const gap = (128 - cols * winW) / (cols + 1);
  for (let c = 0; c < cols; c++) {
    const x = Math.round(gap + c * (winW + gap));
    const roll = random();
    let glass: string;
    if (roll < 0.55) glass = night ? "#FDE68A" : "#BFDBFE";
    else if (roll < 0.75) glass = mixHex(opts.accentColor, "#FFFFFF", 0.35);
    else glass = night ? "#1E293B" : "#64748B";
    // Marco.
    ctx.fillStyle = mixHex(opts.facadeColor, "#000000", 0.45);
    ctx.fillRect(x - 1, 11, winW + 2, 34);
    ctx.fillStyle = glass;
    ctx.fillRect(x, 12, winW, 32);
    // Travesaño y reflejo.
    ctx.fillStyle = mixHex(opts.facadeColor, "#000000", 0.45);
    ctx.fillRect(x, 27, winW, 1);
    ctx.fillStyle = "rgba(255,255,255,0.35)";
    ctx.fillRect(x + 2, 14, 2, 10);
  }
  return canvas;
}

/** Celda del suelo: azul noche con línea sutil en el borde (se repite en el plano). */
export function createGroundCanvas(): HTMLCanvasElement {
  const canvas = makeCanvas(64, 64);
  const ctx = get2d(canvas);
  ctx.fillStyle = "#0E1729";
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = "#16223A";
  ctx.fillRect(0, 0, 64, 2);
  ctx.fillRect(0, 0, 2, 64);
  ctx.fillStyle = "#121D33";
  ctx.fillRect(31, 0, 1, 64);
  ctx.fillRect(0, 31, 64, 1);
  return canvas;
}

export interface LabelLine {
  text: string;
  color: string;
  /** Tamaño de letra en píxeles lógicos. */
  size: number;
  bold?: boolean;
}

export interface LabelCanvas {
  canvas: HTMLCanvasElement;
  /** Tamaño lógico (sin el factor de resolución) para calcular la escala en mundo. */
  width: number;
  height: number;
}

export const LABEL_FONT = 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace';
const LABEL_RES = 3; // factor de resolución del canvas para que el texto sea nítido con zoom

function fontFor(line: LabelLine): string {
  return `${line.bold === true ? "700 " : "500 "}${line.size}px ${LABEL_FONT}`;
}

/**
 * Rótulo flotante: el canvas se dimensiona a partir de measureText de cada línea,
 * así el texto nunca se corta (RF-02).
 */
export function createLabelCanvas(lines: readonly LabelLine[], borderColor: string): LabelCanvas {
  const padX = 10;
  const padY = 7;
  const gap = 3;
  const probe = get2d(makeCanvas(1, 1));
  let textW = 0;
  let textH = 0;
  for (const line of lines) {
    probe.font = fontFor(line);
    textW = Math.max(textW, probe.measureText(line.text).width);
    textH += line.size * 1.15;
  }
  textH += gap * Math.max(0, lines.length - 1);
  const width = Math.ceil(textW + padX * 2 + 2);
  const height = Math.ceil(textH + padY * 2);
  const canvas = makeCanvas(width * LABEL_RES, height * LABEL_RES);
  const ctx = get2d(canvas);
  ctx.scale(LABEL_RES, LABEL_RES);
  // Fondo panel + borde de 1 px en el color de acento.
  ctx.fillStyle = "rgba(15, 26, 46, 0.92)";
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, width - 1, height - 1);
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  let y = padY;
  for (const line of lines) {
    ctx.font = fontFor(line);
    ctx.fillStyle = line.color;
    ctx.fillText(line.text, width / 2, y + line.size * 0.05);
    y += line.size * 1.15 + gap;
  }
  return { canvas, width, height };
}

/** Halo radial blanco (se tiñe con el color del material). */
export function createGlowCanvas(): HTMLCanvasElement {
  const canvas = makeCanvas(64, 64);
  const ctx = get2d(canvas);
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.35, "rgba(255,255,255,0.45)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return canvas;
}

/* ------------------------------------------------------------------ */
/* Texturas Three.js cacheadas                                          */
/* ------------------------------------------------------------------ */

const textureCache = new Map<string, THREE.Texture>();

function cached<T extends THREE.Texture>(key: string, build: () => T): T {
  const hit = textureCache.get(key);
  if (hit) return hit as T;
  const texture = build();
  textureCache.set(key, texture);
  return texture;
}

function pixelTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  return texture;
}

/** Tira de frames de un estado; para animar, clona la textura y mueve offset.x (comparte la imagen en GPU). */
export function createAgentTexture(paletteName: SpritePaletteName, state: AgentState): THREE.CanvasTexture {
  return cached(`agent:${paletteName}:${state}`, () => pixelTexture(createAgentSheetCanvas(paletteName, state)));
}

export function createWindowTexture(opts: WindowTextureOptions): THREE.CanvasTexture {
  const key = `win:${opts.facadeColor}:${opts.accentColor}:${opts.timeOfDay}:${opts.seed}`;
  return cached(key, () => pixelTexture(createWindowCanvas(opts)));
}

export function createGroundTexture(repeat: number): THREE.CanvasTexture {
  return cached(`ground:${repeat}`, () => {
    const texture = pixelTexture(createGroundCanvas());
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(repeat, repeat);
    // El suelo se ve muy oblicuo: mipmaps + anisotropía evitan el moiré de la rejilla.
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = 8;
    return texture;
  });
}

export interface LabelTexture {
  texture: THREE.CanvasTexture;
  /** Tamaño lógico en píxeles del rótulo. */
  width: number;
  height: number;
}

const labelCache = new Map<string, LabelTexture>();

export function createLabelTexture(lines: readonly LabelLine[], borderColor: string): LabelTexture {
  const key = `label:${borderColor}:${lines.map((l) => `${l.text}|${l.color}|${l.size}|${l.bold === true ? 1 : 0}`).join("§")}`;
  const hit = labelCache.get(key);
  if (hit) return hit;
  const { canvas, width, height } = createLabelCanvas(lines, borderColor);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  const entry: LabelTexture = { texture, width, height };
  labelCache.set(key, entry);
  textureCache.set(key, texture);
  return entry;
}

export function createGlowTexture(): THREE.CanvasTexture {
  return cached("glow", () => {
    const texture = new THREE.CanvasTexture(createGlowCanvas());
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  });
}

/** Libera todas las texturas cacheadas (lo llama la escena al destruirse). */
export function clearTextureCache(): void {
  for (const texture of textureCache.values()) texture.dispose();
  textureCache.clear();
  labelCache.clear();
}

/** Listas re-exportadas para el sprite lab. */
export { AGENT_STATES, SPRITE_PALETTES };
