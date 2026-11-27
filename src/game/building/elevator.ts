// Controlador del ascensor de un edificio. Puro (sin three ni DOM): trabaja con la Y de cada
// parada y se prueba en Node; la vista copia `y` a la cabina y `door` a las puertas.
//
// - Algoritmo SCAN (el del ascensor de toda la vida): mantiene el sentido mientras quede alguna
//   parada por delante y solo entonces da la vuelta. Para en un nivel si alguien baja ahí o si
//   alguien espera ahí y queda sitio.
// - Perfil de velocidad trapezoidal: acelera, va a velocidad de crucero y frena justo a tiempo
//   (entrada y salida suaves). Si aparece una llamada intermedia que aún puede atender sin
//   frenazo, para en ella.
// - Puertas: abrir → embarque (primero bajan, luego suben, FIFO hasta la capacidad) → cerrar.
//   Si alguien llega a la puerta mientras se cierran, vuelven a abrirse.

export type ElevatorPhase = "idle" | "opening" | "open" | "closing" | "moving";

export interface ElevatorListener {
  /** Un pasajero entra en la cabina (puertas abiertas en `level`); `slot` = su sitio dentro. */
  board(id: string, level: number, slot: number): void;
  /** Un pasajero sale de la cabina en `level`. */
  alight(id: string, level: number): void;
}

export interface ElevatorOptions {
  /** Pasajeros a la vez. */
  capacity?: number;
  /** Velocidad de crucero (unidades/s). */
  maxSpeed?: number;
  /** Aceleración y frenada (unidades/s²). */
  acceleration?: number;
  /** Segundos que tardan las puertas en abrirse o cerrarse. */
  doorTime?: number;
  /** Segundos con las puertas abiertas tras el último que entra o sale. */
  dwell?: number;
}

export const ELEVATOR_DEFAULTS: Readonly<Required<ElevatorOptions>> = {
  capacity: 3,
  maxSpeed: 1.5,
  acceleration: 1.8,
  doorTime: 0.6,
  dwell: 2,
};

/** Velocidad mínima mientras se mueve: evita acercarse a la parada sin llegar nunca. */
const CRAWL_SPEED = 0.05;

interface Passenger {
  readonly id: string;
  readonly from: number;
  to: number;
  slot: number;
}

export class ElevatorController {
  readonly stops: readonly number[];
  readonly capacity: number;
  private readonly maxSpeed: number;
  private readonly acceleration: number;
  private readonly doorTime: number;
  private readonly dwell: number;

  /** Y del suelo de la cabina. */
  y: number;
  velocity = 0;
  /** Apertura de las puertas: 0 = cerradas, 1 = abiertas. */
  door = 0;
  phase: ElevatorPhase = "idle";
  /** Parada actual, o la más cercana mientras se mueve. */
  level = 0;
  /** Sentido del barrido SCAN (0 = parado sin peticiones). */
  direction: -1 | 0 | 1 = 0;
  /** Parada hacia la que va (válida mientras `phase === "moving"`). */
  target = 0;

  private readonly waiting: Passenger[] = [];
  private readonly riding: Passenger[] = [];
  private readonly slots: boolean[];
  private dwellLeft = 0;

  constructor(
    stops: readonly number[],
    private readonly listener: ElevatorListener,
    options: ElevatorOptions = {},
  ) {
    if (stops.length === 0) throw new Error("El ascensor necesita al menos una parada");
    this.stops = [...stops];
    this.capacity = Math.max(1, Math.round(options.capacity ?? ELEVATOR_DEFAULTS.capacity));
    this.maxSpeed = options.maxSpeed ?? ELEVATOR_DEFAULTS.maxSpeed;
    this.acceleration = options.acceleration ?? ELEVATOR_DEFAULTS.acceleration;
    this.doorTime = options.doorTime ?? ELEVATOR_DEFAULTS.doorTime;
    this.dwell = options.dwell ?? ELEVATOR_DEFAULTS.dwell;
    this.slots = new Array<boolean>(this.capacity).fill(false);
    this.y = this.stops[0] ?? 0;
  }

  /* ---------------- Consultas ---------------- */

  get passengers(): number {
    return this.riding.length;
  }

  get queued(): number {
    return this.waiting.length;
  }

  isRiding(id: string): boolean {
    return this.indexOf(this.riding, id) >= 0;
  }

