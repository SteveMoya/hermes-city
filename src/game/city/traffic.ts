// Semáforos (T12, "Coloca semáforos en el mundo"): postes de vóxeles en la acera, junto a cada
// esquina de los cruces regulados (los que tienen pasos de cebra), con una cabeza de tres luces
// que mira al tráfico que llega por el carril cercano, y líneas de detención pintadas antes del
// paso de cebra. Cada cruce tiene su controlador de fases con desfase de onda verde
// (traffic-logic.ts); la luz activa brilla (MeshBasic sin tone mapping) y las otras quedan
// tenues; de noche un halo aditivo la hace resplandecer. Todo instanciado: 5 draw calls.
// Sin sombras proyectadas ni picking.
import * as THREE from "three";
import { VoxelModel } from "./cars/voxel";
import { EnvKit } from "./kit";
import { ROAD_Y, SERVER_BACK, SERVER_FRONT, SERVER_SIDE, maxPropHeight, pointRectDistance, type CityPlan } from "./streets";
import {
  STOP_LINE_SETBACK,
  controlledIntersections,
  lightFor,
  phaseAt,
  signalOffset,
  signalPoles,
  type SignalAxis,
  type SignalLight,
  type SignalPhase,
  type SignalPole,
} from "./traffic-logic";

/** Altura del poste hasta la base de la cabeza (si el límite de altura lo permite). */
const POST_H = 0.98;
/** Cabeza: 6,6 vóxeles de alto (≈ 0,53). */
const HEAD_H = 6.6 * 0.08;
const MIN_POST_H = 0.32;
/** Centro de cada lámpara en la cabeza (vóxeles desde su base) y lado. */
const LAMP_Y = [5.2, 3.3, 1.4] as const;
const LAMP_SIZE = 0.12;
const LAMP_X = 0.95 * 0.08;
const HALO_SIZE = 0.36;
/**
 * Sin halo junto a la manzana de servidores: se confundiría con las balizas de salud de los
 * edificios (orbes de color sobre el ascensor) y se vería a través de sus fachadas de cristal.
 */
const HALO_CLEARANCE = 3.4;

const COLORS = {
  red: { on: new THREE.Color("#FF3B2F"), off: new THREE.Color("#4A1B18") },
  amber: { on: new THREE.Color("#FFB21E"), off: new THREE.Color("#4D3913") },
  green: { on: new THREE.Color("#33F07A"), off: new THREE.Color("#143E26") },
} as const;
const BLACK = new THREE.Color(0, 0, 0);
const LAMP_ORDER: readonly ("red" | "amber" | "green")[] = ["red", "amber", "green"];

export interface TrafficSignals {
  /** Cruces regulados (por índice de plan.intersections). */
  readonly controlled: readonly boolean[];
  /** Avanza el reloj de los semáforos y actualiza las lámparas si alguna fase cambió. */
  update(dt: number): void;
  /** Luz de un cruce para un eje (verde si el cruce no está regulado). */
  light(intersection: number, axis: SignalAxis): SignalLight;
  setNight(night: number): void;
}

/** Cabeza de semáforo (frente = +x local, base en y = 0): carcasa, placa con borde, viseras. */
function headModel(): THREE.BufferGeometry {
  const m = new VoxelModel();
  m.box(-0.75, -0.45, -0.2, 6.8, -1.75, 1.75, "yellow");
  m.box(-0.8, -0.4, 0.05, 6.55, -1.5, 1.5, "black");
  m.box(-0.45, 0.9, 0.2, 6.4, -1.1, 1.1, "trim");
  for (const y of LAMP_Y) {
    m.box(0.9, 1.75, y + 0.8, y + 1.0, -0.95, 0.95, "black");
    m.pair(0.9, 1.6, y - 0.6, y + 0.8, 0.85, 0.95, "black");
  }
  // Remate superior y abrazadera al poste (por detrás).
  m.box(-0.5, 0.95, 6.4, 6.75, -1.15, 1.15, "trim");
  m.box(-1.4, -0.7, 2.6, 3.8, -0.35, 0.35, "grey");
  return m.build();
}

/** Textura de halo: degradado radial blanco → transparente. */
function haloTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D no disponible");
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.25, "rgba(255,255,255,0.55)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpP = new THREE.Vector3();
const tmpS = new THREE.Vector3();
const tmpC = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

