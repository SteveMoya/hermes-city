// Ciclo día/noche (S9): funciones puras, sin Three.js ni DOM, probadas en Node.
// Todo sale de la hora del día (0..24): elevación y dirección del sol, colores e intensidades
// de las luces, color del cielo y un factor de noche (0 = día, 1 = noche) para farolas,
// ventanas y faros. Los colores son enteros 0xRRGGBB en sRGB (THREE.Color.setHex los convierte).
import type { DayNightMode } from "../../lib/types";

/** Amanecer y atardecer (hora local): el sol cruza el horizonte exactamente a estas horas. */
export const SUNRISE_HOUR = 6.5;
export const SUNSET_HOUR = 18.5;
/** Mediodía solar (punto medio): el sol en lo más alto. */
export const SOLAR_NOON = (SUNRISE_HOUR + SUNSET_HOUR) / 2;
/** Duración de un día completo en el modo "cycle" (demo). */
export const CYCLE_SECONDS = 120;
/** Con movimiento reducido el modo "cycle" avanza a saltos: 3 h cada 15 s (sin animación continua). */
export const REDUCED_CYCLE_STEP_HOURS = 3;
export const REDUCED_CYCLE_STEP_SECONDS = 15;
/** Horas fijas de los modos "day" y "night". 10:30 = sol alto por delante-derecha (buen modelado). */
export const FIXED_DAY_HOUR = 10.5;
export const FIXED_NIGHT_HOUR = 0.5;
/** Seno de la elevación máxima del sol (~64°). */
const MAX_SIN_ELEVATION = 0.9;

/** Dirección de la luz nocturna (luna) = la luz principal de la Fase 1 (12, 20, 8). */
const MOON_DIR = normalize3(12, 20, 8);

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

/** Estado de la iluminación para una hora. Se reutiliza (sunStateInto) para no reservar memoria. */
export interface SunState {
  hours: number;
  /** Seno de la elevación del sol: < 0 bajo el horizonte. */
  sinElevation: number;
  /** Dirección hacia el sol (unitaria). El sol sale por +x, pasa por +z (sur) y se pone por −x. */
  sunDir: Vec3Like;
  /** Dirección de la luz principal: el sol de día, la luna de noche (mezcla en el crepúsculo). */
  keyDir: Vec3Like;
  keyColor: number;
  keyIntensity: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  ambientColor: number;
  ambientIntensity: number;
  rimColor: number;
  rimIntensity: number;
  /** Color del cielo (fondo) y de la niebla. */
  skyColor: number;
  /** 0 = pleno día … 1 = noche cerrada (farolas, ventanas y faros encendidos). */
  nightFactor: number;
}

export function createSunState(): SunState {
  return {
    hours: 0,
    sinElevation: 0,
    sunDir: { x: 0, y: 1, z: 0 },
    keyDir: { x: MOON_DIR.x, y: MOON_DIR.y, z: MOON_DIR.z },
    keyColor: 0,
    keyIntensity: 0,
    hemiSky: 0,
    hemiGround: 0,
    hemiIntensity: 0,
    ambientColor: 0,
    ambientIntensity: 0,
    rimColor: 0,
    rimIntensity: 0,
    skyColor: 0,
    nightFactor: 0,
  };
}

/* ------------------------------------------------------------------ */
/* Utilidades numéricas                                                  */
/* ------------------------------------------------------------------ */

