// Actividades de los agentes en los interiores (T11, S11): qué sitio coge cada uno en cada piso,
// qué hace allí según su estado, con quién forma pareja y cuándo brindan o charlan. Puro (sin
// three ni DOM) y determinista: el azar viene de fuera (semilla por agente) y se prueba en Node.
//
// Reglas:
//   - Cada piso ofrece sitios (interiors/spots.ts) para su gente ("home") o para visitas ("visit").
//   - Un sitio solo vale si alguna de sus acciones encaja con el estado (STATE_ACTIONS): un agente
//     en error nunca baila ni brinda; offline no usa sitios (duerme en el vestíbulo).
//   - Reserva: nadie comparte asiento (capacidad), y si alguien espera solo en un sitio de pareja
//     (ping-pong, mesa para dos, sofá) el siguiente que llega ocupa el de enfrente.
//   - Se prefieren los sitios que se ven con la cámara actual (la losa de arriba tapa el fondo).
//   - Brindar solo con dos o más en el bar; el ping-pong necesita rival (si no, se estira esperando).
import type { AgentState, FloorKind } from "../../lib/types";
import type { FacingEdge } from "../layout";
import { INTERIOR_SPOTS, visibleFrom, type ActivitySpot, type Point2 } from "../interiors/spots";
import { STATE_ACTIONS, type CharacterAction } from "../sprite-catalog";

export type SpotUseWanted = "home" | "visit";

/** Acciones del sitio que encajan con el estado del agente (vacío = el sitio no le vale). */
export function allowedActions(spot: ActivitySpot, state: AgentState): CharacterAction[] {
  const repertoire: readonly CharacterAction[] = STATE_ACTIONS[state];
  if (state === "offline") return [];
  return spot.actions.filter((a) => repertoire.includes(a));
}

interface Seat {
  readonly spot: ActivitySpot;
  readonly occupants: string[];
}

interface LevelSeats {
  readonly kind: FloorKind;
  readonly seats: Seat[];
}

/** Reservas de sitios de actividad de un edificio. */
export class SpotBook {
  private readonly levels = new Map<number, LevelSeats>();
  private readonly byAgent = new Map<string, { level: number; seat: Seat }>();

  constructor(floors: readonly { readonly level: number; readonly kind: FloorKind }[]) {
    for (const f of floors) {
      this.levels.set(f.level, { kind: f.kind, seats: INTERIOR_SPOTS[f.kind].map((spot) => ({ spot, occupants: [] })) });
    }
  }

  kindAt(level: number): FloorKind | null {
    return this.levels.get(level)?.kind ?? null;
  }

  /**
   * Reserva un sitio del nivel para el agente (suelta antes el que tuviera). Devuelve null si no
   * hay ninguno libre que le valga. Prioridad: completar una pareja que espera > la cabina del DJ
   * para la gente del piso (siempre hay quien pincha) > visible con la cámara actual > el resto;
   * dentro de cada grupo decide `random` (determinista).
   */
  reserve(agentId: string, level: number, use: SpotUseWanted, state: AgentState, edge: FacingEdge, random: () => number): ActivitySpot | null {
    this.release(agentId);
    const lv = this.levels.get(level);
    if (!lv) return null;
    const free = lv.seats.filter(
      (s) => (s.spot.use === use || s.spot.use === "both") && s.occupants.length < s.spot.capacity && allowedActions(s.spot, state).length > 0,
    );
    if (free.length === 0) return null;
    const waiting = free.filter((s) => {
      const partner = s.spot.pair === undefined ? undefined : lv.seats.find((o) => o.spot.id === s.spot.pair);
      return partner !== undefined && partner.occupants.length > 0;
    });
    const booth = use === "home" ? free.filter((s) => s.spot.kind === "dj") : [];
    const visible = free.filter((s) => visibleFrom(s.spot, edge));
    const pool = waiting.length > 0 ? waiting : booth.length > 0 ? booth : visible.length > 0 ? visible : free;
    const seat = pool[Math.floor(random() * pool.length)] ?? pool[0];
    if (!seat) return null;
    seat.occupants.push(agentId);
    this.byAgent.set(agentId, { level, seat });
    return seat.spot;
  }

  release(agentId: string): void {
    const entry = this.byAgent.get(agentId);
    if (!entry) return;
    const i = entry.seat.occupants.indexOf(agentId);
    if (i >= 0) entry.seat.occupants.splice(i, 1);
    this.byAgent.delete(agentId);
  }

