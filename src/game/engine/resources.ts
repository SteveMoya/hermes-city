// Recursos compartidos de la escena: geometrías unitarias, materiales por edificio (se atenúan
// y se liberan juntos) y lotes instanciados que agrupan las cajas estáticas por material.
import * as THREE from "three";

/* ------------------------------------------------------------------ */
/* Geometrías                                                           */
/* ------------------------------------------------------------------ */

export interface SharedGeometries {
  unitBox: THREE.BoxGeometry;
  cylinder: THREE.CylinderGeometry;
  ball: THREE.IcosahedronGeometry;
  leaf: THREE.IcosahedronGeometry;
  ring: THREE.RingGeometry;
  edges: THREE.EdgesGeometry;
  plane: THREE.PlaneGeometry;
}

export function createSharedGeometries(): SharedGeometries {
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  return {
    unitBox,
    cylinder: new THREE.CylinderGeometry(0.5, 0.5, 1, 10),
    ball: new THREE.IcosahedronGeometry(0.5, 1),
    leaf: new THREE.IcosahedronGeometry(0.5, 0),
    ring: new THREE.RingGeometry(0.26, 0.36, 24),
    edges: new THREE.EdgesGeometry(unitBox),
    plane: new THREE.PlaneGeometry(1, 1),
  };
}

export function disposeSharedGeometries(g: SharedGeometries): void {
  for (const geometry of [g.unitBox, g.cylinder, g.ball, g.leaf, g.ring, g.edges, g.plane]) geometry.dispose();
}

/* ------------------------------------------------------------------ */
/* Materiales por edificio                                              */
/* ------------------------------------------------------------------ */

type ColoredMaterial =
  | THREE.MeshStandardMaterial
  | THREE.MeshBasicMaterial
  | THREE.SpriteMaterial
  | THREE.LineBasicMaterial;

interface DimEntry {
  material: ColoredMaterial;
  color: THREE.Color;
  emissiveIntensity: number;
}

function isColored(material: THREE.Material): material is ColoredMaterial {
  return (
    material instanceof THREE.MeshStandardMaterial ||
    material instanceof THREE.MeshBasicMaterial ||
    material instanceof THREE.SpriteMaterial ||
    material instanceof THREE.LineBasicMaterial
  );
}

/**
 * Materiales propios de un edificio. Cachea por color (como la Fase 1, pero por edificio) para
 * poder atenuar un edificio sin tocar los demás (foco en un piso) y liberarlos al reconstruir.
 */
export class MaterialKit {
  private readonly standard = new Map<string, THREE.MeshStandardMaterial>();
  private readonly basicCache = new Map<string, THREE.MeshBasicMaterial>();
  private readonly customCache = new Map<string, THREE.Material>();
  private readonly entries: DimEntry[] = [];
  private readonly tracked = new Set<THREE.Material>();
  private factor = 1;

  /** Factor de atenuación actual (1 = normal). */
  get dim(): number {
    return this.factor;
  }

  std(color: string, roughness = 0.85, metalness = 0.05): THREE.MeshStandardMaterial {
    const key = `${color}:${roughness}:${metalness}`;
    let m = this.standard.get(key);
    if (!m) {
      m = this.track(new THREE.MeshStandardMaterial({ color, roughness, metalness }));
      this.standard.set(key, m);
    }
    return m;
  }

  basic(color: string): THREE.MeshBasicMaterial {
    let m = this.basicCache.get(color);
    if (!m) {
      m = this.track(new THREE.MeshBasicMaterial({ color }));
      this.basicCache.set(color, m);
    }
    return m;
  }

  /** Material propio cacheado por clave (se crea la primera vez y queda registrado). */
  custom<T extends THREE.Material>(key: string, create: () => T): T {
    const hit = this.customCache.get(key);
    if (hit) return hit as T;
    const material = this.track(create());
    this.customCache.set(key, material);
    return material;
  }

  /** Registra un material creado fuera de la caché (atenuación + liberación). */
  track<T extends THREE.Material>(material: T): T {
    if (this.tracked.has(material)) return material;
    this.tracked.add(material);
    if (isColored(material)) {
      this.entries.push({
        material,
        color: material.color.clone(),
        emissiveIntensity: material instanceof THREE.MeshStandardMaterial ? material.emissiveIntensity : 0,
      });
      if (this.factor !== 1) this.applyOne(this.entries[this.entries.length - 1]);
    }
    return material;
  }

