// Recorridos de vehículos y peatones: rectángulos de esquinas redondeadas (vueltas a manzanas)
// y polilíneas (desvíos hasta una puerta, paseos de ida y vuelta). Funciones puras sin
// reservas de memoria: escriben en un objeto de salida reutilizable (aptas para cada frame).

export interface PathRect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** Punto + dirección de avance (unitaria) sobre un recorrido. */
export interface PathPoint {
  x: number;
  z: number;
  dx: number;
  dz: number;
}

export function createPathPoint(): PathPoint {
  return { x: 0, z: 0, dx: 1, dz: 0 };
}

/* ------------------------------------------------------------------ */
/* Rectángulo redondeado                                                */
/* ------------------------------------------------------------------ */

/**
 * Vuelta a un rectángulo con esquinas redondeadas de radio `r`, en el sentido en que la manzana
 * queda siempre a la derecha (circulación por la derecha, giros a la derecha): borde +z hacia −x,
 * borde −x hacia −z, borde −z hacia +x y borde +x hacia +z. s = 0 en la esquina (+x, +z).
 */
export class LoopPath {
  readonly length: number;
  private readonly w: number;
  private readonly d: number;
  private readonly arc: number;

  constructor(
    readonly rect: Readonly<PathRect>,
    readonly radius: number,
  ) {
    const maxR = Math.min(rect.maxX - rect.minX, rect.maxZ - rect.minZ) / 2;
    this.radius = Math.max(0, Math.min(radius, maxR));
    this.w = rect.maxX - rect.minX - 2 * this.radius;
    this.d = rect.maxZ - rect.minZ - 2 * this.radius;
    this.arc = (Math.PI * this.radius) / 2;
    this.length = 2 * this.w + 2 * this.d + 4 * this.arc;
  }

  /** Punto a la distancia `s` (se envuelve) en el sentido de la vuelta. */
  pointAt(s: number, out: PathPoint): PathPoint {
    const { rect, radius: r, w, d, arc } = this;
    const L = this.length;
    let t = L > 0 ? s % L : 0;
    if (t < 0) t += L;
    // Tramos: recta +z, esquina, recta −x, esquina, recta −z, esquina, recta +x, esquina.
    for (let k = 0; k < 4; k++) {
      const len = k % 2 === 0 ? w : d;
      if (t <= len) {
        straightPoint(rect, r, k, t, out);
        return out;
      }
      t -= len;
      if (t <= arc) {
        cornerPoint(rect, r, k, arc > 0 ? t / arc : 0, out);
        return out;
      }
      t -= arc;
    }
    straightPoint(rect, r, 0, 0, out);
    return out;
  }

  /**
   * Distancia s del punto del recorrido más cercano a (x, z) sobre las rectas (las esquinas se
   * evitan: el resultado cae como mucho al final de la recta). Sirve para anclar desvíos.
   */
  paramOf(x: number, z: number): number {
    const { rect, radius: r, w, d, arc } = this;
    const cx = Math.min(rect.maxX - r, Math.max(rect.minX + r, x));
    const cz = Math.min(rect.maxZ - r, Math.max(rect.minZ + r, z));
    // Distancia a cada recta y su parámetro.
    const candidates: [number, number][] = [
      [Math.abs(z - rect.maxZ) + Math.abs(x - cx), rect.maxX - r - cx],
      [Math.abs(x - rect.minX) + Math.abs(z - cz), w + arc + (rect.maxZ - r - cz)],
      [Math.abs(z - rect.minZ) + Math.abs(x - cx), w + d + 2 * arc + (cx - rect.minX - r)],
      [Math.abs(x - rect.maxX) + Math.abs(z - cz), 2 * w + d + 3 * arc + (cz - rect.minZ - r)],
    ];
    let best = candidates[0] ?? [0, 0];
    for (const c of candidates) if (c[0] < best[0]) best = c;
    return best[1];
  }
}

