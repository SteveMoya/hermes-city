// Texturas procedurales del entorno (canvas, sin assets): ventanas de los edificios de fondo,
// ruido para asfalto y césped, charco de luz de las farolas y haz de los faros.
import * as THREE from "three";
import { seededRandom } from "../sprite-catalog";

function makeCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D no disponible");
  return { canvas, ctx };
}

/**
 * Textura repetida del entorno: SIEMPRE mipmaps + LinearMipmapLinear y ampliación lineal. Con
 * NearestFilter una textura repetida centellea (moiré) al alejar el zoom o al panear; los sprites
 * de los personajes son los únicos que conservan Nearest (pixel art).
 */
function tiled(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  // Mipmaps: la cámara ve el suelo y las fachadas muy oblicuos y sin ellos aparece moiré.
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  return texture;
}

/** Celdas de ventana por lado de la textura de fachada (8×8 ventanas por repetición). */
export const WINDOW_CELLS = 8;

export interface WindowTextures {
  /** Fachada clara (se tiñe con el color de vértice) con vidrios oscuros. */
  map: THREE.CanvasTexture;
  /** Solo las ventanas encendidas (para la noche). */
  emissiveMap: THREE.CanvasTexture;
}

/** Fachada de los edificios de fondo: 8×8 ventanas; ~30 % encendidas de noche (cálidas o frías). */
export function createWindowTextures(): WindowTextures {
  const cell = 16;
  const size = cell * WINDOW_CELLS;
  const base = makeCanvas(size, size);
  const glow = makeCanvas(size, size);
  const random = seededRandom(0xfacade);
  base.ctx.fillStyle = "#C9CDD6";
  base.ctx.fillRect(0, 0, size, size);
  glow.ctx.fillStyle = "#000000";
  glow.ctx.fillRect(0, 0, size, size);
  for (let row = 0; row < WINDOW_CELLS; row++) {
    for (let col = 0; col < WINDOW_CELLS; col++) {
      const x = col * cell + 4;
      const y = row * cell + 3;
      // Marco y vidrio (el vidrio refleja un poco el cielo en la parte alta).
      base.ctx.fillStyle = "#8E95A3";
      base.ctx.fillRect(x - 1, y - 1, 10, 11);
      base.ctx.fillStyle = "#2B3544";
      base.ctx.fillRect(x, y, 8, 9);
      base.ctx.fillStyle = "#3F4B5E";
      base.ctx.fillRect(x, y, 8, 3);
      const roll = random();
      if (roll < 0.3) {
        glow.ctx.fillStyle = roll < 0.2 ? "#F2C77E" : roll < 0.25 ? "#FFE9B8" : "#9CC6F2";
        glow.ctx.fillRect(x, y, 8, 9);
        // Persiana o figura: algunas ventanas con una franja apagada.
        if (random() < 0.3) {
          glow.ctx.fillStyle = "#000000";
          glow.ctx.fillRect(x, y + 5, 8, 1);
        }
      }
    }
  }
  return { map: tiled(base.canvas), emissiveMap: tiled(glow.canvas) };
}

/** Celdas de ventana por lado de las texturas de fachada por estilo. */
export const FACADE_CELLS = 8;
const FACADE_CELL_PX = 32;

export type FacadeTextureStyle = "res" | "brick" | "office" | "glass" | "deco" | "industrial";

/** Colores de las ventanas encendidas (cálidas, blancas, frías y alguna tele). */
const LIT_WARM = ["#FFC66E", "#FFC66E", "#FFD58F", "#FFE3B0", "#FFB75E"];
const LIT_COOL = ["#E6EEFF", "#CFE0FF", "#B9D4FF"];

function pick<T>(list: readonly T[], roll: number, fallback: T): T {
  return list[Math.floor(roll * list.length)] ?? fallback;
}

/**
 * Fachada por estilo (8×8 ventanas de 32 px por repetición): `map` con muro claro (se tiñe con el
 * color de vértice: el promedio de la textura es claro, así que al alejar el zoom el edificio
 * conserva su color) y `emissiveMap` solo con las ventanas encendidas. La fila 0 del lienzo es la
 * parte alta de la planta (flipY): la ventana va arriba y el antepecho abajo.
 */
