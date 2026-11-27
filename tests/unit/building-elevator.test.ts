// Controlador del ascensor (S5): SCAN, capacidad, puertas y perfil de velocidad suave.
import { describe, expect, it } from "vitest";
import { ElevatorController, type ElevatorListener } from "../../src/game/building/elevator";

/** Paradas como las de un edificio: vestíbulo alto (1,8) y pisos de 1,4. */
const STOPS = [0.14, 1.94, 3.34, 4.74, 6.14];
const DT = 1 / 60;

interface Log {
  events: string[];
  listener: ElevatorListener;
}

function logger(): Log {
  const events: string[] = [];
  return {
    events,
    listener: {
      board: (id, level, slot) => events.push(`board:${id}@${level}#${slot}`),
      alight: (id, level) => events.push(`alight:${id}@${level}`),
    },
  };
}

function run(el: ElevatorController, seconds: number, each?: () => void): void {
  for (let t = 0; t < seconds; t += DT) {
    el.step(DT);
    each?.();
  }
}

describe("ElevatorController", () => {
  it("recoge, viaja y deja al pasajero; termina parado con las puertas cerradas", () => {
    const log = logger();
    const el = new ElevatorController(STOPS, log.listener);
    expect(el.call("ana", 2, 0)).toBe(true);
    run(el, 20);
    expect(log.events).toEqual(["board:ana@2#0", "alight:ana@0"]);
    expect(el.phase).toBe("idle");
    expect(el.door).toBe(0);
    expect(el.y).toBeCloseTo(STOPS[0] ?? 0, 6);
  });

  it("no viaja si origen y destino coinciden", () => {
    const el = new ElevatorController(STOPS, logger().listener);
    expect(el.call("x", 1, 1)).toBe(false);
    expect(el.queued).toBe(0);
  });

  it("solo se mueve con las puertas cerradas y nunca se pasa de la parada", () => {
    const el = new ElevatorController(STOPS, logger().listener);
    el.call("a", 0, 4);
    let maxSpeed = 0;
    let maxY = -Infinity;
    run(el, 20, () => {
      if (el.phase === "moving") expect(el.door).toBe(0);
      maxSpeed = Math.max(maxSpeed, el.velocity);
      maxY = Math.max(maxY, el.y);
    });
    expect(maxY).toBeLessThanOrEqual((STOPS[4] ?? 0) + 1e-9);
    expect(maxSpeed).toBeLessThanOrEqual(1.5 + 1e-9);
    expect(el.level).toBe(4);
    expect(el.y).toBe(STOPS[4]);
  });

  it("acelera y frena (entrada y salida suaves)", () => {
    const el = new ElevatorController(STOPS, logger().listener, { dwell: 0.1, doorTime: 0.1 });
    el.call("a", 0, 4);
    const speeds: number[] = [];
    run(el, 12, () => {
      if (el.phase === "moving") speeds.push(el.velocity);
    });
    expect(speeds.length).toBeGreaterThan(30);
    const first = speeds[0] ?? 1;
    const last = speeds.at(-1) ?? 1;
    const peak = Math.max(...speeds);
    expect(first).toBeLessThan(0.1);
    expect(last).toBeLessThan(0.3);
    expect(peak).toBeGreaterThan(1);
    // Sin saltos bruscos de velocidad entre frames (aceleración acotada).
    for (let i = 1; i < speeds.length; i++) expect(Math.abs((speeds[i] ?? 0) - (speeds[i - 1] ?? 0))).toBeLessThan(0.2);
  });

  it("SCAN: atiende las llamadas en el sentido de la marcha antes de dar la vuelta", () => {
    const log = logger();
    const el = new ElevatorController(STOPS, log.listener);
    el.reset(2);
    el.call("up", 2, 4);
    run(el, 1); // puertas abriéndose: sube «up», sentido hacia arriba
    el.call("low", 0, 1);
    el.call("mid", 3, 4);
    run(el, 40);
    const order = log.events.filter((e) => e.startsWith("board"));
    expect(order).toEqual(["board:up@2#0", "board:mid@3#1", "board:low@0#0"]);
    expect(log.events).toContain("alight:up@4");
    expect(log.events).toContain("alight:mid@4");
    expect(log.events.at(-1)).toBe("alight:low@1");
  });

  it("para en una llamada intermedia si aún puede frenar", () => {
    const log = logger();
    const el = new ElevatorController(STOPS, log.listener);
    el.call("a", 0, 4);
    run(el, 3.5); // ya en marcha hacia el 4, todavía por debajo del 2
    expect(el.phase).toBe("moving");
    expect(el.y).toBeLessThan((STOPS[2] ?? 0) - 1);
    el.call("b", 3, 4);
    run(el, 30);
    const boardB = log.events.indexOf("board:b@3#1");
    const alightA = log.events.indexOf("alight:a@4");
    expect(boardB).toBeGreaterThan(-1);
    expect(boardB).toBeLessThan(alightA);
  });

  it("capacidad: con la cabina llena el cuarto espera al siguiente viaje", () => {
    const log = logger();
    const el = new ElevatorController(STOPS, log.listener, { capacity: 3 });
    for (const id of ["a", "b", "c", "d"]) el.call(id, 0, 3);
    run(el, 3);
    expect(el.passengers).toBe(3);
    expect(el.queueIndex("d")).toBe(0);
    run(el, 40);
    expect(log.events.filter((e) => e.startsWith("alight"))).toHaveLength(4);
    expect(log.events.indexOf("board:d@0#0")).toBeGreaterThan(log.events.indexOf("alight:a@3"));
  });

  it("turnos de la cola por nivel", () => {
    const el = new ElevatorController(STOPS, logger().listener);
    el.reset(4);
    el.call("a", 1, 0);
    el.call("b", 2, 0);
    el.call("c", 1, 3);
    expect(el.queueIndex("a")).toBe(0);
    expect(el.queueIndex("b")).toBe(0);
    expect(el.queueIndex("c")).toBe(1);
    expect(el.queueIndex("zzz")).toBe(-1);
  });

  it("cancelar una espera y cambiar el destino de quien va dentro", () => {
    const log = logger();
    const el = new ElevatorController(STOPS, log.listener);
    el.call("gone", 3, 0);
    expect(el.cancel("gone")).toBe(true);
    run(el, 5);
    expect(log.events).toEqual([]);
    expect(el.phase).toBe("idle");

    el.call("ana", 0, 4);
    run(el, 2);
    expect(el.isRiding("ana")).toBe(true);
    expect(el.cancel("ana")).toBe(false);
    el.redirect("ana", 1);
    run(el, 20);
    expect(log.events).toEqual(["board:ana@0#0", "alight:ana@1"]);
  });

  it("si redirigen a todos hacia atrás, para en cuanto puede y da la vuelta (no sigue al destino viejo)", () => {
    const log = logger();
    const el = new ElevatorController(STOPS, log.listener);
    el.call("roxy", 1, 4);
    run(el, 0.5);
    while (!el.isRiding("roxy")) el.step(DT);
    while (el.phase !== "moving") el.step(DT);
    while (el.y < (STOPS[2] ?? 0) - 0.4) el.step(DT);
    // Pasa a error a medio viaje: vuelve a su piso (el 1).
    el.redirect("roxy", 1);
    let maxY = el.y;
    run(el, 15, () => {
      maxY = Math.max(maxY, el.y);
    });
    expect(log.events).toEqual(["board:roxy@1#0", "alight:roxy@1"]);
    expect(maxY).toBeLessThan(STOPS[4] ?? 0);
  });

  it("vuelve a abrir si alguien llega mientras se cierran las puertas", () => {
    const log = logger();
    const el = new ElevatorController(STOPS, log.listener, { dwell: 0.5 });
    el.call("a", 0, 2);
    run(el, 0.6 + 0.5 + 0.2); // abre, espera y empieza a cerrar
    expect(el.phase).toBe("closing");
    el.call("late", 0, 2);
    run(el, 2);
    expect(log.events).toContain("board:late@0#1");
  });

  it("reset aparca la cabina sin pasajeros", () => {
    const el = new ElevatorController(STOPS, logger().listener);
    el.call("a", 0, 4);
    run(el, 4);
    el.reset(0);
    expect(el.y).toBe(STOPS[0]);
    expect(el.passengers + el.queued).toBe(0);
    expect(el.phase).toBe("idle");
    expect(el.door).toBe(0);
  });
});
