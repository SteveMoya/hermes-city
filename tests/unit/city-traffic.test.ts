// Tráfico (T12): fases de los semáforos, postes en las esquinas (invariante compartido con la
// decoración), líneas de detención y simulación (paran en rojo, hacen cola sin solaparse,
// arrancan en verde y despejan el cruce). Datos puros, sin WebGL.
import { describe, expect, it } from "vitest";
import { demoWorld } from "../../src/data/demo-world";
import { computeCityLayout } from "../../src/game/layout";
import { LoopPath, createPathPoint } from "../../src/game/city/paths";
import { ROAD_W, buildCityPlan, planInputFromLayout, pointInRect, type CityPlan } from "../../src/game/city/streets";
import {
  CORNER_KEEPOUT,
  DRIVE,
  SIGNAL_TIMING,
  STOP_FRONT_GAP,
  STOP_LINE_SETBACK,
  WAVE_SPEED,
  aheadOnLoop,
  axisMayGo,
  controlledIntersections,
  cycleLength,
  lightFor,
  loopStopPoints,
  phaseAt,
  resetStops,
  signalOffset,
  signalPoles,
  stepLoop,
  walkFor,
  type LightReader,
  type LoopTraffic,
  type SignalAxis,
  type SimVehicle,
} from "../../src/game/city/traffic-logic";

const plan: CityPlan = buildCityPlan(planInputFromLayout(computeCityLayout(demoWorld)));
const blockRects = plan.blocks.map((b) => b.rect);
const controlled = controlledIntersections(plan.intersections, plan.crosswalkStripes, blockRects);

function onRoad(x: number, z: number): boolean {
  return plan.roads.some((r) =>
    r.axis === "x" ? Math.abs(z - r.center) < ROAD_W / 2 && x > r.from && x < r.to : Math.abs(x - r.center) < ROAD_W / 2 && z > r.from && z < r.to,
  );
}

describe("fases del semáforo", () => {
  const t = SIGNAL_TIMING;
  const c = cycleLength();

  it("recorre x verde → ámbar → todo rojo → z verde → ámbar → todo rojo", () => {
    expect(c).toBeCloseTo(2 * (t.green + t.amber + t.allRed), 9);
    expect(phaseAt(0)).toBe("x-green");
    expect(phaseAt(t.green - 0.01)).toBe("x-green");
    expect(phaseAt(t.green + 0.01)).toBe("x-amber");
    expect(phaseAt(t.green + t.amber + 0.01)).toBe("x-clear");
    expect(phaseAt(t.green + t.amber + t.allRed + 0.01)).toBe("z-green");
    expect(phaseAt(2 * t.green + t.amber + t.allRed + 0.01)).toBe("z-amber");
    expect(phaseAt(c - 0.01)).toBe("z-clear");
    // Periódico y definido para tiempos negativos.
    expect(phaseAt(c + 1)).toBe(phaseAt(1));
    expect(phaseAt(-0.01)).toBe("z-clear");
  });

  it("nunca dejan pasar a los dos ejes a la vez y el todo rojo separa los verdes", () => {
    for (let s = 0; s < 2 * c; s += 0.05) {
      const ph = phaseAt(s);
      const x = lightFor(ph, "x");
      const z = lightFor(ph, "z");
      expect(x === "red" || z === "red").toBe(true);
      expect(axisMayGo(ph, "x") && axisMayGo(ph, "z")).toBe(false);
      if (ph === "x-clear" || ph === "z-clear") expect([x, z]).toEqual(["red", "red"]);
    }
    // Duraciones: verde y ámbar de cada eje.
    let greenX = 0;
    let amberZ = 0;
    const dt = 0.01;
    for (let s = 0; s < c; s += dt) {
      if (lightFor(phaseAt(s), "x") === "green") greenX += dt;
      if (lightFor(phaseAt(s), "z") === "amber") amberZ += dt;
    }
    expect(greenX).toBeCloseTo(t.green, 1);
    expect(amberZ).toBeCloseTo(t.amber, 1);
  });

  it("el peatón cruza en paralelo al eje en verde", () => {
    expect(walkFor("z-green", "x")).toBe(true);
    expect(walkFor("x-green", "x")).toBe(false);
    expect(walkFor("x-green", "z")).toBe(true);
    expect(walkFor("x-amber", "z")).toBe(false);
  });

  it("onda verde: desfase en [0, ciclo) que se retrasa con la distancia", () => {
    for (const [x, z] of [[0, 0], [13, 0], [-40, 22], [57, -31]] as const) {
      const o = signalOffset(x, z);
      expect(o).toBeGreaterThanOrEqual(0);
      expect(o).toBeLessThan(c);
    }
    const a = signalOffset(0, 0);
    const b = signalOffset(13, 0);
    expect(((a - b - 13 / WAVE_SPEED) % c + c) % c).toBeCloseTo(0, 6);
  });
});

