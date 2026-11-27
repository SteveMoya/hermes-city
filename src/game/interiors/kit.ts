// Kit low-poly compartido por los interiores: geometrías extra (cono, toro, disco), un
// constructor que apila piezas estáticas en lotes instanciados (MeshBatch: un InstancedMesh por
// geometría+material) y piezas sueltas para lo que se anima o cuelga de una pared.
//
// Materiales: siempre del MaterialKit del edificio (se atenúan con el foco y se liberan al
// reconstruir). Geometrías extra: una sola copia para toda la escena (la libera el dispose de la
// escena al recorrerla; si eso pasa, la caché se rehace sola en el siguiente uso).
import * as THREE from "three";
import type { FloorKind } from "../../lib/types";
import { MeshBatch, type MaterialKit, type SharedGeometries } from "../engine/resources";
import { FLOOR_D, FLOOR_H, FLOOR_W, SLAB_T, WALL_T } from "../layout";
import { mixHex } from "../sprites";

/** Animación de un objeto del interior (mismo contrato que `Animated` de buildings.ts). */
export interface InteriorAnimated {
  update: (t: number) => void;
  /** Pose estática (movimiento reducido). */
  rest: () => void;
}

/** Paredes con decoración colgada (se oculta cuando el núcleo desvanece esa pared). */
export type DecorWall = "back" | "left";

export interface InteriorGeometries {
  cone: THREE.ConeGeometry;
  torus: THREE.TorusGeometry;
  disc: THREE.CylinderGeometry;
  sphere: THREE.SphereGeometry;
}

let extra: InteriorGeometries | null = null;

/** Geometrías extra compartidas (perezosas). */
export function interiorGeometries(): InteriorGeometries {
  if (extra) return extra;
  const created: InteriorGeometries = {
    cone: new THREE.ConeGeometry(0.5, 1, 10, 1, true),
    torus: new THREE.TorusGeometry(0.5, 0.09, 6, 18),
    disc: new THREE.CylinderGeometry(0.5, 0.5, 1, 16),
    sphere: new THREE.SphereGeometry(0.5, 10, 8),
  };
  // Si la escena las libera al destruirse, la próxima escena crea otras.
  for (const geometry of Object.values(created)) {
    geometry.addEventListener("dispose", () => {
      extra = null;
    });
  }
  extra = created;
  return created;
}

/** Y local del pavimento del piso (el grupo del nivel tiene y = 0 en la base de la losa). */
export const FLOOR_Y = SLAB_T;
/** Altura libre hasta la losa de arriba. */
export const CEILING = FLOOR_H - SLAB_T;
/** Cara interior de las paredes con decoración. */
export const BACK_FACE_Z = -FLOOR_D / 2 + WALL_T;
export const LEFT_FACE_X = -FLOOR_W / 2 + WALL_T;

const tmpMatrix = new THREE.Matrix4();
const tmpQuat = new THREE.Quaternion();
const tmpEuler = new THREE.Euler();
const tmpPos = new THREE.Vector3();
const tmpScale = new THREE.Vector3();

export interface InteriorParts {
  /** Todo lo seleccionable del interior (lleva al piso). */
  pickables: THREE.Object3D[];
  /** Grupos colgados de cada pared (el núcleo los oculta con la pared). */
  decor: Record<DecorWall, THREE.Group>;
}

/**
 * Constructor de un interior. Las alturas se dan desde el pavimento (`y0` = base de la pieza);
 * x/z son locales del edificio.
 */
/** Color + material base (paleta) de un material "de color" del interior. */
interface PaletteInfo {
  readonly color: THREE.Color;
  /** Clave del material base compartido (rugosidad/metal o brillo). */
  readonly base: string;
  readonly create: () => THREE.Material;
}

interface PaletteEntry {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  cast: boolean;
  receive: boolean;
  matrices: THREE.Matrix4[];
  colors: THREE.Color[];
}

export class InteriorBuilder {
  readonly batch: MeshBatch;
  private readonly walls: Record<DecorWall, MeshBatch>;
  readonly decor: Record<DecorWall, THREE.Group>;
  readonly pickables: THREE.Object3D[] = [];
  readonly x: InteriorGeometries;
  /**
   * Rendimiento: los materiales de `std()`/`glow()` no se dibujan tal cual. Cada uno es solo un
   * color sobre un material base compartido; las piezas se agrupan por geometría + material base
   * en un InstancedMesh con color por instancia (de decenas de draw calls por piso a unas pocas).
   */
  private readonly palette = new Map<THREE.Material, PaletteInfo>();
  private readonly tokens = new Map<string, THREE.Material>();
  private readonly paletteEntries = new Map<string, PaletteEntry>();

