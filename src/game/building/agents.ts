// Movimiento de los agentes por su edificio (S5): ejecuta sobre los actores del núcleo los pasos
// que decide el cerebro (behavior.ts) —caminar por el pasillo del piso, hacer cola y subir al
// ascensor, quedarse un rato en el bar o en recepción, pasear pensando, descansar junto al banco
// del vestíbulo— y sincroniza cada cabina con su controlador (elevator.ts).
//
// El módulo solo toma el control de un actor (`controlled = true`) mientras lo mueve; al volver
// a su puesto lo suelta y el núcleo sigue animando su estado. Sin reservas de memoria por frame:
// rutas, vectores y hojas de sprites se reutilizan.
import * as THREE from "three";
import type { AgentState } from "../../lib/types";
import type { ActorFacing, AgentActor } from "../actors";
import { CABIN_H, type BuildingLayout, type FacingEdge } from "../layout";
import { PALETTES, createCharacterTexture, plainLook, type CharacterAction, type CharacterTexture } from "../sprites";
import { AgentBrain, LOBBY_LEVEL, type BrainOptions, type Place, type Step, type Whereabouts } from "./behavior";
import { ElevatorController, type ElevatorListener } from "./elevator";
import type { CabinDoors, FrontDesk } from "./lobby";
import {
  BENCH_SEATS,
  CORRIDOR_Z,
  LOBBY_AISLE_Z,
  MAX_ROUTE_POINTS,
  VISITOR_SPOTS,
  queuePoint,
  routeOnLevel,
  type Point2,
  type RouteEnd,
} from "./paths";

/** Velocidades (unidades/s). */
const WALK_SPEED = 1;
const PACE_SPEED = 0.42;
const BOARD_SPEED = 1.1;
/** Medio recorrido del paseo pensativo a cada lado del puesto. */
const PACE_AMPLITUDE = 0.28;
/** Distancia mínima detrás de otro que camina en el mismo sentido. */
const FOLLOW_GAP = 0.36;
/** Sitios dentro de la cabina (respecto a su centro, local). */
const CABIN_SLOTS: readonly Point2[] = [
  { x: 0.04, z: 0.03 },
  { x: -0.12, z: -0.2 },
  { x: 0.15, z: 0.23 },
];
/** Altura del suelo de la cabina sobre su origen. */
const CABIN_FLOOR = 0.05;
/** Charla de recepción cuando alguien sale del ascensor en el vestíbulo. */
const LOBBY_GREET_TALK = 2.4;

type Phase =
  | "desk" // en su puesto: lo anima el núcleo
  | "stand" // de pie, a la espera del siguiente paso
  | "walk"
  | "wait" // en la cola del ascensor
  | "board" // entrando en la cabina
  | "ride"
  | "alight" // saliendo de la cabina
  | "linger"
  | "pace"
  | "pause" // parada entre dos tramos del paseo pensativo
  | "sit";

type Reservation = "spot" | "desk" | "bench";

// Escritorios temporales compartidos (un solo hilo: nunca se usan a la vez).
const routeOut: Point2[] = Array.from({ length: MAX_ROUTE_POINTS }, () => ({ x: 0, z: 0 }));
const routeFrom: RouteEnd = { x: 0, z: 0 };
const routeTo: RouteEnd = { x: 0, z: 0 };
const tmpPoint: Point2 = { x: 0, z: 0 };
const tmpTarget = new THREE.Vector3();

/** Hojas de acciones por paleta (el look plano coincide con los sprites de estado del núcleo). */
export class SheetCache {
  private readonly map = new Map<string, CharacterTexture>();

  get(palette: keyof typeof PALETTES, action: CharacterAction): CharacterTexture {
    const key = `${palette}:${action}`;
    let entry = this.map.get(key);
    if (!entry) {
      entry = createCharacterTexture(plainLook(PALETTES[palette]), action);
      this.map.set(key, entry);
    }
    return entry;
  }

  clear(): void {
    this.map.clear();
  }
}

