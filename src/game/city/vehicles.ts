// Vehículos (S3): coches, taxis, furgonetas y un autobús que dan vueltas a las manzanas por el
// carril derecho (recorridos de streets.ts: nunca pisan aceras, edificios ni el parque), más
// coches aparcados. Cada pieza es un InstancedMesh: ~8 draw calls para todo el tráfico. Las
// matrices se escriben directamente en el buffer (sin reservas por frame). Sin sombras
// proyectadas: el mapa de sombras no se rehace por el tráfico. Faros y pilotos se encienden con
// la noche, con un haz falso sobre el asfalto.
import * as THREE from "three";
import { seededRandom } from "../sprite-catalog";
import { EnvKit } from "./kit";
import { LoopPath, createPathPoint } from "./paths";
import { ROAD_Y, type CityPlan } from "./streets";
import { createBeamTexture } from "./textures";

type VehicleType = "car" | "taxi" | "van" | "bus";

interface VehicleSpec {
  length: number;
  width: number;
  /** Carrocería: base y altura. */
  bodyY: number;
  bodyH: number;
  /** Cabina/vidrio: desplazamiento x (centro), largo, base y altura. */
  glassX: number;
  glassL: number;
  glassY: number;
  glassH: number;
  /** Altura de faros y pilotos. */
  lightY: number;
}

const SPECS: Readonly<Record<VehicleType, VehicleSpec>> = {
  car: { length: 1.25, width: 0.62, bodyY: 0.1, bodyH: 0.28, glassX: -0.06, glassL: 0.66, glassY: 0.38, glassH: 0.22, lightY: 0.27 },
  taxi: { length: 1.25, width: 0.62, bodyY: 0.1, bodyH: 0.28, glassX: -0.06, glassL: 0.66, glassY: 0.38, glassH: 0.22, lightY: 0.27 },
  van: { length: 1.45, width: 0.66, bodyY: 0.1, bodyH: 0.62, glassX: 0.44, glassL: 0.5, glassY: 0.47, glassH: 0.22, lightY: 0.3 },
  bus: { length: 3.0, width: 0.78, bodyY: 0.12, bodyH: 0.9, glassX: 0.05, glassL: 2.75, glassY: 0.58, glassH: 0.3, lightY: 0.32 },
};

const CAR_COLORS = [0xe5e7eb, 0x1f2937, 0x9ca3af, 0xb91c1c, 0x1d4ed8, 0x047857, 0x7c3aed, 0x0f766e, 0xd97706, 0x334155];
const VAN_COLORS = [0xf3f4f6, 0x0ea5e9, 0x64748b];
const TAXI_COLOR = 0xfacc15;
const BUS_COLOR = 0xf97316;

const HEAD_ON = new THREE.Color("#FFF4CF");
const HEAD_OFF = new THREE.Color("#D5DAE2");
const TAIL_ON = new THREE.Color("#FF2E2E");
const TAIL_OFF = new THREE.Color("#6B1D1D");
const BEAM_LEN = 1.7;

interface Vehicle {
  type: VehicleType;
  spec: VehicleSpec;
  color: number;
  /** null = aparcado (matriz fija). */
  path: LoopPath | null;
  s: number;
  speed: number;
  x: number;
  z: number;
  /** cos/−sin del rumbo (frente = +x local). */
  c: number;
  s2: number;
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
  const vehicles: Vehicle[] = [];
  const pick = <T,>(list: readonly T[], fallback: T): T => list[Math.floor(random() * list.length)] ?? fallback;