function normalize3(x: number, y: number, z: number): Vec3Like {
  const l = Math.hypot(x, y, z) || 1;
  return { x: x / l, y: y / l, z: z / l };
}

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function smoothstep(a: number, b: number, x: number): number {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/** Hora normalizada a [0, 24). */
export function wrapHours(h: number): number {
  const r = h % 24;
  return r < 0 ? r + 24 : r;
}

/** Avance hacia delante (0..24) de `from` a `to`: el tiempo nunca retrocede en una transición. */
export function forwardHours(from: number, to: number): number {
  return wrapHours(to - from);
}

/** Mezcla dos colores 0xRRGGBB canal a canal (t en 0..1). */
export function mixColor(a: number, b: number, t: number): number {
  const k = clamp01(t);
  const ar = (a >> 16) & 255;
  const ag = (a >> 8) & 255;
  const ab = a & 255;
  const br = (b >> 16) & 255;
  const bg = (b >> 8) & 255;
  const bb = b & 255;
  const r = Math.round(ar + (br - ar) * k);
  const g = Math.round(ag + (bg - ag) * k);
  const bl = Math.round(ab + (bb - ab) * k);
  return (r << 16) | (g << 8) | bl;
}

/** Luminancia relativa aproximada (0..1) de un color sRGB: sirve para comprobar día/noche. */
export function luminance(color: number): number {
  const r = ((color >> 16) & 255) / 255;
  const g = ((color >> 8) & 255) / 255;
  const b = (color & 255) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/* ------------------------------------------------------------------ */
/* Sol                                                                  */
/* ------------------------------------------------------------------ */

/** Ángulo horario (rad): 0 a mediodía solar, ±π/2 al amanecer/atardecer. */
function hourAngle(hours: number): number {
  return (2 * Math.PI * (wrapHours(hours) - SOLAR_NOON)) / 24;
}

export function sinElevationAt(hours: number): number {
  return Math.cos(hourAngle(hours)) * MAX_SIN_ELEVATION;
}

/** Elevación mínima (seno) de la luz principal de día: ~8°. */
const MIN_LIT_SIN = 0.14;

/** Dirección del sol para un ángulo horario con la elevación acotada a MIN_LIT_SIN. */
function litSunDir(angle: number, out: Vec3Like): Vec3Like {
  const s = Math.max(Math.cos(angle) * MAX_SIN_ELEVATION, MIN_LIT_SIN);
  const c = Math.sqrt(1 - s * s);
  out.x = c * Math.sin(-angle);
  out.y = s;
  out.z = c * Math.cos(-angle);
  return out;
}

/** Interpolación esférica entre direcciones unitarias (sin reservar memoria). */
function slerpInto(a: Vec3Like, b: Vec3Like, t: number, out: Vec3Like): Vec3Like {
  const dot = Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y + a.z * b.z));
  const theta = Math.acos(dot);
  if (theta < 1e-6) {
    out.x = a.x;
    out.y = a.y;
    out.z = a.z;
    return out;
  }
  const sn = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sn;
  const wb = Math.sin(t * theta) / sn;
  out.x = a.x * wa + b.x * wb;
  out.y = a.y * wa + b.y * wb;
  out.z = a.z * wa + b.z * wb;
  return out;
}

const NIGHT_HOURS = 24 - (SUNSET_HOUR - SUNRISE_HOUR);
/** Fracción de la noche en la que la luna pasa por la luz de la Fase 1 (medianoche y media). */
const MOON_PEAK = forwardHours(SUNSET_HOUR, FIXED_NIGHT_HOUR) / NIGHT_HOURS;
const SUNSET_LIT = litSunDir(hourAngle(SUNSET_HOUR), { x: 0, y: 0, z: 0 });
const SUNRISE_LIT = litSunDir(hourAngle(SUNRISE_HOUR), { x: 0, y: 0, z: 0 });

/* ------------------------------------------------------------------ */
/* Fotogramas clave por elevación                                       */
/* ------------------------------------------------------------------ */

interface Keyframe {
  /** Seno de la elevación del sol en este fotograma. */
  s: number;
  sky: number;
  key: number;
  keyI: number;
  hemiSky: number;
  hemiGround: number;
  hemiI: number;
  amb: number;
  ambI: number;
  rim: number;
  rimI: number;
}