/** Datos compartidos por los agentes de un edificio: ascensor, recepción y sitios ocupados. */
export class BuildingLife implements ElevatorListener {
  readonly elevator: ElevatorController;
  readonly movers: Mover[] = [];
  /** Ocupación de los sitios de visita por nivel (índice = nivel). */
  readonly spotUse: (string | null)[][];
  readonly deskUse: (string | null)[];
  readonly benchUse: (string | null)[];
  cabinHidden = false;
  now = 0;

  constructor(
    readonly layout: BuildingLayout,
    readonly desk: FrontDesk,
    readonly doors: CabinDoors,
    readonly venues: readonly number[],
    private readonly lookup: (agentId: string) => Mover | undefined,
  ) {
    const stops: number[] = [];
    for (let level = 0; level < layout.levelCount; level++) stops.push(layout.elevator.stopY(level));
    this.elevator = new ElevatorController(stops, this);
    this.spotUse = stops.map(() => new Array<string | null>(VISITOR_SPOTS.front.length).fill(null));
    this.deskUse = desk.spots.map(() => null);
    this.benchUse = BENCH_SEATS.map(() => null);
  }

  board(id: string, _level: number, slot: number): void {
    this.lookup(id)?.onBoard(slot);
  }

  alight(id: string, level: number): void {
    this.lookup(id)?.onAlight(level);
    // Quien entra en el vestíbulo desde el ascensor recibe el saludo de recepción.
    if (level === LOBBY_LEVEL) this.desk.greet(this.now, LOBBY_GREET_TALK);
  }

  /** Copia el controlador a la cabina y a sus puertas. */
  syncCabin(): void {
    const cabin = this.layout.elevator.cabin;
    if (cabin.position.y !== this.elevator.y) cabin.position.y = this.elevator.y;
    this.doors.set(this.elevator.door);
  }

  /** Y del suelo de un nivel (pies de los agentes). */
  levelY(level: number): number {
    return this.layout.elevator.stopY(level);
  }
}

/** Contexto de vista que necesitan los agentes (cámara). */
export interface ViewState {
  /** cos/sin del acimut de la cámara (para orientar a la izquierda o a la derecha). */
  cos: number;
  sin: number;
  edge: FacingEdge;
}

export class Mover {
  phase: Phase = "desk";
  level: number;
  /** El paso actual ya arrancó. */
  private started = false;
  private readonly path: THREE.Vector3[] = Array.from({ length: MAX_ROUTE_POINTS + 1 }, () => new THREE.Vector3());
  private pathLen = 0;
  private pathIdx = 0;
  /** El último punto de la ruta sigue a `homeSlot` (el núcleo lo mueve al girar la cámara). */
  private followHome = false;
  /** Se dirige a la puerta del ascensor de `level`. */
  private toDoor = false;
  private timer = 0;
  private slot = -1;
  private resKind: Reservation | null = null;
  private resLevel = 0;
  private resIndex = -1;
  private actionKey = "";
  private facing: ActorFacing = "right";
  private paceSign = 1;
  private paceFast = false;
  /** Última dirección de avance (unitaria) para la separación en fila. */
  moveX = 0;
  moveZ = 0;

  constructor(
    readonly actor: AgentActor,
    readonly life: BuildingLife,
    public brain: AgentBrain,
    private readonly sheets: SheetCache,
  ) {
    this.level = brain.options.homeLevel;
  }

  get id(): string {
    return this.actor.agentId;
  }

  where(): Whereabouts {
    return { level: this.level, riding: this.phase === "board" || this.phase === "ride" };
  }

  /* ---------------- Ciclo por frame ---------------- */

  tick(dt: number, now: number, view: ViewState): void {
    let step = this.brain.step;
    if (!step) {
      if (this.phase !== "desk") this.release();
      if (!this.brain.update(now)) return;
      step = this.brain.step;
      this.started = false;
    }
    if (!step) return;
    if (!this.started) {
      this.started = true;
      this.begin(step, now, view);
      step = this.brain.step;
      if (!step || !this.started) return;
    }
    this.run(step, dt, now, view);
  }