  // Tráfico: vehículos repartidos a partes iguales en cada vuelta (misma velocidad: no se alcanzan).
  for (const loop of plan.vehicleLoops) {
    if (loop.vehicles <= 0) continue;
    const path = new LoopPath(loop.rect, loop.radius);
    const speed = loop.serverLoop ? 1.5 : 1.7 + random() * 0.7;
    const offset = random() * path.length;
    for (let k = 0; k < loop.vehicles; k++) {
      let type: VehicleType;
      if (loop.serverLoop && k === 0 && path.length > 30) type = "bus";
      else {
        const roll = random();
        type = roll < 0.58 ? "car" : roll < 0.8 ? "taxi" : "van";
      }
      const color = type === "bus" ? BUS_COLOR : type === "taxi" ? TAXI_COLOR : type === "van" ? pick(VAN_COLORS, 0xf3f4f6) : pick(CAR_COLORS, 0xe5e7eb);
      vehicles.push({ type, spec: SPECS[type], color, path, s: offset + (k * path.length) / loop.vehicles, speed, x: 0, z: 0, c: 1, s2: 0 });
    }
  }
  const moving = vehicles.length;
  // Aparcados (estáticos, luces apagadas).
  for (const stall of plan.parking?.stalls ?? []) {
    if (!stall.occupied) continue;
    const r = seededRandom(stall.seed)();
    const type: VehicleType = r < 0.8 ? "car" : "van";
    const color = type === "van" ? pick(VAN_COLORS, 0xf3f4f6) : pick(CAR_COLORS, 0xe5e7eb);
    vehicles.push({ type, spec: SPECS[type], color, path: null, s: 0, speed: 0, x: stall.x, z: stall.z, c: Math.cos(stall.rotation), s2: Math.sin(stall.rotation) });
  }