describe("postes en los cruces", () => {
  const poles = signalPoles(plan.intersections, controlled);
  const nControlled = controlled.filter(Boolean).length;

  it("regula los cruces con paso de cebra (no la ronda exterior)", () => {
    expect(nControlled).toBeGreaterThanOrEqual(8);
    expect(nControlled).toBeLessThan(plan.intersections.length);
    expect(poles).toHaveLength(nControlled * 4);
    plan.intersections.forEach((r, i) => {
      if (!controlled[i]) return;
      const hasStripe = plan.crosswalkStripes.some((s) => {
        const cx = (s.minX + s.maxX) / 2;
        const cz = (s.minZ + s.maxZ) / 2;
        return Math.hypot(Math.max(0, r.minX - cx, cx - r.maxX), Math.max(0, r.minZ - cz, cz - r.maxZ)) < 1.2;
      });
      expect(hasStripe).toBe(true);
    });
  });

  it("invariante compartido: en la acera, a menos de 0,8 de su esquina, fuera de calzada y pasos de cebra", () => {
    const bad: string[] = [];
    for (const p of poles) {
      const r = plan.intersections[p.intersection];
      if (!r) continue;
      const isCorner = [r.minX, r.maxX].includes(p.cornerX) && [r.minZ, r.maxZ].includes(p.cornerZ);
      if (!isCorner) bad.push("esquina");
      if (Math.hypot(p.x - p.cornerX, p.z - p.cornerZ) >= CORNER_KEEPOUT) bad.push("lejos de la esquina");
      if (onRoad(p.x, p.z)) bad.push("en calzada");
      if (!blockRects.some((b) => pointInRect(p.x, p.z, b, 0.1))) bad.push("fuera de la acera");
      if (plan.crosswalkStripes.some((s) => pointInRect(p.x, p.z, s, -0.15))) bad.push("en un paso de cebra");
      if (pointInRect(p.x, p.z, plan.serverBlock.rect, -0.01) && plan.entrances.length === 0) bad.push("sin entradas");
    }
    expect(bad).toEqual([]);
  });

  it("cada cabeza mira al tráfico que llega por el carril cercano", () => {
    for (const p of poles) {
      // Los coches que regula viajan en sentido contrario a la cara y pasan junto al poste.
      const travelX = -p.faceX;
      const travelZ = -p.faceZ;
      expect(p.axis).toBe((travelX !== 0 ? "x" : "z") satisfies SignalAxis);
      // La derecha de la marcha (−dz, dx) apunta del carril al poste.
      const rightX = -travelZ;
      const rightZ = travelX;
      expect(rightX * (p.x - p.cornerX) + rightZ * (p.z - p.cornerZ)).toBeGreaterThan(0);
      // El poste queda detrás de la línea de llegada (lado de donde vienen los coches).
      expect(-(travelX * (p.x - p.cornerX) + travelZ * (p.z - p.cornerZ))).toBeGreaterThan(0);
    }
  });
});

