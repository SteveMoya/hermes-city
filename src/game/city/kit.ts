// Recursos del entorno: registro de geometrías, materiales y texturas (se liberan juntos al
// reconstruir), atenuación de color con el foco en un piso, y utilidades de instancias sin
// reservas de memoria por llamada.
import * as THREE from "three";

const UP = new THREE.Vector3(0, 1, 0);
const tmpMatrix = new THREE.Matrix4();
const tmpQuat = new THREE.Quaternion();
const tmpPos = new THREE.Vector3();
const tmpScale = new THREE.Vector3();
const tmpColor = new THREE.Color();

type TintableMaterial = THREE.MeshLambertMaterial | THREE.MeshBasicMaterial | THREE.SpriteMaterial | THREE.MeshStandardMaterial;

/**
 * Cómo responde el color de un material:
 * - "env": se atenúa con el foco y se oscurece de noche (el entorno cede protagonismo a los
 *   edificios servidores, que conservan la luz de la Fase 1);
 * - "soft": como "env" pero con menos de la mitad del oscurecimiento nocturno (fachadas de fondo:
 *   de noche siguen leyéndose con su color, nunca como losas negras);
 * - "glow": rótulos y neones: algo apagados de día y a pleno de noche (y atenuados con el foco);
 * - "focus": solo con el foco (peatones: los sprites no dependen de las luces);
 * - "none": nunca (halos, faros y demás luces falsas).
 */
export type TintMode = "env" | "soft" | "glow" | "focus" | "none";

/** Fracción del oscurecimiento nocturno que reciben los materiales "soft". */
const SOFT_NIGHT_SHARE = 0.42;
/** Brillo diurno de los materiales "glow" respecto a la noche. */
const GLOW_DAY_LEVEL = 0.74;

interface TintEntry {
  material: TintableMaterial;
  base: THREE.Color;
  mode: TintMode;
}

export class EnvKit {
  readonly group = new THREE.Group();
  private readonly geometries = new Set<THREE.BufferGeometry>();
  private readonly materials = new Set<THREE.Material>();
  private readonly textures = new Set<THREE.Texture>();
  private readonly meshes: THREE.InstancedMesh[] = [];
  private readonly tints: TintEntry[] = [];
  private dim = 1;
  private night = 1;
  private nightFactor = 0;

  constructor(name: string) {
    this.group.name = name;
  }

  geometry<T extends THREE.BufferGeometry>(g: T): T {
    this.geometries.add(g);
    return g;
  }

  texture<T extends THREE.Texture>(t: T): T {
    this.textures.add(t);
    return t;
  }

  /** Registra un material (se libera con el kit) y su respuesta de color (ver TintMode). */
  material<T extends THREE.Material>(m: T, tint: TintMode = "env"): T {
    if (this.materials.has(m)) return m;
    this.materials.add(m);
    if (
      tint !== "none" &&
      (m instanceof THREE.MeshLambertMaterial ||
        m instanceof THREE.MeshBasicMaterial ||
        m instanceof THREE.SpriteMaterial ||
        m instanceof THREE.MeshStandardMaterial)
    ) {
      const entry: TintEntry = { material: m, base: m.color.clone(), mode: tint };
      this.tints.push(entry);
      this.applyTint(entry);
    }
    return m;
  }

  private applyTint(t: TintEntry): void {
    let k = this.dim;
    if (t.mode === "env") k *= this.night;
    else if (t.mode === "soft") k *= 1 - (1 - this.night) * SOFT_NIGHT_SHARE;
    else if (t.mode === "glow") k *= GLOW_DAY_LEVEL + (1 - GLOW_DAY_LEVEL) * this.nightFactor;
    t.material.color.copy(t.base).multiplyScalar(k);
  }

  /** Lambert opaco (barato: suelo, mobiliario, edificios de fondo). */
  lambert(color: THREE.ColorRepresentation, extra: THREE.MeshLambertMaterialParameters = {}, tint: TintMode = "env"): THREE.MeshLambertMaterial {
    return this.material(new THREE.MeshLambertMaterial({ color, ...extra }), tint);
  }

  /** InstancedMesh registrado (se libera con el kit). Sin sombras proyectadas por defecto. */
  instanced(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    count: number,
    opts: { castShadow?: boolean; receiveShadow?: boolean; name?: string; parent?: THREE.Object3D } = {},
  ): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, count));
    mesh.count = count;
    mesh.castShadow = opts.castShadow === true;
    mesh.receiveShadow = opts.receiveShadow !== false;
    if (opts.name) mesh.name = opts.name;
    (opts.parent ?? this.group).add(mesh);
    this.meshes.push(mesh);
    return mesh;
  }

  /** Malla normal registrada. */
  mesh(geometry: THREE.BufferGeometry, material: THREE.Material, opts: { castShadow?: boolean; receiveShadow?: boolean; name?: string } = {}): THREE.Mesh {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = opts.castShadow === true;
    mesh.receiveShadow = opts.receiveShadow !== false;
    if (opts.name) mesh.name = opts.name;
    this.group.add(mesh);
    return mesh;
  }

  /**
   * Atenuación por foco (`dim`, 1 = normal), gradación nocturna del entorno (`night`, 1 = día) y
   * factor de noche (0 = día, 1 = noche; para "glow"): multiplican el color base de los
   * materiales registrados según su TintMode.
   */
  setTint(dim: number, night: number, nightFactor = this.nightFactor): void {
    if (dim === this.dim && night === this.night && nightFactor === this.nightFactor) return;
    this.dim = dim;
    this.night = night;
    this.nightFactor = nightFactor;
    for (let i = 0; i < this.tints.length; i++) {
      const t = this.tints[i];
      if (t) this.applyTint(t);
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const m of this.meshes) m.dispose();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
    this.meshes.length = 0;
    this.geometries.clear();
    this.materials.clear();
    this.textures.clear();
    this.tints.length = 0;
    this.group.clear();
  }
}

/** Escribe la matriz de la instancia i: posición, giro sobre y, escala. */
export function setInstance(
  mesh: THREE.InstancedMesh,
  i: number,
  x: number,
  y: number,
  z: number,
  rotY: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  tmpQuat.setFromAxisAngle(UP, rotY);
  tmpPos.set(x, y, z);
  tmpScale.set(sx, sy, sz);
  tmpMatrix.compose(tmpPos, tmpQuat, tmpScale);
  mesh.setMatrixAt(i, tmpMatrix);
}

export function setInstanceColor(mesh: THREE.InstancedMesh, i: number, color: THREE.ColorRepresentation | number): void {
  if (typeof color === "number") tmpColor.setHex(color);
  else tmpColor.set(color);
  mesh.setColorAt(i, tmpColor);
}

/** Cierra un lote de instancias: marca los buffers y recalcula los límites (culling correcto). */
export function finishInstances(mesh: THREE.InstancedMesh, count: number): void {
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingBox();
  mesh.computeBoundingSphere();
}

/** Variación determinista de un color (±amount en luminosidad). */
export function varyColor(hex: string, amount: number, t: number): number {
  tmpColor.set(hex);
  const hsl = { h: 0, s: 0, l: 0 };
  tmpColor.getHSL(hsl);
  tmpColor.setHSL(hsl.h, hsl.s, Math.max(0, Math.min(1, hsl.l + (t * 2 - 1) * amount)));
  return tmpColor.getHex();
}