  constructor(
    readonly kind: FloorKind,
    readonly kit: MaterialKit,
    readonly g: SharedGeometries,
    readonly group: THREE.Group,
    readonly accent: string,
    readonly dept: string,
    readonly animated: InteriorAnimated[],
  ) {
    this.batch = new MeshBatch(g.unitBox);
    this.walls = { back: new MeshBatch(g.unitBox), left: new MeshBatch(g.unitBox) };
    this.decor = { back: new THREE.Group(), left: new THREE.Group() };
    this.decor.back.name = "decor:back";
    this.decor.left.name = "decor:left";
    group.add(this.decor.back, this.decor.left);
    this.x = interiorGeometries();
  }

  /* ---------------- Materiales ---------------- */

  std(color: string, roughness = 0.8, metalness = 0.05): THREE.MeshStandardMaterial {
    // Rugosidad/metal en pocos escalones: menos materiales base, mismo aspecto low-poly.
    const r = Math.round(roughness * 5) / 5;
    const m = Math.round(metalness * 5) / 5;
    return this.paletteToken(`std:${r}:${m}`, color, () => new THREE.MeshStandardMaterial({ color: "#FFFFFF", roughness: r, metalness: m }));
  }

  /** Material que brilla (pantallas, notas, neón): sin luces ni tone mapping. */
  glow(color: string): THREE.MeshBasicMaterial {
    return this.paletteToken("glow", color, () => new THREE.MeshBasicMaterial({ color: "#FFFFFF", toneMapped: false }));
  }

  /**
   * Material "ficha" de un color (no se dibuja: se sustituye por el material base con color por
   * instancia al volcar). Se crea uno por color y base; nunca llega a la GPU y se libera en
   * `finish()`. Solo vale para piezas del lote (box/cyl/piece/wallBox), no para mallas sueltas.
   */
  private paletteToken<T extends THREE.MeshStandardMaterial | THREE.MeshBasicMaterial>(base: string, color: string, create: () => T): T {
    const key = `${base}|${color}`;
    const hit = this.tokens.get(key);
    if (hit) return hit as T;
    const token = create();
    this.tokens.set(key, token);
    this.palette.set(token, { color: new THREE.Color(color), base, create });
    return token;
  }

  /**
   * Destino común de todas las piezas: las de color de paleta van al lote con color por
   * instancia; el resto (texturas, materiales animados) al MeshBatch de su grupo.
   */
  private add(target: "level" | DecorWall, geometry: THREE.BufferGeometry, material: THREE.Material, matrix: THREE.Matrix4, cast: boolean, receive: boolean): void {
    const info = this.palette.get(material);
    if (!info) {
      (target === "level" ? this.batch : this.walls[target]).add(geometry, material, matrix, cast, receive);
      return;
    }
    const key = `${target}|${geometry.uuid}|${info.base}|${cast ? 1 : 0}${receive ? 1 : 0}`;
    let entry = this.paletteEntries.get(key);
    if (!entry) {
      const base = this.kit.custom(`palette:${info.base}`, info.create);
      entry = { geometry, material: base, cast, receive, matrices: [], colors: [] };
      this.paletteEntries.set(key, entry);
    }
    entry.matrices.push(matrix);
    entry.colors.push(info.color);
  }

  /** Material con textura (suelo, pantalla, neón). */
  textured(key: string, map: THREE.Texture, basic: boolean, transparent = false): THREE.Material {
    return this.kit.custom(`tex:${key}`, () =>
      basic
        ? new THREE.MeshBasicMaterial({ map, toneMapped: false, transparent, depthWrite: !transparent })
        : new THREE.MeshStandardMaterial({ map, roughness: 0.85, metalness: 0.02 }),
    );
  }

  /** Tono del departamento mezclado con un color base. */
  tint(base: string, amount: number): string {
    return mixHex(base, this.dept, amount);
  }

  /* ---------------- Piezas estáticas (lote) ---------------- */

  /** Caja apoyada a `y0` sobre el pavimento. */
  box(w: number, h: number, d: number, x: number, y0: number, z: number, material: THREE.Material, shadow = true): void {
    this.add("level", this.g.unitBox, material, new THREE.Matrix4().makeScale(w, h, d).setPosition(x, FLOOR_Y + y0 + h / 2, z), shadow, shadow);
  }

