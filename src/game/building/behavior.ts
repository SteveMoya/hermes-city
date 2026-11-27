// Cerebro de cada agente dentro de su edificio: decide QUÉ hace según su estado real
// ("según esté haciendo", S5) y lo expresa como una lista de pasos simbólicos (caminar a un
// sitio, subir al ascensor, quedarse un rato…). Es puro —sin three ni DOM— y determinista
// (azar con semilla por id de agente), así que se prueba en Node; la vista (agents.ts)
// convierte cada paso en movimiento real sobre el actor.
//
// Comportamiento por estado:
//   working  → en su puesto; cada 40–90 s una escapada al bar/recreación/disco del edificio
//              (si no hay, a recepción) para tomar café o charlar, y vuelta al puesto.
//   idle     → escapadas más frecuentes (20–45 s), con más opciones (incluido el vestíbulo).
//   thinking → pasea de un lado a otro junto al borde de su piso.
//   error    → vuelve a su puesto y se queda ahí (sin escapadas): fácil de encontrar.
//   offline  → baja al vestíbulo y se queda dormido junto al banco (sigue seleccionable).
import type { AgentState, FloorKind } from "../../lib/types";
import { hashString, seededRandom, type CharacterAction } from "../sprite-catalog";

/** Nivel del vestíbulo (los pisos de datos van del 1 en adelante). */
export const LOBBY_LEVEL = 0;

/** Pisos de ocio a los que se escapan los agentes. */
export const LEISURE_KINDS: readonly FloorKind[] = ["bar", "recreation", "disco"];

/** Sitios con nombre de un nivel; la vista los traduce a coordenadas. */
export type Place =
  | "home" // el puesto del agente (homeSlot)
  | "door" // delante de la puerta del ascensor (o su turno en la cola)
  | "spot" // un sitio libre para visitantes en un piso de ocio
  | "desk" // delante del mostrador de recepción (vestíbulo)
  | "bench" // junto al banco del vestíbulo (agentes offline)
  | "activity"; // un sitio de actividad de su propio piso (escritorio, rack, sofá, cabina de DJ…)

export type Step =
  | { readonly kind: "walk"; readonly level: number; readonly place: Place }
  | { readonly kind: "ride"; readonly to: number }
  | { readonly kind: "linger"; readonly action: CharacterAction; readonly seconds: number }
  /** Pasear pensando junto al puesto (no termina: lo corta un cambio de estado). */
  | { readonly kind: "pace" }
  /** Quedarse junto al banco del vestíbulo (no termina: lo corta un cambio de estado). */
  | { readonly kind: "sit" };

/** Dónde está el agente cuando hay que replanificar. */
export interface Whereabouts {
  level: number;
  /** Dentro de la cabina (o entrando en ella). */
  riding: boolean;
}

/** Segundos entre escapadas por estado. */
export const TRIP_INTERVAL: Readonly<Record<"working" | "idle", readonly [number, number]>> = {
  working: [40, 90],
  idle: [20, 45],
};
/** Primera escapada del primer agente disponible de cada edificio: pronto tras cargar. */
export const FIRST_TRIP_SOON: readonly [number, number] = [3, 8];
/** Primera escapada del resto: repartida en el primer minuto. */
export const FIRST_TRIP_LATER: readonly [number, number] = [12, 60];
/** Rato en el piso de ocio / charlando en recepción. */
export const VENUE_STAY: readonly [number, number] = [7, 14];
export const DESK_CHAT: readonly [number, number] = [5, 9];

/** Peso de recepción frente a cada piso de ocio en las escapadas de un agente en espera. */
const IDLE_LOBBY_WEIGHT = 0.5;

const VENUE_ACTIONS: Readonly<Record<"working" | "idle", readonly [CharacterAction, ...CharacterAction[]]>> = {
  working: ["coffee", "talk"],
  idle: ["coffee", "talk", "wave"],
};

export function canTravel(state: AgentState): state is "working" | "idle" {
  return state === "working" || state === "idle";
}

function range(random: () => number, [min, max]: readonly [number, number]): number {
  return min + random() * (max - min);
}

function pick<T>(random: () => number, items: readonly [T, ...T[]]): T {
  return items[Math.floor(random() * items.length)] ?? items[0];
}

/** Niveles de los pisos de ocio de un edificio (en orden). */
export function leisureLevels(floors: readonly { readonly level: number; readonly kind: FloorKind }[]): number[] {
  return floors.filter((f) => LEISURE_KINDS.includes(f.kind)).map((f) => f.level);
}

