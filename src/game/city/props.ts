// Elementos estáticos de la ciudad: edificios de fondo por arquetipo (decor/buildings.ts),
// árboles de cuatro especies, farolas y balizas con halo y charco de luz (sin PointLights),
// bancos, papeleras, fuente (decor/fountain.ts), parque infantil, estatua y quiosco.
// Todo instanciado o fusionado en pocas mallas: los detalles estáticos van a constructores de
// geometría fusionada con colores de vértice (un draw call por material). Los edificios de fondo
// y los árboles proyectan sombra (estáticos: el mapa de sombras solo se rehace con el sol).
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { buildDecoBuildings } from "./decor/buildings";
import { buildFountain } from "./decor/fountain";
import { MergeBuilder } from "./decor/merge";
import type { DecorPlan } from "./decor/placement";
import { buildStreetDecor } from "./decor/street";
import { EnvKit, finishInstances, setInstance, setInstanceColor, varyColor } from "./kit";
import { BOLLARD_H, LAMP_H, type CityPlan, type TreeSpecies } from "./streets";
import { createPoolTexture } from "./textures";

const CANOPY_COLORS: Readonly<Record<TreeSpecies, readonly string[]>> = {
  round: ["#3E8E4F", "#4C9A52", "#367F46", "#5AA45A"],
  conifer: ["#2C6B45", "#285F3E", "#33774C"],
  poplar: ["#4E9A4A", "#5FA857", "#468F45"],
  palm: ["#4FA25A", "#5BB062", "#459650"],
};

const LAMP_ON = new THREE.Color("#FFD9A0");
const BOLLARD_ON = new THREE.Color("#CFE6FF");

export interface PropsHandle {
  /** 0 = día, 1 = noche: farolas, halos, ventanas de fondo y agua de la fuente. */
  setNight(night: number): void;
  /** Animación del surtidor (solo con movimiento). */
  update(elapsed: number): void;
  /** Pose estática del surtidor (movimiento reducido). */
  rest(): void;
}

