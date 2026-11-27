// Rutas dentro de un nivel (S5): pasillo libre de muebles, columna de la puerta del ascensor y
// sitios del vestíbulo que no se pisan con el mostrador.
import { describe, expect, it } from "vitest";
import {
  BENCH,
  BENCH_SEATS,
  CORRIDOR_Z,
  DOOR_X,
  LOBBY_AISLE_Z,
  MAX_ROUTE_POINTS,
  VISITOR_SPOTS,
  deskSpots,
  queuePoint,
  routeOnLevel,
  type Point2,
} from "../../src/game/building/paths";
import { FLOOR_D, FLOOR_W, SHAFT_Z } from "../../src/game/layout";

const out = (): Point2[] => Array.from({ length: MAX_ROUTE_POINTS }, () => ({ x: 0, z: 0 }));
const DOOR = { x: DOOR_X, z: SHAFT_Z, door: true };
/** Redondeo a milésimas (las medidas salen de sumas en coma flotante). */
const r3 = (v: number): number => +v.toFixed(3);

function route(from: Point2 & { door?: boolean }, to: Point2 & { door?: boolean }, corridor = CORRIDOR_Z): Point2[] {
  const points = out();
  const n = routeOnLevel(from, to, corridor, points);
  return points.slice(0, n).map((p) => ({ x: r3(p.x), z: r3(p.z) }));
}

/** Todos los tramos son ejes (sin diagonales que atraviesen muebles), salvo los cortos. */
function axisAligned(start: Point2, points: Point2[]): boolean {
  let prev = start;
  for (const p of points) {
    const dx = Math.abs(p.x - prev.x);
    const dz = Math.abs(p.z - prev.z);
    if (dx > 0.01 && dz > 0.01 && Math.hypot(dx, dz) > 0.45) return false;
    prev = p;
  }
  return true;
}

describe("routeOnLevel", () => {
  it("de un puesto frontal a la puerta: al pasillo, a la columna de la puerta y al fondo", () => {
    const from = { x: -0.5, z: FLOOR_D / 2 - 0.28 };
    const points = route(from, DOOR);
    expect(points).toEqual([
      { x: -0.5, z: CORRIDOR_Z },
      { x: r3(DOOR_X), z: CORRIDOR_Z },
      { x: r3(DOOR_X), z: r3(SHAFT_Z) },
    ]);
    expect(axisAligned(from, points)).toBe(true);
  });

  it("los puestos de un lateral dan antes un paso hacia dentro", () => {
    const from = { x: -FLOOR_W / 2 + 0.4, z: 0.2 };
    const points = route(from, DOOR);
    expect(points[0]?.x).toBeGreaterThan(from.x);
    expect(points[0]?.z).toBeCloseTo(from.z, 3);
    expect(axisAligned(from, points)).toBe(true);
  });

  it("desde la puerta (o su cola) se sube por la columna, sin paso lateral", () => {
    const points = route({ x: DOOR_X, z: SHAFT_Z }, { x: 0, z: CORRIDOR_Z });
    expect(points[0]).toEqual({ x: r3(DOOR_X), z: CORRIDOR_Z });
  });

  it("distancias cortas en línea recta", () => {
    expect(route({ x: 0, z: 1 }, { x: 0.3, z: 1 })).toEqual([{ x: 0.3, z: 1 }]);
  });

  it("nunca pasa de MAX_ROUTE_POINTS y siempre termina en el destino", () => {
    for (const from of [
      { x: 1.9, z: 0.5 },
      { x: -1.8, z: -0.4 },
      { x: 0, z: 1.2 },
    ]) {
      for (const to of [DOOR, { x: -1.8, z: 1.1 }, { x: 1.9, z: -0.45 }]) {
        const points = route(from, to);
        expect(points.length).toBeLessThanOrEqual(MAX_ROUTE_POINTS);
        expect(points.at(-1)).toEqual({ x: +to.x.toFixed(3), z: +to.z.toFixed(3) });
      }
    }
  });
});

describe("sitios con nombre", () => {
  it("la cola se alinea hacia el pasillo desde la puerta", () => {
    const p = { x: 0, z: 0 };
    expect(queuePoint(SHAFT_Z, 0, p)).toEqual({ x: DOOR_X, z: SHAFT_Z });
    const second = { ...queuePoint(SHAFT_Z, 1, p) };
    expect(second.z).toBeGreaterThan(SHAFT_Z + 0.3);
  });

  it("los sitios de visita quedan dentro del piso y separados entre sí", () => {
    for (const spots of Object.values(VISITOR_SPOTS)) {
      for (const s of spots) {
        expect(Math.abs(s.x)).toBeLessThan(FLOOR_W / 2 - 0.3);
        expect(Math.abs(s.z)).toBeLessThan(FLOOR_D / 2 - 0.15);
      }
      for (let i = 0; i < spots.length; i++) {
        for (let j = i + 1; j < spots.length; j++) {
          const a = spots[i];
          const b = spots[j];
          if (a && b) expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThanOrEqual(0.5);
        }
      }
    }
  });

  it("vestíbulo: sitios del mostrador en el pasillo, delante del mostrador; banco junto a la pared", () => {
    // Mostrador del layout: centro (−0,9; 0,6), 1,2 de ancho y 0,34 de fondo.
    const deskX = -0.9;
    const deskFront = 0.6 + 0.17;
    for (const s of deskSpots(deskX)) expect(s.z).toBeGreaterThanOrEqual(LOBBY_AISLE_Z);
    expect(LOBBY_AISLE_Z).toBeGreaterThan(deskFront + 0.2);
    expect(LOBBY_AISLE_Z).toBeLessThan(FLOOR_D / 2 - 0.3);
    for (const seat of BENCH_SEATS) {
      expect(seat.x).toBeGreaterThan(BENCH.x + BENCH.depth / 2);
      // Ninguno detrás del mostrador (ahí está la recepcionista).
      expect(seat.x < deskX - 0.6 || seat.z > deskFront + 0.15).toBe(true);
    }
  });
});