/**
 * Destino de una escapada. Trabajando: un piso de ocio (si no hay, recepción). En espera:
 * cualquier piso de ocio o recepción (con menos peso). Nunca el propio piso del agente.
 */
export function chooseVenue(state: "working" | "idle", homeLevel: number, venues: readonly number[], random: () => number): number {
  const options = venues.filter((level) => level !== homeLevel && level !== LOBBY_LEVEL);
  if (options.length === 0) return LOBBY_LEVEL;
  if (state === "working") return options[Math.floor(random() * options.length)] ?? LOBBY_LEVEL;
  const total = options.length + IDLE_LOBBY_WEIGHT;
  const roll = random() * total;
  return roll < options.length ? (options[Math.floor(roll)] ?? LOBBY_LEVEL) : LOBBY_LEVEL;
}

/** Ruta desde donde esté hasta un sitio de un nivel (ascensor incluido si hace falta). */
export function routeTo(from: Whereabouts, level: number, place: Place): Step[] {
  const steps: Step[] = [];
  if (from.riding) {
    // Ya va en la cabina: basta con cambiar el destino.
    steps.push({ kind: "ride", to: level });
  } else if (from.level !== level) {
    steps.push({ kind: "walk", level: from.level, place: "door" }, { kind: "ride", to: level });
  }
  steps.push({ kind: "walk", level, place });
  return steps;
}

/** Escapada completa: puesto → ascensor → ocio (o recepción) → un rato → ascensor → puesto. */
export function planTrip(state: "working" | "idle", homeLevel: number, venues: readonly number[], random: () => number): Step[] {
  const venue = chooseVenue(state, homeLevel, venues, random);
  const stay: Step[] =
    venue === LOBBY_LEVEL
      ? [
          { kind: "walk", level: LOBBY_LEVEL, place: "desk" },
          { kind: "linger", action: "talk", seconds: range(random, DESK_CHAT) },
        ]
      : [
          { kind: "walk", level: venue, place: "spot" },
          { kind: "linger", action: pick(random, VENUE_ACTIONS[state]), seconds: range(random, VENUE_STAY) },
        ];
  return [
    { kind: "walk", level: homeLevel, place: "door" },
    { kind: "ride", to: venue },
    ...stay,
    { kind: "walk", level: venue, place: "door" },
    { kind: "ride", to: homeLevel },
    { kind: "walk", level: homeLevel, place: "home" },
  ];
}

/** Actividades en el propio piso (T11): cada cuánto y cuánto duran, por estado. */
export const HOME_ACTIVITY_INTERVAL: Readonly<Record<"working" | "idle", readonly [number, number]>> = {
  working: [8, 20],
  idle: [6, 14],
};
export const HOME_ACTIVITY_STAY: Readonly<Record<"working" | "idle", readonly [number, number]>> = {
  working: [10, 18],
  idle: [9, 16],
};
/** La primera actividad en casa llega pronto: el piso se ve vivo al cargar. */
export const FIRST_HOME_ACTIVITY: readonly [number, number] = [1.5, 6];

/**
 * Actividad en el propio piso: ir a un sitio de actividad (escritorio, rack, cámara, sofá, cabina
 * de DJ…), quedarse un rato y volver al puesto. La vista elige y reserva el sitio; si no hay
 * ninguno libre que encaje con el estado, se queda en su puesto con `fallback`.
 */
export function planHomeActivity(state: "working" | "idle", homeLevel: number, random: () => number): Step[] {
  return [
    { kind: "walk", level: homeLevel, place: "activity" },
    { kind: "linger", action: state === "working" ? "working" : "idle", seconds: range(random, HOME_ACTIVITY_STAY[state]) },
    { kind: "walk", level: homeLevel, place: "home" },
  ];
}

export interface BrainOptions {
  /** Nivel del piso del agente (1..n). */
  readonly homeLevel: number;
  /** Niveles de los pisos de ocio del edificio. */
  readonly venues: readonly number[];
  /** Primer agente disponible del edificio: su primera escapada llega en 3–8 s. */
  readonly firstSoon: boolean;
  /** Hace actividades en su propio piso entre escapadas (T11). Sin esto, solo escapadas. */
  readonly homeActivity?: boolean;
}

/**
 * Plan de un agente. Plan vacío = está en su puesto y lo anima el núcleo; si no, la vista
 * ejecuta `step` y avisa con `completeStep` al terminarlo.
 */