  isWaiting(id: string): boolean {
    return this.indexOf(this.waiting, id) >= 0;
  }

  /** Turno del pasajero en la cola de su nivel (0 = el primero), o −1 si no espera. */
  queueIndex(id: string): number {
    const i = this.indexOf(this.waiting, id);
    const me = this.waiting[i];
    if (!me) return -1;
    let ahead = 0;
    for (let k = 0; k < i; k++) if (this.waiting[k]?.from === me.from) ahead++;
    return ahead;
  }

  /* ---------------- Peticiones ---------------- */

  /** Llamada desde el rellano `from` para ir a `to`. Devuelve false si no hace falta viajar. */
  call(id: string, from: number, to: number): boolean {
    const a = this.clampLevel(from);
    const b = this.clampLevel(to);
    if (a === b || this.isRiding(id)) return false;
    this.cancel(id);
    this.waiting.push({ id, from: a, to: b, slot: -1 });
    return true;
  }

  /** Quita a un pasajero de la cola (si ya va dentro no hace nada y devuelve false). */
  cancel(id: string): boolean {
    const i = this.indexOf(this.waiting, id);
    if (i < 0) return false;
    this.waiting.splice(i, 1);
    return true;
  }

  /** Cambia el destino de un pasajero (dentro o en la cola). */
  redirect(id: string, to: number): void {
    const level = this.clampLevel(to);
    const rider = this.riding[this.indexOf(this.riding, id)];
    if (rider) {
      rider.to = level;
      return;
    }
    const waiter = this.waiting[this.indexOf(this.waiting, id)];
    if (waiter) {
      if (waiter.from === level) this.cancel(id);
      else waiter.to = level;
    }
  }

  /** Saca a un pasajero sin avisar (reconstrucción, movimiento reducido…). */
  remove(id: string): void {
    this.cancel(id);
    const i = this.indexOf(this.riding, id);
    const rider = this.riding[i];
    if (!rider) return;
    this.slots[rider.slot] = false;
    this.riding.splice(i, 1);
  }

  /** Aparca la cabina en un nivel, puertas cerradas y sin pasajeros (sin avisos). */
  reset(level = 0): void {
    this.waiting.length = 0;
    this.riding.length = 0;
    this.slots.fill(false);
    this.level = this.clampLevel(level);
    this.y = this.stops[this.level] ?? 0;
    this.velocity = 0;
    this.door = 0;
    this.dwellLeft = 0;
    this.direction = 0;
    this.phase = "idle";
  }

  /* ---------------- Simulación ---------------- */

  step(dt: number): void {
    if (!(dt > 0)) return;
    switch (this.phase) {
      case "idle":
        this.decide();
        break;
      case "opening":
        this.door = Math.min(1, this.door + dt / this.doorTime);
        if (this.door >= 1) {
          this.phase = "open";
          this.dwellLeft = this.dwell;
          this.exchange();
        }
        break;
      case "open":
        this.exchange();
        this.dwellLeft -= dt;
        if (this.dwellLeft <= 0) this.phase = "closing";
        break;
      case "closing":
        if (this.wantsStop(this.level)) {
          this.phase = "opening";
          break;
        }
        this.door = Math.max(0, this.door - dt / this.doorTime);
        if (this.door <= 0) {
          this.phase = "idle";
          this.decide();
        }
        break;
      case "moving":
        this.move(dt);
        break;
    }
  }

  /** Puertas abiertas: primero bajan los que llegan, luego suben los que esperan (FIFO). */
  private exchange(): void {
    let changed = false;
    for (let i = this.riding.length - 1; i >= 0; i--) {
      const p = this.riding[i];
      if (!p || p.to !== this.level) continue;
      this.riding.splice(i, 1);
      this.slots[p.slot] = false;
      changed = true;
      this.listener.alight(p.id, this.level);
    }
    for (let i = 0; i < this.waiting.length && this.riding.length < this.capacity; ) {
      const p = this.waiting[i];
      if (!p || p.from !== this.level) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      p.slot = this.freeSlot();
      this.slots[p.slot] = true;
      this.riding.push(p);
      changed = true;
      this.listener.board(p.id, this.level, p.slot);
    }
    if (changed) this.dwellLeft = Math.max(this.dwellLeft, this.dwell);
  }