  /** Cilindro vertical (radio, alto) apoyado a `y0`. */
  cyl(r: number, h: number, x: number, y0: number, z: number, material: THREE.Material, shadow = true): void {
    this.add("level", this.g.cylinder, material, new THREE.Matrix4().makeScale(r * 2, h, r * 2).setPosition(x, FLOOR_Y + y0 + h / 2, z), shadow, false);
  }

  /** Geometría cualquiera con escala y giro (radianes) centrada en (x, y, z) absolutos del nivel. */
  piece(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    rx = 0,
    ry = 0,
    rz = 0,
    shadow = true,
  ): void {
    tmpQuat.setFromEuler(tmpEuler.set(rx, ry, rz));
    tmpMatrix.compose(tmpPos.set(x, y, z), tmpQuat, tmpScale.set(sx, sy, sz));
    this.add("level", geometry, material, tmpMatrix.clone(), shadow, false);
  }

  /** Planta en maceta (hojas low-poly). */
  plant(x: number, z: number, size: number): void {
    this.cyl(0.15 * size, 0.28 * size, x, 0, z, this.std("#9A3412", 0.8));
    // Hojas con sombreado plano: material base propio y el verde por instancia.
    const flat = (): THREE.MeshStandardMaterial => new THREE.MeshStandardMaterial({ color: "#FFFFFF", flatShading: true, roughness: 0.8 });
    const leaves = this.paletteToken("leaves", "#22C55E", flat);
    this.piece(this.g.leaf, leaves, x, FLOOR_Y + 0.55 * size, z, 0.55 * size, 0.72 * size, 0.55 * size);
    const dark = this.paletteToken("leaves", "#15803D", flat);
    this.piece(this.g.leaf, dark, x + 0.06 * size, FLOOR_Y + 0.78 * size, z - 0.04 * size, 0.34 * size, 0.42 * size, 0.34 * size);
  }

  /** Estantería con libros de colores (larga en x si `alongX`, si no en z). */
  bookshelf(x: number, z: number, length: number, depth: number, height: number, alongX: boolean): void {
    const wood = this.std("#5B3A21", 0.8);
    const w = alongX ? length : depth;
    const d = alongX ? depth : length;
    // Laterales, baldas y fondo.
    this.box(alongX ? 0.04 : depth, height, alongX ? depth : 0.04, alongX ? x - length / 2 : x, 0, alongX ? z : z - length / 2, wood);
    this.box(alongX ? 0.04 : depth, height, alongX ? depth : 0.04, alongX ? x + length / 2 : x, 0, alongX ? z : z + length / 2, wood);
    const shelves = Math.max(2, Math.round(height / 0.3));
    const books = ["#DC2626", "#2563EB", "#F59E0B", "#16A34A", "#7C3AED", "#E2E8F0", "#0EA5E9"];
    for (let s = 0; s <= shelves; s++) {
      const y = (s * height) / shelves;
      this.box(w, 0.03, d, x, Math.min(y, height - 0.03), z, wood, s === 0);
      if (s === shelves) continue;
      // Libros: alturas y colores variados, de un lado a otro de la balda.
      const n = Math.floor(length / 0.07) - 1;
      for (let i = 0; i < n; i++) {
        if ((i + s) % 5 === 4) continue;
        const color = books[(i * 3 + s * 2) % books.length] ?? "#2563EB";
        const bh = 0.15 + ((i * 7 + s) % 4) * 0.02;
        const along = -length / 2 + 0.06 + i * 0.07;
        this.box(alongX ? 0.05 : depth * 0.7, bh, alongX ? depth * 0.7 : 0.05, alongX ? x + along : x, y + 0.03, alongX ? z : z + along, this.std(color, 0.7), false);
      }
    }
  }

  /** Silla de oficina (asiento, respaldo y pie) mirando a +z (la cámara). */
  chair(x: number, z: number, color: string, backAtZ: number): void {
    const seat = this.std(color, 0.7);
    const metal = this.std("#475569", 0.4, 0.5);
    this.cyl(0.03, 0.22, x, 0.02, z, metal, false);
    this.box(0.3, 0.02, 0.06, x, 0.02, z, metal, false);
    this.box(0.06, 0.02, 0.3, x, 0.02, z, metal, false);
    this.box(0.32, 0.05, 0.3, x, 0.24, z, seat);
    this.box(0.32, 0.32, 0.05, x, 0.28, backAtZ, seat);
  }