export class AgentBrain {
  state: AgentState;
  plan: Step[] = [];
  cursor = 0;
  /** Momento (s de escena) de la próxima escapada; Infinity = ninguna. */
  nextTripAt = Number.POSITIVE_INFINITY;
  /** Momento de la próxima actividad en su piso (T11); Infinity = ninguna. */
  nextHomeAt = Number.POSITIVE_INFINITY;
  /** Qué plan se está ejecutando (al terminar se reprograma lo que toque). */
  planKind: "trip" | "home" | "other" = "other";
  private readonly random: () => number;
  /** Azar aparte para las actividades en casa: no altera la secuencia de las escapadas. */
  private readonly homeRandom: () => number;

  constructor(
    readonly agentId: string,
    readonly options: BrainOptions,
    state: AgentState,
    now: number,
  ) {
    this.random = seededRandom(hashString(`building-life:${agentId}`));
    this.homeRandom = seededRandom(hashString(`building-home:${agentId}`));
    this.state = state;
    this.enter(state, now, { level: options.homeLevel, riding: false }, true);
  }

  /** Paso en curso (null = en su puesto). */
  get step(): Step | null {
    return this.plan[this.cursor] ?? null;
  }

  /** Por frame: si toca, empieza una escapada o una actividad en casa. Devuelve true si hay plan nuevo. */
  update(now: number): boolean {
    if (this.plan.length > 0 || !canTravel(this.state)) return false;
    if (now >= this.nextTripAt) {
      this.plan = planTrip(this.state, this.options.homeLevel, this.options.venues, this.random);
      this.planKind = "trip";
    } else if (now >= this.nextHomeAt) {
      this.plan = planHomeActivity(this.state, this.options.homeLevel, this.homeRandom);
      this.planKind = "home";
    } else {
      return false;
    }
    this.cursor = 0;
    return true;
  }

  /** La vista terminó el paso actual. */
  completeStep(now: number): void {
    this.cursor++;
    if (this.cursor < this.plan.length) return;
    const finished = this.planKind;
    this.plan = [];
    this.cursor = 0;
    this.planKind = "other";
    if (!canTravel(this.state)) {
      this.nextTripAt = Number.POSITIVE_INFINITY;
      this.nextHomeAt = Number.POSITIVE_INFINITY;
      return;
    }
    // Tras una actividad en casa, la escapada sigue en su hora; tras una escapada, se reprograma.
    if (finished !== "home") this.nextTripAt = now + range(this.random, TRIP_INTERVAL[this.state]);
    this.scheduleHome(now, false);
  }

  private scheduleHome(now: number, initial: boolean): void {
    if (this.options.homeActivity !== true || !canTravel(this.state)) {
      this.nextHomeAt = Number.POSITIVE_INFINITY;
      return;
    }
    this.nextHomeAt = now + range(this.homeRandom, initial ? FIRST_HOME_ACTIVITY : HOME_ACTIVITY_INTERVAL[this.state]);
  }

  /**
   * Nuevo estado desde los datos en vivo. Devuelve true si el plan cambió (la vista debe
   * interrumpir lo que esté haciendo y empezar el plan nuevo).
   */
  setState(next: AgentState, now: number, where: Whereabouts): boolean {
    const prev = this.state;
    if (next === prev) return false;
    this.state = next;
    if (canTravel(prev) && canTravel(next)) {
      // Trabajando ↔ en espera: misma vida; si está en su puesto, la próxima escapada se ajusta.
      if (this.plan.length === 0) this.nextTripAt = Math.min(this.nextTripAt, now + range(this.random, TRIP_INTERVAL[next]));
      return false;
    }
    this.enter(next, now, where, false);
    return true;
  }

  private enter(state: AgentState, now: number, where: Whereabouts, initial: boolean): void {
    const atDesk = this.plan.length === 0;
    const home = this.options.homeLevel;
    const backHome = atDesk ? [] : routeTo(where, home, "home");
    this.cursor = 0;
    this.planKind = "other";
    this.nextTripAt = Number.POSITIVE_INFINITY;
    this.nextHomeAt = Number.POSITIVE_INFINITY;
    switch (state) {
      case "working":
      case "idle": {
        this.plan = backHome;
        const delay = initial ? (this.options.firstSoon ? FIRST_TRIP_SOON : FIRST_TRIP_LATER) : TRIP_INTERVAL[state];
        this.nextTripAt = now + range(this.random, delay);
        this.scheduleHome(now, initial);
        break;
      }
      case "thinking":
        this.plan = [...backHome, { kind: "pace" }];
        break;
      case "error":
        // De vuelta al puesto cuanto antes y sin escapadas.
        this.plan = backHome;
        break;
      case "offline":
        this.plan = [...routeTo(where, LOBBY_LEVEL, "bench"), { kind: "sit" }];
        break;
    }
  }
}