  private begin(step: Step, now: number, view: ViewState): void {
    switch (step.kind) {
      case "walk":
        this.beginWalk(step.level, step.place, view);
        break;
      case "ride":
        if (this.phase === "board" || this.phase === "ride") {
          // Ya va dentro: solo cambia el destino.
          this.life.elevator.redirect(this.id, step.to);
        } else if (step.to === this.level) {
          this.complete(now, view);
        } else {
          this.takeControl();
          this.life.elevator.call(this.id, this.level, step.to);
          this.phase = "wait";
        }
        break;
      case "linger":
        this.takeControl();
        this.phase = "linger";
        this.timer = step.seconds;
        this.setFacing("right");
        this.useSheet(step.action);
        if (this.resKind === "desk") this.life.desk.greet(now, step.seconds);
        break;
      case "pace":
        this.takeControl();
        this.phase = "pause";
        this.timer = 0.15;
        break;
      case "sit":
        this.takeControl();
        this.phase = "sit";
        this.setFacing("right");
        this.useState("offline");
        break;
    }
  }

  private run(step: Step, dt: number, now: number, view: ViewState): void {
    switch (this.phase) {
      case "walk":
        if (this.advance(dt, WALK_SPEED, view)) this.complete(now, view);
        break;
      case "alight":
        if (this.advance(dt, WALK_SPEED, view)) {
          this.phase = "stand";
          this.complete(now, view);
        }
        break;
      case "wait":
        this.runWait(dt, view);
        break;
      case "board":
        this.runBoard(dt, view);
        break;
      case "ride":
        this.placeInCabin();
        break;
      case "linger":
        this.timer -= dt;
        if (this.timer <= 0) this.complete(now, view);
        break;
      case "pace":
        if (this.advance(dt, this.paceFast ? WALK_SPEED : PACE_SPEED, view)) {
          this.phase = "pause";
          this.timer = 1.1 + ((this.paceSign + 1) / 2) * 0.8;
          this.setFacing("right");
          this.useState("thinking");
        }
        break;
      case "pause":
        this.timer -= dt;
        if (this.timer <= 0 && step.kind === "pace") this.nextPace(view);
        break;
      case "desk":
      case "stand":
      case "sit":
        break;
    }
  }

  /** Paso terminado: avisa al cerebro y arranca el siguiente en el mismo frame. */
  private complete(now: number, view: ViewState): void {
    this.brain.completeStep(now);
    this.started = false;
    const next = this.brain.step;
    if (!next) {
      this.release();
      return;
    }
    this.started = true;
    this.begin(next, now, view);
  }

  /** El plan cambió (estado en vivo): deja lo que hacía sin teletransportarse. */
  interrupt(): void {
    if (this.phase === "wait") this.life.elevator.cancel(this.id);
    if (this.phase !== "board" && this.phase !== "ride" && this.phase !== "desk") this.phase = "stand";
    this.releaseReservation();
    this.started = false;
  }

  /* ---------------- Caminar ---------------- */

  private beginWalk(level: number, place: Place, view: ViewState): void {
    this.takeControl();
    this.level = level;
    this.releaseReservation();
    this.followHome = place === "home";
    this.toDoor = place === "door";
    const o = this.life.layout.origin;
    this.resolvePlace(level, place, view, routeTo);
    const pos = this.actor.position;
    routeFrom.x = pos.x - o.x;
    routeFrom.z = pos.z - o.z;
    routeFrom.door = false;
    const n = routeOnLevel(routeFrom, routeTo, level === LOBBY_LEVEL ? LOBBY_AISLE_Z : CORRIDOR_Z, routeOut);
    this.setPath(routeOut, n, level);
    this.phase = "walk";
    this.useSheet("walk");
  }

