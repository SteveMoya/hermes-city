// Actores: un sprite pixel art por agente, en coordenadas de mundo. El núcleo los deja en su
// puesto (homeSlot) animando su estado (comportamiento de la Fase 1); un módulo puede tomar el
// control (`actor.controlled = true`) para moverlos (caminar al ascensor, subir, saludar…).
import * as THREE from "three";
import type { Agent, AgentState, Selection, World } from "../lib/types";
import { FACING_EDGES, type CityLayout, type FacingEdge, type FloorLayout } from "./layout";
import { activeLook, spriteKey } from "./sprite-packs";
import { ANIMATIONS, createCharacterTexture } from "./sprites";

export const AGENT_W = 0.6;
export const AGENT_H = 0.9; // 16×24 px → proporción 2:3

export type ActorFacing = "left" | "right";

/** Hoja de sprites horizontal (convención de sprites.ts: offset.x = frame / frames). */
export interface ActorSheet {
  texture: THREE.Texture;
  frames: number;
  fps: number;
}

/**
 * Acción del actor: "auto" sigue el estado real del agente; un AgentState fuerza esa animación;
 * una hoja (p. ej. caminar, de sprites.ts) se reproduce en bucle. El actor clona la textura.
 */
export type ActorAction = AgentState | "auto" | ActorSheet;

export interface AgentActor {
  readonly agentId: string;
  readonly buildingId: string;
  readonly floorId: string;
  /** Datos actuales del agente (se sustituyen en sitio con cada mundo). */
  readonly agent: Agent;
  readonly sprite: THREE.Sprite;
  /** Grupo en coordenadas de mundo; el sprite cuelga de él con los pies en (0, 0, 0). */
  readonly object: THREE.Group;
  /** Alias de `object.position` (mundo). Mutable: el picking sigue al sprite. */
  readonly position: THREE.Vector3;
  /**
   * Puesto del agente en su piso (mundo). El núcleo lo actualiza en sitio cuando la cámara gira
   * y cambia el borde visible del piso; un módulo que suelta el control debería dejarlo aquí.
   */
  readonly homeSlot: THREE.Vector3;
  /** true = lo mueve un módulo; el núcleo no toca su posición (sí su animación y su tinte). */
  controlled: boolean;
  visible: boolean;
  setAction(action: ActorAction): void;
  setFacing(facing: ActorFacing): void;
}

// Tintes de los sprites por estado.
const ERROR_TINT = new THREE.Color("#FF6B6B");
const ERROR_REST_TINT = new THREE.Color("#FFB4B4");
const OFFLINE_TINT = new THREE.Color("#8C95A6");
const WHITE = new THREE.Color("#FFFFFF");

/** Umbral para mantener el borde actual al girar (histéresis: no salta a cada grado). */
const EDGE_KEEP = 0.3;
const EDGE_SWITCH_MARGIN = 0.05;

/** Cuánto mira un borde a la cámara (producto de su normal por la dirección horizontal). */
function edgeScore(edge: FacingEdge, sin: number, cos: number): number {
  if (edge === "front") return cos;
  return edge === "right" ? sin : -sin;
}

class Actor implements AgentActor {
  readonly agentId: string;
  readonly buildingId: string;
  readonly floorId: string;
  agent: Agent;
  readonly object = new THREE.Group();
  readonly sprite: THREE.Sprite;
  readonly material: THREE.SpriteMaterial;
  readonly homeSlot = new THREE.Vector3();
  controlled = false;
  /** Oculto porque está por encima del piso enfocado. */
  focusHidden = false;
  readonly tint = new THREE.Color(1, 1, 1);
  readonly phase: number;

  private shown = true;
  private texture: THREE.Texture;
  private sheetBase: THREE.Texture | null = null;
  frames = 1;
  fps = 1;
  private frame = -1;
  private facing: ActorFacing = "right";
  /** auto = estado real; fixed = estado forzado; sheet = hoja externa. */
  private mode: "auto" | "fixed" | "sheet" = "auto";
  /** Estado cuya animación se reproduce (auto/fixed). */
  animState: AgentState;

