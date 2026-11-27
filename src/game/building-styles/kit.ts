// Kit de los estilos de los edificios-servidor (T14): acumula las piezas estáticas del exterior y
// las vuelca en pocos InstancedMesh con color por instancia sobre unos pocos materiales base
// blancos del MaterialKit del edificio (se atenúan con el foco y se liberan al reconstruir).
//
// Huecos ("slots") y su grupo:
//   frame        marco de todos los niveles y entrada del vestíbulo (pilares, impostas, marquesina)
//                → grupo del edificio; no es seleccionable (el click lo atraviesa hasta el piso)
//   side:<lado>  piezas colgadas de una pared exterior (escalera de incendios, balcones) → grupo del
//                edificio; se ocultan con su pared
//   crown        pretil y remate de la azotea → grupo "roof"; seleccionable (lleva al edificio)
//   shaft        revestimiento del hueco del ascensor → grupo del hueco; se desvanece con él y no
//                es seleccionable (no le quita el click a quien viaja en la cabina)
//   shaftCap     cuarto de máquinas sobre la azotea → como shaft, pero seleccionable (edificio)
//
// frame y side:* ordenan las instancias por nivel: ocultar los niveles por encima del foco es bajar
// `mesh.count` (un solo draw call por malla para todo el edificio, sin reconstruir nada).
import * as THREE from "three";
import type { MaterialKit, SharedGeometries } from "../engine/resources";

export type StyleSide = "front" | "back" | "left" | "right";
export type StyleSlot = "frame" | "crown" | "shaft" | "shaftCap" | `side:${StyleSide}`;

/** ¿El hueco usa materiales que se desvanecen con el ascensor? */
function isShaftSlot(slot: StyleSlot): boolean {
  return slot === "shaft" || slot === "shaftCap";
}

/** Pintura de una pieza: color por instancia + clave del material base compartido. */
export interface Paint {
  readonly base: string;
  readonly color: THREE.Color;
}

/** Entrada de desvanecimiento del hueco (misma forma que `FadeEntry` de buildings.ts). */
export interface FadeLike {
  material: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial;
  baseOpacity: number;
  minFactor: number;
}

/** Animación (mismo contrato que `Animated` de buildings.ts). */
export interface StyleAnimated {
  update: (t: number) => void;
  rest: () => void;
}

export interface LeveledMesh {
  readonly mesh: THREE.InstancedMesh;
  /** Pared de la que cuelga (se oculta con ella) o null (marco: solo depende del foco). */
  readonly side: StyleSide | null;
  /** prefix[n] = instancias de los niveles 0..n; el último índice (azotea) es el total. */
  readonly prefix: readonly number[];
}

export interface StyleParts {
  readonly leveled: LeveledMesh[];
  /** Mallas del remate y del cuarto de máquinas: seleccionables (llevan al edificio). */
  readonly crown: THREE.Object3D[];
  /** Y local de lo más alto del remate (para el rótulo y el encuadre). */
  readonly crownTop: number;
}

/** Geometrías extra de los estilos: una copia para toda la escena (como las de los interiores). */
export interface StyleGeometries {
  cone: THREE.ConeGeometry;
  disc: THREE.CylinderGeometry;
  dome: THREE.SphereGeometry;
  sphere: THREE.SphereGeometry;
  octagon: THREE.CylinderGeometry;
}

let extra: StyleGeometries | null = null;

export function styleGeometries(): StyleGeometries {
  if (extra) return extra;
  const created: StyleGeometries = {
    cone: new THREE.ConeGeometry(0.5, 1, 8),
    disc: new THREE.CylinderGeometry(0.5, 0.5, 1, 20),
    // Media esfera con la base en y = 0 (cúpulas, platos).
    dome: new THREE.SphereGeometry(0.5, 14, 7, 0, Math.PI * 2, 0, Math.PI / 2),
    sphere: new THREE.SphereGeometry(0.5, 10, 8),
    octagon: new THREE.CylinderGeometry(0.5, 0.5, 1, 8),
  };
  // La escena libera las geometrías propias al destruirse: la siguiente crea otras.
  for (const geometry of Object.values(created)) {
    geometry.addEventListener("dispose", () => {
      extra = null;
    });
  }
  extra = created;
  return created;
}

type BaseKind = "std" | "flat" | "glow" | "glass";

interface BaseSpec {
  kind: BaseKind;
  roughness: number;
  metalness: number;
  opacity: number;
}

interface Entry {
  slot: StyleSlot;
  geometry: THREE.BufferGeometry;
  base: string;
  cast: boolean;
  receive: boolean;
  matrices: THREE.Matrix4[];
  colors: THREE.Color[];
  levels: number[];
}