  /** Coordenadas locales del sitio (y reserva el que corresponda). */
  private resolvePlace(level: number, place: Place, view: ViewState, out: RouteEnd): void {
    const layout = this.life.layout;
    const o = layout.origin;
    out.door = false;
    switch (place) {
      case "home":
        out.x = this.actor.homeSlot.x - o.x;
        out.z = this.actor.homeSlot.z - o.z;
        return;
      case "door": {
        let ahead = 0;
        for (const other of this.life.movers) {
          if (other === this || other.level !== level) continue;
          if (other.phase === "wait" || (other.phase === "walk" && other.toDoor)) ahead++;
        }
        queuePoint(layout.elevator.door(level).z - o.z, ahead, tmpPoint);
        out.x = tmpPoint.x;
        out.z = tmpPoint.z;
        out.door = true;
        return;
      }
      case "spot":
        if (level !== LOBBY_LEVEL) {
          const spots = VISITOR_SPOTS[view.edge];
          const i = this.reserve("spot", level, this.life.spotUse[level] ?? []);
          const p = spots[i] ?? spots[0];
          out.x = p?.x ?? 0;
          out.z = p?.z ?? CORRIDOR_Z;
          return;
        }
        this.resolvePlace(level, "desk", view, out);
        return;
      case "desk": {
        const i = this.reserve("desk", level, this.life.deskUse);
        const p = this.life.desk.spots[i] ?? this.life.desk.spots[0];
        out.x = p?.x ?? 0;
        out.z = p?.z ?? LOBBY_AISLE_Z;
        return;
      }
      case "bench": {
        const i = this.reserve("bench", level, this.life.benchUse);
        const p = BENCH_SEATS[i] ?? BENCH_SEATS[0];
        out.x = p?.x ?? 0;
        out.z = p?.z ?? 0;
        return;
      }
    }
  }

  /** Primer sitio libre de la lista (si están todos ocupados, el último). */
  private reserve(kind: Reservation, level: number, use: (string | null)[]): number {
    let index = use.indexOf(null);
    if (index < 0) index = use.length - 1;
    if (index >= 0) use[index] = this.id;
    this.resKind = kind;
    this.resLevel = level;
    this.resIndex = index;
    return Math.max(0, index);
  }

  private releaseReservation(): void {
    if (this.resKind === null) return;
    const use =
      this.resKind === "spot" ? this.life.spotUse[this.resLevel] : this.resKind === "desk" ? this.life.deskUse : this.life.benchUse;
    if (use && use[this.resIndex] === this.id) use[this.resIndex] = null;
    this.resKind = null;
    this.resIndex = -1;
  }

  /** Copia una ruta local a la ruta en mundo del actor (a la altura del nivel). */
  private setPath(points: readonly Point2[], n: number, level: number): void {
    const o = this.life.layout.origin;
    const y = this.life.levelY(level);
    this.pathLen = 0;
    for (let i = 0; i < n && i < this.path.length; i++) {
      const p = points[i];
      const v = this.path[i];
      if (!p || !v) continue;
      v.set(o.x + p.x, y, o.z + p.z);
      this.pathLen++;
    }
    this.pathIdx = 0;
  }