  constructor(
    agent: Agent,
    buildingId: string,
    readonly floor: FloorLayout,
    readonly slotIndex: number,
    phase: number,
  ) {
    this.agentId = agent.id;
    this.buildingId = buildingId;
    this.floorId = floor.floorId;
    this.agent = agent;
    this.phase = phase;
    this.animState = agent.state;
    this.material = new THREE.SpriteMaterial({ transparent: true, alphaTest: 0.5, toneMapped: false });
    this.texture = new THREE.Texture();
    this.sprite = new THREE.Sprite(this.material);
    this.sprite.center.set(0.5, 0); // anclaje en los pies
    this.sprite.scale.set(AGENT_W, AGENT_H, 1);
    this.sprite.renderOrder = 3;
    this.object.name = `agent:${agent.id}`;
    this.object.add(this.sprite);
    this.useState(agent.state);
  }

  get position(): THREE.Vector3 {
    return this.object.position;
  }

  get visible(): boolean {
    return this.shown;
  }

  set visible(value: boolean) {
    this.shown = value;
    this.object.visible = value && !this.focusHidden;
  }

  setFocusHidden(hidden: boolean): void {
    if (hidden === this.focusHidden) return;
    this.focusHidden = hidden;
    this.object.visible = this.shown && !hidden;
  }

  setAction(action: ActorAction): void {
    if (action === "auto") {
      this.mode = "auto";
      this.useState(this.agent.state);
    } else if (typeof action === "string") {
      this.mode = "fixed";
      this.useState(action);
    } else {
      this.mode = "sheet";
      this.useSheet(action.texture, action.frames, action.fps);
    }
  }

  setFacing(facing: ActorFacing): void {
    if (facing === this.facing) return;
    this.facing = facing;
    this.applyFrame(Math.max(0, this.frame), true);
  }

  /** El agente cambió (mundo en sitio): en modo auto se cambia la hoja si cambió estado o paleta. */
  setAgent(agent: Agent): void {
    const prev = this.agent;
    this.agent = agent;
    if (this.mode === "sheet") return;
    const state = this.mode === "auto" ? agent.state : this.animState;
    if (spriteKey(prev.sprite) !== spriteKey(agent.sprite) || state !== this.animState) {
      this.sheetBase = null;
      this.useState(state);
    }
  }

  private useState(state: AgentState): void {
    this.animState = state;
    const anim = ANIMATIONS[state];
    this.useSheet(createCharacterTexture(activeLook(this.agent.sprite), state).texture, anim.frames, anim.fps);
  }

  /** Clon por actor: comparte la imagen en GPU pero tiene su propio offset de frame. */
  private useSheet(base: THREE.Texture, frames: number, fps: number): void {
    if (base === this.sheetBase && frames === this.frames && fps === this.fps) return;
    this.sheetBase = base;
    const texture = base.clone();
    this.texture.dispose();
    this.texture = texture;
    this.material.map = texture;
    this.frames = Math.max(1, Math.round(frames));
    this.fps = Math.max(0.1, fps);
    this.frame = -1;
    this.applyFrame(0, true);
  }

  /** Coloca el frame (con volteo horizontal si mira a la izquierda). */
  applyFrame(frame: number, force = false): void {
    if (frame === this.frame && !force) return;
    this.frame = frame;
    const n = this.frames;
    if (this.facing === "left") {
      this.texture.repeat.set(-1 / n, 1);
      this.texture.offset.set((frame + 1) / n, 0);
    } else {
      this.texture.repeat.set(1 / n, 1);
      this.texture.offset.set(frame / n, 0);
    }
  }

  /** Pose estática (frame 0): el estado se sigue leyendo por dibujo y tinte. */
  rest(): void {
    this.applyFrame(0);
    this.sprite.position.y = 0;
    this.restTint();
  }

  private restTint(): void {
    const state = this.agent.state;
    this.material.opacity = state === "offline" ? 0.85 : 1;
    if (state === "error") this.tint.copy(ERROR_REST_TINT);
    else if (state === "offline") this.tint.copy(OFFLINE_TINT);
    else this.tint.copy(WHITE);
  }

  animate(t: number): void {
    this.applyFrame(Math.floor(t * this.fps + this.phase * this.frames) % this.frames);
    this.restTint();
    if (this.mode === "sheet") {
      this.sprite.position.y = 0;
      return;
    }
    switch (this.animState) {
      case "working":
        this.sprite.position.y = Math.abs(Math.sin(t * 9 + this.phase)) * 0.03;
        break;
      case "thinking":
        this.sprite.position.y = Math.sin(t * 2 + this.phase) * 0.015 + 0.015;
        break;
      case "error":
        this.sprite.position.y = 0;
        this.tint.copy(Math.floor(t * 3 + this.phase) % 2 === 0 ? ERROR_TINT : WHITE);
        break;
      default:
        this.sprite.position.y = 0;
        break;
    }
  }

