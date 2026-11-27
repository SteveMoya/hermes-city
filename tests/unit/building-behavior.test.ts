// Cerebro de los agentes del edificio (S5): planes por estado, determinismo y reacciones a los
// cambios de estado en vivo. Puro: sin three ni DOM.
import { describe, expect, it } from "vitest";
import {
  AgentBrain,
  FIRST_TRIP_LATER,
  FIRST_TRIP_SOON,
  LOBBY_LEVEL,
  TRIP_INTERVAL,
  chooseVenue,
  leisureLevels,
  planTrip,
  routeTo,
  type BrainOptions,
  type Step,
} from "../../src/game/building/behavior";
import { seededRandom } from "../../src/game/sprite-catalog";

const OFFICE: BrainOptions = { homeLevel: 2, venues: [5], firstSoon: false };

/** Recorre el plan completando cada paso hasta que se vacía (o llega a uno sin fin). */
function drain(brain: AgentBrain, now: number): Step[] {
  const seen: Step[] = [];
  for (let guard = 0; guard < 50; guard++) {
    const step = brain.step;
    if (!step) break;
    seen.push(step);
    if (step.kind === "pace" || step.kind === "sit") break;
    brain.completeStep(now);
  }
  return seen;
}

describe("leisureLevels / chooseVenue", () => {
  it("encuentra los pisos de ocio del edificio", () => {
    expect(
      leisureLevels([
        { level: 1, kind: "infra" },
        { level: 2, kind: "workspace" },
        { level: 3, kind: "bar" },
        { level: 4, kind: "disco" },
        { level: 5, kind: "recreation" },
      ]),
    ).toEqual([3, 4, 5]);
  });

  it("trabajando va a un piso de ocio; si no hay, a recepción", () => {
    const random = seededRandom(7);
    for (let i = 0; i < 20; i++) expect(chooseVenue("working", 1, [4], random)).toBe(4);
    expect(chooseVenue("working", 1, [], random)).toBe(LOBBY_LEVEL);
  });

  it("nunca elige el propio piso", () => {
    const random = seededRandom(3);
    for (let i = 0; i < 50; i++) expect(chooseVenue("idle", 4, [4], random)).toBe(LOBBY_LEVEL);
    for (let i = 0; i < 50; i++) expect(chooseVenue("working", 3, [3, 5], random)).toBe(5);
  });

  it("en espera reparte entre ocio y recepción", () => {
    const random = seededRandom(11);
    const counts = new Map<number, number>();
    for (let i = 0; i < 400; i++) {
      const v = chooseVenue("idle", 1, [3, 4], random);
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    expect([...counts.keys()].sort()).toEqual([0, 3, 4]);
    expect(counts.get(0) ?? 0).toBeLessThan(counts.get(3) ?? 0);
  });
});

describe("routeTo / planTrip", () => {
  it("usa el ascensor solo si cambia de nivel", () => {
    expect(routeTo({ level: 2, riding: false }, 2, "home")).toEqual([{ kind: "walk", level: 2, place: "home" }]);
    expect(routeTo({ level: 3, riding: false }, 0, "bench")).toEqual([
      { kind: "walk", level: 3, place: "door" },
      { kind: "ride", to: 0 },
      { kind: "walk", level: 0, place: "bench" },
    ]);
  });

  it("si ya va en la cabina solo cambia el destino", () => {
    expect(routeTo({ level: 1, riding: true }, 4, "home")).toEqual([
      { kind: "ride", to: 4 },
      { kind: "walk", level: 4, place: "home" },
    ]);
  });

  it("la escapada sale y vuelve al puesto por el ascensor", () => {
    const plan = planTrip("working", 2, [5], seededRandom(1));
    expect(plan[0]).toEqual({ kind: "walk", level: 2, place: "door" });
    expect(plan[1]).toEqual({ kind: "ride", to: 5 });
    expect(plan[2]).toEqual({ kind: "walk", level: 5, place: "spot" });
    expect(plan[3]?.kind).toBe("linger");
    if (plan[3]?.kind === "linger") {
      expect(["coffee", "talk"]).toContain(plan[3].action);
      expect(plan[3].seconds).toBeGreaterThanOrEqual(7);
      expect(plan[3].seconds).toBeLessThanOrEqual(14);
    }
    expect(plan.slice(4)).toEqual([
      { kind: "walk", level: 5, place: "door" },
      { kind: "ride", to: 2 },
      { kind: "walk", level: 2, place: "home" },
    ]);
  });

  it("sin pisos de ocio la escapada es a recepción (charla en el mostrador)", () => {
    const plan = planTrip("working", 1, [], seededRandom(2));
    expect(plan[1]).toEqual({ kind: "ride", to: 0 });
    expect(plan[2]).toEqual({ kind: "walk", level: 0, place: "desk" });
    expect(plan[3]).toMatchObject({ kind: "linger", action: "talk" });
  });
});

describe("AgentBrain", () => {
  it("es determinista por id de agente", () => {
    const a = new AgentBrain("roxy", OFFICE, "working", 0);
    const b = new AgentBrain("roxy", OFFICE, "working", 0);
    const c = new AgentBrain("builder", OFFICE, "working", 0);
    expect(a.nextTripAt).toBe(b.nextTripAt);
    expect(a.nextTripAt).not.toBe(c.nextTripAt);
  });

  it("el primer agente del edificio sale en 3–8 s; el resto, en el primer minuto", () => {
    for (const id of ["a", "b", "c", "d", "e"]) {
      const soon = new AgentBrain(id, { ...OFFICE, firstSoon: true }, "working", 10);
      expect(soon.nextTripAt - 10).toBeGreaterThanOrEqual(FIRST_TRIP_SOON[0]);
      expect(soon.nextTripAt - 10).toBeLessThanOrEqual(FIRST_TRIP_SOON[1]);
      const later = new AgentBrain(id, OFFICE, "idle", 10);
      expect(later.nextTripAt - 10).toBeGreaterThanOrEqual(FIRST_TRIP_LATER[0]);
      expect(later.nextTripAt - 10).toBeLessThanOrEqual(FIRST_TRIP_LATER[1]);
    }
  });

  it("trabajando: en su puesto hasta la hora, escapada y nueva espera de 40–90 s", () => {
    const brain = new AgentBrain("worker", { ...OFFICE, firstSoon: true }, "working", 0);
    expect(brain.step).toBeNull();
    expect(brain.update(brain.nextTripAt - 0.01)).toBe(false);
    expect(brain.update(brain.nextTripAt)).toBe(true);
    const steps = drain(brain, 100);
    expect(steps.at(-1)).toEqual({ kind: "walk", level: 2, place: "home" });
    expect(brain.step).toBeNull();
    expect(brain.nextTripAt - 100).toBeGreaterThanOrEqual(TRIP_INTERVAL.working[0]);
    expect(brain.nextTripAt - 100).toBeLessThanOrEqual(TRIP_INTERVAL.working[1]);
  });

  it("en espera las escapadas son más frecuentes (20–45 s)", () => {
    const brain = new AgentBrain("loafer", OFFICE, "idle", 0);
    brain.update(brain.nextTripAt);
    drain(brain, 50);
    expect(brain.nextTripAt - 50).toBeGreaterThanOrEqual(TRIP_INTERVAL.idle[0]);
    expect(brain.nextTripAt - 50).toBeLessThanOrEqual(TRIP_INTERVAL.idle[1]);
  });

  it("pensando: pasea junto a su puesto, sin escapadas", () => {
    const brain = new AgentBrain("thinker", OFFICE, "thinking", 0);
    expect(brain.step).toEqual({ kind: "pace" });
    expect(brain.update(1e6)).toBe(false);
  });

  it("error: se queda en su puesto y nunca sale", () => {
    const brain = new AgentBrain("broken", OFFICE, "error", 0);
    expect(brain.step).toBeNull();
    expect(brain.nextTripAt).toBe(Number.POSITIVE_INFINITY);
    expect(brain.update(1e6)).toBe(false);
  });

  it("offline: baja al vestíbulo y se queda junto al banco", () => {
    const brain = new AgentBrain("sleeper", OFFICE, "offline", 0);
    expect(drain(brain, 1)).toEqual([
      { kind: "walk", level: 2, place: "door" },
      { kind: "ride", to: 0 },
      { kind: "walk", level: 0, place: "bench" },
      { kind: "sit" },
    ]);
  });

  it("error a mitad de escapada: vuelve al puesto de inmediato", () => {
    const brain = new AgentBrain("tripper", OFFICE, "working", 0);
    brain.update(brain.nextTripAt);
    brain.completeStep(1); // ya está en la puerta
    brain.completeStep(2); // ya ha llegado al bar
    expect(brain.setState("error", 3, { level: 5, riding: false })).toBe(true);
    expect(drain(brain, 4)).toEqual([
      { kind: "walk", level: 5, place: "door" },
      { kind: "ride", to: 2 },
      { kind: "walk", level: 2, place: "home" },
    ]);
    expect(brain.nextTripAt).toBe(Number.POSITIVE_INFINITY);
  });

  it("offline en la cabina: cambia el destino al vestíbulo", () => {
    const brain = new AgentBrain("rider", OFFICE, "working", 0);
    brain.update(brain.nextTripAt);
    expect(brain.setState("offline", 5, { level: 3, riding: true })).toBe(true);
    expect(drain(brain, 6)).toEqual([{ kind: "ride", to: 0 }, { kind: "walk", level: 0, place: "bench" }, { kind: "sit" }]);
  });

  it("vuelve de offline: sube del vestíbulo a su puesto y retoma las escapadas", () => {
    const brain = new AgentBrain("back", OFFICE, "offline", 0);
    drain(brain, 1);
    expect(brain.setState("working", 20, { level: 0, riding: false })).toBe(true);
    expect(drain(brain, 30)).toEqual([
      { kind: "walk", level: 0, place: "door" },
      { kind: "ride", to: 2 },
      { kind: "walk", level: 2, place: "home" },
    ]);
    expect(brain.nextTripAt).toBeGreaterThan(30);
    expect(Number.isFinite(brain.nextTripAt)).toBe(true);
  });

  it("de pensar a trabajar: deja el paseo y vuelve a su puesto", () => {
    const brain = new AgentBrain("pacer", OFFICE, "thinking", 0);
    expect(brain.setState("working", 2, { level: 2, riding: false })).toBe(true);
    expect(drain(brain, 3)).toEqual([{ kind: "walk", level: 2, place: "home" }]);
  });

  it("trabajando ↔ en espera no corta la escapada en curso", () => {
    const brain = new AgentBrain("calm", OFFICE, "working", 0);
    brain.update(brain.nextTripAt);
    const plan = brain.plan;
    expect(brain.setState("idle", 1, { level: 2, riding: false })).toBe(false);
    expect(brain.plan).toBe(plan);
  });
});
