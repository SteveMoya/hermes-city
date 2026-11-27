// Plano de la ciudad (S3): datos puros, sin WebGL. Comprueba que el entorno nunca pisa los
// edificios servidores, que los coches solo circulan por calzada y que nada alto los tapa.
import { describe, expect, it } from "vitest";
import { demoWorld } from "../../src/data/demo-world";
import { computeCityLayout, type Rect2 } from "../../src/game/layout";
import { LinePath, LoopPath, createPathPoint } from "../../src/game/city/paths";
import {
  BOLLARD_H,
  LAMP_H,
  ROAD_W,
  SIDEWALK_W,
  buildCityPlan,
  inset,
  maxPropHeight,
  planInputFromLayout,
  planKey,
  pointInRect,
  pointRectDistance,
  rectsOverlap,
  type CityPlan,
  type CityPlanInput,
} from "../../src/game/city/streets";
import type { Building, World } from "../../src/lib/types";

/** Mundo de prueba con n edificios (posiciones dadas) y un piso cada uno. */
function worldWith(positions: readonly { x: number; z: number }[]): World {
  const template = demoWorld.buildings[0];
  if (!template) throw new Error("demo sin edificios");
  const buildings: Building[] = positions.map((position, i) => ({
    ...template,
    id: `b-${i}`,
    name: `b-${i}`,
    position,
    floors: template.floors.slice(0, 2).map((f) => ({ ...f, id: `b-${i}-${f.id}`, agents: [] })),
  }));
  return { ...demoWorld, buildings };
}

const benchPositions = Array.from({ length: 10 }, (_, b) => ({ x: ((b % 5) - 2) * 6.5, z: Math.floor(b / 5) * -7 }));

const CASES: [string, CityPlanInput][] = [
  ["demo (3 edificios)", planInputFromLayout(computeCityLayout(demoWorld))],
  ["10 edificios en dos filas", planInputFromLayout(computeCityLayout(worldWith(benchPositions)))],
  ["un edificio", planInputFromLayout(computeCityLayout(worldWith([{ x: 0, z: 0 }])))],
  ["mundo vacío", planInputFromLayout(computeCityLayout(worldWith([])))],
];

function roadRects(plan: CityPlan): Rect2[] {
  return plan.roads.map((r) =>
    r.axis === "x"
      ? { minX: r.from, maxX: r.to, minZ: r.center - ROAD_W / 2, maxZ: r.center + ROAD_W / 2 }
      : { minX: r.center - ROAD_W / 2, maxX: r.center + ROAD_W / 2, minZ: r.from, maxZ: r.to },
  );
}

const roadCache = new WeakMap<CityPlan, Rect2[]>();

function onRoad(plan: CityPlan, x: number, z: number): boolean {
  let roads = roadCache.get(plan);
  if (!roads) {
    roads = roadRects(plan);
    roadCache.set(plan, roads);
  }
  return roads.some((r) => x >= r.minX - 1e-6 && x <= r.maxX + 1e-6 && z >= r.minZ - 1e-6 && z <= r.maxZ + 1e-6);
}

function nearestFootprint(input: CityPlanInput, x: number, z: number): number {
  let best = Infinity;
  for (const fp of input.footprints) best = Math.min(best, pointRectDistance(x, z, fp));
  return best;
}

