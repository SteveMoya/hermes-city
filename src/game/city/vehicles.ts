// Vehículos (S3 + T12): coches de vóxeles de 16 modelos y 12 marcas ficticias (cars/) que dan
// vueltas a las manzanas por el carril derecho (recorridos de streets.ts) y obedecen a los
// semáforos (traffic.ts): frenan ante el rojo en la línea de detención, hacen cola sin solaparse
// y arrancan en verde; quien ya está dentro del cruce lo despeja (traffic-logic.ts). Más coches
// aparcados. Un InstancedMesh por modelo (solo se reescriben matrices, sin reservas por frame)
// y superposiciones compartidas para faros, pilotos (que se avivan al frenar), destellos de
// policía/ambulancia/basuras (de noche) y el haz de los faros sobre el asfalto. Sin sombras
// proyectadas: el mapa de sombras no se rehace por el tráfico.
import * as THREE from "three";
import { seededRandom } from "../sprite-catalog";
import { CAR_MODELS, createCarMaterial, type BeaconColor, type CarModel } from "./cars";
import { EnvKit } from "./kit";
import { LoopPath, createPathPoint } from "./paths";
import { ROAD_Y, type CityPlan } from "./streets";
import { createBeamTexture } from "./textures";
import { buildTrafficSignals } from "./traffic";
import { loopStopPoints, resetStops, stepLoop, type LightReader, type LoopTraffic, type SimVehicle } from "./traffic-logic";

const HEAD_ON = new THREE.Color("#FFF4CF");
const HEAD_OFF = new THREE.Color("#D5DAE2");
const TAIL_ON = new THREE.Color("#FF2E2E");
const TAIL_OFF = new THREE.Color("#7A1F1F");
/** Freno: bien visible de día y aún más brillante de noche. */
const BRAKE_DAY = new THREE.Color("#FF3A30");
const BRAKE_NIGHT = new THREE.Color("#FF7A6E");
const BEACON: Readonly<Record<BeaconColor, { on: THREE.Color; off: THREE.Color }>> = {
  red: { on: new THREE.Color("#FF2A2A"), off: new THREE.Color("#7E2020") },
  blue: { on: new THREE.Color("#3D7BFF"), off: new THREE.Color("#22357A") },
  amber: { on: new THREE.Color("#FFB000"), off: new THREE.Color("#8A5A12") },
};
const BEAM_LEN = 1.7;
/** Segundos simulados antes del primer frame: colas ya formadas (y estado fijo con movimiento reducido). */
const WARMUP_S = 26;
/** Orden de aparición garantizado en las vueltas más cercanas: todos los modelos a la vista. */
const SHOWCASE = [
  "kanzen-cab",
  "voltra-pulse",
  "bravado-patrol",
  "pomme-bulle",
  "chispa-donas",
  "mistral-fulmine",
  "ironpine-ridge",
  "rescata-medic",
  "bravado-stallion",
  "hartwell-woodie",
  "verdi-recycle",
  "kanzen-nido",
  "bravado-mule",
  "pakko-express",
  "kanzen-sora",
];
/** Altura máxima en la vuelta de los servidores (salvo el autobús): no tapan los vestíbulos. */
const SERVER_LOOP_MAX_H = 0.8;

interface Vehicle {
  model: CarModel;
  /** Índice de la instancia dentro de la malla de su modelo. */
  slot: number;
  color: number;
  path: LoopPath | null;
  sim: SimVehicle | null;
  x: number;
  z: number;
  /** cos/−sin del rumbo (frente = +x local). */
  c: number;
  s2: number;
  /** Primer destello en la malla compartida (−1 si no tiene). */
  beacon: number;
  braking: boolean;
}

export interface VehicleSystem {
  update(dt: number): void;
  setNight(night: number): void;
}

/** Escribe en el buffer una caja girada sobre y (c = cos θ, s = sin θ) y escalada. */
function writeBox(array: Float32Array, i: number, px: number, py: number, pz: number, c: number, s: number, sx: number, sy: number, sz: number): void {
  const o = i * 16;
  array[o] = c * sx;
  array[o + 1] = 0;
  array[o + 2] = -s * sx;
  array[o + 3] = 0;
  array[o + 4] = 0;
  array[o + 5] = sy;
  array[o + 6] = 0;
  array[o + 7] = 0;
  array[o + 8] = s * sz;
  array[o + 9] = 0;
  array[o + 10] = c * sz;
  array[o + 11] = 0;
  array[o + 12] = px;
  array[o + 13] = py;
  array[o + 14] = pz;
  array[o + 15] = 1;
}