  /**
   * Avanza por la ruta a `speed`. Devuelve true al llegar al final. Espera si alguien camina
   * delante en el mismo sentido y demasiado cerca.
   */
  private advance(dt: number, speed: number, view: ViewState): boolean {
    if (this.followHome && this.pathLen > 0) this.path[this.pathLen - 1]?.copy(this.actor.homeSlot);
    const pos = this.actor.position;
    let budget = speed * dt;
    let first = true;
    while (budget > 0 && this.pathIdx < this.pathLen) {
      const target = this.path[this.pathIdx];
      if (!target) break;
      const dx = target.x - pos.x;
      const dz = target.z - pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist < 1e-4) {
        this.pathIdx++;
        continue;
      }
      const ux = dx / dist;
      const uz = dz / dist;
      if (first && this.blockedAhead(ux, uz)) {
        this.useSheet("elevator");
        this.setFacing("right");
        return false;
      }
      first = false;
      this.moveX = ux;
      this.moveZ = uz;
      this.face(ux, uz, view);
      if (dist <= budget) {
        pos.x = target.x;
        pos.z = target.z;
        budget -= dist;
        this.pathIdx++;
      } else {
        pos.x += ux * budget;
        pos.z += uz * budget;
        budget = 0;
      }
    }
    if (this.phase === "walk" || this.phase === "alight") this.useSheet("walk");
    else if (this.phase === "pace") this.useSheet(this.paceFast ? "walk" : "think_pace");
    const last = this.path[this.pathLen - 1];
    if (last) pos.y = last.y;
    return this.pathIdx >= this.pathLen;
  }

  /** ¿Hay alguien delante, muy cerca, caminando en el mismo sentido? */
  private blockedAhead(ux: number, uz: number): boolean {
    const pos = this.actor.position;
    const movers = this.life.movers;
    for (let i = 0; i < movers.length; i++) {
      const other = movers[i];
      if (!other || other === this || other.level !== this.level) continue;
      if (other.phase !== "walk" && other.phase !== "alight") continue;
      const op = other.actor.position;
      const rx = op.x - pos.x;
      const rz = op.z - pos.z;
      if (rx * rx + rz * rz > FOLLOW_GAP * FOLLOW_GAP) continue;
      if (rx * ux + rz * uz > 0.05 && other.moveX * ux + other.moveZ * uz > 0.6) return true;
    }
    return false;
  }

  /** Mira a la izquierda o a la derecha según cómo se ve el movimiento desde la cámara. */
  private face(ux: number, uz: number, view: ViewState): void {
    // Vector derecho de la cámara: (cos a, 0, −sin a).
    const screenX = ux * view.cos - uz * view.sin;
    if (screenX > 0.02) this.setFacing("right");
    else if (screenX < -0.02) this.setFacing("left");
  }

  /** Mueve en línea recta hacia `target` (mundo). Devuelve la distancia que queda. */
  private moveToward(target: THREE.Vector3, speed: number, dt: number, view: ViewState): number {
    const pos = this.actor.position;
    const dx = target.x - pos.x;
    const dz = target.z - pos.z;
    const dist = Math.hypot(dx, dz);
    pos.y = target.y;
    if (dist < 1e-3) return 0;
    const step = speed * dt;
    if (step >= dist) {
      pos.x = target.x;
      pos.z = target.z;
      return 0;
    }
    this.moveX = dx / dist;
    this.moveZ = dz / dist;
    this.face(this.moveX, this.moveZ, view);
    pos.x += this.moveX * step;
    pos.z += this.moveZ * step;
    return dist - step;
  }

  /* ---------------- Ascensor ---------------- */

  /** En la cola: se coloca en su turno (avanza cuando suben los de delante). */
  private runWait(dt: number, view: ViewState): void {
    const index = this.life.elevator.queueIndex(this.id);
    if (index < 0) return;
    const layout = this.life.layout;
    const o = layout.origin;
    queuePoint(layout.elevator.door(this.level).z - o.z, index, tmpPoint);
    tmpTarget.set(o.x + tmpPoint.x, this.life.levelY(this.level), o.z + tmpPoint.z);
    if (this.moveToward(tmpTarget, WALK_SPEED, dt, view) > 0.01) {
      this.useSheet("walk");
    } else {
      this.setFacing("right");
      this.useSheet("elevator");
    }
  }

  onBoard(slot: number): void {
    this.slot = slot;
    this.phase = "board";
    this.useSheet("walk");
  }

  onAlight(level: number): void {
    this.level = level;
    this.slot = -1;
    this.phase = "alight";
    this.actor.visible = true;
    const door = this.life.layout.elevator.door(level);
    this.path[0]?.copy(door);
    this.pathLen = 1;
    this.pathIdx = 0;
    this.followHome = false;
    this.useSheet("walk");
  }

  private cabinSlot(out: THREE.Vector3): THREE.Vector3 {
    const el = this.life.layout.elevator;
    const s = CABIN_SLOTS[this.slot] ?? CABIN_SLOTS[0];
    return out.set(el.x + (s?.x ?? 0), this.life.elevator.y + CABIN_FLOOR, el.z + (s?.z ?? 0));
  }

  private runBoard(dt: number, view: ViewState): void {
    this.syncRiderVisibility();
    this.cabinSlot(tmpTarget);
    // Si la cabina arranca antes de que termine de entrar, entra de golpe (nunca flota fuera).
    const left = this.life.elevator.phase === "moving" ? 0 : this.moveToward(tmpTarget, BOARD_SPEED, dt, view);
    if (left > 0) return;
    this.actor.position.copy(tmpTarget);
    this.phase = "ride";
    this.setFacing("right");
    this.useSheet("elevator");
  }

  private placeInCabin(): void {
    this.syncRiderVisibility();
    this.actor.position.copy(this.cabinSlot(tmpTarget));
  }

  private syncRiderVisibility(): void {
    const visible = !this.life.cabinHidden;
    if (this.actor.visible !== visible) this.actor.visible = visible;
  }

  /* ---------------- Paseo pensativo ---------------- */

  private nextPace(view: ViewState): void {
    const home = this.actor.homeSlot;
    const o = this.life.layout.origin;
    this.paceSign = -this.paceSign;
    const alongX = view.edge === "front";
    const tx = home.x + (alongX ? this.paceSign * PACE_AMPLITUDE : 0);
    const tz = home.z + (alongX ? 0 : this.paceSign * PACE_AMPLITUDE);
    const pos = this.actor.position;
    // Lejos del puesto (giró la cámara y cambió el borde): vuelve por el pasillo a paso normal.
    this.paceFast = Math.hypot(tx - pos.x, tz - pos.z) > 0.9;
    routeFrom.x = pos.x - o.x;
    routeFrom.z = pos.z - o.z;
    routeFrom.door = false;
    routeTo.x = tx - o.x;
    routeTo.z = tz - o.z;
    routeTo.door = false;
    const n = routeOnLevel(routeFrom, routeTo, CORRIDOR_Z, routeOut);
    this.setPath(routeOut, n, this.level);
    this.followHome = false;
    this.phase = "pace";
  }

  /* ---------------- Control y animación ---------------- */

  private takeControl(): void {
    if (!this.actor.controlled) this.actor.controlled = true;
  }

  /** Devuelve el actor al núcleo (en su puesto, animando su estado). */
  release(): void {
    this.releaseReservation();
    this.phase = "desk";
    this.started = false;
    this.pathLen = 0;
    this.slot = -1;
    this.actor.controlled = false;
    this.actor.visible = true;
    this.setFacing("right");
    if (this.actionKey !== "auto") {
      this.actionKey = "auto";
      this.actor.setAction("auto");
    }
  }

  private setFacing(facing: ActorFacing): void {
    if (facing === this.facing) return;
    this.facing = facing;
    this.actor.setFacing(facing);
  }

  private useSheet(action: CharacterAction): void {
    if (this.actionKey === action) return;
    this.actionKey = action;
    this.actor.setAction(this.sheets.get(this.actor.agent.sprite.palette, action));
  }

  private useState(state: AgentState): void {
    const key = `state:${state}`;
    if (this.actionKey === key) return;
    this.actionKey = key;
    this.actor.setAction(state);
  }
}

