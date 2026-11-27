// Decoración de la ciudad (T13): arquetipos de los edificios de fondo y mobiliario urbano.
// Datos puros, sin WebGL. Comprueba variedad, paletas claras (nada casi negro), alturas bajo la
// regla de la cámara y el invariante compartido con los semáforos: nada dentro del círculo de
// exclusión de cada esquina de cruce, ni en calzada, pasos de cebra, puertas o recorridos.
import { describe, expect, it } from "vitest";
import { demoWorld } from "../../src/data/demo-world";
import {
  ARCHETYPE_SPECS,
  archetypeFits,
  archetypeHeight,
  chooseArchetype,
  facingSide,
  hexLuminance,
  shrinkSide,
  type DecoArchetype,
} from "../../src/game/city/decor/archetypes";
import {
  DECOR_SPECS,
  KEEP_OUT_R,
  WALK_CLEARANCE,
  distanceToRectEdge,
  intersectionCorners,
  keepOutClear,
  planDecor,
  roadRects,
} from "../../src/game/city/decor/placement";
import {
  SIDEWALK_W,
  buildCityPlan,
  inset,
  maxPropHeight,
  planInputFromLayout,
  pointRectDistance,
  rectDistance,
  type CityPlanInput,
} from "../../src/game/city/streets";
import { computeCityLayout } from "../../src/game/layout";
import type { Building, World } from "../../src/lib/types";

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
];

function nearestFootprint(input: CityPlanInput, x: number, z: number): number {
  let best = Infinity;
  for (const fp of input.footprints) best = Math.min(best, pointRectDistance(x, z, fp));
  return best;
}

describe("arquetipos de los edificios de fondo", () => {
  it("al menos 8 arquetipos y paletas claras (nunca losas casi negras)", () => {
    const names = Object.keys(ARCHETYPE_SPECS);
    expect(names.length).toBeGreaterThanOrEqual(8);
    for (const [name, spec] of Object.entries(ARCHETYPE_SPECS)) {
      for (const color of spec.palette) {
        expect(hexLuminance(color), `${name} ${color}`).toBeGreaterThanOrEqual(0.42);
      }
      expect(spec.minH).toBeLessThanOrEqual(spec.maxH);
    }
  });

  it("la elección respeta tamaño, tope de altura, distancia y límites", () => {
    const base = { w: 3, d: 3, cap: 12, distance: 30, counts: {} };
    // Las torres no caben cerca de los servidores ni bajo un tope bajo.
    expect(archetypeFits("office", { ...base, distance: 5 })).toBe(false);
    expect(archetypeFits("office", { ...base, cap: 2 })).toBe(false);
    expect(archetypeFits("office", base)).toBe(true);
    // Solar estrecho: nada que pida más lado.
    expect(archetypeFits("warehouse", { ...base, w: 1.2 })).toBe(false);
    // Únicos: el cine está limitado.
    expect(archetypeFits("cinema", { ...base, distance: 10, counts: { cinema: 2 } })).toBe(false);
    for (let i = 0; i < 50; i++) {
      const roll = i / 50;
      const a = chooseArchetype({ ...base, roll, favor: [] });
      expect(a).not.toBeNull();
      if (a) expect(archetypeFits(a, base)).toBe(true);
    }
    expect(chooseArchetype({ w: 0.4, d: 0.4, cap: 0.5, distance: 1, counts: {}, roll: 0.3 })).toBeNull();
  });

  it("la altura nunca pasa del tope y crece con la distancia", () => {
    for (const a of Object.keys(ARCHETYPE_SPECS) as DecoArchetype[]) {
      for (const cap of [0.8, 1.5, 3, 6, 12]) {
        for (const roll of [0, 0.5, 0.99]) expect(archetypeHeight(a, cap, 10, roll)).toBeLessThanOrEqual(cap + 1e-9);
      }
    }
    expect(archetypeHeight("apartments", 20, 40, 0.5)).toBeGreaterThan(archetypeHeight("apartments", 20, 5, 0.5));
  });

  it("el frente es un lado que toca la calle (preferencia: los que ve la cámara)", () => {
    const interior = { minX: 0, maxX: 8, minZ: 0, maxZ: 6 };
    expect(facingSide({ minX: 0, maxX: 4, minZ: 0, maxZ: 6 }, interior)).toBe("+z");
    expect(facingSide({ minX: 4, maxX: 8, minZ: 0, maxZ: 3 }, interior)).toBe("+x");
    expect(facingSide({ minX: 2, maxX: 5, minZ: 0, maxZ: 3 }, interior)).toBe("-z");
    expect(shrinkSide({ minX: 0, maxX: 4, minZ: 0, maxZ: 6 }, "+z", 1)).toEqual({ minX: 0, maxX: 4, minZ: 0, maxZ: 5 });
  });
});

