// Modelos de vóxeles: cajas alineadas a una rejilla de VOXEL unidades (medio vóxel como mucho
// para salientes finos) que se fusionan en una sola BufferGeometry con color por vértice. Dos
// atributos extra que lee el material de los coches (material.ts):
//  - `paint` (0/1): 1 = carrocería, se multiplica por el color de la instancia (instanceColor);
//    0 = color fijo (cristal, neumáticos, cromados, luces, rótulos…);
//  - `glow` (0..1): brillo nocturno (cristales con la cabina iluminada, ventanas del autobús,
//    letreros), escalado por el factor de noche.
// Puro (sin DOM): se puede probar en Node.
import * as THREE from "three";

/** Lado de un vóxel en unidades del mundo. */
export const VOXEL = 0.08;

interface SlotDef {
  color: number;
  paint: number;
  glow: number;
}

/** Ranuras de color (sRGB). Las de carrocería llevan paint = 1. */
export const SLOTS = {
  paint: { color: 0xffffff, paint: 1, glow: 0 },
  /** Carrocería en sombra (bajos, pilares, faldones). */
  paintShade: { color: 0xb8b8b8, paint: 1, glow: 0 },
  glass: { color: 0x26364c, paint: 0, glow: 0.09 },
  glassHi: { color: 0x58779c, paint: 0, glow: 0.09 },
  /** Ventanas que se encienden de noche (autobús, ambulancia, food truck). */
  window: { color: 0x2f4058, paint: 0, glow: 1 },
  tire: { color: 0x1b1d22, paint: 0, glow: 0 },
  rim: { color: 0xa7afb9, paint: 0, glow: 0 },
  rimDark: { color: 0x3b4048, paint: 0, glow: 0 },
  rimCream: { color: 0xe9e1c8, paint: 0, glow: 0 },
  chrome: { color: 0xdfe4ea, paint: 0, glow: 0 },
  trim: { color: 0x2a2e35, paint: 0, glow: 0 },
  grille: { color: 0x16191e, paint: 0, glow: 0 },
  plate: { color: 0xf2f0e6, paint: 0, glow: 0 },
  white: { color: 0xf3f3ef, paint: 0, glow: 0 },
  cream: { color: 0xf0e4c2, paint: 0, glow: 0 },
  black: { color: 0x1e2128, paint: 0, glow: 0 },
  grey: { color: 0x6f7782, paint: 0, glow: 0 },
  red: { color: 0xd8392f, paint: 0, glow: 0 },
  orange: { color: 0xf08a24, paint: 0, glow: 0 },
  yellow: { color: 0xf5c518, paint: 0, glow: 0 },
  green: { color: 0x2f8f4e, paint: 0, glow: 0 },
  blue: { color: 0x2c63c9, paint: 0, glow: 0 },
  teal: { color: 0x1f9e9a, paint: 0, glow: 0 },
  pink: { color: 0xf39bc0, paint: 0, glow: 0 },
  brown: { color: 0x7a4b2a, paint: 0, glow: 0 },
  wood: { color: 0xa8743f, paint: 0, glow: 0 },
  woodDark: { color: 0x74502c, paint: 0, glow: 0 },
  /** Ópticas apagadas (de día): las luces de verdad son superposiciones instanciadas. */
  lens: { color: 0xd9dee6, paint: 0, glow: 0 },
  lensRed: { color: 0x8a1f1f, paint: 0, glow: 0 },
  lensAmber: { color: 0xd88a1c, paint: 0, glow: 0 },
  /** Letreros que brillan de noche (taxi, destino del autobús, menú). */
  signLit: { color: 0xfff1b8, paint: 0, glow: 1 },
  signLitGreen: { color: 0x9df2b4, paint: 0, glow: 1 },
} as const satisfies Record<string, SlotDef>;

export type Slot = keyof typeof SLOTS;

/** Sombreado por cara (look de vóxel): arriba, lados x, lados z, abajo. */
const FACE_SHADE = { top: 1, sideX: 0.95, sideZ: 0.9, bottom: 0.72 } as const;

/** Constructor de un modelo: cajas en unidades de vóxel (x = largo, frente +x; y desde el suelo; z = ancho). */
export class VoxelModel {
  private readonly boxes: { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number; slot: Slot }[] = [];