/** Todos los edificios y agentes vivos del módulo. */
export class BuildingLifeSystem {
  readonly lives: BuildingLife[] = [];
  readonly movers: Mover[] = [];
  private readonly byAgent = new Map<string, Mover>();
  private readonly sheets = new SheetCache();
  private readonly view: ViewState = { cos: 1, sin: 0, edge: "front" };
  private readonly lookup = (agentId: string): Mover | undefined => this.byAgent.get(agentId);

  addBuilding(layout: BuildingLayout, desk: FrontDesk, doors: CabinDoors, venues: readonly number[]): BuildingLife {
    const life = new BuildingLife(layout, desk, doors, venues, this.lookup);
    this.lives.push(life);
    return life;
  }

  addMover(actor: AgentActor, life: BuildingLife, options: BrainOptions, state: AgentState, now: number): Mover {
    const mover = new Mover(actor, life, new AgentBrain(actor.agentId, options, state, now), this.sheets);
    life.movers.push(mover);
    this.movers.push(mover);
    this.byAgent.set(actor.agentId, mover);
    return mover;
  }

  get(agentId: string): Mover | undefined {
    return this.byAgent.get(agentId);
  }

  /**
   * Lo que depende del ángulo de la cámara (puertas de cabina y logotipo del vestíbulo). También
   * con movimiento reducido. Devuelve true si cambió algo visible.
   */
  setAzimuth(azimuth: number): boolean {
    this.view.cos = Math.cos(azimuth);
    this.view.sin = Math.sin(azimuth);
    let changed = false;
    for (let i = 0; i < this.lives.length; i++) {
      const life = this.lives[i];
      if (!life) continue;
      if (life.doors.setAzimuth(azimuth)) changed = true;
      if (life.desk.setAzimuth(azimuth)) changed = true;
    }
    return changed;
  }

