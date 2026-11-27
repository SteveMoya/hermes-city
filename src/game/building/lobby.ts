// Vestíbulo vivo (S4): mostrador de recepción con la recepcionista que saluda a quien llega,
// portero en la entrada, banco, plantas y alfombra; además, las puertas de la cabina del
// ascensor (S5). Todo cuelga de objetos del edificio en coordenadas LOCALES (el vestíbulo y la
// cabina están en el grupo del edificio, con el origen en el centro de la planta).
import * as THREE from "three";
import { AGENT_H, AGENT_W } from "../actors";
import { shaftFadeFactor } from "../buildings";
import { MeshBatch } from "../engine/resources";
import { CABIN_D, CABIN_H, CABIN_W, FLOOR_D, SLAB_T, type BuildingLayout } from "../layout";
import {
  RECEPTIONIST_LOOK,
  SECURITY_LOOK,
  actionFrameAt,
  createCharacterTexture,
  hashString,
  mixHex,
  seededRandom,
  type CharacterAction,
  type CharacterLook,
} from "../sprites";
import { BENCH, DOORMAN, LOBBY_PLANTS, deskSpots, type Point2 } from "./paths";

/** Geometrías del módulo (se comparten entre edificios; las libera el módulo). */
export interface LifeGeometries {
  box: THREE.BoxGeometry;
  cylinder: THREE.CylinderGeometry;
  leaf: THREE.IcosahedronGeometry;
}

export function createLifeGeometries(): LifeGeometries {
  return {
    box: new THREE.BoxGeometry(1, 1, 1),
    cylinder: new THREE.CylinderGeometry(0.5, 0.5, 1, 10),
    leaf: new THREE.IcosahedronGeometry(0.5, 0),
  };
}

export function disposeLifeGeometries(g: LifeGeometries): void {
  g.box.dispose();
  g.cylinder.dispose();
  g.leaf.dispose();
}

/** Materiales propios de un edificio, cacheados por clave (se liberan juntos). */
class MaterialSet {
  private readonly cache = new Map<string, THREE.Material>();

  get<T extends THREE.Material>(key: string, create: () => T): T {
    const hit = this.cache.get(key);
    if (hit) return hit as T;
    const material = create();
    this.cache.set(key, material);
    return material;
  }

  std(color: string, roughness = 0.8, metalness = 0.05): THREE.MeshStandardMaterial {
    return this.get(`std:${color}:${roughness}:${metalness}`, () => new THREE.MeshStandardMaterial({ color, roughness, metalness }));
  }

  glow(color: string): THREE.MeshBasicMaterial {
    return this.get(`glow:${color}`, () => new THREE.MeshBasicMaterial({ color, toneMapped: false }));
  }

  dispose(): void {
    for (const m of this.cache.values()) m.dispose();
    this.cache.clear();
  }
}

/* ------------------------------------------------------------------ */
/* Personal: sprite con varias acciones                                 */
/* ------------------------------------------------------------------ */

interface StaffSheet {
  texture: THREE.Texture;
  frames: number;
}

/**
 * Personaje del vestíbulo. Una textura clonada por acción (comparten la imagen en GPU): cambiar
 * de acción es cambiar `material.map`, sin reservar memoria.
 */
class StaffSprite {
  readonly sprite: THREE.Sprite;
  readonly material: THREE.SpriteMaterial;
  private readonly sheets = new Map<CharacterAction, StaffSheet>();
  private action: CharacterAction = "idle";
  private since = 0;
  private frame = -1;

  constructor(look: CharacterLook, actions: readonly CharacterAction[]) {
    for (const action of actions) {
      const entry = createCharacterTexture(look, action);
      const texture = entry.texture.clone();
      texture.repeat.set(1 / entry.frames, 1);
      texture.offset.set(0, 0);
      this.sheets.set(action, { texture, frames: entry.frames });
    }
    this.material = new THREE.SpriteMaterial({
      map: this.sheets.get("idle")?.texture ?? null,
      transparent: true,
      alphaTest: 0.5,
      toneMapped: false,
    });
    this.sprite = new THREE.Sprite(this.material);
    this.sprite.center.set(0.5, 0);
    this.sprite.scale.set(AGENT_W, AGENT_H, 1);
    this.sprite.renderOrder = 3;
  }

  get current(): CharacterAction {
    return this.action;
  }

  play(action: CharacterAction, now: number): void {
    if (action === this.action) return;
    const sheet = this.sheets.get(action);
    if (!sheet) return;
    this.action = action;
    this.since = now;
    this.frame = -1;
    this.material.map = sheet.texture;
  }