  /** Caja [x0,x1] × [y0,y1] × [z0,z1] (en vóxeles; se ordenan los extremos). */
  box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, slot: Slot): this {
    if (x0 === x1 || y0 === y1 || z0 === z1) return this;
    this.boxes.push({
      x0: Math.min(x0, x1),
      x1: Math.max(x0, x1),
      y0: Math.min(y0, y1),
      y1: Math.max(y0, y1),
      z0: Math.min(z0, z1),
      z1: Math.max(z0, z1),
      slot,
    });
    return this;
  }

  /** Par simétrico respecto al plano z = 0: [z0, z1] y [−z1, −z0]. */
  pair(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, slot: Slot): this {
    this.box(x0, x1, y0, y1, z0, z1, slot);
    return this.box(x0, x1, y0, y1, -z1, -z0, slot);
  }

  /** Caja centrada en z (ancho total `w`). */
  mid(x0: number, x1: number, y0: number, y1: number, w: number, slot: Slot): this {
    return this.box(x0, x1, y0, y1, -w / 2, w / 2, slot);
  }

  get boxCount(): number {
    return this.boxes.length;
  }

  /** Geometría fusionada en unidades del mundo (VOXEL por vóxel), con índices. */
  build(): THREE.BufferGeometry {
    const n = this.boxes.length;
    const pos = new Float32Array(n * 24 * 3);
    const nor = new Float32Array(n * 24 * 3);
    const col = new Float32Array(n * 24 * 3);
    const paint = new Float32Array(n * 24);
    const glow = new Float32Array(n * 24);
    const index = n * 24 > 65535 ? new Uint32Array(n * 36) : new Uint16Array(n * 36);
    const c = new THREE.Color();
    let v = 0;
    let t = 0;
    const face = (
      ax: number, ay: number, az: number,
      bx: number, by: number, bz: number,
      cx: number, cy: number, cz: number,
      dx: number, dy: number, dz: number,
      nx: number, ny: number, nz: number,
      shade: number, def: SlotDef,
    ): void => {
      c.setHex(def.color);
      const r = c.r * shade;
      const g = c.g * shade;
      const b = c.b * shade;
      const quad = [ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz];
      for (let k = 0; k < 4; k++) {
        const o = (v + k) * 3;
        pos[o] = (quad[k * 3] ?? 0) * VOXEL;
        pos[o + 1] = (quad[k * 3 + 1] ?? 0) * VOXEL;
        pos[o + 2] = (quad[k * 3 + 2] ?? 0) * VOXEL;
        nor[o] = nx;
        nor[o + 1] = ny;
        nor[o + 2] = nz;
        col[o] = r;
        col[o + 1] = g;
        col[o + 2] = b;
        paint[v + k] = def.paint;
        glow[v + k] = def.glow;
      }
      index[t++] = v;
      index[t++] = v + 1;
      index[t++] = v + 2;
      index[t++] = v;
      index[t++] = v + 2;
      index[t++] = v + 3;
      v += 4;
    };
    for (const bx of this.boxes) {
      const def: SlotDef = SLOTS[bx.slot];
      const { x0, x1, y0, y1, z0, z1 } = bx;
      // Caras con vértices en sentido antihorario vistos desde fuera.
      face(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, 1, 0, 0, FACE_SHADE.sideX, def);
      face(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, -1, 0, 0, FACE_SHADE.sideX, def);
      face(x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0, 0, 1, 0, FACE_SHADE.top, def);
      face(x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1, 0, -1, 0, FACE_SHADE.bottom, def);
      face(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, 1, FACE_SHADE.sideZ, def);
      face(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0, 0, -1, FACE_SHADE.sideZ, def);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(col, 3));
    geometry.setAttribute("paint", new THREE.BufferAttribute(paint, 1));
    geometry.setAttribute("glow", new THREE.BufferAttribute(glow, 1));
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return geometry;
  }
}

/** Ruedas en los ejes `xs`: neumático de diámetro 2r que sobresale un poco del costado y tapacubos. */
export function wheels(m: VoxelModel, xs: readonly number[], halfW: number, r = 1.5, hub: Slot = "rim"): void {
  for (const x of xs) {
    m.pair(x - r, x + r, 0, 2 * r, halfW - 1.6, halfW + 0.15, "tire");
    m.pair(x - r * 0.45, x + r * 0.45, r * 0.55, r * 1.45, halfW + 0.15, halfW + 0.3, hub);
  }
}
