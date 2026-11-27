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

function tiled(canvas: HTMLCanvasElement, pixelated: boolean): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = pixelated ? THREE.NearestFilter : THREE.LinearFilter;
  // Mipmaps: la cámara ve el suelo muy oblicuo y sin ellos aparece moiré.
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
  return { map: tiled(base.canvas, true), emissiveMap: tiled(glow.canvas, true) };
}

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
  return tiled(canvas, true);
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