// Noche = la luz de la Fase 1 algo más fría y suave (legibilidad intacta: sprites y rótulos no
// dependen de las luces). Crepúsculo cálido y día azul claro con sol blanco cálido.
const KEYFRAMES: readonly Keyframe[] = [
  { s: -0.9, sky: 0x0a1120, key: 0xc9d6ff, keyI: 1.75, hemiSky: 0x9db8ff, hemiGround: 0x0a1120, hemiI: 1.0, amb: 0x334155, ambI: 0.55, rim: 0x60a5fa, rimI: 0.9 },
  { s: -0.2, sky: 0x0d1528, key: 0xc9d6ff, keyI: 1.75, hemiSky: 0x9db8ff, hemiGround: 0x0a1120, hemiI: 1.0, amb: 0x334155, ambI: 0.55, rim: 0x60a5fa, rimI: 0.9 },
  // Hora azul.
  { s: -0.1, sky: 0x1e2a52, key: 0xb9c3f2, keyI: 1.7, hemiSky: 0x8fa3e6, hemiGround: 0x161b33, hemiI: 1.02, amb: 0x3b4466, ambI: 0.55, rim: 0x818cf8, rimI: 0.8 },
  // Malva justo antes del sol.
  { s: -0.035, sky: 0x5a4a7e, key: 0xe9a7a0, keyI: 1.7, hemiSky: 0xc4a6d6, hemiGround: 0x2a2236, hemiI: 1.04, amb: 0x54486a, ambI: 0.52, rim: 0xc084fc, rimI: 0.7 },
  // Horizonte: naranja cálido.
  { s: 0.02, sky: 0xe8956b, key: 0xffa066, keyI: 1.85, hemiSky: 0xf6c3a6, hemiGround: 0x3d3038, hemiI: 1.06, amb: 0x6b5160, ambI: 0.5, rim: 0xf9a8d4, rimI: 0.55 },
  // Hora dorada.
  { s: 0.16, sky: 0xf2c79e, key: 0xffcf96, keyI: 2.2, hemiSky: 0xfbe3c8, hemiGround: 0x5b5148, hemiI: 1.12, amb: 0x8a7a72, ambI: 0.46, rim: 0xfde68a, rimI: 0.4 },
  { s: 0.32, sky: 0xb5daf3, key: 0xfff0d8, keyI: 2.45, hemiSky: 0xe4efff, hemiGround: 0x655f52, hemiI: 1.2, amb: 0xcbd5e1, ambI: 0.42, rim: 0xbfdbfe, rimI: 0.32 },
  // Pleno día.
  { s: 0.5, sky: 0x8ccbf2, key: 0xfff6e6, keyI: 2.55, hemiSky: 0xdfecff, hemiGround: 0x6b6555, hemiI: 1.25, amb: 0xe2e8f0, ambI: 0.4, rim: 0xbfdbfe, rimI: 0.3 },
  { s: 0.9, sky: 0x86c8f2, key: 0xfff8ec, keyI: 2.6, hemiSky: 0xdfecff, hemiGround: 0x6b6555, hemiI: 1.25, amb: 0xe2e8f0, ambI: 0.4, rim: 0xbfdbfe, rimI: 0.3 },
];

/** Índice del tramo [i, i+1] que contiene s (s ya acotado al rango de los fotogramas). */
function segmentFor(s: number): number {
  for (let i = 0; i < KEYFRAMES.length - 2; i++) {
    const next = KEYFRAMES[i + 1];
    if (next && s <= next.s) return i;
  }
  return KEYFRAMES.length - 2;
}

/**
 * Calcula el estado de iluminación de una hora en `out` (sin reservar memoria: apto por frame).
 * Continuo en la hora: dos minutos seguidos nunca dan saltos visibles.
 */