function put(mesh: THREE.InstancedMesh, i: number, x: number, y: number, z: number, rotY: number, sx: number, sy: number, sz: number): void {
  tmpQ.setFromAxisAngle(UP, rotY);
  tmpP.set(x, y, z);
  tmpS.set(sx, sy, sz);
  tmpM.compose(tmpP, tmpQ, tmpS);
  mesh.setMatrixAt(i, tmpM);
}

export function buildTrafficSignals(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry): TrafficSignals {
  const controlled = controlledIntersections(
    plan.intersections,
    plan.crosswalkStripes,
    plan.blocks.map((b) => b.rect),
  );
  const poles: SignalPole[] = signalPoles(plan.intersections, controlled);
  // Límite de altura junto a los servidores (la unión de huellas está dentro de la manzana).
  const sb = plan.serverBlock.rect;
  const bounds = { minX: sb.minX + SERVER_SIDE, maxX: sb.maxX - SERVER_SIDE, minZ: sb.minZ + SERVER_BACK, maxZ: sb.maxZ - SERVER_FRONT };
  const posts: { pole: SignalPole; postH: number; halo: boolean }[] = [];
  for (const pole of poles) {
    const limit = maxPropHeight(pointRectDistance(pole.x, pole.z, bounds) - 0.1);
    const postH = Math.min(POST_H, limit - HEAD_H);
    posts.push({ pole, postH: Math.max(MIN_POST_H, postH), halo: pointRectDistance(pole.x, pole.z, sb) > HALO_CLEARANCE });
  }
  const n = posts.length;

  const postMat = kit.lambert("#3A4350");
  const headMat = kit.lambert("#FFFFFF", { vertexColors: true });
  const lampMat = kit.material(new THREE.MeshBasicMaterial({ color: "#FFFFFF", toneMapped: false }), "none");
  const haloMat = kit.material(
    new THREE.MeshBasicMaterial({ map: kit.texture(haloTexture()), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
    "none",
  );
  const markMat = kit.lambert("#E8EAEE");
  const opts = { receiveShadow: false };
  const postMesh = kit.instanced(unitBox, postMat, n * 2, { ...opts, name: "signal-posts" });
  const headMesh = kit.instanced(kit.geometry(headModel()), headMat, n, { ...opts, name: "signal-heads" });
  const lampMesh = kit.instanced(unitBox, lampMat, n * 3, { ...opts, name: "signal-lamps" });
  const haloGeo = kit.geometry(new THREE.PlaneGeometry(1, 1).rotateY(Math.PI / 2));
  const haloMesh = kit.instanced(haloGeo, haloMat, n * 3, { ...opts, name: "signal-halos" });
  haloMesh.renderOrder = 1;

  posts.forEach(({ pole, postH }, i) => {
    const rot = Math.atan2(-pole.faceZ, pole.faceX);
    // Zócalo y poste.
    put(postMesh, i * 2, pole.x, 0.03, pole.z, 0, 0.16, 0.06, 0.16);
    put(postMesh, i * 2 + 1, pole.x, postH / 2, pole.z, 0, 0.075, postH, 0.075);
    // Cabeza: algo adelantada hacia el tráfico, sobre el poste.
    const hx = pole.x + pole.faceX * 0.1;
    const hz = pole.z + pole.faceZ * 0.1;
    put(headMesh, i, hx, postH, hz, rot, 1, 1, 1);
    for (let k = 0; k < 3; k++) {
      const ly = postH + (LAMP_Y[k] ?? 0) * 0.08;
      const lx = hx + pole.faceX * LAMP_X;
      const lz = hz + pole.faceZ * LAMP_X;
      put(lampMesh, i * 3 + k, lx, ly, lz, rot, 0.03, LAMP_SIZE, LAMP_SIZE);
      put(haloMesh, i * 3 + k, lx + pole.faceX * 0.03, ly, lz + pole.faceZ * 0.03, rot, 1, HALO_SIZE, HALO_SIZE);
      lampMesh.setColorAt(i * 3 + k, COLORS[LAMP_ORDER[k] ?? "red"].off);
      haloMesh.setColorAt(i * 3 + k, BLACK);
    }
  });
  for (const m of [postMesh, headMesh, lampMesh, haloMesh]) {
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    m.computeBoundingBox();
    m.computeBoundingSphere();
  }

  // Líneas de detención en el carril de llegada de cada brazo regulado.
  const marks: { x0: number; x1: number; z0: number; z1: number }[] = [];
  const bar = 0.11;
  plan.intersections.forEach((r, i) => {
    if (!controlled[i]) return;
    const cx = (r.minX + r.maxX) / 2;
    const cz = (r.minZ + r.maxZ) / 2;
    const s = STOP_LINE_SETBACK;
    // Hacia −x (carril −z), hacia +x (carril +z), hacia −z (carril +x), hacia +z (carril −x).
    marks.push({ x0: r.maxX + s - bar / 2, x1: r.maxX + s + bar / 2, z0: r.minZ + 0.1, z1: cz - 0.06 });
    marks.push({ x0: r.minX - s - bar / 2, x1: r.minX - s + bar / 2, z0: cz + 0.06, z1: r.maxZ - 0.1 });
    marks.push({ x0: cx + 0.06, x1: r.maxX - 0.1, z0: r.maxZ + s - bar / 2, z1: r.maxZ + s + bar / 2 });
    marks.push({ x0: r.minX + 0.1, x1: cx - 0.06, z0: r.minZ - s - bar / 2, z1: r.minZ - s + bar / 2 });
  });
  const markMesh = kit.instanced(unitBox, markMat, marks.length, { name: "stop-lines" });
  marks.forEach((mk, i) => put(markMesh, i, (mk.x0 + mk.x1) / 2, ROAD_Y + 0.0035, (mk.z0 + mk.z1) / 2, 0, mk.x1 - mk.x0, 0.004, mk.z1 - mk.z0));
  markMesh.instanceMatrix.needsUpdate = true;
  markMesh.computeBoundingBox();
  markMesh.computeBoundingSphere();

  // Controladores: fase cacheada por cruce y primer poste de cada uno.
  const offsets = plan.intersections.map((r) => signalOffset((r.minX + r.maxX) / 2, (r.minZ + r.maxZ) / 2));
  const phases: (SignalPhase | null)[] = plan.intersections.map(() => null);
  const firstPole: number[] = plan.intersections.map(() => -1);
  posts.forEach(({ pole }, i) => {
    if ((firstPole[pole.intersection] ?? -1) < 0) firstPole[pole.intersection] = i;
  });
  let time = 0;
  let night = 0;

  const paint = (i: number): boolean => {
    const ph = phases[i];
    const p0 = firstPole[i] ?? -1;
    if (!ph || p0 < 0) return false;
    for (let p = p0; p < p0 + 4 && p < n; p++) {
      const post = posts[p];
      if (!post) continue;
      const pole = post.pole;
      const l = lightFor(ph, pole.axis);
      for (let k = 0; k < 3; k++) {
        const name = LAMP_ORDER[k] ?? "red";
        const on = name === l;
        const c = COLORS[name];
        lampMesh.setColorAt(p * 3 + k, on ? c.on : c.off);
        // Halo solo al anochecer (de día la lámpara ya se lee y un halo parece un orbe flotante).
        const glow = post.halo && night > 0.2 ? (0.7 * (night - 0.2)) / 0.8 : 0;
        haloMesh.setColorAt(p * 3 + k, on && glow > 0 ? tmpC.copy(c.on).multiplyScalar(glow) : BLACK);
      }
    }
    return true;
  };

  const refresh = (force: boolean): void => {
    let dirty = false;
    for (let i = 0; i < phases.length; i++) {
      if (!controlled[i]) continue;
      const ph = phaseAt(time + (offsets[i] ?? 0));
      if (!force && ph === phases[i]) continue;
      phases[i] = ph;
      if (paint(i)) dirty = true;
    }
    if (dirty) {
      if (lampMesh.instanceColor) lampMesh.instanceColor.needsUpdate = true;
      if (haloMesh.instanceColor) haloMesh.instanceColor.needsUpdate = true;
    }
  };
  refresh(true);

  return {
    controlled,
    update(dt: number) {
      time += dt;
      refresh(false);
    },
    light(intersection: number, axis: SignalAxis): SignalLight {
      const ph = controlled[intersection] ? phases[intersection] : null;
      return ph ? lightFor(ph, axis) : "green";
    },
    setNight(value: number) {
      night = value;
      refresh(true);
    },
  };
}