  update(now: number): void {
    const sheet = this.sheets.get(this.action);
    if (!sheet) return;
    const frame = actionFrameAt(this.action, now - this.since);
    if (frame === this.frame) return;
    this.frame = frame;
    sheet.texture.offset.x = frame / sheet.frames;
  }

  /** Pose estática (movimiento reducido): primer frame de la espera. */
  rest(): void {
    this.play("idle", 0);
    const sheet = this.sheets.get("idle");
    if (sheet) sheet.texture.offset.x = 0;
    this.frame = 0;
  }

  dispose(): void {
    for (const sheet of this.sheets.values()) sheet.texture.dispose();
    this.sheets.clear();
    this.material.dispose();
  }
}

const RECEPTIONIST_ACTIONS: readonly CharacterAction[] = ["idle", "wave", "talk", "elevator"];
const DOORMAN_ACTIONS: readonly CharacterAction[] = ["idle", "elevator"];

/** Duración del saludo con la mano antes de ponerse a hablar. */
const WAVE_SECONDS = 1.6;
/**
 * La recepcionista se coloca hacia el extremo izquierdo del mostrador: justo en `deskAnchor`,
 * desde la vista inicial (~19°, acimut π/4) el rótulo RECEPCIÓN de la puerta le tapaba la cabeza.
 */
const RECEPTIONIST_SHIFT_X = -0.45;
/** Por debajo de este cos(acimut) la pared del fondo empieza a desvanecerse. */
const BACK_PANEL_MIN_COS = 0.1;

/* ------------------------------------------------------------------ */
/* Recepción                                                            */
/* ------------------------------------------------------------------ */

/**
 * Mobiliario del vestíbulo + recepcionista + portero de un edificio. La recepcionista alterna
 * espera y llamadas por los auriculares; cuando alguien llega saluda con la mano y se pone a
 * hablar con él.
 */
export class FrontDesk {
  readonly group = new THREE.Group();
  /** Objetos seleccionables (llevan al edificio). */
  readonly pickables: THREE.Object3D[] = [];
  /** Sitios delante del mostrador (local). */
  readonly spots: readonly Point2[];
  private readonly materials = new MaterialSet();
  private readonly instanced: THREE.InstancedMesh[] = [];
  /** Logotipo de la pared del fondo (visible solo mientras esa pared es opaca). */
  private readonly backPanel = new THREE.Group();
  private readonly receptionist: StaffSprite;
  private readonly doorman: StaffSprite;
  private readonly random: () => number;
  private waveUntil = Number.NEGATIVE_INFINITY;
  private talkUntil = Number.NEGATIVE_INFINITY;
  private nextIdleChange = 0;
  private doormanNext = 0;
  private greeting = false;

  constructor(layout: BuildingLayout, facade: string, accent: string, g: LifeGeometries) {
    this.group.name = "lobby-life";
    this.random = seededRandom(hashString(`lobby:${layout.buildingId}`));
    const o = layout.origin;
    const dx = layout.lobby.deskPosition.x - o.x;
    const dz = layout.lobby.deskPosition.z - o.z;
    this.spots = deskSpots(dx);
    this.buildFurniture(g, dx, dz, facade, accent);

    this.receptionist = new StaffSprite(RECEPTIONIST_LOOK, RECEPTIONIST_ACTIONS);
    this.receptionist.sprite.name = "receptionist";
    this.receptionist.sprite.position.set(layout.lobby.deskAnchor.x - o.x + RECEPTIONIST_SHIFT_X, SLAB_T, layout.lobby.deskAnchor.z - o.z);
    this.doorman = new StaffSprite(SECURITY_LOOK, DOORMAN_ACTIONS);
    this.doorman.sprite.name = "doorman";
    // Fuera, sobre el zócalo (0,06), junto a la puerta.
    this.doorman.sprite.position.set(DOORMAN.x, 0.06, DOORMAN.z);
    this.group.add(this.receptionist.sprite, this.doorman.sprite);
    this.pickables.push(this.receptionist.sprite, this.doorman.sprite);
    this.nextIdleChange = 6 + this.random() * 6;
    this.doormanNext = 8 + this.random() * 8;
  }