export interface StyleTargets {
  /** Grupo del edificio (marco y paredes). */
  building: THREE.Group;
  roof: THREE.Group;
  shaft: THREE.Group;
}

const tmpQuat = new THREE.Quaternion();
const tmpEuler = new THREE.Euler();
const tmpPos = new THREE.Vector3();
const tmpScale = new THREE.Vector3();
const tmpBox = new THREE.Box3();
const tmpMatrix = new THREE.Matrix4();

/** Redondeo a décimas (menos materiales base). */
const step = (v: number): number => Math.round(v * 10) / 10;

export class StyleBuilder {
  readonly x: StyleGeometries = styleGeometries();
  private readonly specs = new Map<string, BaseSpec>();
  private readonly paints = new Map<string, Paint>();
  private readonly entries = new Map<string, Entry>();
  private readonly crownLoose: THREE.Object3D[] = [];
  private crownTop = 0;

  constructor(
    readonly kit: MaterialKit,
    readonly g: SharedGeometries,
    private readonly targets: StyleTargets,
    /** Índice del nivel de la azotea (= número de niveles, vestíbulo incluido). */
    readonly roofLevel: number,
    private readonly shaftFade: FadeLike[],
    readonly animated: StyleAnimated[],
  ) {}

  /* ---------------- Pinturas ---------------- */

  private paint(base: string, spec: BaseSpec, color: string): Paint {
    const key = `${base}|${color}`;
    const hit = this.paints.get(key);
    if (hit) return hit;
    this.specs.set(base, spec);
    const paint: Paint = { base, color: new THREE.Color(color) };
    this.paints.set(key, paint);
    return paint;
  }

  /** Material mate o metálico (iluminado). */
  std(color: string, roughness = 0.8, metalness = 0.05): Paint {
    const r = step(roughness);
    const m = step(metalness);
    return this.paint(`std:${r}:${m}`, { kind: "std", roughness: r, metalness: m, opacity: 1 }, color);
  }

  /** Material con sombreado plano (hojas, piedra tallada). */
  flat(color: string, roughness = 0.85): Paint {
    const r = step(roughness);
    return this.paint(`flat:${r}`, { kind: "flat", roughness: r, metalness: 0, opacity: 1 }, color);
  }

  /**
   * Luz: sin iluminación ni tone mapping (neón, LED, bombillas). `channel` separa un material
   * propio (p. ej. el neón que parpadea) del resto de luces.
   */
  glow(color: string, channel = ""): Paint {
    return this.paint(`glow${channel}`, { kind: "glow", roughness: 1, metalness: 0, opacity: 1 }, color);
  }

  /** Vidrio translúcido (no escribe profundidad). */
  glass(color: string, opacity = 0.25): Paint {
    const o = Math.round(opacity * 20) / 20;
    return this.paint(`glass:${o}`, { kind: "glass", roughness: 1, metalness: 0, opacity: o }, color);
  }

  /* ---------------- Piezas ---------------- */

