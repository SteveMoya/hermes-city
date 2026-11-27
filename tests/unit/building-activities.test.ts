// Actividades de los agentes (T11): reserva de sitios, parejas, reglas estado→acción y charlas.
import { describe, expect, it } from "vitest";
import {
  AgentBrain,
  FIRST_HOME_ACTIVITY,
  HOME_ACTIVITY_INTERVAL,
  planHomeActivity,
  type BrainOptions,
} from "../../src/game/building/behavior";
import { SpotBook, activityAction, allowedActions, chatAction, matchPairs } from "../../src/game/building/activities";
import { INTERIOR_SPOTS, spotById } from "../../src/game/interiors/spots";
import { PARTY_ACTIONS, seededRandom } from "../../src/game/sprite-catalog";

const FLOORS = [
  { level: 1, kind: "infra" as const },
  { level: 2, kind: "bar" as const },
  { level: 3, kind: "disco" as const },
  { level: 4, kind: "recreation" as const },
];

describe("SpotBook: reservas", () => {
  it("nadie comparte asiento y se respeta la capacidad", () => {
    const book = new SpotBook(FLOORS);
    const random = seededRandom(1);
    const stools = INTERIOR_SPOTS.bar.filter((s) => s.use !== "home").length;
    const taken = new Set<string>();
    for (let i = 0; i < stools; i++) {
      const s = book.reserve(`a${i}`, 2, "visit", "idle", "front", random);
      expect(s).not.toBeNull();
      if (s) taken.add(s.id);
    }
    expect(taken.size).toBe(stools);
    expect(book.reserve("extra", 2, "visit", "idle", "front", random)).toBeNull();
    book.release("a0");
    expect(book.reserve("extra", 2, "visit", "idle", "front", random)).not.toBeNull();
  });

  it("es determinista con la misma semilla", () => {
    const pick = (): string[] => {
      const book = new SpotBook(FLOORS);
      const random = seededRandom(42);
      return ["x", "y", "z"].map((id) => book.reserve(id, 3, "visit", "idle", "front", random)?.id ?? "-");
    };
    expect(pick()).toEqual(pick());
  });

  it("el ping-pong empareja: el segundo jugador ocupa el lado libre", () => {
    const book = new SpotBook(FLOORS);
    const random = seededRandom(5);
    // Fuerza al primero al ping-pong reservando todo lo demás.
    const others = INTERIOR_SPOTS.recreation.filter((s) => s.kind !== "pingpong" && s.use !== "home");
    const busy: string[] = [];
    for (let i = 0; busy.length < others.length && i < 500; i++) {
      const id = `busy${i}`;
      const s = book.reserve(id, 4, "visit", "idle", "front", seededRandom(i));
      if (s?.kind === "pingpong") book.release(id);
      else if (s) busy.push(id);
    }
    const first = book.reserve("p1", 4, "visit", "idle", "front", random);
    expect(first?.kind).toBe("pingpong");
    for (const id of busy) book.release(id);
    const second = book.reserve("p2", 4, "visit", "idle", "front", random);
    expect(second?.kind).toBe("pingpong");
    expect(second?.id).toBe(first?.pair);
    expect(book.partnerOf("p1")).toBe("p2");
    expect(book.partnerOf("p2")).toBe("p1");
  });

  it("la gente de la discoteca pincha primero: una sola persona en la cabina del DJ", () => {
    const book = new SpotBook(FLOORS);
    const dj = book.reserve("resident", 3, "home", "idle", "front", seededRandom(3));
    expect(dj?.kind).toBe("dj");
    const next = book.reserve("resident2", 3, "home", "idle", "front", seededRandom(3));
    expect(next?.kind).toBe("dance");
    // Las visitas no tienen prioridad en la cabina: bailan (o se sientan) en la parte visible.
    for (let seed = 0; seed < 20; seed++) {
      const visitor = new SpotBook(FLOORS).reserve("visitor", 3, "visit", "idle", "front", seededRandom(seed));
      expect(visitor?.kind).not.toBe("dj");
    }
  });

  it("un agente en error no coge sitios de fiesta; offline ninguno", () => {
    const book = new SpotBook(FLOORS);
    expect(book.reserve("err", 3, "visit", "error", "front", seededRandom(1))).toBeNull();
    expect(book.reserve("off", 2, "visit", "offline", "front", seededRandom(1))).toBeNull();
    const rack = book.reserve("w", 1, "home", "working", "front", seededRandom(1));
    expect(rack).not.toBeNull();
  });
});