  /** ¿Hay que parar en `level`? (alguien baja, o alguien espera y queda sitio). */
  private wantsStop(level: number): boolean {
    for (let i = 0; i < this.riding.length; i++) if (this.riding[i]?.to === level) return true;
    if (this.riding.length >= this.capacity) return false;
    for (let i = 0; i < this.waiting.length; i++) if (this.waiting[i]?.from === level) return true;
    return false;
  }

  /** Parada más cercana con petición en un sentido, o −1. */
  private nextRequest(from: number, dir: -1 | 1): number {
    for (let level = from + dir; level >= 0 && level < this.stops.length; level += dir) {
      if (this.wantsStop(level)) return level;
    }
    return -1;
  }

  private decide(): void {
    if (this.wantsStop(this.level)) {
      this.phase = "opening";
      return;
    }
    const up = this.nextRequest(this.level, 1);
    const down = this.nextRequest(this.level, -1);
    let dir = this.direction;
    // Parado: va primero a la petición más cercana.
    if (dir === 0) dir = up >= 0 && (down < 0 || up - this.level <= this.level - down) ? 1 : -1;
    // SCAN: si no queda nada por delante, da la vuelta.
    if (dir === 1 && up < 0) dir = -1;
    else if (dir === -1 && down < 0) dir = 1;
    const target = dir === 1 ? up : down;
    if (target < 0) {
      this.direction = 0;
      this.phase = "idle";
      return;
    }
    this.direction = dir;
    this.target = target;
    this.velocity = 0;
    this.phase = "moving";
  }

  private move(dt: number): void {
    const dir = this.direction === 0 ? 1 : this.direction;
    const brake = (this.velocity * this.velocity) / (2 * this.acceleration);
    if (this.wantsStop(this.target)) {
      // ¿Una parada intermedia con petición que aún se puede atender frenando con normalidad?
      for (let level = this.target - dir; level >= 0 && level < this.stops.length; level -= dir) {
        const ahead = ((this.stops[level] ?? 0) - this.y) * dir;
        if (ahead <= 1e-6) break;
        if (ahead >= brake && this.wantsStop(level)) this.target = level;
      }
    } else {
      // Ya nadie necesita el destino (cancelado o redirigido): la siguiente parada con petición
      // por delante o, si no queda ninguna, la primera en la que pueda frenar (allí dará la vuelta).
      let reachable = -1;
      for (let level = 0; level < this.stops.length; level++) {
        const l = dir === 1 ? level : this.stops.length - 1 - level;
        const ahead = ((this.stops[l] ?? 0) - this.y) * dir;
        if (ahead <= 1e-6) continue;
        // El destino actual se conserva aunque ya esté frenando justo al límite (redondeo).
        if (ahead < brake && l !== this.target) continue;
        if (reachable < 0) reachable = l;
        if (this.wantsStop(l)) {
          reachable = l;
          break;
        }
      }
      if (reachable >= 0) this.target = reachable;
    }
    const goal = this.stops[this.target] ?? this.y;
    const dist = Math.abs(goal - this.y);
    // Trapecio: acelera hasta el crucero y frena siguiendo v = √(2·a·d) (llega con v → 0).
    this.velocity = Math.max(
      CRAWL_SPEED,
      Math.min(this.velocity + this.acceleration * dt, this.maxSpeed, Math.sqrt(2 * this.acceleration * dist)),
    );
    const advance = this.velocity * dt;
    if (advance >= dist) {
      this.y = goal;
      this.velocity = 0;
      this.level = this.target;
      if (this.wantsStop(this.level)) this.phase = "opening";
      else this.decide();
      return;
    }
    this.y += dir * advance;
    this.level = this.nearestLevel(this.y);
  }

  /* ---------------- Utilidades ---------------- */

  private nearestLevel(y: number): number {
    let best = 0;
    let bestD = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.stops.length; i++) {
      const d = Math.abs((this.stops[i] ?? 0) - y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  private clampLevel(level: number): number {
    return Math.max(0, Math.min(this.stops.length - 1, Math.round(level)));
  }

  private freeSlot(): number {
    const i = this.slots.indexOf(false);
    return i < 0 ? 0 : i;
  }

  private indexOf(list: readonly Passenger[], id: string): number {
    for (let i = 0; i < list.length; i++) if (list[i]?.id === id) return i;
    return -1;
  }
}