  spotOf(agentId: string): ActivitySpot | null {
    return this.byAgent.get(agentId)?.seat.spot ?? null;
  }

  /** Quien ocupa el sitio compañero del del agente (o null). */
  partnerOf(agentId: string): string | null {
    const entry = this.byAgent.get(agentId);
    const pairId = entry?.seat.spot.pair;
    if (!entry || pairId === undefined) return null;
    const lv = this.levels.get(entry.level);
    const other = lv?.seats.find((s) => s.spot.id === pairId);
    return other?.occupants[0] ?? null;
  }

  /** Agentes con sitio de un tipo en un nivel (p. ej. cuántos hay en la barra). */
  countAt(level: number, kinds: readonly string[]): number {
    const lv = this.levels.get(level);
    if (!lv) return 0;
    let n = 0;
    for (const s of lv.seats) if (kinds.includes(s.spot.kind)) n += s.occupants.length;
    return n;
  }

  clear(): void {
    for (const lv of this.levels.values()) for (const s of lv.seats) s.occupants.length = 0;
    this.byAgent.clear();
  }
}

/** Sitios del bar donde se brinda. */
export const BAR_SPOT_KINDS: readonly string[] = ["stool", "table", "bartender"];

export interface ActivityContext {
  state: AgentState;
  /** Hay alguien en el sitio compañero (ping-pong, mesa para dos, sofá). */
  partnerPresent: boolean;
  /** Agentes en la barra o las mesas del bar del mismo nivel (incluido este). */
  barCount: number;
}

/**
 * Acción que toca ahora en un sitio: alterna entre las permitidas (índice `turn`), con las
 * reglas de pareja: sin rival no hay ping-pong (estirarse esperando), brindar solo con compañía
 * y charlar sentado solo con alguien al lado.
 */
export function activityAction(spot: ActivitySpot, ctx: ActivityContext, turn: number): CharacterAction {
  let options = allowedActions(spot, ctx.state);
  if (spot.kind === "pingpong" && !ctx.partnerPresent) return ctx.state === "idle" ? "stretch" : "idle";
  if (ctx.barCount < 2) options = options.filter((a) => a !== "cheers");
  if (!ctx.partnerPresent) options = options.filter((a) => a !== "sit_chat" || spot.pair === undefined);
  if (options.length === 0) return STATE_ACTIONS[ctx.state][0];
  return options[((turn % options.length) + options.length) % options.length] ?? options[0] ?? STATE_ACTIONS[ctx.state][0];
}

/* ------------------------------------------------------------------ */
/* Conversaciones                                                       */
/* ------------------------------------------------------------------ */

export interface SocialCandidate extends Point2 {
  readonly id: string;
  readonly level: number;
}

/** Distancia máxima para empezar a charlar. */
export const CHAT_DISTANCE = 0.95;

/**
 * Empareja a quien esté libre para charlar: por orden de id, cada uno con el más cercano libre del
 * mismo nivel a menos de `maxDistance`. Determinista y sin repetir agentes.
 */
export function matchPairs(candidates: readonly SocialCandidate[], maxDistance = CHAT_DISTANCE): [string, string][] {
  const sorted = [...candidates].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const taken = new Set<string>();
  const pairs: [string, string][] = [];
  for (const a of sorted) {
    if (taken.has(a.id)) continue;
    let best: SocialCandidate | null = null;
    let bestD = maxDistance;
    for (const b of sorted) {
      if (b.id === a.id || taken.has(b.id) || b.level !== a.level) continue;
      const d = Math.hypot(a.x - b.x, a.z - b.z);
      if (d <= bestD) {
        best = b;
        bestD = d;
      }
    }
    if (best) {
      taken.add(a.id);
      taken.add(best.id);
      pairs.push([a.id, best.id]);
    }
  }
  return pairs;
}

/**
 * Guion de una charla de pareja: turnos de 1,6 s en los que uno habla y el otro se ríe o escucha;
 * sentados, `sit_chat`. Al final, si los dos están de pie, chocan los cinco.
 */
export function chatAction(role: 0 | 1, elapsed: number, remaining: number, seated: boolean, state: AgentState): CharacterAction {
  const party = STATE_ACTIONS[state].includes("high_five");
  if (!seated && party && remaining < 1.3) return "high_five";
  if (seated) return "sit_chat";
  const turn = Math.floor(elapsed / 1.6);
  const speaking = (turn + role) % 2 === 0;
  if (speaking) return "talk";
  return STATE_ACTIONS[state].includes("laugh") && turn % 3 === 1 ? "laugh" : "idle";
}