describe.each(CASES)("decoración de la ciudad: %s", (_name, input) => {
  const plan = buildCityPlan(input);
  const decor = planDecor(plan, input);
  const corners = intersectionCorners(plan.intersections);
  const roads = roadRects(plan);
  const hasBuildings = input.footprints.length > 0;

  it("es determinista", () => {
    expect(planDecor(plan, input)).toEqual(decor);
  });

  it("edificios de fondo variados, dentro de su solar y bajo la regla de la cámara (azotea incluida)", () => {
    const kinds = new Set(plan.deco.map((d) => d.archetype));
    expect(kinds.size).toBeGreaterThanOrEqual(8);
    const interiors = plan.blocks.filter((b) => b.kind === "buildings").map((b) => inset(b.rect, SIDEWALK_W));
    const bad: string[] = [];
    for (const d of plan.deco) {
      const inLot = d.rect.minX >= d.lot.minX - 1e-6 && d.rect.maxX <= d.lot.maxX + 1e-6 && d.rect.minZ >= d.lot.minZ - 1e-6 && d.rect.maxZ <= d.lot.maxZ + 1e-6;
      if (!inLot) bad.push(`${d.archetype} fuera de su solar`);
      if (!interiors.some((r) => d.lot.minX >= r.minX - 1e-6 && d.lot.maxX <= r.maxX + 1e-6 && d.lot.minZ >= r.minZ - 1e-6 && d.lot.maxZ <= r.maxZ + 1e-6)) bad.push("solar fuera de su manzana");
      if (d.roofExtra < 0) bad.push("roofExtra negativo");
      if (hasBuildings) {
        let dist = Infinity;
        for (const fp of input.footprints) dist = Math.min(dist, rectDistance(d.rect, fp));
        if (d.height + d.roofExtra > maxPropHeight(dist) + 1e-9) bad.push(`${d.archetype} demasiado alto (${(d.height + d.roofExtra).toFixed(2)} a ${dist.toFixed(2)})`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("mobiliario variado: paradas, bocas de riego, jardineras, guirnaldas…", () => {
    const kinds = new Set(decor.props.map((p) => p.kind));
    expect(kinds.size).toBeGreaterThanOrEqual(12);
    for (const k of ["busStop", "hydrant", "planter", "stringPole", "chessTable", "manhole", "flowerBed", "hedge"] as const) expect(kinds.has(k), k).toBe(true);
    // Mesas de picnic cuando el césped del parque da para ello.
    const lawn = plan.park?.lawn;
    if (lawn && (lawn.maxX - lawn.minX) * (lawn.maxZ - lawn.minZ) > 60) expect(kinds.has("picnicTable")).toBe(true);
    expect(decor.strings.length).toBeGreaterThanOrEqual(6);
  });

  it(`círculo de exclusión de ${KEEP_OUT_R} en cada esquina de cruce: libre de todo lo que coloca la decoración`, () => {
    const bad: string[] = [];
    for (const p of decor.props) {
      if (!keepOutClear(p.x, p.z, DECOR_SPECS[p.kind].radius, corners)) bad.push(`${p.kind}@${p.x.toFixed(2)},${p.z.toFixed(2)}`);
    }
    // También farolas, árboles, bancos, papeleras y balizas del plano.
    const spots = [
      ...plan.lamps.map((s) => ["farola", s.x, s.z, 0.12] as const),
      ...plan.trees.map((s) => ["árbol", s.x, s.z, 0.1] as const),
      ...plan.benches.map((s) => ["banco", s.x, s.z, 0.4] as const),
      ...plan.bins.map((s) => ["papelera", s.x, s.z, 0.12] as const),
      ...plan.bollards.map((s) => ["baliza", s.x, s.z, 0.08] as const),
    ];
    for (const [what, x, z, r] of spots) if (!keepOutClear(x, z, r, corners)) bad.push(`${what}@${x.toFixed(2)},${z.toFixed(2)}`);
    expect(bad).toEqual([]);
  });

  it("nada en calzada ni pasos de cebra (las alcantarillas, planas, en los carriles)", () => {
    const bad: string[] = [];
    for (const p of decor.props) {
      const onRoad = roads.some((r) => p.x > r.minX && p.x < r.maxX && p.z > r.minZ && p.z < r.maxZ);
      if (p.kind === "manhole") {
        if (!onRoad) bad.push("alcantarilla fuera de la calzada");
        if (plan.crosswalkStripes.some((s) => pointRectDistance(p.x, p.z, s) < DECOR_SPECS.manhole.radius)) bad.push("alcantarilla sobre un paso de cebra");
        continue;
      }
      if (onRoad) bad.push(`${p.kind} en calzada`);
      for (const r of roads) if (pointRectDistance(p.x, p.z, r) < DECOR_SPECS[p.kind].halfDepth - 1e-9) bad.push(`${p.kind} invade la calzada`);
    }
    expect(bad).toEqual([]);
  });

  it("sin pisar huellas ni puertas, sin tapar servidores y con los recorridos de peatones libres", () => {
    const bad: string[] = [];
    for (const p of decor.props) {
      const s = DECOR_SPECS[p.kind];
      if (hasBuildings) {
        const d = nearestFootprint(input, p.x, p.z);
        if (d <= s.radius) bad.push(`${p.kind} sobre una huella`);
        if (s.height > maxPropHeight(d - s.radius) + 1e-9) bad.push(`${p.kind} tapa un servidor`);
      }
      for (const en of input.entrances) if (Math.abs(p.x - en.streetX) < 0.9 + s.radius && Math.abs(p.z - en.streetZ) < 0.9 + s.radius) bad.push(`${p.kind} delante de una puerta`);
      for (const w of plan.entryWalks) if (pointRectDistance(p.x, p.z, w) < s.radius) bad.push(`${p.kind} en un acceso`);
      if (p.kind !== "manhole") {
        for (const loop of plan.walkLoops) if (distanceToRectEdge(p.x, p.z, loop.rect) < s.halfDepth + WALK_CLEARANCE - 1e-9) bad.push(`${p.kind} en el recorrido de los peatones`);
      }
    }
    for (const st of decor.strings) {
      for (const [x, z] of [[st.ax, st.az], [st.bx, st.bz]] as const) {
        if (hasBuildings && Math.max(st.ay, st.by) > maxPropHeight(nearestFootprint(input, x, z)) + 1e-9) bad.push("guirnalda que tapa");
      }
    }
    expect(bad).toEqual([]);
  });

  it("las piezas no se solapan entre sí ni con farolas, árboles y bancos", () => {
    const items = [
      ...decor.props.map((p) => ({ x: p.x, z: p.z, r: DECOR_SPECS[p.kind].radius })),
      ...plan.lamps.map((s) => ({ x: s.x, z: s.z, r: 0.12 })),
      ...plan.benches.map((s) => ({ x: s.x, z: s.z, r: 0.4 })),
    ];
    let overlaps = 0;
    for (let i = 0; i < decor.props.length; i++) {
      const a = items[i];
      if (!a) continue;
      for (let j = 0; j < items.length; j++) {
        if (j === i) continue;
        const b = items[j];
        if (b && Math.hypot(a.x - b.x, a.z - b.z) < a.r + b.r) overlaps++;
      }
    }
    expect(overlaps).toBe(0);
  });
});
