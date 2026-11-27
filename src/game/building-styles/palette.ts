// Colores de luz de los estilos (puro: sin three ni DOM). La baliza de estado (RF-05) usa verde,
// ámbar y rojo; ninguna luz de la azotea puede parecerse a esos tonos ni competir con ella.
import { SERVER_STATE_INFO } from "../../lib/types";

/** Tono (0–360), saturación y luminosidad (0–1) de un color #RRGGBB. */
export function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const v = hex.replace("#", "");
  const n = Number.parseInt(v.length === 3 ? v.replace(/(.)/g, "$1$1") : v.slice(0, 6), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: h * 60, s, l };
}

function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Tonos de la baliza que no se pueden imitar (sano, aviso, crítico). */
const STATE_HUES: readonly number[] = [
  hexToHsl(SERVER_STATE_INFO.healthy.color).h,
  hexToHsl(SERVER_STATE_INFO.warning.color).h,
  hexToHsl(SERVER_STATE_INFO.critical.color).h,
];

/** Margen de tono a partir del cual una luz ya no se confunde con la baliza. */
export const STATE_HUE_MARGIN = 26;

/** ¿Este color de luz se podría confundir con un estado de la baliza? */
export function confusableWithState(hex: string): boolean {
  const { h, s } = hexToHsl(hex);
  // Los grises y blancos no compiten (el gris de offline es mate y sin halo).
  if (s < 0.25) return false;
  return STATE_HUES.some((sh) => hueDistance(h, sh) < STATE_HUE_MARGIN);
}

/** Violeta de respaldo para las luces de la azotea (lejos de verde, ámbar y rojo). */
export const SAFE_ROOF_GLOW = "#A78BFA";

/** Color de una luz de la azotea: el de acento si no se confunde con la baliza; si no, violeta. */
export function roofGlow(hex: string): string {
  return confusableWithState(hex) ? SAFE_ROOF_GLOW : hex;
}

/** Segundo color de neón: frío si el acento es cálido y rosado si el acento ya es azul. */
export function secondaryNeon(accent: string): string {
  const { h } = hexToHsl(accent);
  return h >= 175 && h <= 265 ? "#F0ABFC" : "#7DD3FC";
}