  dispose(): void {
    this.texture.dispose();
    this.material.dispose();
  }
}

/** Foco activo: los actores del edificio por encima de `ceilY` se ocultan. */
export interface ActorFocus {
  buildingId: string;
  ceilY: number;
}

export class ActorSystem {
  private readonly map = new Map<string, Actor>();
  /** Mismos actores en un array: el bucle por frame no crea iteradores. */
  private readonly list: Actor[] = [];
  private edge: FacingEdge = "front";

  constructor(
    private readonly group: THREE.Group,
    private readonly register: (object: THREE.Object3D, target: Selection) => void,
  ) {}

  /** Vista de solo lectura para los módulos. */
  get actors(): ReadonlyMap<string, AgentActor> {
    return this.map;
  }

  get facingEdge(): FacingEdge {
    return this.edge;
  }

  get(agentId: string): AgentActor | undefined {
    return this.map.get(agentId);
  }

  /** Crea todos los actores del mundo (tras limpiar los anteriores). */
  build(world: World, layout: CityLayout): void {
    this.clear();
    for (const building of world.buildings) {
      const bl = layout.byId.get(building.id);
      if (!bl) continue;
      for (const floor of building.floors) {
        const fl = bl.floorById.get(floor.id);
        if (!fl) continue;
        floor.agents.forEach((agent, i) => {
          const actor = new Actor(agent, building.id, fl, i, i * 0.37 + agent.id.length * 0.11);
          const slot = fl.slots[this.edge][i];
          if (slot) actor.homeSlot.copy(slot);
          actor.object.position.copy(actor.homeSlot);
          this.group.add(actor.object);
          this.register(actor.sprite, { level: "agent", buildingId: building.id, floorId: floor.id, agentId: agent.id });
          this.map.set(agent.id, actor);
          this.list.push(actor);
        });
      }
    }
  }

  /** Actualiza datos en sitio (misma estructura). */
  updateInPlace(world: World): void {
    for (const building of world.buildings) {
      for (const floor of building.floors) {
        for (const agent of floor.agents) this.map.get(agent.id)?.setAgent(agent);
      }
    }
  }

  /**
   * Elige el borde del piso que mira a la cámara (con histéresis) y mueve los puestos.
   * Devuelve true si cambió.
   */
  setAzimuth(azimuth: number): boolean {
    const s = Math.sin(azimuth);
    const c = Math.cos(azimuth);
    const current = edgeScore(this.edge, s, c);
    if (current >= EDGE_KEEP) return false;
    let best: FacingEdge = this.edge;
    for (let i = 0; i < FACING_EDGES.length; i++) {
      const edge = FACING_EDGES[i];
      if (edge && edgeScore(edge, s, c) > edgeScore(best, s, c)) best = edge;
    }
    if (best === this.edge || edgeScore(best, s, c) < current + EDGE_SWITCH_MARGIN) return false;
    this.edge = best;
    for (const actor of this.list) {
      const slot = actor.floor.slots[best][actor.slotIndex];
      if (slot) actor.homeSlot.copy(slot);
    }
    return true;
  }

  /**
   * Por frame: posición (si no la controla un módulo), ocultación por foco, animación y tinte
   * (× atenuación del edificio). Sin reservas de memoria.
   */
  update(t: number, animate: boolean, dimOf: (buildingId: string) => number, focus: ActorFocus | null): void {
    const list = this.list;
    for (let i = 0; i < list.length; i++) {
      const actor = list[i];
      if (!actor) continue;
      if (!actor.controlled) actor.object.position.copy(actor.homeSlot);
      actor.setFocusHidden(focus !== null && actor.buildingId === focus.buildingId && actor.object.position.y >= focus.ceilY - 0.05);
      if (animate) actor.animate(t);
      actor.material.color.copy(actor.tint).multiplyScalar(dimOf(actor.buildingId));
    }
  }

  /** Movimiento reducido: todos en su pose estática. */
  rest(): void {
    for (const actor of this.map.values()) actor.rest();
  }

  clear(): void {
    for (const actor of this.list) {
      actor.dispose();
      this.group.remove(actor.object);
    }
    this.map.clear();
    this.list.length = 0;
  }
}