export function buildProps(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry, decor: DecorPlan | null = null): PropsHandle {
  // Geometría fusionada compartida: cuerpos y detalles de los edificios de fondo (gradación
  // nocturna suave), mobiliario estático (gradación del entorno) y rótulos/bombillas ("glow").
  const buildingSolid = new MergeBuilder();
  const statics = new MergeBuilder();
  const glow = new MergeBuilder();
  const buildings = buildDecoBuildings(kit, plan.deco, buildingSolid, glow);
  if (decor) buildStreetDecor(statics, glow, decor);
  buildTrees(kit, plan);
  const lights = buildLamps(kit, plan, unitBox);
  buildFurniture(kit, plan, unitBox);
  const fountain = buildFountain(kit, plan, statics);
  buildPlayground(kit, plan, unitBox);
  buildPlaza(kit, plan, unitBox);
  if (!buildingSolid.isEmpty) {
    kit.mesh(kit.geometry(buildingSolid.build()), kit.lambert("#FFFFFF", { vertexColors: true }, "soft"), { castShadow: true, name: "deco-solid" });
  }
  if (!statics.isEmpty) {
    kit.mesh(kit.geometry(statics.build()), kit.lambert("#FFFFFF", { vertexColors: true }), { castShadow: true, name: "decor-static" });
  }
  if (!glow.isEmpty) {
    const glowMat = kit.material(new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false }), "glow");
    kit.mesh(kit.geometry(glow.build()), glowMat, { receiveShadow: false, name: "decor-glow" });
  }

  return {
    setNight(night: number) {
      buildings.setNight(night);
      lights.head.emissiveIntensity = 1.7 * night;
      lights.bollardTop.emissiveIntensity = 1.4 * night;
      lights.halo.opacity = 0.2 * night;
      lights.pool.opacity = 0.3 * night;
      lights.bollardPool.opacity = 0.26 * night;
      const visible = night > 0.01;
      for (const m of lights.glowMeshes) m.visible = visible;
      fountain?.setNight(night);
    },
    update(elapsed: number) {
      fountain?.update(elapsed);
    },
    rest() {
      fountain?.rest();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Árboles                                                              */
/* ------------------------------------------------------------------ */

function palmFronds(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const n = 7;
  for (let k = 0; k < n; k++) {
    const frond = new THREE.BoxGeometry(0.5, 0.025, 0.12);
    frond.translate(0.25, 0, 0);
    frond.rotateZ(-0.38);
    frond.rotateY((k / n) * Math.PI * 2);
    parts.push(frond);
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

function buildTrees(kit: EnvKit, plan: CityPlan): void {
  const trunkGeo = kit.geometry(new THREE.CylinderGeometry(0.5, 0.65, 1, 6).translate(0, 0.5, 0));
  const blobGeo = kit.geometry(new THREE.IcosahedronGeometry(0.5, 0));
  const coneGeo = kit.geometry(new THREE.ConeGeometry(0.5, 1, 7).translate(0, 0.5, 0));
  const frondGeo = kit.geometry(palmFronds());
  const counts = { round: 0, conifer: 0, poplar: 0, palm: 0 };
  for (const t of plan.trees) counts[t.species]++;
  const leaves = kit.lambert("#FFFFFF", { flatShading: true });
  const shadow = { castShadow: true };
  const trunks = kit.instanced(trunkGeo, kit.lambert("#6B4A33", { flatShading: true }), plan.trees.length, { ...shadow, name: "tree-trunks" });
  const blobs = kit.instanced(blobGeo, leaves, counts.round * 2 + counts.poplar, { ...shadow, name: "tree-blobs" });
  const cones = kit.instanced(coneGeo, leaves, counts.conifer * 2, { ...shadow, name: "tree-cones" });
  const fronds = kit.instanced(frondGeo, leaves, counts.palm, { ...shadow, name: "tree-fronds" });
  let iT = 0;
  let iB = 0;
  let iC = 0;
  let iF = 0;
  plan.trees.forEach((t, n) => {
    const H = t.height;
    const shade = ((n * 7919) % 97) / 96;
    const palette = CANOPY_COLORS[t.species];
    const green = palette[n % palette.length] ?? "#3E8E4F";
    const rot = t.rotation;
    switch (t.species) {
      case "round": {
        setInstance(trunks, iT++, t.x, 0, t.z, rot, 0.11, H * 0.5, 0.11);
        setInstance(blobs, iB, t.x, H * 0.62, t.z, rot, H * 0.62, H * 0.56, H * 0.62);
        setInstanceColor(blobs, iB++, varyColor(green, 0.04, shade));
        const ox = Math.cos(rot) * H * 0.16;
        const oz = Math.sin(rot) * H * 0.16;
        setInstance(blobs, iB, t.x + ox, H * 0.74, t.z + oz, rot + 1, H * 0.4, H * 0.36, H * 0.4);
        setInstanceColor(blobs, iB++, varyColor(green, 0.06, 1 - shade));
        break;
      }
      case "conifer":
        setInstance(trunks, iT++, t.x, 0, t.z, rot, 0.1, H * 0.25, 0.1);
        setInstance(cones, iC, t.x, H * 0.16, t.z, rot, H * 0.5, H * 0.58, H * 0.5);
        setInstanceColor(cones, iC++, varyColor(green, 0.03, shade));
        setInstance(cones, iC, t.x, H * 0.48, t.z, rot + 0.4, H * 0.36, H * 0.52, H * 0.36);
        setInstanceColor(cones, iC++, varyColor(green, 0.05, 1 - shade));
        break;
      case "poplar":
        setInstance(trunks, iT++, t.x, 0, t.z, rot, 0.09, H * 0.3, 0.09);
        setInstance(blobs, iB, t.x, H * 0.6, t.z, rot, H * 0.3, H * 0.8, H * 0.3);
        setInstanceColor(blobs, iB++, varyColor(green, 0.04, shade));
        break;
      case "palm": {
        setInstance(trunks, iT++, t.x, 0, t.z, rot, 0.075, H * 0.9, 0.075);
        const k = H / 1.1;
        setInstance(fronds, iF, t.x, H * 0.9, t.z, rot, k, k, k);
        setInstanceColor(fronds, iF++, varyColor(green, 0.04, shade));
        break;
      }
    }
  });
  finishInstances(trunks, iT);
  finishInstances(blobs, iB);
  finishInstances(cones, iC);
  finishInstances(fronds, iF);
}

/* ------------------------------------------------------------------ */
/* Farolas y balizas                                                    */
/* ------------------------------------------------------------------ */

interface LampMaterials {
  head: THREE.MeshLambertMaterial;
  bollardTop: THREE.MeshLambertMaterial;
  halo: THREE.MeshBasicMaterial;
  pool: THREE.MeshBasicMaterial;
  bollardPool: THREE.MeshBasicMaterial;
  glowMeshes: THREE.Object3D[];
}

function buildLamps(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry): LampMaterials {
  const n = plan.lamps.length;
  const nb = plan.bollards.length;
  const metal = kit.lambert("#3B4250");
  const poleGeo = kit.geometry(new THREE.CylinderGeometry(0.5, 0.6, 1, 6).translate(0, 0.5, 0));
  const poles = kit.instanced(poleGeo, metal, n + nb, { castShadow: true, name: "lamp-poles" });
  const arms = kit.instanced(unitBox, metal, n, { name: "lamp-arms" });
  const head = kit.lambert("#C7CBD3", { emissive: LAMP_ON, emissiveIntensity: 0 });
  const heads = kit.instanced(unitBox, head, n, { name: "lamp-heads" });
  const bollardTop = kit.lambert("#B9C2CF", { emissive: BOLLARD_ON, emissiveIntensity: 0 });
  const tops = kit.instanced(kit.geometry(new THREE.CylinderGeometry(0.5, 0.5, 1, 8)), bollardTop, nb, { name: "bollard-tops" });
  // Luz falsa: halo aditivo en la cabeza y charco de luz en la acera (sin PointLights).
  const halo = kit.material(
    new THREE.MeshBasicMaterial({ color: LAMP_ON, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
    "none",
  );
  const halos = kit.instanced(kit.geometry(new THREE.IcosahedronGeometry(0.5, 1)), halo, n, { receiveShadow: false, name: "lamp-halos" });
  const poolTex = kit.texture(createPoolTexture());
  const pool = kit.material(
    new THREE.MeshBasicMaterial({ map: poolTex, color: "#FFC27A", transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }),
    "none",
  );
  const bollardPool = kit.material(
    new THREE.MeshBasicMaterial({ map: poolTex, color: "#BFD8FF", transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }),
    "none",
  );
  const flat = kit.geometry(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2));
  const pools = kit.instanced(flat, pool, n, { receiveShadow: false, name: "lamp-pools" });
  const bPools = kit.instanced(flat, bollardPool, nb, { receiveShadow: false, name: "bollard-pools" });

  // Variedad: en el parque y la plaza, farol clásico sobre el poste (sin brazo).
  const classicAreas = plan.blocks.filter((b) => b.kind === "park" || b.kind === "plaza").map((b) => b.rect);
  plan.lamps.forEach((l, i) => {
    if (classicAreas.some((r) => l.x > r.minX && l.x < r.maxX && l.z > r.minZ && l.z < r.maxZ)) {
      setInstance(poles, i, l.x, 0, l.z, 0, 0.06, LAMP_H - 0.12, 0.06);
      // El brazo hace de capitel y la cabeza de farol (más alto que ancho).
      setInstance(arms, i, l.x, LAMP_H - 0.13, l.z, l.rotation, 0.1, 0.03, 0.1);
      setInstance(heads, i, l.x, LAMP_H - 0.02, l.z, l.rotation + Math.PI / 4, 0.13, 0.2, 0.13);
      setInstance(halos, i, l.x, LAMP_H - 0.02, l.z, 0, 0.5, 0.42, 0.5);
      setInstance(pools, i, l.x, 0.02, l.z, 0, 2.1, 1, 2.1);
      return;
    }
    const c = Math.cos(l.rotation);
    const s = -Math.sin(l.rotation);
    const reach = 0.36;
    setInstance(poles, i, l.x, 0, l.z, 0, 0.07, LAMP_H, 0.07);
    setInstance(arms, i, l.x + c * reach * 0.5, LAMP_H - 0.02, l.z + s * reach * 0.5, l.rotation, reach, 0.035, 0.035);
    const hx = l.x + c * reach;
    const hz = l.z + s * reach;
    setInstance(heads, i, hx, LAMP_H - 0.06, hz, l.rotation, 0.2, 0.06, 0.13);
    setInstance(halos, i, hx, LAMP_H - 0.1, hz, 0, 0.55, 0.38, 0.55);
    setInstance(pools, i, hx, 0.02, hz, 0, 2.3, 1, 2.3);
  });
  plan.bollards.forEach((b, i) => {
    setInstance(poles, n + i, b.x, 0, b.z, 0, 0.08, BOLLARD_H - 0.05, 0.08);
    setInstance(tops, i, b.x, BOLLARD_H - 0.03, b.z, 0, 0.1, 0.06, 0.1);
    setInstance(bPools, i, b.x, 0.018, b.z, 0, 1.1, 1, 1.1);
  });
  finishInstances(poles, n + nb);
  finishInstances(arms, n);
  finishInstances(heads, n);
  finishInstances(halos, n);
  finishInstances(pools, n);
  finishInstances(tops, nb);
  finishInstances(bPools, nb);
  halos.renderOrder = 2;
  pools.renderOrder = 1;
  bPools.renderOrder = 1;
  return { head, bollardTop, halo, pool, bollardPool, glowMeshes: [halos, pools, bPools] };
}

/* ------------------------------------------------------------------ */
/* Bancos y papeleras                                                   */
/* ------------------------------------------------------------------ */

function buildFurniture(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry): void {
  const nb = plan.benches.length;
  const wood = kit.instanced(unitBox, kit.lambert("#8A5A3B"), nb * 2, { name: "bench-wood" });
  const legs = kit.instanced(unitBox, kit.lambert("#2F3542"), nb * 2, { name: "bench-legs" });
  plan.benches.forEach((b, i) => {
    const c = Math.cos(b.rotation);
    const s = Math.sin(b.rotation);
    // Local: asiento centrado, respaldo hacia −z, patas en ±x. Rotación θ: x' = x·c + z·s.
    const at = (lx: number, lz: number): [number, number] => [b.x + lx * c + lz * s, b.z - lx * s + lz * c];
    const [sx, sz] = at(0, 0);
    setInstance(wood, i * 2, sx, 0.2, sz, b.rotation, 0.78, 0.05, 0.26);
    const [bx, bz] = at(0, -0.12);
    setInstance(wood, i * 2 + 1, bx, 0.34, bz, b.rotation, 0.78, 0.2, 0.04);
    for (const side of [0, 1]) {
      const [lx, lz] = at(side === 0 ? -0.3 : 0.3, -0.02);
      setInstance(legs, i * 2 + side, lx, 0.1, lz, b.rotation, 0.05, 0.2, 0.24);
    }
  });
  finishInstances(wood, nb * 2);
  finishInstances(legs, nb * 2);

  const binGeo = kit.geometry(new THREE.CylinderGeometry(0.5, 0.42, 1, 8).translate(0, 0.5, 0));
  const bins = kit.instanced(binGeo, kit.lambert("#2E5A46"), plan.bins.length, { name: "bins" });
  plan.bins.forEach((b, i) => setInstance(bins, i, b.x, 0, b.z, 0, 0.18, 0.3, 0.18));
  finishInstances(bins, plan.bins.length);
}

/* ------------------------------------------------------------------ */
/* Parque: fuente y parque infantil                                     */
/* ------------------------------------------------------------------ */

/** Caja con giro sobre y y una inclinación sobre su eje x local (rampa del tobogán). */
function tiltedBox(mesh: THREE.InstancedMesh, i: number, x: number, y: number, z: number, rotY: number, tilt: number, w: number, h: number, d: number): void {
  const m = new THREE.Matrix4().makeRotationY(rotY).multiply(new THREE.Matrix4().makeRotationX(tilt)).scale(new THREE.Vector3(w, h, d));
  m.setPosition(x, y, z);
  mesh.setMatrixAt(i, m);
}

function buildPlayground(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry): void {
  const pg = plan.park?.playground;
  if (!pg) return;
  const parts: { x: number; y: number; z: number; w: number; h: number; d: number; color: string; tilt?: number }[] = [];
  const cx = (pg.minX + pg.maxX) / 2;
  const cz = (pg.minZ + pg.maxZ) / 2;
  const w = pg.maxX - pg.minX;
  const d = pg.maxZ - pg.minZ;
  // Suelo de caucho.
  parts.push({ x: cx, y: 0.02, z: cz, w, h: 0.02, d, color: "#C2603D" });
  // Arenero con borde de madera.
  const sx = pg.minX + w * 0.22;
  parts.push({ x: sx, y: 0.05, z: cz, w: w * 0.3, h: 0.04, d: d * 0.55, color: "#E3C98F" });
  parts.push({ x: sx, y: 0.06, z: cz - d * 0.29, w: w * 0.32, h: 0.06, d: 0.05, color: "#8A5A3B" });
  parts.push({ x: sx, y: 0.06, z: cz + d * 0.29, w: w * 0.32, h: 0.06, d: 0.05, color: "#8A5A3B" });
  // Columpio: dos postes, travesaño y dos asientos.
  const wx = pg.minX + w * 0.62;
  for (const side of [-1, 1]) parts.push({ x: wx + side * 0.42, y: 0.38, z: cz, w: 0.05, h: 0.72, d: 0.05, color: "#2563EB" });
  parts.push({ x: wx, y: 0.74, z: cz, w: 0.9, h: 0.05, d: 0.05, color: "#2563EB" });
  for (const side of [-1, 1]) {
    parts.push({ x: wx + side * 0.2, y: 0.47, z: cz, w: 0.015, h: 0.5, d: 0.015, color: "#94A3B8" });
    parts.push({ x: wx + side * 0.2, y: 0.22, z: cz, w: 0.16, h: 0.03, d: 0.1, color: "#F59E0B" });
  }
  // Tobogán: torre, plataforma y rampa.
  const tx = pg.maxX - w * 0.12;
  const tz = cz - d * 0.2;
  for (const ox of [-0.12, 0.12]) parts.push({ x: tx + ox, y: 0.3, z: tz, w: 0.04, h: 0.6, d: 0.04, color: "#16A34A" });
  parts.push({ x: tx, y: 0.6, z: tz, w: 0.32, h: 0.04, d: 0.3, color: "#16A34A" });
  parts.push({ x: tx, y: 0.34, z: tz + 0.42, w: 0.22, h: 0.03, d: 0.75, color: "#EF4444", tilt: 0.75 });
  // Balancines de muelle entre el arenero y el columpio.
  const rx = pg.minX + w * 0.42;
  for (const [side, color] of [[-1, "#F59E0B"], [1, "#22C55E"]] as const) {
    const rz = cz + side * d * 0.3;
    parts.push({ x: rx, y: 0.09, z: rz, w: 0.03, h: 0.14, d: 0.03, color: "#475569" });
    parts.push({ x: rx, y: 0.19, z: rz, w: 0.16, h: 0.08, d: 0.07, color });
    parts.push({ x: rx + 0.06, y: 0.25, z: rz, w: 0.05, h: 0.07, d: 0.06, color });
  }
  // Balancín de tabla y tiovivo junto al tobogán.
  if (d > 1.3) {
    const kz = cz + d * 0.3;
    parts.push({ x: tx - 0.05, y: 0.08, z: kz, w: 0.06, h: 0.1, d: 0.06, color: "#475569" });
    parts.push({ x: tx - 0.05, y: 0.16, z: kz, w: 0.08, h: 0.03, d: 0.7, color: "#3B82F6", tilt: 0.18 });
    const mx = pg.minX + w * 0.62;
    const mz = cz - d * 0.3;
    parts.push({ x: mx, y: 0.07, z: mz, w: 0.36, h: 0.035, d: 0.36, color: "#FACC15" });
    parts.push({ x: mx, y: 0.12, z: mz, w: 0.03, h: 0.12, d: 0.03, color: "#EF4444" });
    parts.push({ x: mx, y: 0.18, z: mz, w: 0.3, h: 0.02, d: 0.02, color: "#EF4444" });
    parts.push({ x: mx, y: 0.18, z: mz, w: 0.02, h: 0.02, d: 0.3, color: "#EF4444" });
  }

  const mesh = kit.instanced(unitBox, kit.lambert("#FFFFFF"), parts.length, { castShadow: true, name: "playground" });
  parts.forEach((p, i) => {
    if (p.tilt !== undefined) tiltedBox(mesh, i, p.x, p.y, p.z, 0, p.tilt, p.w, p.h, p.d);
    else setInstance(mesh, i, p.x, p.y, p.z, 0, p.w, p.h, p.d);
    setInstanceColor(mesh, i, p.color);
  });
  finishInstances(mesh, parts.length);
}

/* ------------------------------------------------------------------ */
/* Plaza: estatua y quiosco                                             */
/* ------------------------------------------------------------------ */

function buildPlaza(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry): void {
  const plaza = plan.plaza;
  if (!plaza) return;
  const parts: { x: number; y: number; z: number; w: number; h: number; d: number; color: string }[] = [];
  const { x, z } = plaza.statue;
  parts.push({ x, y: 0.06, z, w: 1.3, h: 0.1, d: 1.3, color: "#9C9486" });
  parts.push({ x, y: 0.35, z, w: 0.6, h: 0.5, d: 0.6, color: "#BDB5A6" });
  // Figura de bronce con el brazo en alto.
  const bronze = "#8C6A3F";
  parts.push({ x, y: 0.78, z, w: 0.22, h: 0.36, d: 0.16, color: bronze });
  parts.push({ x, y: 1.03, z, w: 0.14, h: 0.14, d: 0.14, color: bronze });
  parts.push({ x: x + 0.15, y: 1.02, z, w: 0.06, h: 0.32, d: 0.06, color: bronze });
  parts.push({ x: x - 0.05, y: 0.52, z, w: 0.08, h: 0.2, d: 0.1, color: bronze });
  parts.push({ x: x + 0.05, y: 0.52, z, w: 0.08, h: 0.2, d: 0.1, color: bronze });
  if (plaza.kiosk) {
    const k = plaza.kiosk;
    const kx = (k.minX + k.maxX) / 2;
    const kz = (k.minZ + k.maxZ) / 2;
    const kw = k.maxX - k.minX;
    const kd = k.maxZ - k.minZ;
    // Quiosco de prensa: cuerpo verde, tejadillo volado, mostrador y revistas de colores.
    parts.push({ x: kx, y: 0.36, z: kz, w: kw, h: 0.72, d: kd, color: "#2E6B4F" });
    parts.push({ x: kx, y: 0.76, z: kz, w: kw + 0.2, h: 0.06, d: kd + 0.2, color: "#DC2626" });
    parts.push({ x: kx, y: 0.81, z: kz, w: kw * 0.6, h: 0.05, d: kd * 0.6, color: "#B91C1C" });
    parts.push({ x: kx + kw / 2 + 0.03, y: 0.45, z: kz, w: 0.06, h: 0.08, d: kd * 0.8, color: "#7C5A3A" });
    parts.push({ x: kx + kw / 2 + 0.01, y: 0.62, z: kz, w: 0.02, h: 0.2, d: kd * 0.7, color: "#FDE68A" });
    const mags = ["#F59E0B", "#3B82F6", "#EF4444", "#22C55E", "#A855F7", "#F4F1EA"];
    for (let row = 0; row < 2; row++) {
      for (let j = 0; j < 5; j++) {
        parts.push({ x: kx + (j - 2) * (kw / 5.5), y: 0.2 + row * 0.13, z: kz + kd / 2 + 0.015, w: kw / 7, h: 0.1, d: 0.02, color: mags[(j + row * 2) % mags.length] ?? "#F59E0B" });
      }
    }
  }
  const mesh = kit.instanced(unitBox, kit.lambert("#FFFFFF"), parts.length, { castShadow: true, name: "plaza-props" });
  parts.forEach((p, i) => {
    setInstance(mesh, i, p.x, p.y, p.z, 0, p.w, p.h, p.d);
    setInstanceColor(mesh, i, p.color);
  });
  finishInstances(mesh, parts.length);
}