describe("reglas estado → acción", () => {
  it("en error u offline no hay acciones de fiesta en ningún sitio", () => {
    for (const spots of Object.values(INTERIOR_SPOTS)) {
      for (const s of spots) {
        for (const a of allowedActions(s, "error")) expect(PARTY_ACTIONS).not.toContain(a);
        expect(allowedActions(s, "offline")).toEqual([]);
      }
    }
  });

  it("ping-pong solo con rival; brindis solo con dos o más en el bar", () => {
    const pp = spotById("recreation", "recreation:pingpong:0");
    const stool = spotById("bar", "bar:stool:0");
    expect(pp && stool).toBeTruthy();
    if (!pp || !stool) return;
    expect(activityAction(pp, { state: "idle", partnerPresent: false, barCount: 0 }, 0)).toBe("stretch");
    expect(activityAction(pp, { state: "idle", partnerPresent: true, barCount: 0 }, 0)).toBe("play_pingpong");
    const alone = new Set(Array.from({ length: 10 }, (_, t) => activityAction(stool, { state: "idle", partnerPresent: false, barCount: 1 }, t)));
    expect(alone.has("cheers")).toBe(false);
    const group = new Set(Array.from({ length: 10 }, (_, t) => activityAction(stool, { state: "idle", partnerPresent: false, barCount: 3 }, t)));
    expect(group.has("cheers")).toBe(true);
    expect(group.has("drink")).toBe(true);
  });

  it("la pista de baile alterna los tres bailes y la cabina pincha", () => {
    const dance = INTERIOR_SPOTS.disco.find((s) => s.kind === "dance");
    const dj = INTERIOR_SPOTS.disco.find((s) => s.kind === "dj");
    if (!dance || !dj) throw new Error("faltan sitios");
    const moves = new Set([0, 1, 2].map((t) => activityAction(dance, { state: "idle", partnerPresent: false, barCount: 0 }, t)));
    expect(moves).toEqual(new Set(["dance_a", "dance_b", "dance_c"]));
    expect(activityAction(dj, { state: "idle", partnerPresent: false, barCount: 0 }, 5)).toBe("dj");
  });
});

describe("charlas", () => {
  it("matchPairs empareja por cercanía, sin repetir y solo en el mismo nivel", () => {
    const pairs = matchPairs([
      { id: "a", level: 2, x: 0, z: 0 },
      { id: "b", level: 2, x: 0.5, z: 0 },
      { id: "c", level: 2, x: 0.6, z: 0.1 },
      { id: "d", level: 3, x: 0.1, z: 0 },
      { id: "e", level: 2, x: 3, z: 0 },
    ]);
    expect(pairs).toEqual([["a", "b"]]);
    expect(matchPairs([{ id: "x", level: 1, x: 0, z: 0 }])).toEqual([]);
  });

  it("guion: turnos hablar/escuchar, sentados sit_chat y choque de manos al final", () => {
    expect(chatAction(0, 0.2, 5, false, "idle")).toBe("talk");
    expect(chatAction(1, 0.2, 5, false, "idle")).not.toBe("talk");
    expect(chatAction(0, 0.2, 5, true, "idle")).toBe("sit_chat");
    expect(chatAction(0, 4, 0.5, false, "idle")).toBe("high_five");
    expect(chatAction(0, 4, 0.5, false, "thinking")).not.toBe("high_five");
  });
});

describe("actividades en el propio piso", () => {
  const OPTS: BrainOptions = { homeLevel: 1, venues: [2], firstSoon: false, homeActivity: true };

  it("ir al sitio, quedarse y volver al puesto", () => {
    const plan = planHomeActivity("working", 3, seededRandom(1));
    expect(plan[0]).toEqual({ kind: "walk", level: 3, place: "activity" });
    expect(plan[1]).toMatchObject({ kind: "linger", action: "working" });
    expect(plan[2]).toEqual({ kind: "walk", level: 3, place: "home" });
  });

  it("la primera actividad llega pronto y no adelanta la escapada", () => {
    const brain = new AgentBrain("worker", OPTS, "working", 0);
    expect(brain.nextHomeAt).toBeGreaterThanOrEqual(FIRST_HOME_ACTIVITY[0]);
    expect(brain.nextHomeAt).toBeLessThanOrEqual(FIRST_HOME_ACTIVITY[1]);
    const trip = brain.nextTripAt;
    const plain = new AgentBrain("worker", { ...OPTS, homeActivity: false }, "working", 0);
    expect(plain.nextTripAt).toBe(trip);
    expect(plain.nextHomeAt).toBe(Number.POSITIVE_INFINITY);
    expect(brain.update(brain.nextHomeAt)).toBe(true);
    expect(brain.planKind).toBe("home");
    for (let i = 0; i < 3; i++) brain.completeStep(10);
    expect(brain.step).toBeNull();
    expect(brain.nextTripAt).toBe(trip);
    expect(brain.nextHomeAt - 10).toBeGreaterThanOrEqual(HOME_ACTIVITY_INTERVAL.working[0]);
  });

  it("error, offline y pensando no hacen actividades", () => {
    for (const state of ["error", "offline", "thinking"] as const) {
      const brain = new AgentBrain(`s-${state}`, OPTS, state, 0);
      expect(brain.nextHomeAt).toBe(Number.POSITIVE_INFINITY);
    }
  });
});
