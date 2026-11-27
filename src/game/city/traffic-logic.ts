// Lógica pura del tráfico (sin Three.js ni DOM): fases de los semáforos, desfases de onda verde,
// postes en las esquinas, líneas de detención sobre las vueltas de los vehículos y el paso de la
// simulación (frenar ante el rojo, hacer cola sin solaparse, arrancar en verde). Todo es
// determinista y sin reservas de memoria por frame (apto para el bucle de animación).
// Pruebas: tests/unit/city-traffic.test.ts.
import type { Rect2 } from "../layout";
import type { PathRect } from "./paths";

/* ------------------------------------------------------------------ */
/* Fases                                                                */
/* ------------------------------------------------------------------ */

/** Eje de circulación que regula un semáforo: "x" = coches que van por x (calles horizontales). */
export type SignalAxis = "x" | "z";
export type SignalLight = "green" | "amber" | "red";
/** Ciclo: x en verde → x en ámbar → todo rojo → z en verde → z en ámbar → todo rojo. */
export type SignalPhase = "x-green" | "x-amber" | "x-clear" | "z-green" | "z-amber" | "z-clear";

export interface SignalTiming {
  green: number;
  amber: number;
  /** Todo en rojo entre ejes (despeja el cruce). */
  allRed: number;
}

export const SIGNAL_TIMING: Readonly<SignalTiming> = { green: 7.5, amber: 1.8, allRed: 1.2 };
/** Velocidad de la onda verde (unidades/s): los desfases crecen en diagonal (+x, +z). */
export const WAVE_SPEED = 3.4;

export function cycleLength(t: Readonly<SignalTiming> = SIGNAL_TIMING): number {
  return 2 * (t.green + t.amber + t.allRed);
}

/** Fase de un cruce en el instante `time` (segundos, con su desfase ya sumado). */
export function phaseAt(time: number, t: Readonly<SignalTiming> = SIGNAL_TIMING): SignalPhase {
  const c = cycleLength(t);
  let u = c > 0 ? time % c : 0;
  if (u < 0) u += c;
  if (u < t.green) return "x-green";
  u -= t.green;
  if (u < t.amber) return "x-amber";
  u -= t.amber;
  if (u < t.allRed) return "x-clear";
  u -= t.allRed;
  if (u < t.green) return "z-green";
  u -= t.green;
  if (u < t.amber) return "z-amber";
  return "z-clear";
}

/** Luz que ve el tráfico de un eje en una fase. */
export function lightFor(phase: SignalPhase, axis: SignalAxis): SignalLight {
  switch (phase) {
    case "x-green":
      return axis === "x" ? "green" : "red";
    case "x-amber":
      return axis === "x" ? "amber" : "red";
    case "z-green":
      return axis === "z" ? "green" : "red";
    case "z-amber":
      return axis === "z" ? "amber" : "red";
    default:
      return "red";
  }
}

/** ¿Puede avanzar (pasar la línea) el tráfico de ese eje? Solo en verde; el ámbar es para despejar. */
export function axisMayGo(phase: SignalPhase, axis: SignalAxis): boolean {
  return lightFor(phase, axis) === "green";
}

/**
 * Semáforo peatonal de un paso de cebra que cruza una calle del eje `roadAxis`: los peatones
 * caminan en paralelo al tráfico del otro eje, así que tienen paso cuando ese eje está en verde.
 */
export function walkFor(phase: SignalPhase, roadAxis: SignalAxis): boolean {
  return phase === (roadAxis === "x" ? "z-green" : "x-green");
}

/** Desfase de un cruce (s, en [0, ciclo)) para la onda verde: crece con x + z. */
export function signalOffset(x: number, z: number, t: Readonly<SignalTiming> = SIGNAL_TIMING): number {
  const c = cycleLength(t);
  const o = -(x + z) / WAVE_SPEED;
  return ((o % c) + c) % c;
}

/* ------------------------------------------------------------------ */
/* Cruces regulados y postes                                            */
/* ------------------------------------------------------------------ */

/**
 * Cruces con semáforo: los que tienen pasos de cebra (franjas a menos de `reach` del cruce) y una
 * manzana en cada esquina (cruces completos, no la ronda exterior).
 */