describe("líneas de detención", () => {
  it("cada vuelta con cruces regulados para antes del paso de cebra, en su carril", () => {
    const p = createPathPoint();
    let total = 0;
    for (const loop of plan.vehicleLoops) {
      const path = new LoopPath(loop.rect, loop.radius);
      const stops = loopStopPoints(loop.rect, loop.radius, plan.intersections, controlled);
      total += stops.length;
      let prev = -1;
      for (const sp of stops) {
        expect(sp.s).toBeGreaterThan(prev);
        prev = sp.s;
        expect(sp.s).toBeLessThan(path.length);
        expect(controlled[sp.intersection]).toBe(true);
        path.pointAt(sp.s, p);
        // Recta (no en la curva) y con la dirección de llegada.
        expect(p.dx).toBeCloseTo(sp.dx, 6);
        expect(p.dz).toBeCloseTo(sp.dz, 6);
        expect(sp.axis).toBe(sp.dx !== 0 ? "x" : "z");
        // El frente queda STOP_FRONT_GAP antes de la línea pintada.
        expect(Math.hypot(p.x - sp.x, p.z - sp.z)).toBeCloseTo(STOP_FRONT_GAP, 6);
        expect(onRoad(p.x, p.z)).toBe(true);
        // Fuera del cruce y de las franjas del paso de cebra.
        const r = plan.intersections[sp.intersection];
        if (!r) continue;
        const toEdge = Math.max(r.minX - p.x, p.x - r.maxX, r.minZ - p.z, p.z - r.maxZ);
        expect(toEdge).toBeCloseTo(STOP_LINE_SETBACK + STOP_FRONT_GAP, 6);
        expect(plan.crosswalkStripes.some((s) => pointInRect(p.x, p.z, s))).toBe(false);
        expect(plan.crosswalkStripes.some((s) => pointInRect(sp.x, sp.z, s))).toBe(false);
      }
    }
    expect(total).toBeGreaterThan(10);
  });
});

/** Vuelta de prueba con n vehículos repartidos. */
function makeLoop(rect: { minX: number; maxX: number; minZ: number; maxZ: number }, radius: number, n: number, halves: readonly number[]): LoopTraffic {
  const path = new LoopPath(rect, radius);
  const vehicles: SimVehicle[] = [];
  for (let k = 0; k < n; k++) {
    vehicles.push({ s: (k * path.length) / n, v: 2, cruise: 2 + (k % 3) * 0.2, half: halves[k % halves.length] ?? 0.6, stop: -1, go: false, braking: false });
  }
  const loop: LoopTraffic = { length: path.length, stops: loopStopPoints(rect, radius, plan.intersections, controlled), vehicles };
  resetStops(loop);
  return loop;
}

