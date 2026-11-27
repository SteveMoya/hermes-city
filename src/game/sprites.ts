// Texturas procedurales en canvas: personajes pixel art, paredes con ventanas,
// rejilla del suelo, rótulos y halos. Todo se dibuja en tiempo de ejecución, sin assets.
// Los píxeles de los personajes salen de ./sprite-catalog (puro, probado en Node); aquí se
// pintan en canvas y se convierten en texturas Three.js cacheadas.
import * as THREE from "three";
import type { AgentState, SpritePaletteName, TimeOfDay } from "../lib/types";
import { AGENT_STATES, SPRITE_PALETTES } from "../lib/types";
import {
  ANIMATIONS,
  CHARACTER_ACTIONS,
  PALETTES,
  SPRITE_TILE,
  composeAgentPixels,
  composeCharacterPixels,
  lookKey,
  mirrorPixels,
  mixHex,
  seededRandom,
} from "./sprite-catalog";
import type { CharacterAction, CharacterFacing, CharacterLook, PixelCell, SpritePalette } from "./sprite-catalog";

// Catálogo completo (SPRITE_TILE, PALETTES, ANIMATIONS, mixHex, acciones, looks…) re-exportado:
// los consumidores existentes siguen importando lo mismo desde "./sprites".
export * from "./sprite-catalog";

/* ------------------------------------------------------------------ */
/* Pintado de personajes en canvas                                      */
/* ------------------------------------------------------------------ */

/** Vuelca una rejilla 16×24 de píxeles en (ox, oy); null = transparente. */
function paintPixels(ctx: CanvasRenderingContext2D, cells: readonly PixelCell[], ox: number, oy: number): void {
  const { width, height } = SPRITE_TILE;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = cells[y * width + x] ?? null;
      if (color === null) continue;
      ctx.fillStyle = color;
      ctx.fillRect(ox + x, oy + y, 1, 1);
    }
  }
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
  paintPixels(ctx, composeAgentPixels(palette, state, frame), ox, oy);
}

/**
 * Dibuja un frame de una acción con un look (16×24 en ox, oy). `flip` espeja la celda:
 * las acciones laterales miran a la derecha; con flip, a la izquierda.
 */
export function drawCharacterFrame(
  ctx: CanvasRenderingContext2D,
  look: CharacterLook,
  action: CharacterAction,
  frame: number,
  ox = 0,
  oy = 0,
  flip = false,
): void {
  const cells = composeCharacterPixels(look, action, frame);
  paintPixels(ctx, flip ? mirrorPixels(cells) : cells, ox, oy);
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

/**
 * Tira horizontal de una acción (16·frames × 24), mismo formato que createAgentSheetCanvas.
 * Con `flip` cada celda se espeja en su sitio: los frames conservan orden y offset.
 */
export function createCharacterSheetCanvas(look: CharacterLook, action: CharacterAction, flip = false): HTMLCanvasElement {
  const { frames } = CHARACTER_ACTIONS[action];
  const canvas = makeCanvas(SPRITE_TILE.width * frames, SPRITE_TILE.height);
  const ctx = get2d(canvas);
  for (let f = 0; f < frames; f++) drawCharacterFrame(ctx, look, action, f, f * SPRITE_TILE.width, 0, flip);
  return canvas;
}

/* ------------------------------------------------------------------ */
/* Pared con ventanas, suelo, rótulos, halo                             */
/* ------------------------------------------------------------------ */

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
  // PRNG determinista (mulberry32) para que las ventanas no parpadeen entre renders.
  const random = seededRandom(opts.seed * 7919 + 17);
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

/** Hoja de una acción lista para animar (ver la convención en ./sprite-catalog). */
export interface CharacterTexture {
  /** Textura compartida (caché): clónala por instancia antes de tocar repeat/offset. */
  readonly texture: THREE.CanvasTexture;
  readonly frames: number;
  readonly fps: number;
  /** false = reproducir una vez y quedarse en el último frame. */
  readonly loop: boolean;
  /** Orientación del dibujo; "side" mira a la derecha salvo con `flip`. */
  readonly facing: CharacterFacing;
}

export interface CharacterTextureOptions {
  /** Espeja cada frame (personaje mirando a la izquierda). Se cachea como hoja aparte. */
  flip?: boolean;
}

const characterCache = new Map<string, CharacterTexture>();

/**
 * Textura de una acción para un look, cacheada por (look, acción, flip). Mismo contrato que
 * createAgentTexture: `const t = entry.texture.clone(); t.repeat.set(1 / entry.frames, 1);`
 * y en cada tick `t.offset.x = frame / entry.frames`. La versión izquierda (`flip: true`) es
 * otra hoja ya espejada, así que el offset no cambia con la dirección.
 */
export function createCharacterTexture(
  look: CharacterLook,
  action: CharacterAction,
  opts: CharacterTextureOptions = {},
): CharacterTexture {
  const flip = opts.flip === true;
  const key = `char:${lookKey(look)}:${action}:${flip ? "left" : "right"}`;
  const hit = characterCache.get(key);
  if (hit) return hit;
  const info = CHARACTER_ACTIONS[action];
  const texture = cached(key, () => pixelTexture(createCharacterSheetCanvas(look, action, flip)));
  const entry: CharacterTexture = { texture, frames: info.frames, fps: info.fps, loop: info.loop, facing: info.facing };
  characterCache.set(key, entry);
  return entry;
}

/**
 * Textura de canvas cacheada por clave (interiores: suelos, pantallas, rótulos de neón). Vive en
 * la misma caché que el resto: se libera con clearTextureCache al destruir la escena.
 */
export function cachedCanvasTexture(
  key: string,
  draw: () => HTMLCanvasElement,
  opts: { pixelated?: boolean; repeat?: readonly [number, number] } = {},
): THREE.CanvasTexture {
  return cached(`canvas:${key}`, () => {
    const texture = new THREE.CanvasTexture(draw());
    texture.colorSpace = THREE.SRGBColorSpace;
    const pixelated = opts.pixelated !== false;
    texture.magFilter = pixelated ? THREE.NearestFilter : THREE.LinearFilter;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = 4;
    if (opts.repeat) {
      texture.wrapS = THREE.RepeatWrapping;
      texture.wrapT = THREE.RepeatWrapping;
      texture.repeat.set(opts.repeat[0], opts.repeat[1]);
    }
    return texture;
  });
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
  characterCache.clear();
}

/** Listas re-exportadas para el sprite lab. */
export { AGENT_STATES, SPRITE_PALETTES };