  /** Un frame de simulación (después de `setAzimuth`). */
  step(dt: number, now: number, edge: FacingEdge): void {
    this.view.edge = edge;
    for (let i = 0; i < this.lives.length; i++) {
      const life = this.lives[i];
      if (!life) continue;
      life.now = now;
      life.elevator.step(dt);
      life.syncCabin();
      life.desk.update(now);
    }
    for (let i = 0; i < this.movers.length; i++) this.movers[i]?.tick(dt, now, this.view);
  }

  /**
   * Foco en un piso: la cabina (y quien vaya dentro) se oculta si está por encima del nivel
   * enfocado. Devuelve true si cambió alguna visibilidad.
   */
  applyFocus(buildingId: string | null, level: number): boolean {
    let changed = false;
    for (let i = 0; i < this.lives.length; i++) {
      const life = this.lives[i];
      if (!life) continue;
      const layout = life.layout;
      const hidden =
        buildingId === layout.buildingId && life.elevator.y + CABIN_H * 0.5 > layout.levelBaseY(level + 1);
      if (hidden === life.cabinHidden) continue;
      life.cabinHidden = hidden;
      layout.elevator.cabin.visible = !hidden;
      changed = true;
    }
    return changed;
  }

  /** Estado nuevo desde los datos en vivo. */
  setState(agentId: string, state: AgentState, now: number): void {
    const mover = this.byAgent.get(agentId);
    if (!mover || mover.brain.state === state) return;
    if (mover.brain.setState(state, now, mover.where())) mover.interrupt();
  }

  /** Movimiento reducido: todos a su puesto, cabinas aparcadas en el vestíbulo, personal quieto. */
  freeze(): void {
    for (const mover of this.movers) {
      mover.life.elevator.remove(mover.id);
      mover.release();
    }
    for (const life of this.lives) {
      life.elevator.reset(0);
      life.cabinHidden = false;
      life.layout.elevator.cabin.visible = true;
      life.layout.elevator.cabin.position.y = life.elevator.y;
      life.doors.set(0);
      life.desk.rest();
      for (let i = 0; i < life.deskUse.length; i++) life.deskUse[i] = null;
      for (let i = 0; i < life.benchUse.length; i++) life.benchUse[i] = null;
      for (const row of life.spotUse) row.fill(null);
    }
  }

  /** Vuelve el movimiento: planes nuevos desde el estado actual de cada agente. */
  resume(now: number): void {
    for (const mover of this.movers) {
      mover.brain = new AgentBrain(mover.id, mover.brain.options, mover.actor.agent.state, now);
    }
  }

  /** Suelta lo propio (no toca los actores: tras reconstruir son otros y el núcleo ya los liberó). */
  clear(): void {
    for (const life of this.lives) {
      life.desk.dispose();
      life.doors.dispose();
    }
    this.lives.length = 0;
    this.movers.length = 0;
    this.byAgent.clear();
  }

  dispose(): void {
    this.clear();
    this.sheets.clear();
  }
}