  /* ---------------- Pared ---------------- */

  /** Caja colgada de la pared del fondo (z en la cara interior) o de la izquierda. */
  wallBox(wall: DecorWall, w: number, h: number, d: number, along: number, y0: number, material: THREE.Material, out = 0): void {
    const y = FLOOR_Y + y0 + h / 2;
    const matrix =
      wall === "back"
        ? new THREE.Matrix4().makeScale(w, h, d).setPosition(along, y, BACK_FACE_Z + d / 2 + out)
        : new THREE.Matrix4().makeScale(d, h, w).setPosition(LEFT_FACE_X + d / 2 + out, y, along);
    this.add(wall, this.g.unitBox, material, matrix, false, false);
  }

  /** Plano con textura en una pared (pantalla, neón): `along` = x (fondo) o z (izquierda). */
  wallPlane(wall: DecorWall, material: THREE.Material, along: number, y0: number, w: number, h: number, out = 0.012): THREE.Mesh {
    const mesh = new THREE.Mesh(this.g.plane, material);
    mesh.scale.set(w, h, 1);
    if (wall === "back") mesh.position.set(along, FLOOR_Y + y0 + h / 2, BACK_FACE_Z + out);
    else {
      mesh.position.set(LEFT_FACE_X + out, FLOOR_Y + y0 + h / 2, along);
      mesh.rotation.y = Math.PI / 2;
    }
    mesh.renderOrder = 1;
    this.decor[wall].add(mesh);
    this.pickables.push(mesh);
    return mesh;
  }

  /** Pieza suelta (animada o especial) colgada del nivel. */
  loose<T extends THREE.Object3D>(object: T, pickable = true): T {
    this.group.add(object);
    if (pickable) this.pickables.push(object);
    return object;
  }

  /** Vuelca los lotes en el nivel y devuelve lo seleccionable. */
  finish(): InteriorParts {
    for (const mesh of this.batch.flush(this.group)) this.pickables.push(mesh);
    for (const wall of ["back", "left"] as const) {
      for (const mesh of this.walls[wall].flush(this.decor[wall])) this.pickables.push(mesh);
    }
    // Lotes de paleta: un InstancedMesh por geometría + material base, color por instancia.
    for (const [key, entry] of this.paletteEntries) {
      const mesh = new THREE.InstancedMesh(entry.geometry, entry.material, entry.matrices.length);
      for (let i = 0; i < entry.matrices.length; i++) {
        const m = entry.matrices[i];
        const c = entry.colors[i];
        if (m) mesh.setMatrixAt(i, m);
        if (c) mesh.setColorAt(i, c);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.computeBoundingBox();
      mesh.castShadow = entry.cast;
      mesh.receiveShadow = entry.receive;
      const target = key.split("|")[0];
      (target === "back" ? this.decor.back : target === "left" ? this.decor.left : this.group).add(mesh);
      this.pickables.push(mesh);
    }
    this.paletteEntries.clear();
    // Las fichas ya no hacen falta (las bases viven en el kit y se liberan con el edificio).
    for (const token of this.palette.keys()) token.dispose();
    this.palette.clear();
    this.tokens.clear();
    return { pickables: this.pickables, decor: this.decor };
  }
}

/**
 * Juego de materiales que parpadean por turnos (LED de racks, baldosas de la pista): cambia el
 * color de N materiales compartidos en cada paso, sin reservar memoria. Respeta la atenuación.
 */
export function steppedColors(
  kit: MaterialKit,
  materials: readonly THREE.MeshBasicMaterial[],
  palette: readonly string[],
  stepsPerSecond: number,
  restStep = 0,
): InteriorAnimated {
  const colors = palette.map((c) => new THREE.Color(c));
  let step = -1;
  const paint = (s: number): void => {
    const dim = kit.dim;
    for (let i = 0; i < materials.length; i++) {
      const color = colors[(i + s) % colors.length];
      if (color) materials[i]?.color.copy(color).multiplyScalar(dim);
    }
  };
  return {
    update: (t) => {
      const s = Math.floor(t * stepsPerSecond);
      if (s === step) return;
      step = s;
      paint(s);
    },
    rest: () => {
      step = -1;
      paint(restStep);
    },
  };
}