export function createFacadeTextures(style: FacadeTextureStyle): WindowTextures {
  const cell = FACADE_CELL_PX;
  const size = cell * FACADE_CELLS;
  const base = makeCanvas(size, size);
  const glow = makeCanvas(size, size);
  const b = base.ctx;
  const g = glow.ctx;
  const random = seededRandom(0xfa0 + FACADE_STYLE_SEED[style]);
  g.fillStyle = "#000000";
  g.fillRect(0, 0, size, size);

  if (style === "brick") {
    // Ladrillo con color propio (el vértice solo matiza): mortero claro, hiladas alternas.
    b.fillStyle = "#D9CFC6";
    b.fillRect(0, 0, size, size);
    const bricks = ["#B8684E", "#AE5F47", "#C27556", "#A65A44", "#BA6C50"];
    for (let y = 0; y < size; y += 4) {
      const shift = (y / 4) % 2 === 0 ? 0 : 4;
      for (let x = -4; x < size; x += 8) {
        b.fillStyle = pick(bricks, random(), "#B8684E");
        b.fillRect(x + shift, y, 7, 3);
      }
    }
  } else if (style === "industrial") {
    // Chapa ondulada: nervios verticales.
    for (let x = 0; x < size; x += 4) {
      b.fillStyle = "#FFFFFF";
      b.fillRect(x, 0, 2, size);
      b.fillStyle = "#E1E4E8";
      b.fillRect(x + 2, 0, 2, size);
    }
  } else {
    b.fillStyle = style === "deco" ? "#ECE6DC" : "#FFFFFF";
    b.fillRect(0, 0, size, size);
  }

  for (let row = 0; row < FACADE_CELLS; row++) {
    // Oficinas: tramos encendidos seguidos (plantas de oficina con la luz dada).
    let run = 0;
    let runColor = "#E6EEFF";
    for (let col = 0; col < FACADE_CELLS; col++) {
      const x0 = col * cell;
      const y0 = row * cell;
      const lit = random();
      const tone = random();
      const variant = random();
      switch (style) {
        case "res": {
          b.fillStyle = "#EBEBEB";
          b.fillRect(x0, y0 + cell - 2, cell, 2);
          if (variant < 0.15) {
            // Contraventanas (se tiñen con la fachada).
            b.fillStyle = "#AEB6C0";
            b.fillRect(x0 + 4, y0 + 6, 4, 18);
            b.fillRect(x0 + 24, y0 + 6, 4, 18);
          }
          b.fillStyle = "#D6DBE2";
          b.fillRect(x0 + 8, y0 + 5, 16, 20);
          const curtain = variant > 0.72;
          b.fillStyle = curtain ? "#9FB0C4" : "#5E7490";
          b.fillRect(x0 + 9, y0 + 6, 14, 18);
          b.fillStyle = curtain ? "#B7C4D3" : "#7C93AE";
          b.fillRect(x0 + 9, y0 + 6, 14, 5);
          b.fillStyle = "#C9C9C9";
          b.fillRect(x0 + 7, y0 + 25, 18, 2);
          if (lit < 0.4) {
            g.fillStyle = tone < 0.8 ? pick(LIT_WARM, tone / 0.8, "#FFC66E") : tone < 0.93 ? pick(LIT_COOL, random(), "#CFE0FF") : "#8FA9FF";
            g.fillRect(x0 + 9, y0 + 6, 14, 18);
            if (curtain) {
              g.fillStyle = "#000000";
              g.fillRect(x0 + 15, y0 + 6, 2, 18);
            }
          }
          break;
        }
        case "brick": {
          b.fillStyle = "#E8E0D6";
          b.fillRect(x0 + 9, y0 + 3, 14, 2);
          b.fillRect(x0 + 8, y0 + 26, 16, 2);
          b.fillStyle = "#F4F0EA";
          b.fillRect(x0 + 10, y0 + 5, 12, 21);
          b.fillStyle = "#4A5A70";
          b.fillRect(x0 + 11, y0 + 6, 10, 19);
          b.fillStyle = "#6A7E98";
          b.fillRect(x0 + 11, y0 + 6, 10, 6);
          b.fillStyle = "#F4F0EA";
          b.fillRect(x0 + 11, y0 + 15, 10, 1);
          if (lit < 0.38) {
            g.fillStyle = tone < 0.85 ? pick(LIT_WARM, tone / 0.85, "#FFC66E") : "#CFE0FF";
            g.fillRect(x0 + 11, y0 + 6, 10, 19);
            g.fillStyle = "#000000";
            g.fillRect(x0 + 11, y0 + 15, 10, 1);
          }
          break;
        }
        case "office": {
          // Antepecho abajo, banda de vidrio arriba con montantes.
          b.fillStyle = "#6E8BAA";
          b.fillRect(x0, y0 + 2, cell, 21);
          b.fillStyle = "#8FA9C4";
          b.fillRect(x0, y0 + 2, cell, 6);
          b.fillStyle = "#E7ECF1";
          b.fillRect(x0, y0 + 2, 1, 21);
          b.fillRect(x0 + 16, y0 + 2, 1, 21);
          if (run <= 0) {
            run = lit < 0.5 ? 1 + Math.floor(random() * 4) : -Math.floor(random() * 3);
            runColor = tone < 0.7 ? pick(LIT_COOL, random(), "#E6EEFF") : pick(LIT_WARM, random(), "#FFE3B0");
          }
          if (run > 0) {
            g.fillStyle = runColor;
            g.fillRect(x0 + 1, y0 + 3, cell - 1, 19);
            run--;
          } else {
            run++;
          }
          break;
        }
        case "glass": {
          const grad = b.createLinearGradient(0, y0, 0, y0 + cell);
          grad.addColorStop(0, variant < 0.3 ? "#A9C6DF" : "#86A9C8");
          grad.addColorStop(1, "#5E86AB");
          b.fillStyle = grad;
          b.fillRect(x0, y0, cell, cell);
          b.fillStyle = "#E4EAF0";
          b.fillRect(x0, y0, 2, cell);
          b.fillRect(x0, y0 + cell - 3, cell, 3);
          if (lit < 0.36) {
            g.fillStyle = tone < 0.75 ? pick(LIT_COOL, random(), "#E6EEFF") : pick(LIT_WARM, random(), "#FFE3B0");
            g.fillRect(x0 + 2, y0 + 1, cell - 2, cell - 4);
          }
          break;
        }
        case "deco": {
          // Pilastras claras continuas, ventana rehundida y antepecho con zigzag.
          b.fillStyle = "#FFFFFF";
          b.fillRect(x0, y0, 5, cell);
          b.fillStyle = "#C7BCAB";
          b.fillRect(x0 + 9, y0 + 3, 18, 20);
          b.fillStyle = "#536580";
          b.fillRect(x0 + 10, y0 + 4, 16, 18);
          b.fillStyle = "#7489A6";
          b.fillRect(x0 + 10, y0 + 4, 16, 5);
          b.fillStyle = "#D4C7B1";
          b.fillRect(x0 + 9, y0 + 24, 18, 6);
          b.fillStyle = "#B8AA92";
          for (let k = 0; k < 4; k++) b.fillRect(x0 + 10 + k * 4, y0 + 26 + (k % 2), 3, 1);
          if (lit < 0.42) {
            g.fillStyle = pick(LIT_WARM, tone, "#FFC66E");
            g.fillRect(x0 + 10, y0 + 4, 16, 18);
          }
          break;
        }
        case "industrial": {
          // Ventanal alto de cuarterones.
          b.fillStyle = "#D8DCE0";
          b.fillRect(x0 + 2, y0 + 3, cell - 4, 11);
          b.fillStyle = "#56697E";
          b.fillRect(x0 + 3, y0 + 4, cell - 6, 9);
          b.fillStyle = "#D8DCE0";
          for (let k = 1; k < 4; k++) b.fillRect(x0 + 3 + k * 6.5, y0 + 4, 1, 9);
          b.fillRect(x0 + 3, y0 + 8, cell - 6, 1);
          if (lit < 0.3) {
            g.fillStyle = tone < 0.6 ? "#FFC37A" : "#E6EEFF";
            g.fillRect(x0 + 3, y0 + 4, cell - 6, 9);
          }
          break;
        }
      }
    }
  }
  return { map: tiled(base.canvas), emissiveMap: tiled(glow.canvas) };
}