  /** Pieza con geometría, centro (x, y, z) local del edificio, escala y giro (radianes). */
  add(
    slot: StyleSlot,
    level: number,
    geometry: THREE.BufferGeometry,
    paint: Paint,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    const spec = this.specs.get(paint.base);
    const lit = spec !== undefined && (spec.kind === "std" || spec.kind === "flat");
    // Sombras: el remate y el marco (estáticos); los lados y el hueco no proyectan.
    const cast = lit && (slot === "crown" || slot === "frame");
    const receive = lit && !isShaftSlot(slot);
    const key = `${slot}|${geometry.uuid}|${paint.base}|${cast ? 1 : 0}${receive ? 1 : 0}`;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { slot, geometry, base: paint.base, cast, receive, matrices: [], colors: [], levels: [] };
      this.entries.set(key, entry);
    }
    tmpQuat.setFromEuler(tmpEuler.set(rx, ry, rz));
    const matrix = new THREE.Matrix4().compose(tmpPos.set(x, y, z), tmpQuat, tmpScale.set(sx, sy, sz));
    entry.matrices.push(matrix);
    entry.colors.push(paint.color);
    entry.levels.push(level);
    if (slot === "crown") {
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      if (geometry.boundingBox) {
        tmpBox.copy(geometry.boundingBox).applyMatrix4(matrix);
        this.crownTop = Math.max(this.crownTop, tmpBox.max.y);
      }
    }
  }

  /** Pluma: atajos de un hueco y nivel concretos. */
  pen(slot: StyleSlot, level = 0): Pen {
    return new Pen(this, slot, level);
  }

  /**
   * Objeto suelto (animado) en la azotea: seleccionable como el resto del remate. `top` es la Y
   * local más alta que alcanza (también en movimiento).
   */
  looseCrown(object: THREE.Object3D, top: number): void {
    this.targets.roof.add(object);
    object.traverse((child) => {
      if (child instanceof THREE.Mesh) this.crownLoose.push(child);
    });
    this.crownTop = Math.max(this.crownTop, top);
  }

  /* ---------------- Materiales base ---------------- */

  /**
   * Material base de una pintura en un hueco (se crea una vez por edificio en su MaterialKit).
   * Útil para animar su color (neón que parpadea): las instancias multiplican este color.
   */
  materialFor(slot: StyleSlot, paint: Paint): THREE.MeshStandardMaterial | THREE.MeshBasicMaterial {
    const spec = this.specs.get(paint.base) ?? { kind: "std", roughness: 0.8, metalness: 0.05, opacity: 1 };
    const shaft = isShaftSlot(slot);
    const key = `style-base:${shaft ? "shaft" : "solid"}:${paint.base}`;
    return this.kit.custom(key, () => {
      let material: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial;
      if (spec.kind === "glow") {
        material = new THREE.MeshBasicMaterial({ color: "#FFFFFF", toneMapped: false, transparent: shaft });
        // La gradación día/noche de lighting.ts no toca las luces que anima el propio estilo.
        material.userData["cityKeepEmissive"] = true;
      } else if (spec.kind === "glass") {
        material = new THREE.MeshBasicMaterial({
          color: "#FFFFFF",
          transparent: true,
          opacity: spec.opacity,
          depthWrite: false,
          toneMapped: false,
        });
      } else {
        material = new THREE.MeshStandardMaterial({
          color: "#FFFFFF",
          roughness: spec.roughness,
          metalness: spec.metalness,
          flatShading: spec.kind === "flat",
          // El revestimiento del hueco es siempre transparente: se desvanece sin recompilar.
          transparent: shaft,
        });
      }
      if (shaft) {
        const minFactor = spec.kind === "std" || spec.kind === "flat" ? 0.18 : 0.3;
        this.shaftFade.push({ material, baseOpacity: spec.kind === "glass" ? spec.opacity : 1, minFactor });
      }
      return material;
    });
  }

  /* ---------------- Volcado ---------------- */

  finish(): StyleParts {
    const leveled: LeveledMesh[] = [];
    const crown: THREE.Object3D[] = [...this.crownLoose];
    for (const entry of this.entries.values()) {
      const n = entry.matrices.length;
      if (n === 0) continue;
      const leveledSlot = entry.slot === "frame" || entry.slot.startsWith("side:");
      // Orden por nivel (estable): así cada nivel es un prefijo de las instancias.
      const order = Array.from({ length: n }, (_, i) => i);
      if (leveledSlot) order.sort((a, b) => (entry.levels[a] ?? 0) - (entry.levels[b] ?? 0) || a - b);
      const mesh = new THREE.InstancedMesh(entry.geometry, this.materialFor(entry.slot, { base: entry.base, color: tmpColor }), n);
      order.forEach((src, i) => {
        const m = entry.matrices[src];
        const c = entry.colors[src];
        if (m) mesh.setMatrixAt(i, m);
        if (c) mesh.setColorAt(i, c);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.computeBoundingBox();
      mesh.castShadow = entry.cast;
      mesh.receiveShadow = entry.receive;
      mesh.name = `style:${entry.slot}`;
      const spec = this.specs.get(entry.base);
      // El vidrio se dibuja después de lo opaco del mismo grupo.
      if (spec?.kind === "glass") mesh.renderOrder = 1;
      if (leveledSlot) {
        const sortedLevels = order.map((i) => entry.levels[i] ?? 0);
        const prefix: number[] = [];
        let count = 0;
        for (let level = 0; level <= this.roofLevel; level++) {
          while (count < n && (sortedLevels[count] ?? 0) <= level) count++;
          prefix.push(count);
        }
        prefix[prefix.length - 1] = n;
        const side = entry.slot.startsWith("side:") ? (entry.slot.slice(5) as StyleSide) : null;
        this.targets.building.add(mesh);
        leveled.push({ mesh, side, prefix });
      } else if (entry.slot === "crown") {
        this.targets.roof.add(mesh);
        crown.push(mesh);
      } else {
        mesh.renderOrder = Math.max(mesh.renderOrder, 1);
        this.targets.shaft.add(mesh);
        if (entry.slot === "shaftCap") crown.push(mesh);
      }
    }
    this.entries.clear();
    return { leveled, crown, crownTop: this.crownTop };
  }
}

const tmpColor = new THREE.Color();

/** Atajos de dibujo de un hueco y nivel (coordenadas locales del edificio; y = centro). */
export class Pen {
  constructor(
    private readonly b: StyleBuilder,
    readonly slot: StyleSlot,
    readonly level: number,
  ) {}

  /** Caja (ancho x, alto y, fondo z) centrada en (x, y, z), con giro opcional en y. */
  box(w: number, h: number, d: number, x: number, y: number, z: number, paint: Paint, ry = 0): void {
    this.b.add(this.slot, this.level, this.b.g.unitBox, paint, x, y, z, w, h, d, 0, ry, 0);
  }

  /** Caja apoyada: `y0` es la base. */
  block(w: number, h: number, d: number, x: number, y0: number, z: number, paint: Paint, ry = 0): void {
    this.box(w, h, d, x, y0 + h / 2, z, paint, ry);
  }

  /** Caja con giro en los tres ejes (planos inclinados, aspas). */
  tilted(w: number, h: number, d: number, x: number, y: number, z: number, paint: Paint, rx: number, ry: number, rz: number): void {
    this.b.add(this.slot, this.level, this.b.g.unitBox, paint, x, y, z, w, h, d, rx, ry, rz);
  }

  /** Cilindro vertical (10 lados) de radio r y alto h apoyado en y0. */
  cyl(r: number, h: number, x: number, y0: number, z: number, paint: Paint): void {
    this.b.add(this.slot, this.level, this.b.g.cylinder, paint, x, y0 + h / 2, z, r * 2, h, r * 2);
  }

  /** Disco liso (20 lados) de radio r y alto h apoyado en y0. */
  disc(r: number, h: number, x: number, y0: number, z: number, paint: Paint): void {
    this.b.add(this.slot, this.level, this.b.x.disc, paint, x, y0 + h / 2, z, r * 2, h, r * 2);
  }

  /** Prisma octogonal de radio r y alto h apoyado en y0. */
  octagon(r: number, h: number, x: number, y0: number, z: number, paint: Paint): void {
    this.b.add(this.slot, this.level, this.b.x.octagon, paint, x, y0 + h / 2, z, r * 2, h, r * 2);
  }

  /** Cono de radio r y alto h apoyado en y0. */
  cone(r: number, h: number, x: number, y0: number, z: number, paint: Paint): void {
    this.b.add(this.slot, this.level, this.b.x.cone, paint, x, y0 + h / 2, z, r * 2, h, r * 2);
  }

  /** Cúpula (media esfera) de radio r y alto h con la base en y0. */
  dome(r: number, h: number, x: number, y0: number, z: number, paint: Paint): void {
    this.b.add(this.slot, this.level, this.b.x.dome, paint, x, y0, z, r * 2, h * 2, r * 2);
  }

  /** Esfera (o elipsoide) centrada. */
  ball(rx: number, ry: number, rz: number, x: number, y: number, z: number, paint: Paint): void {
    this.b.add(this.slot, this.level, this.b.x.sphere, paint, x, y, z, rx * 2, ry * 2, rz * 2);
  }

  /** Mata de hojas low-poly (icosaedro) de radio r y alto h apoyada en y0. */
  leaves(r: number, h: number, x: number, y0: number, z: number, paint: Paint): void {
    this.b.add(this.slot, this.level, this.b.g.leaf, paint, x, y0 + h / 2, z, r * 2, h, r * 2);
  }

  /** Anillo plano (marcas en el suelo) de radio exterior r, tumbado en y. */
  ring(r: number, x: number, y: number, z: number, paint: Paint): void {
    // La geometría compartida es un anillo 0,26–0,36 en el plano XY.
    const k = r / 0.36;
    this.b.add(this.slot, this.level, this.b.g.ring, paint, x, y, z, k, k, 1, -Math.PI / 2, 0, 0);
  }

  /** Barra de sección cuadrada `t` entre dos puntos (cables, riostras, barandillas inclinadas). */
  bar(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, t: number, paint: Paint): void {
    this.span(x0, y0, z0, x1, y1, z1, t, t, paint);
  }

  /**
   * Tablón entre dos puntos: largo = distancia, ancho `w` en horizontal y grueso `t` (tramos de
   * escalera, toldos, paneles solares).
   */
  span(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, w: number, t: number, paint: Paint): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) return;
    // Base: eje largo = z local. Se gira en y (rumbo) y luego en x (pendiente).
    const yaw = Math.atan2(dx, dz);
    const pitch = Math.atan2(-dy, Math.hypot(dx, dz));
    tmpMatrix.makeRotationY(yaw).multiply(new THREE.Matrix4().makeRotationX(pitch));
    tmpEuler.setFromRotationMatrix(tmpMatrix);
    this.b.add(this.slot, this.level, this.b.g.unitBox, paint, (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, w, t, len, tmpEuler.x, tmpEuler.y, tmpEuler.z);
  }
}