  /** Registra todos los materiales de un objeto (lo usan los módulos para sus muebles). */
  trackObject(object: THREE.Object3D): void {
    object.traverse((child) => {
      if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments || child instanceof THREE.Sprite) {
        const mat: THREE.Material | THREE.Material[] = child.material;
        for (const m of Array.isArray(mat) ? mat : [mat]) this.track(m);
      }
    });
  }

  setDim(factor: number): void {
    if (factor === this.factor) return;
    this.factor = factor;
    for (const e of this.entries) this.applyOne(e);
  }

  private applyOne(e: DimEntry | undefined): void {
    if (!e) return;
    e.material.color.copy(e.color).multiplyScalar(this.factor);
    if (e.material instanceof THREE.MeshStandardMaterial) e.material.emissiveIntensity = e.emissiveIntensity * this.factor;
  }

  dispose(): void {
    for (const m of this.tracked) m.dispose();
    this.tracked.clear();
    this.entries.length = 0;
    this.standard.clear();
    this.basicCache.clear();
    this.customCache.clear();
  }
}

/* ------------------------------------------------------------------ */
/* Lotes instanciados                                                   */
/* ------------------------------------------------------------------ */

interface BatchEntry {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  matrices: THREE.Matrix4[];
}

const tmpPosition = new THREE.Vector3();
const tmpQuaternion = new THREE.Quaternion();
const tmpScale = new THREE.Vector3();

/**
 * Acumula piezas estáticas (misma geometría + material) y las emite como un InstancedMesh por
 * combinación: un piso con 30 cajas pasa a ~8 draw calls. Solo para piezas que no se animan.
 */
export class MeshBatch {
  private readonly entries = new Map<string, BatchEntry>();

  constructor(private readonly unitBox: THREE.BufferGeometry) {}

  add(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    matrix: THREE.Matrix4,
    castShadow = true,
    receiveShadow = true,
  ): void {
    const key = `${geometry.uuid}|${material.uuid}|${castShadow ? 1 : 0}${receiveShadow ? 1 : 0}`;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { geometry, material, castShadow, receiveShadow, matrices: [] };
      this.entries.set(key, entry);
    }
    entry.matrices.push(matrix);
  }

  /** Caja escalada a partir de la geometría unitaria. */
  box(w: number, h: number, d: number, x: number, y: number, z: number, material: THREE.Material, shadows = true): void {
    this.add(this.unitBox, material, new THREE.Matrix4().makeScale(w, h, d).setPosition(x, y, z), shadows, shadows);
  }

  /** Geometría con posición y escala (sin rotación). */
  piece(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    castShadow = true,
    receiveShadow = false,
  ): void {
    this.add(geometry, material, new THREE.Matrix4().makeScale(sx, sy, sz).setPosition(x, y, z), castShadow, receiveShadow);
  }

  /** Crea los meshes (uno por combinación) bajo `parent` y vacía el lote. */
  flush(parent: THREE.Object3D): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const entry of this.entries.values()) {
      let mesh: THREE.Mesh;
      if (entry.matrices.length === 1) {
        mesh = new THREE.Mesh(entry.geometry, entry.material);
        const m = entry.matrices[0];
        if (m) {
          m.decompose(tmpPosition, tmpQuaternion, tmpScale);
          mesh.position.copy(tmpPosition);
          mesh.quaternion.copy(tmpQuaternion);
          mesh.scale.copy(tmpScale);
        }
      } else {
        const instanced = new THREE.InstancedMesh(entry.geometry, entry.material, entry.matrices.length);
        entry.matrices.forEach((m, i) => instanced.setMatrixAt(i, m));
        instanced.instanceMatrix.needsUpdate = true;
        instanced.computeBoundingSphere();
        instanced.computeBoundingBox();
        mesh = instanced;
      }
      mesh.castShadow = entry.castShadow;
      mesh.receiveShadow = entry.receiveShadow;
      parent.add(mesh);
      out.push(mesh);
    }
    this.entries.clear();
    return out;
  }
}