describe.each(CASES)("plano de la ciudad: %s", (_name, input) => {
  const plan = buildCityPlan(input);

  it("es determinista", () => {
    expect(buildCityPlan(input)).toEqual(plan);
    expect(planKey(input)).toBe(planKey(structuredClone(input)));
  });

  it("la manzana de servidores contiene todas las huellas y la acera de cada puerta", () => {
    const sb = plan.serverBlock.rect;
    expect(plan.serverBlock.kind).toBe("server");
    for (const fp of input.footprints) {
      expect(fp.minX).toBeGreaterThan(sb.minX);
      expect(fp.maxX).toBeLessThan(sb.maxX);
      expect(fp.minZ).toBeGreaterThan(sb.minZ);
      expect(fp.maxZ).toBeLessThan(sb.maxZ);
    }
    for (const en of input.entrances) expect(pointInRect(en.streetX, en.streetZ, sb)).toBe(true);
  });

  it("calles y manzanas nunca pisan una huella ni se solapan entre sí", () => {
    const roads = roadRects(plan);
    const bad: string[] = [];
    for (const fp of input.footprints) {
      for (const r of roads) if (rectsOverlap(fp, r)) bad.push("huella/calle");
      for (const block of plan.blocks) {
        if (block.kind !== "server" && rectsOverlap(fp, block.rect)) bad.push(`huella/${block.kind}`);
      }
    }
    for (let i = 0; i < plan.blocks.length; i++) {
      const a = plan.blocks[i];
      if (!a) continue;
      for (let j = i + 1; j < plan.blocks.length; j++) {
        const b = plan.blocks[j];
        if (b && rectsOverlap(a.rect, b.rect)) bad.push(`manzana ${i}/${j}`);
      }
      for (const r of roads) if (rectsOverlap(a.rect, r)) bad.push(`manzana ${i}/calle`);
    }
    expect(bad).toEqual([]);
  });

  it("tiene parque, plaza y una ciudad que llega hasta la niebla", () => {
    expect(plan.park).not.toBeNull();
    expect(plan.plaza).not.toBeNull();
    expect(plan.blocks.filter((b) => b.kind === "park")).toHaveLength(1);
    expect(plan.deco.length).toBeGreaterThan(60);
    expect(plan.extent.maxX - plan.extent.minX).toBeGreaterThan(100);
    expect(plan.extent.maxZ - plan.extent.minZ).toBeGreaterThan(100);
    expect(plan.trees.length).toBeGreaterThan(40);
    expect(plan.lamps.length).toBeGreaterThan(20);
  });

  it("los edificios decorativos quedan dentro de su manzana y no tapan a los servidores", () => {
    const interiors = plan.blocks.filter((b) => b.kind === "buildings").map((b) => inset(b.rect, SIDEWALK_W));
    const bad: string[] = [];
    for (const d of plan.deco) {
      const inside = interiors.some((r) => d.rect.minX >= r.minX - 1e-6 && d.rect.maxX <= r.maxX + 1e-6 && d.rect.minZ >= r.minZ - 1e-6 && d.rect.maxZ <= r.maxZ + 1e-6);
      if (!inside) bad.push("fuera de su manzana");
      for (const fp of input.footprints) {
        if (rectsOverlap(fp, d.rect)) bad.push("pisa una huella");
        const dist = Math.hypot(Math.max(0, d.rect.minX - fp.maxX, fp.minX - d.rect.maxX), Math.max(0, d.rect.minZ - fp.maxZ, fp.minZ - d.rect.maxZ));
        if (d.height > maxPropHeight(dist) + 1e-9) bad.push(`demasiado alto (${d.height.toFixed(2)} a ${dist.toFixed(2)})`);
      }
    }
    for (let i = 0; i < plan.deco.length; i++) {
      const a = plan.deco[i];
      if (!a) continue;
      for (let j = i + 1; j < plan.deco.length; j++) {
        const b = plan.deco[j];
        if (b && rectsOverlap(a.rect, b.rect)) bad.push(`solape ${i}/${j}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("árboles, farolas, balizas y bancos: fuera de calzada y huellas, y sin tapar edificios", () => {
    const bad: string[] = [];
    const hasBuildings = input.footprints.length > 0;
    for (const t of plan.trees) {
      const d = nearestFootprint(input, t.x, t.z);
      if (onRoad(plan, t.x, t.z)) bad.push("árbol en calzada");
      if (d <= 0.3) bad.push("árbol pegado a un edificio");
      if (hasBuildings && t.height > maxPropHeight(d) + 1e-9) bad.push("árbol que tapa");
    }
    for (const l of plan.lamps) {
      if (onRoad(plan, l.x, l.z)) bad.push("farola en calzada");
      if (hasBuildings && LAMP_H > maxPropHeight(nearestFootprint(input, l.x, l.z))) bad.push("farola que tapa");
    }
    for (const b of plan.bollards) {
      const d = nearestFootprint(input, b.x, b.z);
      if (onRoad(plan, b.x, b.z)) bad.push("baliza en calzada");
      if (d <= 0.2 || BOLLARD_H > maxPropHeight(d)) bad.push("baliza que tapa");
    }
    for (const s of [...plan.benches, ...plan.bins]) {
      if (onRoad(plan, s.x, s.z)) bad.push("banco/papelera en calzada");
      if (nearestFootprint(input, s.x, s.z) <= 0.5) bad.push("banco/papelera pegado a un edificio");
    }
    expect(bad).toEqual([]);
    if (hasBuildings) expect(plan.bollards.length).toBeGreaterThan(4);
  });

  it("círculo de exclusión (0,8) en cada esquina de cruce: farolas, árboles, bancos, papeleras y balizas fuera", () => {
    // Invariante compartido con los semáforos (T12): los postes van a ≤ 0,8 de cada esquina.
    const corners = plan.intersections.flatMap((r) => [
      [r.minX, r.minZ],
      [r.maxX, r.minZ],
      [r.minX, r.maxZ],
      [r.maxX, r.maxZ],
    ]);
    const bad: string[] = [];
    const check = (what: string, x: number, z: number, radius: number): void => {
      for (const [cx = 0, cz = 0] of corners) if (Math.hypot(x - cx, z - cz) < 0.8 + radius) bad.push(`${what}@${x.toFixed(2)},${z.toFixed(2)}`);
    };
    for (const l of plan.lamps) check("farola", l.x, l.z, 0.12);
    for (const t of plan.trees) check("árbol", t.x, t.z, 0.1);
    for (const b of plan.benches) check("banco", b.x, b.z, 0.4);
    for (const b of plan.bins) check("papelera", b.x, b.z, 0.12);
    for (const b of plan.bollards) check("baliza", b.x, b.z, 0.08);
    expect(bad).toEqual([]);
  });

  it("los solares decorativos no pisan calzada, huellas ni accesos a las puertas", () => {
    const roads = roadRects(plan);
    const bad: string[] = [];
    for (const d of plan.deco) {
      for (const r of roads) if (rectsOverlap(d.lot, r)) bad.push(`${d.archetype} en calzada`);
      for (const fp of input.footprints) if (rectsOverlap(d.lot, fp)) bad.push(`${d.archetype} sobre una huella`);
      for (const w of plan.entryWalks) if (rectsOverlap(d.lot, w)) bad.push(`${d.archetype} en un acceso`);
    }
    expect(bad).toEqual([]);
  });

  it("los vehículos solo circulan por calzada y dos vueltas nunca comparten carril", () => {
    const p = createPathPoint();
    const samples: { loop: number; x: number; z: number }[] = [];
    // Se cuentan las infracciones y se comprueba una vez (miles de muestras).
    const offRoad: string[] = [];
    const onBlock: string[] = [];
    plan.vehicleLoops.forEach((loop, li) => {
      const path = new LoopPath(loop.rect, loop.radius);
      for (let s = 0; s < path.length; s += 0.5) {
        path.pointAt(s, p);
        if (!onRoad(plan, p.x, p.z)) offRoad.push(`${li}@${p.x.toFixed(2)},${p.z.toFixed(2)}`);
        // Ninguna manzana (incluidos parque y servidores) bajo las ruedas.
        for (const block of plan.blocks) {
          if (pointInRect(p.x, p.z, block.rect, 0.05)) onBlock.push(`${li}@${block.kind}`);
        }
        if (loop.vehicles > 0) samples.push({ loop: li, x: p.x, z: p.z });
      }
      // Separación dentro de la vuelta: caben los vehículos (autobús incluido).
      if (loop.vehicles > 0) expect(path.length / loop.vehicles).toBeGreaterThan(5);
    });
    expect(offRoad).toEqual([]);
    expect(onBlock).toEqual([]);
    // Rejilla espacial para comparar solo vecinos.
    const cell = new Map<string, { loop: number; x: number; z: number }[]>();
    const key = (x: number, z: number): string => `${Math.floor(x)}:${Math.floor(z)}`;
    for (const s of samples) {
      const k = key(s.x, s.z);
      const list = cell.get(k);
      if (list) list.push(s);
      else cell.set(k, [s]);
    }
    let minGap = Infinity;
    for (const s of samples) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (const o of cell.get(key(s.x + dx, s.z + dz)) ?? []) {
            if (o.loop !== s.loop) minGap = Math.min(minGap, Math.hypot(o.x - s.x, o.z - s.z));
          }
        }
      }
    }
    expect(minGap).toBeGreaterThan(1.2);
    const total = plan.vehicleLoops.reduce((n, l) => n + l.vehicles, 0);
    expect(total).toBeGreaterThanOrEqual(10);
    expect(total).toBeLessThanOrEqual(34);
    expect(plan.vehicleLoops.filter((l) => l.serverLoop)).toHaveLength(1);
  });

  it("los peatones caminan por aceras: entre 30 y 60, sin pisar huellas ni calzada", () => {
    const walkers = plan.walkLoops.reduce((n, l) => n + l.walkers, 0) + plan.parkWalkers;
    expect(walkers).toBeGreaterThanOrEqual(30);
    expect(walkers).toBeLessThanOrEqual(60);
    const p = createPathPoint();
    let roadHits = 0;
    let minFootprint = Infinity;
    for (const loop of plan.walkLoops) {
      const path = new LoopPath(loop.rect, loop.radius);
      for (let s = 0; s < path.length; s += 0.4) {
        path.pointAt(s, p);
        if (onRoad(plan, p.x, p.z)) roadHits++;
        minFootprint = Math.min(minFootprint, nearestFootprint(input, p.x, p.z));
      }
    }
    expect(roadHits).toBe(0);
    expect(minFootprint).toBeGreaterThan(0.25);
  });

  it("los accesos a los vestíbulos van de la acera a la puerta sin cruzar otros edificios", () => {
    if (input.entrances.length > 0) expect(plan.entrances.length).toBeGreaterThan(0);
    const p = createPathPoint();
    for (const access of plan.entrances) {
      const en = input.entrances[access.buildingIndex];
      expect(en).toBeDefined();
      if (!en) continue;
      const last = access.points[access.points.length - 1];
      expect(last).toEqual([en.x, en.z]);
      // El anclaje está en el recorrido de la acera.
      const loop = plan.walkLoops[access.loopIndex];
      expect(loop).toBeDefined();
      if (!loop) continue;
      const path = new LoopPath(loop.rect, loop.radius);
      path.pointAt(access.anchor, p);
      const first = access.points[0];
      expect(first).toBeDefined();
      if (first) expect(Math.hypot(p.x - first[0], p.z - first[1])).toBeLessThan(1e-6);
      // Hasta la acera delante de la puerta no toca ninguna huella; el último tramo entra por la
      // puerta de su propio edificio.
      const line = new LinePath(access.points.slice(0, 2));
      for (let s = 0; s <= line.length; s += 0.05) {
        line.pointAt(s, p);
        expect(nearestFootprint(input, p.x, p.z)).toBeGreaterThan(0.1);
      }
    }
  });
});

describe("recorridos", () => {
  it("la vuelta a una manzana es continua y deja la manzana a la derecha", () => {
    const loop = new LoopPath({ minX: -3, maxX: 5, minZ: -2, maxZ: 4 }, 0.9);
    const p = createPathPoint();
    const q = createPathPoint();
    const step = 0.05;
    for (let s = 0; s < loop.length; s += step) {
      loop.pointAt(s, p);
      loop.pointAt(s + step, q);
      expect(Math.hypot(q.x - p.x, q.z - p.z)).toBeLessThan(step * 1.01);
      // Derecha de la marcha (y hacia arriba): (−dz, dx). El centro de la manzana queda ahí.
      const rightX = -p.dz;
      const rightZ = p.dx;
      expect(rightX * (1 - p.x) + rightZ * (1 - p.z)).toBeGreaterThan(0);
    }
    expect(loop.length).toBeCloseTo(2 * (8 - 1.8) + 2 * (6 - 1.8) + 2 * Math.PI * 0.9, 6);
  });

  it("paramOf devuelve el parámetro de un punto de una recta", () => {
    const loop = new LoopPath({ minX: 0, maxX: 10, minZ: 0, maxZ: 6 }, 0.5);
    const p = createPathPoint();
    for (const [x, z] of [[4, 6], [0, 3], [7, 0], [10, 2]] as const) {
      loop.pointAt(loop.paramOf(x, z), p);
      expect(p.x).toBeCloseTo(x, 6);
      expect(p.z).toBeCloseTo(z, 6);
    }
  });

  it("la polilínea se recorre por longitud", () => {
    const line = new LinePath([[0, 0], [3, 0], [3, 4]]);
    const p = createPathPoint();
    expect(line.length).toBeCloseTo(7, 9);
    line.pointAt(5, p);
    expect([p.x, p.z, p.dx, p.dz]).toEqual([3, 2, 0, 1]);
    line.pointAt(99, p);
    expect([p.x, p.z]).toEqual([3, 4]);
  });
});