export function controlledIntersections(
  intersections: readonly Rect2[],
  crosswalkStripes: readonly Rect2[],
  blocks: readonly Rect2[],
  reach = 1.2,
): boolean[] {
  return intersections.map((r) => {
    let striped = false;
    for (const s of crosswalkStripes) {
      const cx = (s.minX + s.maxX) / 2;
      const cz = (s.minZ + s.maxZ) / 2;
      const dx = Math.max(0, r.minX - cx, cx - r.maxX);
      const dz = Math.max(0, r.minZ - cz, cz - r.maxZ);
      if (Math.hypot(dx, dz) < reach) {
        striped = true;
        break;
      }
    }
    if (!striped) return false;
    const e = 0.05;
    const corners: [number, number][] = [
      [r.maxX + e, r.minZ - e],
      [r.minX - e, r.maxZ + e],
      [r.maxX + e, r.maxZ + e],
      [r.minX - e, r.minZ - e],
    ];
    return corners.every(([x, z]) => blocks.some((b) => x > b.minX && x < b.maxX && z > b.minZ && z < b.maxZ));
  });
}

/** Distancia del poste a cada bordillo de su esquina (dentro de la acera). */
export const POLE_INSET = 0.36;
/** Invariante compartido con la decoración: el poste queda a menos de esto de la esquina. */
export const CORNER_KEEPOUT = 0.8;

export interface SignalPole {
  intersection: number;
  /** Esquina del cruce junto a la que está el poste. */
  cornerX: number;
  cornerZ: number;
  x: number;
  z: number;
  /** Hacia dónde mira la cabeza (unitario): hacia el tráfico que llega. */
  faceX: number;
  faceZ: number;
  /** Eje del tráfico que regula. */
  axis: SignalAxis;
}

/**
 * Un poste por esquina de cada cruce regulado, en la acera (dentro de la manzana de la esquina),
 * en la esquina cercana a la derecha de cada sentido de llegada (circulación por la derecha):
 *  - llegan hacia −x por el carril −z → esquina (maxX, minZ), mira a +x;
 *  - llegan hacia +x por el carril +z → esquina (minX, maxZ), mira a −x;
 *  - llegan hacia −z por el carril +x → esquina (maxX, maxZ), mira a +z;
 *  - llegan hacia +z por el carril −x → esquina (minX, minZ), mira a −z.
 */