  /** Mostrador con remate del color de acento, banco, plantas, alfombra y panel del logotipo. */
  private buildFurniture(g: LifeGeometries, dx: number, dz: number, facade: string, accent: string): void {
    const m = this.materials;
    const y0 = SLAB_T;
    const batch = new MeshBatch(g.box);
    // Bajo (0,42): a ~19° de elevación deja ver a la recepcionista de cintura para arriba.
    const counterH = 0.42;
    // Mostrador: cuerpo claro, encimera oscura, franja de acento y placa con el nombre.
    batch.box(1.2, counterH, 0.34, dx, y0 + counterH / 2, dz, m.std(mixHex("#E2E8F0", facade, 0.18), 0.6));
    batch.box(1.3, 0.05, 0.44, dx, y0 + counterH + 0.025, dz - 0.02, m.std("#1E293B", 0.35, 0.25));
    batch.box(1.22, 0.05, 0.012, dx, y0 + 0.34, dz + 0.176, m.glow(accent), false);
    batch.box(0.012, 0.05, 0.3, dx - 0.606, y0 + 0.34, dz, m.glow(accent), false);
    batch.box(0.012, 0.05, 0.3, dx + 0.606, y0 + 0.34, dz, m.glow(accent), false);
    batch.box(0.28, 0.07, 0.03, dx + 0.1, y0 + counterH + 0.085, dz + 0.13, m.glow(mixHex(accent, "#FFFFFF", 0.35)), false);
    // Monitor de recepción (de espaldas a la calle), en el extremo que no tapa a la recepcionista.
    batch.box(0.05, 0.1, 0.05, dx + 0.42, y0 + counterH + 0.1, dz - 0.1, m.std("#334155", 0.5, 0.4), false);
    batch.box(0.32, 0.2, 0.04, dx + 0.42, y0 + counterH + 0.23, dz - 0.1, m.std("#0F172A", 0.5), false);
    // Alfombra de bienvenida delante del mostrador.
    batch.box(1.5, 0.012, 0.5, dx, y0 + 0.008, dz + 0.5, m.std(mixHex(accent, "#0B1220", 0.45), 1), false);
    // Panel con el logotipo en la pared del fondo, detrás de la recepcionista. Va aparte: se oculta
    // cuando el núcleo desvanece la pared del fondo (cámara por detrás) para que no flote.
    const backZ = -FLOOR_D / 2 + 0.11;
    const panel = new THREE.Mesh(g.box, m.std(mixHex(facade, "#000000", 0.5), 0.6));
    panel.scale.set(1.15, 0.36, 0.02);
    panel.position.set(dx, 0.98, backZ);
    const stripe = new THREE.Mesh(g.box, m.glow(accent));
    stripe.scale.set(0.95, 0.06, 0.025);
    stripe.position.set(dx, 0.98, backZ + 0.01);
    this.backPanel.add(panel, stripe);
    this.group.add(this.backPanel);
    // Banco tapizado junto a la pared izquierda (los agentes offline descansan delante).
    const upholstery = m.std(mixHex(accent, "#1E293B", 0.65), 0.95);
    const frame = m.std("#334155", 0.6, 0.3);
    batch.box(BENCH.depth, BENCH.seatH, BENCH.length, BENCH.x, y0 + BENCH.seatH / 2, BENCH.z, upholstery);
    batch.box(0.06, 0.34, BENCH.length, BENCH.x - BENCH.depth / 2 + 0.03, y0 + BENCH.seatH + 0.17, BENCH.z, upholstery);
    for (const s of [-1, 1]) {
      batch.box(BENCH.depth + 0.02, 0.1, 0.06, BENCH.x, y0 + BENCH.seatH + 0.06, BENCH.z + (s * BENCH.length) / 2, frame);
    }
    // Plantas en maceta.
    const pot = m.std("#9A3412", 0.8);
    const leaves = m.get("leaves", () => new THREE.MeshStandardMaterial({ color: "#22C55E", flatShading: true, roughness: 0.8 }));
    for (const p of LOBBY_PLANTS) {
      batch.piece(g.cylinder, pot, p.x, y0 + 0.15 * p.size, p.z, 0.3 * p.size, 0.3 * p.size, 0.3 * p.size);
      batch.piece(g.leaf, leaves, p.x, y0 + 0.55 * p.size, p.z, 0.5 * p.size, 0.7 * p.size, 0.5 * p.size);
    }
    for (const mesh of batch.flush(this.group)) {
      if (mesh instanceof THREE.InstancedMesh) this.instanced.push(mesh);
      this.pickables.push(mesh);
    }
  }

  /**
   * Acimut de la cámara: el logotipo se oculta cuando la pared del fondo mira a la cámara (el
   * núcleo la desvanece a partir de cos(acimut) ≈ 0). Devuelve true si cambió.
   */
  setAzimuth(azimuth: number): boolean {
    const visible = Math.cos(azimuth) > BACK_PANEL_MIN_COS;
    if (visible === this.backPanel.visible) return false;
    this.backPanel.visible = visible;
    return true;
  }

  /** Alguien entra en el vestíbulo: saludo con la mano y charla de `talkSeconds`. */
  greet(now: number, talkSeconds: number): void {
    if (now >= this.waveUntil && now >= this.talkUntil) this.waveUntil = now + WAVE_SECONDS;
    this.talkUntil = Math.max(this.talkUntil, Math.max(this.waveUntil, now) + talkSeconds);
  }

