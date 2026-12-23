// Geometría pura de los gráficos de «Almacenamiento»: anillo usado/libre y barras de los directorios
// más grandes. Sin DOM ni React para poder probarla aparte; los tamaños se formatean con `formatBytes`.
import { formatBytes } from "./model";

/** Acota a 0..1; NaN e infinitos cuentan como 0 (un dato roto no dibuja un anillo lleno). */
export function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Parte de `total` que representa `part`, acotada; null si el total no es positivo. */
export function shareOf(part: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  return clampFraction(part / total);
}

/** Porcentaje entero (0..100) de una fracción. */
export function fractionPercent(fraction: number): number {
  return Math.round(clampFraction(fraction) * 100);
}

export interface DonutDash {
  circumference: number;
  filled: number;
  gap: number;
  /** Valor listo para `stroke-dasharray`. */
  dashArray: string;
}

/** Trazo de un anillo de radio `radius` lleno en la fracción dada (`stroke-dasharray`). */
export function donutDash(fraction: number, radius: number): DonutDash {
  const circumference = 2 * Math.PI * radius;
  const filled = circumference * clampFraction(fraction);
  const gap = circumference - filled;
  return { circumference, filled, gap, dashArray: `${filled.toFixed(3)} ${gap.toFixed(3)}` };
}

/** Ancho (0..100 %) de cada barra: el mayor tamaño ocupa el 100 %; negativos y no finitos son 0. */
export function barWidths(sizes: readonly number[]): number[] {
  const safe = sizes.map((size) => (Number.isFinite(size) && size > 0 ? size : 0));
  const max = Math.max(0, ...safe);
  if (max === 0) return safe.map(() => 0);
  return safe.map((size) => (size / max) * 100);
}

/** Resumen en texto del uso del disco para el `aria-label` del anillo; null si no hay total. */
export function usageSummary(usage: { mount: string; totalBytes: number; usedBytes: number; freeBytes: number }): string | null {
  const fraction = shareOf(usage.usedBytes, usage.totalBytes);
  if (fraction === null) return null;
  return `Uso de ${usage.mount}: ${fractionPercent(fraction)} % usado, ${formatBytes(usage.usedBytes)} de ${formatBytes(usage.totalBytes)}; ${formatBytes(usage.freeBytes)} libres`;
}