export function signalPoles(intersections: readonly Rect2[], controlled: readonly boolean[], inset = POLE_INSET): SignalPole[] {
  const out: SignalPole[] = [];
  intersections.forEach((r, i) => {
    if (controlled[i] !== true) return;
    out.push({ intersection: i, cornerX: r.maxX, cornerZ: r.minZ, x: r.maxX + inset, z: r.minZ - inset, faceX: 1, faceZ: 0, axis: "x" });
    out.push({ intersection: i, cornerX: r.minX, cornerZ: r.maxZ, x: r.minX - inset, z: r.maxZ + inset, faceX: -1, faceZ: 0, axis: "x" });
    out.push({ intersection: i, cornerX: r.maxX, cornerZ: r.maxZ, x: r.maxX + inset, z: r.maxZ + inset, faceX: 0, faceZ: 1, axis: "z" });
    out.push({ intersection: i, cornerX: r.minX, cornerZ: r.minZ, x: r.minX - inset, z: r.minZ - inset, faceX: 0, faceZ: -1, axis: "z" });
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* Líneas de detención                                                  */
/* ------------------------------------------------------------------ */

/** Distancia del borde del cruce a la línea de detención (el paso de cebra ocupa 0,12–0,87). */
export const STOP_LINE_SETBACK = 0.98;
/** El frente del vehículo se detiene un poco antes de la línea pintada. */
export const STOP_FRONT_GAP = 0.08;

export interface StopPoint {
  /** Parámetro s del recorrido donde se detiene el FRENTE del vehículo en rojo. */
  s: number;
  intersection: number;
  axis: SignalAxis;
  /** Punto (mundo) de la línea pintada en el centro del carril, y dirección de llegada. */
  x: number;
  z: number;
  dx: number;
  dz: number;
}

/**
 * Líneas de detención de una vuelta (rectángulo redondeado de paths.ts, en el sentido de LoopPath)
 * ante cada cruce regulado que atraviesa o en el que gira, ordenadas por s.
 */
export function loopStopPoints(rect: Readonly<PathRect>, radius: number, intersections: readonly Rect2[], controlled: readonly boolean[]): StopPoint[] {
  const maxR = Math.min(rect.maxX - rect.minX, rect.maxZ - rect.minZ) / 2;
  const r = Math.max(0, Math.min(radius, maxR));
  const w = rect.maxX - rect.minX - 2 * r;
  const d = rect.maxZ - rect.minZ - 2 * r;
  const arc = (Math.PI * r) / 2;
  const out: StopPoint[] = [];
  const back = STOP_LINE_SETBACK + STOP_FRONT_GAP;
  // Rectas: 0 = borde +z hacia −x, 1 = borde −x hacia −z, 2 = borde −z hacia +x, 3 = borde +x hacia +z.
  let s0 = 0;
  for (let k = 0; k < 4; k++) {
    const len = k % 2 === 0 ? w : d;
    intersections.forEach((I, i) => {
      if (controlled[i] !== true) return;
      let along: number;
      let lx: number;
      let lz: number;
      let dx = 0;
      let dz = 0;
      switch (k) {
        case 0: // z = maxZ, de x = maxX − r hacia −x: entra por I.maxX
          if (!(rect.maxZ > I.minZ && rect.maxZ < I.maxZ)) return;
          along = rect.maxX - r - (I.maxX + back);
          lx = I.maxX + STOP_LINE_SETBACK;
          lz = rect.maxZ;
          dx = -1;
          break;
        case 1: // x = minX, de z = maxZ − r hacia −z: entra por I.maxZ
          if (!(rect.minX > I.minX && rect.minX < I.maxX)) return;
          along = rect.maxZ - r - (I.maxZ + back);
          lx = rect.minX;
          lz = I.maxZ + STOP_LINE_SETBACK;
          dz = -1;
          break;
        case 2: // z = minZ, de x = minX + r hacia +x: entra por I.minX
          if (!(rect.minZ > I.minZ && rect.minZ < I.maxZ)) return;
          along = I.minX - back - (rect.minX + r);
          lx = I.minX - STOP_LINE_SETBACK;
          lz = rect.minZ;
          dx = 1;
          break;
        default: // x = maxX, de z = minZ + r hacia +z: entra por I.minZ
          if (!(rect.maxX > I.minX && rect.maxX < I.maxX)) return;
          along = I.minZ - back - (rect.minZ + r);
          lx = rect.maxX;
          lz = I.minZ - STOP_LINE_SETBACK;
          dz = 1;
      }
      if (along < 0 || along > len) return;
      out.push({ s: s0 + along, intersection: i, axis: k % 2 === 0 ? "x" : "z", x: lx, z: lz, dx, dz });
    });
    s0 += len + arc;
  }
  out.sort((a, b) => a.s - b.s);
  return out;
}

/* ------------------------------------------------------------------ */
/* Simulación                                                           */
/* ------------------------------------------------------------------ */

export interface DriveParams {
  /** Aceleración al arrancar (u/s²). */
  accel: number;
  /** Frenada cómoda (u/s²): con ella se decide parar en ámbar. */
  brake: number;
  /** Frenada máxima (u/s²). */
  maxBrake: number;
  /** Hueco mínimo entre parachoques en la cola. */
  gap: number;
}

export const DRIVE: Readonly<DriveParams> = { accel: 1.3, brake: 1.5, maxBrake: 6, gap: 0.3 };

/** Velocidad máxima con la que aún se puede parar en `distance` frenando con `brake`. */
export function stoppingSpeed(distance: number, brake: number): number {
  return distance > 0 ? Math.sqrt(2 * brake * distance) : 0;
}

export function brakingDistance(speed: number, brake: number): number {
  return (speed * speed) / (2 * brake);
}

/** Distancia hacia delante de `from` a `to` en una vuelta de longitud L, en [0, L). */
export function aheadOnLoop(from: number, to: number, L: number): number {
  if (L <= 0) return 0;
  const d = (to - from) % L;
  return d < 0 ? d + L : d;
}

export interface SimVehicle {
  /** Centro del vehículo (parámetro del recorrido, en [0, L)). */
  s: number;
  /** Velocidad actual (u/s). */
  v: number;
  /** Velocidad de crucero. */
  cruise: number;
  /** Medio largo. */
  half: number;
  /** Índice de la próxima línea de detención (−1 si la vuelta no tiene). */
  stop: number;
  /** Decidió pasar la línea actual (estaba demasiado cerca al ponerse en ámbar). */
  go: boolean;
  /** Frenando o parado (pilotos de freno). */
  braking: boolean;
}

export interface LoopTraffic {
  length: number;
  stops: readonly StopPoint[];
  /** Ordenados por s creciente: el de delante de i es i + 1 (y el del último, el primero). */
  vehicles: SimVehicle[];
}

/** Lee la luz de un cruce para un eje (la escena la cachea por frame). */
export type LightReader = (intersection: number, axis: SignalAxis) => SignalLight;

/** Coloca cada vehículo ante su próxima línea de detención (tras repartirlos por la vuelta). */
export function resetStops(loop: LoopTraffic): void {
  const L = loop.length;
  for (const v of loop.vehicles) {
    v.stop = -1;
    v.go = false;
    let best = Infinity;
    loop.stops.forEach((sp, k) => {
      const d = aheadOnLoop(v.s + v.half, sp.s, L);
      if (d < best) {
        best = d;
        v.stop = k;
      }
    });
  }
}

/**
 * Avanza una vuelta `dt` segundos. Cada vehículo respeta: el hueco con el de delante (nunca se
 * solapan: el avance se acota a lo que permite el de delante, que solo avanza) y la línea de
 * detención si su luz está en rojo, o en ámbar si aún puede parar con frenada cómoda; si ya está
 * demasiado cerca en ámbar, pasa y despeja el cruce. Sin reservas de memoria.
 */
export function stepLoop(loop: LoopTraffic, dt: number, light: LightReader, p: Readonly<DriveParams> = DRIVE): void {
  const vs = loop.vehicles;
  const n = vs.length;
  const L = loop.length;
  const stops = loop.stops;
  const nStops = stops.length;
  if (n === 0 || dt <= 0) return;
  for (let j = 0; j < n; j++) {
    const v = vs[j];
    if (!v) continue;
    const front = v.s + v.half;
    let limit = Infinity;
    if (n > 1) {
      const lead = vs[(j + 1) % n];
      if (lead) limit = aheadOnLoop(front, lead.s - lead.half, L) - p.gap;
    }
    const sp = v.stop >= 0 ? stops[v.stop] : undefined;
    let toLine = Infinity;
    if (sp) {
      toLine = aheadOnLoop(front, sp.s, L);
      const l = light(sp.intersection, sp.axis);
      if (l === "green") {
        v.go = false;
      } else if (!v.go) {
        // Ámbar: pasa solo si iba sin frenar y parar exigiría más del doble de la frenada cómoda
        // (quien ya frena hacia la línea nunca cambia de idea a mitad). Rojo: solo si es imposible.
        if (l === "amber" && !v.braking && toLine < 0.5 * brakingDistance(v.v, p.brake)) v.go = true;
        else if (l === "red" && toLine < brakingDistance(v.v, p.maxBrake) - 0.02) v.go = true;
        else limit = Math.min(limit, toLine);
      }
    }
    const vMax = Math.min(v.cruise, stoppingSpeed(limit, p.brake));
    let nv = v.v;
    if (nv < vMax) nv = Math.min(vMax, nv + p.accel * dt);
    else nv = Math.max(vMax, nv - p.maxBrake * dt);
    let step = nv * dt;
    if (step > limit) {
      step = Math.max(0, limit);
      nv = step / dt;
    }
    v.braking = nv < v.v - 1e-3 || nv < 0.04;
    v.v = nv;
    if (sp && step > toLine && nStops > 0) {
      v.stop = (v.stop + 1) % nStops;
      v.go = false;
    }
    v.s += step;
    if (v.s >= L) v.s -= L;
  }
}