  update(now: number): void {
    const r = this.receptionist;
    if (now < this.waveUntil) {
      r.play("wave", now);
      this.greeting = true;
    } else if (now < this.talkUntil) {
      r.play("talk", now);
      this.greeting = true;
    } else if (this.greeting) {
      // Fin de la visita: vuelve a la espera.
      this.greeting = false;
      r.play("idle", now);
      this.nextIdleChange = now + 4 + this.random() * 4;
    } else if (now >= this.nextIdleChange) {
      // Sin visitas: espera tranquila y, a ratos, de pie atenta o una llamada por los auriculares.
      const roll = this.random();
      if (r.current !== "idle" || roll < 0.4) {
        r.play("idle", now);
        this.nextIdleChange = now + 6 + this.random() * 8;
      } else if (roll < 0.75) {
        r.play("elevator", now);
        this.nextIdleChange = now + 3 + this.random() * 3;
      } else {
        r.play("talk", now);
        this.nextIdleChange = now + 2.5 + this.random() * 2;
      }
    }
    r.update(now);
    const d = this.doorman;
    if (now >= this.doormanNext) {
      d.play(d.current === "idle" ? "elevator" : "idle", now);
      this.doormanNext = now + (d.current === "idle" ? 7 + this.random() * 7 : 3 + this.random() * 3);
    }
    d.update(now);
  }

  /** Movimiento reducido: los dos quietos en su primer frame. */
  rest(): void {
    this.waveUntil = Number.NEGATIVE_INFINITY;
    this.talkUntil = Number.NEGATIVE_INFINITY;
    this.greeting = false;
    this.receptionist.rest();
    this.doorman.rest();
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const mesh of this.instanced) mesh.dispose();
    this.instanced.length = 0;
    this.receptionist.dispose();
    this.doorman.dispose();
    this.materials.dispose();
    this.pickables.length = 0;
  }
}

/* ------------------------------------------------------------------ */
/* Puertas de la cabina                                                 */
/* ------------------------------------------------------------------ */

/** Ancho de una hoja abierta (recogida contra el marco). */
const DOOR_OPEN_W = 0.06;
const DOOR_OPACITY = 0.82;

/**
 * Dos hojas en la cara −x de la cabina (la que da al piso) que se recogen hacia los marcos.
 * Se desvanecen como el hueco cuando la cámara mira desde el lado del ascensor.
 */
export class CabinDoors {
  readonly group = new THREE.Group();
  private readonly material: THREE.MeshStandardMaterial;
  private readonly leaves: THREE.Mesh[] = [];
  private openness = -1;
  private fade = -1;

  constructor(cabin: THREE.Group, accent: string, g: LifeGeometries) {
    this.group.name = "cabin-doors";
    this.material = new THREE.MeshStandardMaterial({
      color: mixHex("#CBD5E1", accent, 0.2),
      roughness: 0.3,
      metalness: 0.65,
      transparent: true,
      opacity: DOOR_OPACITY,
    });
    for (let i = 0; i < 2; i++) {
      const leaf = new THREE.Mesh(g.box, this.material);
      leaf.castShadow = false;
      leaf.receiveShadow = false;
      leaf.renderOrder = 1;
      this.leaves.push(leaf);
      this.group.add(leaf);
    }
    cabin.add(this.group);
    this.set(0);
  }

  /** 0 = cerradas, 1 = abiertas (con entrada y salida suaves). */
  set(open: number): void {
    const t = Math.max(0, Math.min(1, open));
    if (t === this.openness) return;
    this.openness = t;
    const eased = t * t * (3 - 2 * t);
    const half = CABIN_D / 2 - 0.02;
    const w = half + (DOOR_OPEN_W - half) * eased;
    const h = CABIN_H - 0.08;
    for (let i = 0; i < this.leaves.length; i++) {
      const leaf = this.leaves[i];
      if (!leaf) continue;
      const s = i === 0 ? -1 : 1;
      leaf.scale.set(0.025, h, w);
      leaf.position.set(-CABIN_W / 2 + 0.02, 0.05 + h / 2, s * (CABIN_D / 2 - 0.02 - w / 2));
    }
  }

  /** Transparencia según el acimut (misma regla que el hueco del ascensor del núcleo). */
  setAzimuth(azimuth: number): boolean {
    const f = Math.max(0.3, shaftFadeFactor(azimuth));
    if (f === this.fade) return false;
    this.fade = f;
    this.material.opacity = DOOR_OPACITY * f;
    this.material.depthWrite = f >= 0.98;
    return true;
  }

  dispose(): void {
    this.group.removeFromParent();
    this.material.dispose();
    this.leaves.length = 0;
  }
}