/** Pieza de un vehículo en coordenadas locales (frente = +x, y desde la calzada) → buffer. */
function writePart(array: Float32Array, i: number, v: Vehicle, lx: number, ly: number, lz: number, sx: number, sy: number, sz: number): void {
  const c = v.c;
  const s = v.s2;
  writeBox(array, i, v.x + lx * c + lz * s, ROAD_Y + ly, v.z - lx * s + lz * c, c, s, sx, sy, sz);
}

export function buildVehicles(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry): VehicleSystem {
  const random = seededRandom(0xca75);
  const signals = buildTrafficSignals(kit, plan, unitBox);
  const vehicles: Vehicle[] = [];
  const loops: LoopTraffic[] = [];
  const byId = new Map(CAR_MODELS.map((m) => [m.id, m] as const));
  const bus = byId.get("metrovia-city");
  const showcase: CarModel[] = [];
  for (const id of SHOWCASE) {
    const m = byId.get(id);
    if (m) showcase.push(m);
  }
  const weighted = CAR_MODELS.filter((m) => m.weight > 0);
  const totalWeight = weighted.reduce((a, m) => a + m.weight, 0);
  const pickWeighted = (list: readonly CarModel[], total: number, roll: number): CarModel => {
    let r = roll * total;
    for (const m of list) {
      r -= m.weight;
      if (r < 0) return m;
    }
    return list[list.length - 1] ?? CAR_MODELS[0] ?? showcaseFallback();
  };
  function showcaseFallback(): CarModel {
    const m = CAR_MODELS[0];
    if (!m) throw new Error("catálogo de coches vacío");
    return m;
  }
  const colorOf = (m: CarModel): number => m.palette[Math.floor(random() * m.palette.length)] ?? m.palette[0] ?? 0xffffff;
  const counts = new Map<CarModel, number>();
  const add = (model: CarModel, path: LoopPath | null, sim: SimVehicle | null, x: number, z: number, c: number, s2: number): void => {
    const slot = counts.get(model) ?? 0;
    counts.set(model, slot + 1);
    vehicles.push({ model, slot, color: colorOf(model), path, sim, x, z, c, s2, beacon: -1, braking: false });
  };

  // Tráfico: repartido en cada vuelta; el primero de la de servidores es el autobús.
  let next = 0;
  for (const loop of plan.vehicleLoops) {
    if (loop.vehicles <= 0) continue;
    const path = new LoopPath(loop.rect, loop.radius);
    const base = loop.serverLoop ? 1.5 : 1.75 + random() * 0.6;
    const offset = random() * path.length;
    const traffic: LoopTraffic = {
      length: path.length,
      stops: loopStopPoints(loop.rect, loop.radius, plan.intersections, signals.controlled),
      vehicles: [],
    };
    for (let k = 0; k < loop.vehicles; k++) {
      let model: CarModel;
      if (loop.serverLoop && k === 0 && path.length > 30 && bus) model = bus;
      else {
        const fits = (m: CarModel): boolean => !loop.serverLoop || m.height <= SERVER_LOOP_MAX_H;
        const candidate = next < showcase.length ? showcase[next] : undefined;
        if (candidate && fits(candidate)) {
          model = candidate;
          next++;
        } else {
          model = pickWeighted(weighted, totalWeight, random());
          for (let tries = 0; tries < 8 && !fits(model); tries++) model = pickWeighted(weighted, totalWeight, random());
          if (!fits(model)) model = showcase[1] ?? model;
        }
      }
      const sim: SimVehicle = {
        s: (offset + (k * path.length) / loop.vehicles) % path.length,
        v: base,
        cruise: base * (0.92 + random() * 0.16),
        half: model.length / 2,
        stop: -1,
        go: false,
        braking: false,
      };
      traffic.vehicles.push(sim);
      add(model, path, sim, 0, 0, 1, 0);
    }
    // El orden de la vuelta (por s creciente) define quién va delante de quién.
    traffic.vehicles.sort((a, b) => a.s - b.s);
    resetStops(traffic);
    loops.push(traffic);
  }
  const moving = vehicles.length;
  // Aparcados (estáticos, luces apagadas).
  const parkable = CAR_MODELS.filter((m) => m.parkable && m.weight > 0);
  const parkWeight = parkable.reduce((a, m) => a + m.weight, 0);
  for (const stall of plan.parking?.stalls ?? []) {
    if (!stall.occupied) continue;
    const model = pickWeighted(parkable, parkWeight, seededRandom(stall.seed)());
    add(model, null, null, stall.x, stall.z, Math.cos(stall.rotation), Math.sin(stall.rotation));
  }
  const n = vehicles.length;

  // Mallas: una por modelo presente.
  const car = createCarMaterial(kit);
  const meshes = new Map<CarModel, THREE.InstancedMesh>();
  for (const [model, count] of counts) {
    const mesh = kit.instanced(kit.geometry(model.geometry()), car.material, count, { receiveShadow: false, name: `car:${model.id}` });
    meshes.set(model, mesh);
  }
  const lightMat = kit.material(new THREE.MeshBasicMaterial({ color: "#FFFFFF", toneMapped: false }), "none");
  const beaconCount = vehicles.reduce((a, v) => a + v.model.beacons.length, 0);
  const beamTex = kit.texture(createBeamTexture());
  const beamMat = kit.material(
    new THREE.MeshBasicMaterial({ map: beamTex, color: "#FFE7B0", transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }),
    "none",
  );
  const opts = { receiveShadow: false };
  const heads = kit.instanced(unitBox, lightMat, n * 2, { ...opts, name: "vehicle-headlights" });
  const tails = kit.instanced(unitBox, lightMat, n * 2, { ...opts, name: "vehicle-taillights" });
  const beacons = kit.instanced(unitBox, lightMat, Math.max(1, beaconCount), { ...opts, name: "vehicle-beacons" });
  beacons.count = beaconCount;
  const beams = kit.instanced(kit.geometry(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2)), beamMat, moving, { ...opts, name: "vehicle-beams" });
  beams.renderOrder = 1;
  const all: THREE.InstancedMesh[] = [...meshes.values(), heads, tails, beacons, beams];
  for (const m of all) {
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // Se mueven por toda la ciudad: sin culling por la esfera calculada en reposo.
    m.frustumCulled = false;
  }
  const color = new THREE.Color();
  let b = 0;
  for (const v of vehicles) {
    const mesh = meshes.get(v.model);
    if (mesh) mesh.setColorAt(v.slot, color.setHex(v.color));
    if (v.model.beacons.length > 0) {
      v.beacon = b;
      for (let k = 0; k < v.model.beacons.length; k++) {
        const spec = v.model.beacons[k];
        if (spec) beacons.setColorAt(b + k, BEACON[spec.color].off);
      }
      b += v.model.beacons.length;
    }
  }
  for (const m of meshes.values()) if (m.instanceColor) m.instanceColor.needsUpdate = true;

  // Matrices (sin reservas: arrays tipados de cada malla).
  const point = createPathPoint();
  const place = (v: Vehicle): void => {
    if (!v.path || !v.sim) return;
    v.path.pointAt(v.sim.s, point);
    v.x = point.x;
    v.z = point.z;
    // Frente = +x local: rumbo (dx, dz) → cos θ = dx, sin θ = −dz.
    v.c = point.dx;
    v.s2 = -point.dz;
  };
  const writeVehicle = (v: Vehicle, i: number): void => {
    const mesh = meshes.get(v.model);
    if (!mesh) return;
    const m = v.model;
    writePart(mesh.instanceMatrix.array as Float32Array, v.slot, v, 0, 0, 0, 1, 1, 1);
    const H = heads.instanceMatrix.array as Float32Array;
    const T = tails.instanceMatrix.array as Float32Array;
    const hl = m.head;
    const tl = m.tail;
    writePart(H, i * 2, v, hl.x + 0.012, hl.y, hl.z, 0.024, hl.h, hl.w);
    writePart(H, i * 2 + 1, v, hl.x + 0.012, hl.y, -hl.z, 0.024, hl.h, hl.w);
    writePart(T, i * 2, v, tl.x - 0.012, tl.y, tl.z, 0.024, tl.h, tl.w);
    writePart(T, i * 2 + 1, v, tl.x - 0.012, tl.y, -tl.z, 0.024, tl.h, tl.w);
    if (v.beacon >= 0) {
      const Bc = beacons.instanceMatrix.array as Float32Array;
      for (let k = 0; k < m.beacons.length; k++) {
        const s = m.beacons[k];
        if (s) writePart(Bc, v.beacon + k, v, s.x, s.y, s.z, s.sx, s.sy, s.sz);
      }
    }
    if (i < moving) writePart(beams.instanceMatrix.array as Float32Array, i, v, m.length / 2 + BEAM_LEN / 2, 0.006, 0, BEAM_LEN, 1, m.width + 0.35);
  };
  const flush = (): void => {
    for (let k = 0; k < all.length; k++) {
      const mesh = all[k];
      if (mesh) mesh.instanceMatrix.needsUpdate = true;
    }
  };

  let night = 0;
  let clock = 0;
  const tailColor = (braking: boolean): THREE.Color =>
    braking ? color.copy(BRAKE_DAY).lerp(BRAKE_NIGHT, night) : color.copy(TAIL_OFF).lerp(TAIL_ON, night);
  const paintTails = (force: boolean): boolean => {
    let dirty = false;
    for (let i = 0; i < moving; i++) {
      const v = vehicles[i];
      if (!v?.sim) continue;
      const braking = v.sim.braking;
      if (!force && braking === v.braking) continue;
      v.braking = braking;
      tails.setColorAt(i * 2, tailColor(braking));
      tails.setColorAt(i * 2 + 1, tailColor(braking));
      dirty = true;
    }
    if (dirty && tails.instanceColor) tails.instanceColor.needsUpdate = true;
    return dirty;
  };
  /** Destellos: de noche alternan (rojo/azul a contratiempo); de día, ópticas apagadas. */
  let flashState = -1;
  const paintBeacons = (): void => {
    if (beaconCount === 0) return;
    const state = night > 0.15 ? Math.floor(clock * 5) % 2 : -1;
    if (state === flashState) return;
    flashState = state;
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (!v || v.beacon < 0) continue;
      const specs = v.model.beacons;
      for (let k = 0; k < specs.length; k++) {
        const s = specs[k];
        if (!s) continue;
        // Rojo y ámbar en un tiempo, azul en el otro.
        const lit = state >= 0 && (s.color === "blue" ? state === 1 : state === 0);
        beacons.setColorAt(v.beacon + k, lit ? BEACON[s.color].on : BEACON[s.color].off);
      }
    }
    if (beacons.instanceColor) beacons.instanceColor.needsUpdate = true;
  };
  const light: LightReader = (intersection, axis) => signals.light(intersection, axis);

  const simulate = (dt: number): void => {
    signals.update(dt);
    for (let k = 0; k < loops.length; k++) {
      const loop = loops[k];
      if (loop) stepLoop(loop, dt, light);
    }
  };

  // Precalentamiento: colas formadas ante los rojos desde el primer frame.
  for (let t = 0; t < WARMUP_S; t += 1 / 20) simulate(1 / 20);
  for (let i = 0; i < n; i++) {
    const v = vehicles[i];
    if (!v) continue;
    place(v);
    writeVehicle(v, i);
  }
  flush();
  for (let i = 0; i < n * 2; i++) {
    heads.setColorAt(i, HEAD_OFF);
    tails.setColorAt(i, TAIL_OFF);
  }
  paintTails(true);
  paintBeacons();

  let lastNight = -1;
  return {
    update(dt: number) {
      clock += dt;
      simulate(dt);
      for (let i = 0; i < moving; i++) {
        const v = vehicles[i];
        if (!v) continue;
        place(v);
        writeVehicle(v, i);
      }
      flush();
      paintTails(false);
      paintBeacons();
    },
    setNight(value: number) {
      // Solo si cambia de forma apreciable (o llega a los extremos): no se resube el color cada frame.
      const atEnd = (value === 0 || value === 1) && value !== lastNight;
      if (Math.abs(value - lastNight) < 0.01 && !atEnd) return;
      lastNight = value;
      night = value;
      for (let i = 0; i < moving * 2; i++) heads.setColorAt(i, color.copy(HEAD_OFF).lerp(HEAD_ON, night));
      if (heads.instanceColor) heads.instanceColor.needsUpdate = true;
      paintTails(true);
      flashState = -2;
      paintBeacons();
      beamMat.opacity = 0.42 * night;
      beams.visible = night > 0.01;
      car.glow.value = night;
      signals.setNight(night);
    },
  };
}