export function sunStateInto(hours: number, out: SunState): SunState {
  const h = wrapHours(hours);
  const angle = hourAngle(h);
  const s = Math.cos(angle) * MAX_SIN_ELEVATION;
  out.hours = h;
  out.sinElevation = s;

  // Dirección del sol: acimut ψ = −ángulo horario (sale por +x, mediodía por +z, se pone por −x).
  const cosE = Math.sqrt(Math.max(0, 1 - s * s));
  const psi = -angle;
  out.sunDir.x = cosE * Math.sin(psi);
  out.sunDir.y = s;
  out.sunDir.z = cosE * Math.cos(psi);

  // Luz principal. De día, el sol (nunca por debajo de ~8°: no alumbra desde abajo). De noche, una
  // "luna" que sale de donde se puso el sol, pasa a medianoche por la luz de la Fase 1 y baja a
  // donde saldrá el sol: la dirección es continua y gira despacio (sin barridos en el crepúsculo).
  if (s >= 0) {
    litSunDir(angle, out.keyDir);
  } else {
    const t = forwardHours(SUNSET_HOUR, h) / NIGHT_HOURS;
    if (t < MOON_PEAK) slerpInto(SUNSET_LIT, MOON_DIR, smoothstep(0, MOON_PEAK, t), out.keyDir);
    else slerpInto(MOON_DIR, SUNRISE_LIT, smoothstep(MOON_PEAK, 1, t), out.keyDir);
  }

  // Colores e intensidades por tramos con transición suave.
  const first = KEYFRAMES[0];
  const last = KEYFRAMES[KEYFRAMES.length - 1];
  const sc = first && last ? Math.min(last.s, Math.max(first.s, s)) : s;
  const i = segmentFor(sc);
  const a = KEYFRAMES[i];
  const b = KEYFRAMES[i + 1];
  if (a && b) {
    const t = smoothstep(a.s, b.s, sc);
    out.skyColor = mixColor(a.sky, b.sky, t);
    out.keyColor = mixColor(a.key, b.key, t);
    out.keyIntensity = a.keyI + (b.keyI - a.keyI) * t;
    out.hemiSky = mixColor(a.hemiSky, b.hemiSky, t);
    out.hemiGround = mixColor(a.hemiGround, b.hemiGround, t);
    out.hemiIntensity = a.hemiI + (b.hemiI - a.hemiI) * t;
    out.ambientColor = mixColor(a.amb, b.amb, t);
    out.ambientIntensity = a.ambI + (b.ambI - a.ambI) * t;
    out.rimColor = mixColor(a.rim, b.rim, t);
    out.rimIntensity = a.rimI + (b.rimI - a.rimI) * t;
  }
  // Las farolas se encienden en el crepúsculo y están a pleno en la hora azul.
  out.nightFactor = 1 - smoothstep(-0.1, 0.08, s);
  return out;
}

/** Versión que reserva un objeto nuevo (pruebas y usos puntuales). */
export function sunState(hours: number): SunState {
  return sunStateInto(hours, createSunState());
}

/* ------------------------------------------------------------------ */
/* Hora según el modo                                                    */
/* ------------------------------------------------------------------ */

/**
 * Hora local (0..24) a partir de milisegundos epoch y del desfase de `Date#getTimezoneOffset()`
 * (minutos, UTC − local: 240 en UTC−4). Sin Date por frame: el desfase se lee de vez en cuando.
 */
export function localHoursFromEpoch(epochMs: number, timezoneOffsetMinutes: number): number {
  return wrapHours((epochMs / 60_000 - timezoneOffsetMinutes) / 60);
}

/**
 * Hora del modo "cycle": un día cada CYCLE_SECONDS desde `startHour`. Con movimiento reducido
 * avanza a saltos (sin animación continua).
 */
export function cycleHours(startHour: number, secondsSinceStart: number, reducedMotion: boolean): number {
  const t = Math.max(0, secondsSinceStart);
  if (reducedMotion) {
    const steps = Math.floor(t / REDUCED_CYCLE_STEP_SECONDS);
    return wrapHours(startHour + steps * REDUCED_CYCLE_STEP_HOURS);
  }
  return wrapHours(startHour + (t * 24) / CYCLE_SECONDS);
}

export interface ModeClock {
  /** Hora local actual (modo auto). */
  localHours: number;
  /** Hora en la que empezó el ciclo y segundos desde entonces (modo cycle). */
  cycleStartHour: number;
  cycleSeconds: number;
  reducedMotion: boolean;
}

/** Hora objetivo de cada modo. */
export function targetHours(mode: DayNightMode, clock: ModeClock): number {
  switch (mode) {
    case "auto":
      return wrapHours(clock.localHours);
    case "cycle":
      return cycleHours(clock.cycleStartHour, clock.cycleSeconds, clock.reducedMotion);
    case "day":
      return FIXED_DAY_HOUR;
    case "night":
      return FIXED_NIGHT_HOUR;
  }
}

/** Ángulo (rad) entre dos direcciones unitarias. */
export function angleBetween(a: Vec3Like, b: Vec3Like): number {
  const d = a.x * b.x + a.y * b.y + a.z * b.z;
  return Math.acos(Math.max(-1, Math.min(1, d)));
}

/** Curva de las transiciones entre modos (aceleración y frenado suaves). */
export function easeInOut(t: number): number {
  const k = clamp01(t);
  return k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
}