describe("simulación", () => {
  it("un coche frena ante el rojo justo en la línea y arranca en verde", () => {
    const loop = plan.vehicleLoops.find((l) => loopStopPoints(l.rect, l.radius, plan.intersections, controlled).length > 0);
    expect(loop).toBeDefined();
    if (!loop) return;
    const traffic = makeLoop(loop.rect, loop.radius, 1, [0.6]);
    const car = traffic.vehicles[0];
    const first = traffic.stops[0];
    expect(car).toBeDefined();
    expect(first).toBeDefined();
    if (!car || !first) return;
    car.s = (first.s - 6 + traffic.length) % traffic.length;
    car.stop = 0;
    let state: "red" | "green" = "red";
    const light: LightReader = () => state;
    for (let i = 0; i < 400; i++) stepLoop(traffic, 1 / 60, light);
    expect(car.v).toBeLessThan(1e-6);
    expect(car.braking).toBe(true);
    const gap = aheadOnLoop(car.s + car.half, first.s, traffic.length);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(0.05);
    state = "green";
    for (let i = 0; i < 120; i++) stepLoop(traffic, 1 / 60, light);
    expect(car.v).toBeGreaterThan(1);
    expect(car.stop).toBe(1 % traffic.stops.length);
  });

  it("en ámbar pasa si ya no puede parar con frenada cómoda; si puede, para", () => {
    const loop = plan.vehicleLoops.find((l) => loopStopPoints(l.rect, l.radius, plan.intersections, controlled).length > 0);
    if (!loop) throw new Error("sin vueltas reguladas");
    const traffic = makeLoop(loop.rect, loop.radius, 1, [0.6]);
    const car = traffic.vehicles[0];
    const first = traffic.stops[0];
    if (!car || !first) throw new Error("sin coche");
    const amber: LightReader = () => "amber";
    // Cerca (0,3 a 2 u/s: parar exigiría más del doble de la frenada cómoda): pasa.
    car.s = (first.s - car.half - 0.3 + traffic.length) % traffic.length;
    car.v = 2;
    car.stop = 0;
    stepLoop(traffic, 1 / 60, amber);
    expect(car.go).toBe(true);
    for (let i = 0; i < 30; i++) stepLoop(traffic, 1 / 60, amber);
    expect(car.stop).toBe(1 % traffic.stops.length);
    // Lejos: para antes de la línea.
    car.s = (first.s - car.half - 4 + traffic.length) % traffic.length;
    car.v = 2;
    car.stop = 0;
    car.go = false;
    for (let i = 0; i < 400; i++) stepLoop(traffic, 1 / 60, amber);
    expect(car.go).toBe(false);
    expect(car.v).toBeLessThan(1e-6);
    expect(car.stop).toBe(0);
  });

  it("con los semáforos reales: cola sin solapes, nadie se salta el rojo y nadie se queda atascado", () => {
    const loops = plan.vehicleLoops
      .filter((l) => loopStopPoints(l.rect, l.radius, plan.intersections, controlled).length > 0)
      .map((l, i) => makeLoop(l.rect, l.radius, Math.max(2, Math.min(5, l.vehicles + 2)), i === 0 ? [1.5, 0.6, 0.65] : [0.6, 0.72, 0.55]));
    expect(loops.length).toBeGreaterThan(3);
    let time = 0;
    const offsets = plan.intersections.map((r) => signalOffset((r.minX + r.maxX) / 2, (r.minZ + r.maxZ) / 2));
    const light: LightReader = (i, axis) => lightFor(phaseAt(time + (offsets[i] ?? 0)), axis);
    const dt = 1 / 30;
    const travelled = loops.map((l) => l.vehicles.map(() => 0));
    let minGap = Infinity;
    let redRuns = 0;
    let queued = 0;
    const before = { s: 0, stop: 0, go: false };
    for (let step = 0; step < 30 * 240; step++) {
      time += dt;
      loops.forEach((loop, li) => {
        const snapshot = loop.vehicles.map((v) => ({ s: v.s, stop: v.stop, go: v.go }));
        stepLoop(loop, dt, light);
        loop.vehicles.forEach((v, k) => {
          const b = snapshot[k] ?? before;
          const moved = aheadOnLoop(b.s, v.s, loop.length);
          const row = travelled[li];
          if (row) row[k] = (row[k] ?? 0) + moved;
          if (b.stop !== v.stop) {
            const sp = loop.stops[b.stop];
            // Cruzó la línea: en verde, en ámbar o habiendo decidido pasar antes.
            if (sp && light(sp.intersection, sp.axis) === "red" && !b.go) redRuns++;
          }
          if (v.v === 0 && v.stop >= 0) {
            const sp = loop.stops[v.stop];
            if (sp && aheadOnLoop(v.s + v.half, sp.s, loop.length) < 0.05) queued++;
          }
          const lead = loop.vehicles[(k + 1) % loop.vehicles.length];
          if (lead && lead !== v) minGap = Math.min(minGap, aheadOnLoop(v.s + v.half, lead.s - lead.half, loop.length));
        });
      });
    }
    expect(redRuns).toBe(0);
    expect(minGap).toBeGreaterThanOrEqual(DRIVE.gap - 1e-6);
    expect(minGap).toBeLessThan(loops[0] ? loops[0].length : 0);
    expect(queued).toBeGreaterThan(0);
    // En 240 s todos avanzan al menos ~una cuarta parte de lo que harían sin semáforos.
    for (const row of travelled) for (const d of row) expect(d).toBeGreaterThan(240 * 2 * 0.25);
  });
});