function straightPoint(rect: Readonly<PathRect>, r: number, k: number, t: number, out: PathPoint): void {
  switch (k) {
    case 0: // borde +z, hacia −x
      out.x = rect.maxX - r - t;
      out.z = rect.maxZ;
      out.dx = -1;
      out.dz = 0;
      return;
    case 1: // borde −x, hacia −z
      out.x = rect.minX;
      out.z = rect.maxZ - r - t;
      out.dx = 0;
      out.dz = -1;
      return;
    case 2: // borde −z, hacia +x
      out.x = rect.minX + r + t;
      out.z = rect.minZ;
      out.dx = 1;
      out.dz = 0;
      return;
    default: // borde +x, hacia +z
      out.x = rect.maxX;
      out.z = rect.minZ + r + t;
      out.dx = 0;
      out.dz = 1;
  }
}

/** Esquina k (0..3) tras la recta k; u en 0..1. Ángulo de π/2 + kπ/2 a π + kπ/2. */
function cornerPoint(rect: Readonly<PathRect>, r: number, k: number, u: number, out: PathPoint): void {
  let cx: number;
  let cz: number;
  if (k === 0) {
    cx = rect.minX + r;
    cz = rect.maxZ - r;
  } else if (k === 1) {
    cx = rect.minX + r;
    cz = rect.minZ + r;
  } else if (k === 2) {
    cx = rect.maxX - r;
    cz = rect.minZ + r;
  } else {
    cx = rect.maxX - r;
    cz = rect.maxZ - r;
  }
  const a = Math.PI / 2 + (k * Math.PI) / 2 + (u * Math.PI) / 2;
  const c = Math.cos(a);
  const s = Math.sin(a);
  out.x = cx + r * c;
  out.z = cz + r * s;
  out.dx = -s;
  out.dz = c;
}

/* ------------------------------------------------------------------ */
/* Polilínea                                                            */
/* ------------------------------------------------------------------ */

/** Polilínea abierta (x0, z0, x1, z1, …) recorrida por longitud de arco. */
export class LinePath {
  readonly length: number;
  private readonly pts: Float64Array;
  private readonly cum: Float64Array;

  constructor(points: readonly (readonly [number, number])[]) {
    const n = Math.max(1, points.length);
    this.pts = new Float64Array(n * 2);
    this.cum = new Float64Array(n);
    let total = 0;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (!p) continue;
      this.pts[i * 2] = p[0];
      this.pts[i * 2 + 1] = p[1];
      if (i > 0) {
        total += Math.hypot(p[0] - (this.pts[i * 2 - 2] ?? 0), p[1] - (this.pts[i * 2 - 1] ?? 0));
      }
      this.cum[i] = total;
    }
    this.length = total;
  }

  get pointCount(): number {
    return this.cum.length;
  }

  /** Punto a la distancia s (acotada a [0, length]); la dirección es la del avance. */
  pointAt(s: number, out: PathPoint): PathPoint {
    const n = this.cum.length;
    const t = Math.max(0, Math.min(this.length, s));
    let i = 1;
    while (i < n - 1 && (this.cum[i] ?? 0) < t) i++;
    const x0 = this.pts[(i - 1) * 2] ?? 0;
    const z0 = this.pts[(i - 1) * 2 + 1] ?? 0;
    const x1 = this.pts[i * 2] ?? x0;
    const z1 = this.pts[i * 2 + 1] ?? z0;
    const c0 = this.cum[i - 1] ?? 0;
    const seg = (this.cum[i] ?? c0) - c0;
    const u = seg > 0 ? (t - c0) / seg : 0;
    out.x = x0 + (x1 - x0) * u;
    out.z = z0 + (z1 - z0) * u;
    if (seg > 0) {
      out.dx = (x1 - x0) / seg;
      out.dz = (z1 - z0) / seg;
    }
    return out;
  }
}
