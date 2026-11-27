// Geometría fusionada con colores de vértice: cajas, cilindros, tejados a dos aguas, anillos,
// discos y cuadriláteros en una sola BufferGeometry (un draw call por material). Se usa solo al
// construir la ciudad (reserva memoria libremente); nunca en el bucle por frame.
import * as THREE from "three";

const tmpMatrix = new THREE.Matrix4();
const tmpNormalMatrix = new THREE.Matrix3();
const tmpQuat = new THREE.Quaternion();
const tmpPos = new THREE.Vector3();
const tmpScale = new THREE.Vector3();
const tmpV = new THREE.Vector3();
const tmpColor = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

/** Color en espacio lineal (los colores de vértice de Three.js son lineales). */
export function linearColor(color: THREE.ColorRepresentation, out = new THREE.Color()): THREE.Color {
  return out.set(color);
}

export class MergeBuilder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly col: number[] = [];
  private readonly uvs: number[] | null;
  private readonly idx: number[] = [];
  /** Geometrías base reutilizadas (cubo y cilindros unitarios por número de segmentos). */
  private readonly cache = new Map<string, THREE.BufferGeometry>();

  constructor(withUv = false) {
    this.uvs = withUv ? [] : null;
  }

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  get isEmpty(): boolean {
    return this.idx.length === 0;
  }

  private base(key: string, make: () => THREE.BufferGeometry): THREE.BufferGeometry {
    let g = this.cache.get(key);
    if (!g) {
      g = make();
      this.cache.set(key, g);
    }
    return g;
  }

  /**
   * Añade una geometría transformada por `m` con un color. `bottomShade` (< 1) oscurece los
   * vértices de la base (falsa oclusión contra el suelo) según la y local mínima.
   */
  addGeometry(geo: THREE.BufferGeometry, m: THREE.Matrix4, color: THREE.ColorRepresentation, bottomShade = 1): void {
    const p = geo.getAttribute("position");
    const n = geo.getAttribute("normal");
    const uv = geo.getAttribute("uv");
    tmpNormalMatrix.getNormalMatrix(m);
    tmpColor.set(color);
    const r = tmpColor.r;
    const g = tmpColor.g;
    const b = tmpColor.b;
    let minY = Infinity;
    if (bottomShade < 1) for (let i = 0; i < p.count; i++) minY = Math.min(minY, p.getY(i));
    const start = this.pos.length / 3;
    for (let i = 0; i < p.count; i++) {
      const ly = p.getY(i);
      tmpV.fromBufferAttribute(p, i).applyMatrix4(m);
      this.pos.push(tmpV.x, tmpV.y, tmpV.z);
      if (n) {
        tmpV.fromBufferAttribute(n, i).applyMatrix3(tmpNormalMatrix).normalize();
        this.nor.push(tmpV.x, tmpV.y, tmpV.z);
      } else {
        this.nor.push(0, 1, 0);
      }
      const k = bottomShade < 1 && ly <= minY + 1e-6 ? bottomShade : 1;
      this.col.push(r * k, g * k, b * k);
      if (this.uvs) this.uvs.push(uv ? uv.getX(i) : 0, uv ? uv.getY(i) : 0);
    }
    const index = geo.getIndex();
    if (index) for (let i = 0; i < index.count; i++) this.idx.push(start + index.getX(i));
    else for (let i = 0; i < p.count; i++) this.idx.push(start + i);
  }

  /** Caja centrada en (x, y, z), girada `rotY` sobre su centro. */
  box(x: number, y: number, z: number, w: number, h: number, d: number, color: THREE.ColorRepresentation, rotY = 0, bottomShade = 1): void {
    const geo = this.base("box", () => new THREE.BoxGeometry(1, 1, 1));
    tmpQuat.setFromAxisAngle(UP, rotY);
    tmpMatrix.compose(tmpPos.set(x, y, z), tmpQuat, tmpScale.set(w, h, d));
    this.addGeometry(geo, tmpMatrix, color, bottomShade);
  }

  /** Caja con base en y0 (más cómoda para apilar). */
  boxOn(x: number, y0: number, z: number, w: number, h: number, d: number, color: THREE.ColorRepresentation, rotY = 0, bottomShade = 1): void {
    this.box(x, y0 + h / 2, z, w, h, d, color, rotY, bottomShade);
  }

  /** Caja con una matriz arbitraria aplicada a un cubo unitario centrado. */
  boxMatrix(m: THREE.Matrix4, color: THREE.ColorRepresentation): void {
    this.addGeometry(this.base("box", () => new THREE.BoxGeometry(1, 1, 1)), m, color);
  }

  /** Cilindro (o tronco de cono) con base en y0. */
  cylinder(x: number, y0: number, z: number, rTop: number, rBottom: number, h: number, segments: number, color: THREE.ColorRepresentation, openEnded = false): void {
    // Unitario por proporción de radios: se escala en x/z por el radio inferior (o superior si es 0).
    const ref = rBottom > 1e-6 ? rBottom : rTop;
    const ratio = rBottom > 1e-6 ? rTop / rBottom : 1;
    const bottomRatio = rBottom > 1e-6 ? 1 : 0;
    const key = `cyl:${segments}:${ratio.toFixed(3)}:${bottomRatio}:${openEnded ? 1 : 0}`;
    const geo = this.base(key, () => new THREE.CylinderGeometry(ratio, bottomRatio, 1, segments, 1, openEnded).translate(0, 0.5, 0));
    tmpMatrix.compose(tmpPos.set(x, y0, z), tmpQuat.identity(), tmpScale.set(ref, h, ref));
    this.addGeometry(geo, tmpMatrix, color);
  }

  /** Esfera de baja resolución (icosaedro) centrada. */
  blob(x: number, y: number, z: number, rx: number, ry: number, rz: number, color: THREE.ColorRepresentation, detail = 0): void {
    const geo = this.base(`ico:${detail}`, () => new THREE.IcosahedronGeometry(1, detail));
    tmpMatrix.compose(tmpPos.set(x, y, z), tmpQuat.identity(), tmpScale.set(rx, ry, rz));
    this.addGeometry(geo, tmpMatrix, color);
  }

  /** Anillo plano horizontal (mirando arriba) a la altura y. */
  annulus(x: number, y: number, z: number, rIn: number, rOut: number, segments: number, color: THREE.ColorRepresentation): void {
    const geo = new THREE.RingGeometry(rIn, rOut, segments, 1).rotateX(-Math.PI / 2);
    tmpMatrix.makeTranslation(x, y, z);
    this.addGeometry(geo, tmpMatrix, color);
    geo.dispose();
  }

  /** Disco plano horizontal (mirando arriba). */
  disc(x: number, y: number, z: number, r: number, segments: number, color: THREE.ColorRepresentation): void {
    const geo = this.base(`disc:${segments}`, () => new THREE.CircleGeometry(1, segments).rotateX(-Math.PI / 2));
    tmpMatrix.compose(tmpPos.set(x, y, z), tmpQuat.identity(), tmpScale.set(r, 1, r));
    this.addGeometry(geo, tmpMatrix, color);
  }

  /**
   * Tejado a dos aguas: cumbrera a lo largo del eje x local (largo `w`), fondo `d`, altura `h`,
   * con base en y0 y giro `rotY`. Normales planas por cara.
   */
  gable(x: number, y0: number, z: number, w: number, d: number, h: number, color: THREE.ColorRepresentation, rotY = 0, gableColor?: THREE.ColorRepresentation): void {
    const hw = w / 2;
    const hd = d / 2;
    const c = Math.cos(rotY);
    const s = Math.sin(rotY);
    const P = (lx: number, ly: number, lz: number): [number, number, number] => [x + lx * c + lz * s, y0 + ly, z - lx * s + lz * c];
    const N = (lx: number, ly: number, lz: number): [number, number, number] => {
      const l = Math.hypot(lx, ly, lz) || 1;
      return [(lx * c + lz * s) / l, ly / l, (-lx * s + lz * c) / l];
    };
    const slope = Math.hypot(hd, h);
    // Faldón +z y faldón −z.
    this.quad(P(-hw, 0, hd), P(hw, 0, hd), P(hw, h, 0), P(-hw, h, 0), N(0, hd / slope, h / slope), color);
    this.quad(P(hw, 0, -hd), P(-hw, 0, -hd), P(-hw, h, 0), P(hw, h, 0), N(0, hd / slope, -h / slope), color);
    // Hastiales (triángulos) en ±x.
    const gc = gableColor ?? color;
    this.tri(P(hw, 0, hd), P(hw, 0, -hd), P(hw, h, 0), N(1, 0, 0), gc);
    this.tri(P(-hw, 0, -hd), P(-hw, 0, hd), P(-hw, h, 0), N(-1, 0, 0), gc);
  }

  /** Cuadrilátero a, b, c, d (antihorario visto desde fuera) con normal plana y UV opcionales. */
  quad(
    a: readonly number[],
    b: readonly number[],
    c: readonly number[],
    d: readonly number[],
    n: readonly number[],
    color: THREE.ColorRepresentation,
    uv?: readonly number[],
    bottomShade = 1,
  ): void {
    tmpColor.set(color);
    const start = this.pos.length / 3;
    const verts = [a, b, c, d];
    for (let i = 0; i < 4; i++) {
      const v = verts[i] ?? a;
      this.pos.push(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
      this.nor.push(n[0] ?? 0, n[1] ?? 1, n[2] ?? 0);
      const k = i < 2 ? bottomShade : 1;
      this.col.push(tmpColor.r * k, tmpColor.g * k, tmpColor.b * k);
      if (this.uvs) this.uvs.push(uv?.[i * 2] ?? 0, uv?.[i * 2 + 1] ?? 0);
    }
    this.idx.push(start, start + 1, start + 2, start, start + 2, start + 3);
  }

  tri(a: readonly number[], b: readonly number[], c: readonly number[], n: readonly number[], color: THREE.ColorRepresentation): void {
    tmpColor.set(color);
    const start = this.pos.length / 3;
    for (const v of [a, b, c]) {
      this.pos.push(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
      this.nor.push(n[0] ?? 0, n[1] ?? 1, n[2] ?? 0);
      this.col.push(tmpColor.r, tmpColor.g, tmpColor.b);
      if (this.uvs) this.uvs.push(0, 0);
    }
    this.idx.push(start, start + 1, start + 2);
  }

  /**
   * Pared vertical de (ax, az) a (bx, bz) entre y0 e y1 que mira hacia fuera (normal = (−dz, dx)
   * del recorrido a→b). Con UV en unidades dadas por `uv` [u0, v0, u1, v1].
   */
  wall(ax: number, az: number, bx: number, bz: number, y0: number, y1: number, color: THREE.ColorRepresentation, uv?: readonly [number, number, number, number], bottomShade = 1): void {
    const len = Math.hypot(bx - ax, bz - az) || 1;
    const nx = -(bz - az) / len;
    const nz = (bx - ax) / len;
    const u = uv ?? [0, 0, 0, 0];
    this.quad([ax, y0, az], [bx, y0, bz], [bx, y1, bz], [ax, y1, az], [nx, 0, nz], color, [u[0], u[1], u[2], u[1], u[2], u[3], u[0], u[3]], bottomShade);
  }

  /** Cara superior horizontal de un rectángulo. */
  top(minX: number, maxX: number, minZ: number, maxZ: number, y: number, color: THREE.ColorRepresentation): void {
    this.quad([minX, y, maxZ], [maxX, y, maxZ], [maxX, y, minZ], [minX, y, minZ], [0, 1, 0], color);
  }

  /** Genera la BufferGeometry final y libera las geometrías base. */
  build(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(this.nor, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    if (this.uvs) geo.setAttribute("uv", new THREE.Float32BufferAttribute(this.uvs, 2));
    geo.setIndex(this.idx);
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    for (const g of this.cache.values()) g.dispose();
    this.cache.clear();
    return geo;
  }
}