const FACADE_STYLE_SEED: Readonly<Record<FacadeTextureStyle, number>> = { res: 1, brick: 2, office: 3, glass: 4, deco: 5, industrial: 6 };

/** Ruido de píxeles con varios tonos (asfalto, césped). */
export function createNoiseTexture(colors: readonly string[], seed: number, size = 64): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(size, size);
  const random = seededRandom(seed);
  ctx.fillStyle = colors[0] ?? "#808080";
  ctx.fillRect(0, 0, size, size);
  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 2) {
      const roll = random();
      if (roll < 0.55) continue;
      ctx.fillStyle = colors[1 + Math.floor(random() * (colors.length - 1))] ?? colors[0] ?? "#808080";
      ctx.fillRect(x, y, 2, 2);
    }
  }
  return tiled(canvas);
}

/** Degradado radial blanco → transparente (charco de luz bajo las farolas). */
export function createPoolTexture(): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(64, 64);
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.45, "rgba(255,255,255,0.45)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** Haz de los faros sobre el asfalto: intenso junto al coche (u = 0) y se apaga a lo lejos. */
export function createBeamTexture(): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(64, 32);
  const along = ctx.createLinearGradient(0, 0, 64, 0);
  along.addColorStop(0, "rgba(255,255,255,0.9)");
  along.addColorStop(0.5, "rgba(255,255,255,0.35)");
  along.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = along;
  ctx.fillRect(0, 0, 64, 32);
  // Bordes laterales suaves.
  ctx.globalCompositeOperation = "destination-in";
  const across = ctx.createLinearGradient(0, 0, 0, 32);
  across.addColorStop(0, "rgba(0,0,0,0)");
  across.addColorStop(0.3, "rgba(0,0,0,1)");
  across.addColorStop(0.7, "rgba(0,0,0,1)");
  across.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = across;
  ctx.fillRect(0, 0, 64, 32);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