  const n = vehicles.length;
  const taxis = vehicles.filter((v) => v.type === "taxi").length;
  const bodyMat = kit.lambert("#FFFFFF");
  const glassMat = kit.lambert("#243044", { emissive: "#9CC2EA", emissiveIntensity: 0 });
  const wheelMat = kit.lambert("#14171C");
  // Luces: sin gradación nocturna (de noche son lo que más brilla).
  const lightMat = kit.material(new THREE.MeshBasicMaterial({ color: "#FFFFFF", toneMapped: false }), "none");
  const signMat = kit.material(new THREE.MeshBasicMaterial({ color: "#FFF7D6", toneMapped: false }), "none");
  const beamTex = kit.texture(createBeamTexture());
  const beamMat = kit.material(
    new THREE.MeshBasicMaterial({ map: beamTex, color: "#FFE7B0", transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }),
    "none",
  );
  const opts = { receiveShadow: false };
  const bodies = kit.instanced(unitBox, bodyMat, n, { ...opts, name: "vehicle-bodies" });
  const glass = kit.instanced(unitBox, glassMat, n, { ...opts, name: "vehicle-glass" });
  const wheels = kit.instanced(unitBox, wheelMat, n * 4, { ...opts, name: "vehicle-wheels" });
  const heads = kit.instanced(unitBox, lightMat, n * 2, { ...opts, name: "vehicle-headlights" });
  const tails = kit.instanced(unitBox, lightMat, n * 2, { ...opts, name: "vehicle-taillights" });
  const signs = kit.instanced(unitBox, signMat, Math.max(1, taxis), { ...opts, name: "taxi-signs" });
  const beams = kit.instanced(kit.geometry(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2)), beamMat, moving, { ...opts, name: "vehicle-beams" });
  beams.renderOrder = 1;
  const meshes = [bodies, glass, wheels, heads, tails, signs, beams];
  for (const m of meshes) {
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // Se mueven por toda la ciudad: sin culling por la esfera calculada en reposo.
    m.frustumCulled = false;
  }
  const color = new THREE.Color();
  vehicles.forEach((v, i) => bodies.setColorAt(i, color.setHex(v.color)));
  for (let i = 0; i < n * 2; i++) {
    heads.setColorAt(i, HEAD_OFF);
    tails.setColorAt(i, TAIL_OFF);
  }
  signs.count = taxis;

  const point = createPathPoint();
  const write = (): void => {
    const B = bodies.instanceMatrix.array as Float32Array;
    const G = glass.instanceMatrix.array as Float32Array;
    const W = wheels.instanceMatrix.array as Float32Array;
    const H = heads.instanceMatrix.array as Float32Array;
    const T = tails.instanceMatrix.array as Float32Array;
    const S = signs.instanceMatrix.array as Float32Array;
    const Bm = beams.instanceMatrix.array as Float32Array;
    let iSign = 0;
    for (let i = 0; i < n; i++) {
      const v = vehicles[i];
      if (!v) continue;
      const sp = v.spec;
      writePart(B, i, v, 0, sp.bodyY + sp.bodyH / 2, 0, sp.length, sp.bodyH, sp.width);
      const gw = v.type === "car" || v.type === "taxi" ? sp.width * 0.9 : sp.width + 0.01;
      writePart(G, i, v, sp.glassX, sp.glassY + sp.glassH / 2, 0, sp.glassL, sp.glassH, gw);
      const ax = sp.length / 2 - (v.type === "bus" ? 0.45 : 0.26);
      const az = sp.width / 2 - 0.03;
      writePart(W, i * 4, v, ax, 0.11, az, 0.22, 0.22, 0.08);
      writePart(W, i * 4 + 1, v, ax, 0.11, -az, 0.22, 0.22, 0.08);
      writePart(W, i * 4 + 2, v, -ax, 0.11, az, 0.22, 0.22, 0.08);
      writePart(W, i * 4 + 3, v, -ax, 0.11, -az, 0.22, 0.22, 0.08);
      const lz = sp.width / 2 - 0.1;
      const fx = sp.length / 2 + 0.005;
      writePart(H, i * 2, v, fx, sp.lightY, lz, 0.03, 0.06, 0.11);
      writePart(H, i * 2 + 1, v, fx, sp.lightY, -lz, 0.03, 0.06, 0.11);
      writePart(T, i * 2, v, -fx, sp.lightY, lz, 0.03, 0.06, 0.1);
      writePart(T, i * 2 + 1, v, -fx, sp.lightY, -lz, 0.03, 0.06, 0.1);
      if (v.type === "taxi") writePart(S, iSign++, v, sp.glassX, sp.glassY + sp.glassH + 0.04, 0, 0.12, 0.08, 0.22);
      if (i < moving) writePart(Bm, i, v, sp.length / 2 + BEAM_LEN / 2, 0.006, 0, BEAM_LEN, 1, sp.width + 0.35);
    }
    for (let m = 0; m < meshes.length; m++) {
      const mesh = meshes[m];
      if (mesh) mesh.instanceMatrix.needsUpdate = true;
    }
  };

  const place = (v: Vehicle): void => {
    if (!v.path) return;
    v.path.pointAt(v.s, point);
    v.x = point.x;
    v.z = point.z;
    // Frente = +x local: rumbo (dx, dz) → cos θ = dx, sin θ = −dz.
    v.c = point.dx;
    v.s2 = -point.dz;
  };
  for (const v of vehicles) place(v);
  write();
  if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;

  let lastNight = -1;
  return {
    update(dt: number) {
      for (let i = 0; i < moving; i++) {
        const v = vehicles[i];
        if (!v) continue;
        v.s += v.speed * dt;
        place(v);
      }
      write();
    },
    setNight(night: number) {
      // Solo si cambia de forma apreciable (o llega a los extremos): no se resube el color cada frame.
      const atEnd = (night === 0 || night === 1) && night !== lastNight;
      if (Math.abs(night - lastNight) < 0.01 && !atEnd) return;
      lastNight = night;
      for (let i = 0; i < moving * 2; i++) {
        heads.setColorAt(i, color.copy(HEAD_OFF).lerp(HEAD_ON, night));
        tails.setColorAt(i, color.copy(TAIL_OFF).lerp(TAIL_ON, night));
      }
      if (heads.instanceColor) heads.instanceColor.needsUpdate = true;
      if (tails.instanceColor) tails.instanceColor.needsUpdate = true;
      beamMat.opacity = 0.42 * night;
      beams.visible = night > 0.01;
      glassMat.emissiveIntensity = 0.28 * night;
    },
  };
}
