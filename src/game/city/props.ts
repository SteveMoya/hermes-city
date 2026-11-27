// Elementos estáticos de la ciudad: edificios de fondo (una geometría fusionada con ventanas
// que se encienden de noche), árboles de cuatro especies, farolas y balizas con halo y charco de
// luz (sin PointLights), bancos, papeleras, fuente, parque infantil, estatua y quiosco.
// Todo instanciado o fusionado; los edificios de fondo y los árboles proyectan sombra (estáticos:
// el mapa de sombras solo se rehace cuando se mueve el sol).
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { seededRandom } from "../sprite-catalog";
import { EnvKit, finishInstances, setInstance, setInstanceColor, varyColor } from "./kit";
import { BOLLARD_H, LAMP_H, type CityPlan, type DecoBuilding, type TreeSpecies } from "./streets";
import { WINDOW_CELLS, createPoolTexture, createWindowTextures } from "./textures";

/** Fachadas apagadas y poco saturadas: nunca compiten con los edificios servidores. */
const DECO_COLORS = ["#454B59", "#4B5260", "#514D57", "#48514F", "#544F4A", "#434957", "#4E5462", "#55515C"];
const ROOF_COLORS = ["#2A2F39", "#30353F", "#35333B"];
/** Paso horizontal y vertical de las ventanas de fondo (unidades de mundo). */
const WIN_U = 0.78;
const WIN_V = 0.82;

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

export function buildProps(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry): PropsHandle {
  const windows = buildDecoBuildings(kit, plan.deco, unitBox);
  buildTrees(kit, plan);
  const lights = buildLamps(kit, plan, unitBox);
  buildFurniture(kit, plan, unitBox);
  const fountain = buildFountain(kit, plan);
  buildPlayground(kit, plan, unitBox);
  buildPlaza(kit, plan, unitBox);

  return {
    setNight(night: number) {
      windows.emissiveIntensity = 0.62 * night;
      lights.head.emissiveIntensity = 1.7 * night;
      lights.bollardTop.emissiveIntensity = 1.4 * night;
      lights.halo.opacity = 0.2 * night;
      lights.pool.opacity = 0.3 * night;
      lights.bollardPool.opacity = 0.26 * night;
      const visible = night > 0.01;
      for (const m of lights.glowMeshes) m.visible = visible;
      if (fountain) fountain.water.emissiveIntensity = 0.15 + 0.45 * night;
    },
    update(elapsed: number) {
      if (!fountain) return;
      const s = 1 + Math.sin(elapsed * 3.1) * 0.12;
      fountain.jet.scale.set(1 / Math.sqrt(s), s, 1 / Math.sqrt(s));
    },
    rest() {
      if (fountain) fountain.jet.scale.set(1, 1, 1);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Edificios de fondo                                                   */
/* ------------------------------------------------------------------ */

interface GeoArrays {
  pos: number[];
  nor: number[];
  uv: number[];
  col: number[];
  idx: number[];
}

function quad(g: GeoArrays, a: readonly number[], b: readonly number[], c: readonly number[], d: readonly number[], n: readonly number[], uvs: readonly number[], color: THREE.Color, shadeBottom: number): void {
  const base = g.pos.length / 3;
  const verts = [a, b, c, d];
  verts.forEach((v, i) => {
    g.pos.push(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
    g.nor.push(n[0] ?? 0, n[1] ?? 0, n[2] ?? 0);
    g.uv.push(uvs[i * 2] ?? 0, uvs[i * 2 + 1] ?? 0);
    // Oscurece la base de la fachada: falsa oclusión ambiental contra el suelo.
    const k = i < 2 ? shadeBottom : 1;
    g.col.push(color.r * k, color.g * k, color.b * k);
  });
  g.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/** Caja sin base: 4 fachadas con ventanas (UV en unidades de mundo) + azotea aparte. */
function addBox(walls: GeoArrays, roofs: GeoArrays, x0: number, x1: number, z0: number, z1: number, y0: number, y1: number, facade: THREE.Color, roof: THREE.Color, uOff: number, vOff: number): void {
  const U = (s: number): number => (s / WIN_U + uOff) / WINDOW_CELLS;
  const V = (y: number): number => (y / WIN_V + vOff) / WINDOW_CELLS;
  // Cada cara: de BL a BR (vista desde fuera), normal = (−dz, dx) del recorrido.
  const faces: [number, number, number, number][] = [
    [x0, z1, x1, z1],
    [x1, z1, x1, z0],
    [x1, z0, x0, z0],
    [x0, z0, x0, z1],
  ];
  let s0 = 0;
  for (const [ax, az, bx, bz] of faces) {
    const len = Math.hypot(bx - ax, bz - az);
    const nx = -(bz - az) / len;
    const nz = (bx - ax) / len;
    const shade = y0 > 0.01 ? 1 : 0.72;
    quad(
      walls,
      [ax, y0, az],
      [bx, y0, bz],
      [bx, y1, bz],
      [ax, y1, az],
      [nx, 0, nz],
      [U(s0), V(y0), U(s0 + len), V(y0), U(s0 + len), V(y1), U(s0), V(y1)],
      facade,
      shade,
    );
    s0 += len;
  }
  quad(roofs, [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], [0, 0, 1, 0, 1, 1, 0, 1], roof, 1);
}

function toGeometry(g: GeoArrays, withUv: boolean): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(g.pos, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(g.nor, 3));
  if (withUv) geo.setAttribute("uv", new THREE.Float32BufferAttribute(g.uv, 2));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(g.col, 3));
  geo.setIndex(g.idx);
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
  return geo;
}

function buildDecoBuildings(kit: EnvKit, deco: readonly DecoBuilding[], unitBox: THREE.BoxGeometry): THREE.MeshLambertMaterial {
  const walls: GeoArrays = { pos: [], nor: [], uv: [], col: [], idx: [] };
  const roofs: GeoArrays = { pos: [], nor: [], uv: [], col: [], idx: [] };
  const facade = new THREE.Color();
  const roof = new THREE.Color();
  const units: { x: number; y: number; z: number; w: number; h: number; d: number }[] = [];
  for (const b of deco) {
    const random = seededRandom(b.seed);
    facade.setHex(varyColor(DECO_COLORS[Math.floor(random() * DECO_COLORS.length)] ?? "#4A5163", 0.04, random()));
    roof.set(ROOF_COLORS[Math.floor(random() * ROOF_COLORS.length)] ?? "#2E333E");
    const uOff = Math.floor(random() * WINDOW_CELLS);
    const vOff = Math.floor(random() * WINDOW_CELLS);
    const { minX, maxX, minZ, maxZ } = b.rect;
    // Los altos a veces escalonados: cuerpo + torre retranqueada (misma altura total).
    if (b.height > 3.5 && random() < 0.4 && maxX - minX > 1.6 && maxZ - minZ > 1.6) {
      const split = b.height * (0.55 + random() * 0.2);
      addBox(walls, roofs, minX, maxX, minZ, maxZ, 0, split, facade, roof, uOff, vOff);
      const inX = (maxX - minX) * 0.2;
      const inZ = (maxZ - minZ) * 0.2;
      addBox(walls, roofs, minX + inX, maxX - inX, minZ + inZ, maxZ - inZ, split, b.height, facade, roof, uOff + 3, vOff);
    } else {
      addBox(walls, roofs, minX, maxX, minZ, maxZ, 0, b.height, facade, roof, uOff, vOff);
    }
    // Equipos en la azotea (climatización, depósitos).
    const nUnits = Math.floor(random() * 3);
    for (let k = 0; k < nUnits; k++) {
      const w = 0.25 + random() * 0.35;
      const d = 0.25 + random() * 0.3;
      const h = 0.15 + random() * 0.25;
      const cx = minX + w / 2 + 0.15 + random() * Math.max(0, maxX - minX - w - 0.3);
      const cz = minZ + d / 2 + 0.15 + random() * Math.max(0, maxZ - minZ - d - 0.3);
      // Solo sobre cuerpos simples: en los escalonados quedaría flotando.
      if (b.height <= 3.5) units.push({ x: cx, y: b.height + h / 2, z: cz, w, h, d });
    }
  }
  const { map, emissiveMap } = createWindowTextures();
  kit.texture(map);
  kit.texture(emissiveMap);
  const wallMaterial = kit.lambert("#FFFFFF", { map, emissiveMap, emissive: "#FFFFFF", emissiveIntensity: 0, vertexColors: true });
  const roofMaterial = kit.lambert("#FFFFFF", { vertexColors: true });
  kit.mesh(kit.geometry(toGeometry(walls, true)), wallMaterial, { castShadow: true, name: "deco-walls" });
  kit.mesh(kit.geometry(toGeometry(roofs, false)), roofMaterial, { castShadow: true, name: "deco-roofs" });
  const unitMesh = kit.instanced(unitBox, kit.lambert("#7C8494"), units.length, { name: "deco-rooftop" });
  units.forEach((u, i) => setInstance(unitMesh, i, u.x, u.y, u.z, 0, u.w, u.h, u.d));
  finishInstances(unitMesh, units.length);
  return wallMaterial;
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

  plan.lamps.forEach((l, i) => {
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

function buildFountain(kit: EnvKit, plan: CityPlan): { water: THREE.MeshLambertMaterial; jet: THREE.Mesh } | null {
  if (!plan.park) return null;
  const f = plan.park.fountain;
  const stone = kit.lambert("#B9B2A5");
  const basin = kit.mesh(kit.geometry(new THREE.CylinderGeometry(f.radius, f.radius + 0.05, 0.26, 24)), stone, { name: "fountain-basin" });
  basin.position.set(f.x, 0.13, f.z);
  const water = kit.lambert("#3B82C4", { emissive: "#60A5FA", emissiveIntensity: 0.15 });
  const pool = kit.mesh(kit.geometry(new THREE.CylinderGeometry(f.radius - 0.09, f.radius - 0.09, 0.02, 24)), water, { name: "fountain-water" });
  pool.position.set(f.x, 0.25, f.z);
  const pillar = kit.mesh(kit.geometry(new THREE.CylinderGeometry(0.1, 0.14, 0.55, 10)), stone, { name: "fountain-pillar" });
  pillar.position.set(f.x, 0.5, f.z);
  const bowl = kit.mesh(kit.geometry(new THREE.CylinderGeometry(0.38, 0.22, 0.1, 16)), stone, { name: "fountain-bowl" });
  bowl.position.set(f.x, 0.78, f.z);
  const jetMat = kit.material(new THREE.MeshBasicMaterial({ color: "#D6ECFF", transparent: true, opacity: 0.65, depthWrite: false }));
  const jet = kit.mesh(kit.geometry(new THREE.ConeGeometry(0.1, 0.4, 8).translate(0, 0.2, 0)), jetMat, { receiveShadow: false, name: "fountain-jet" });
  jet.position.set(f.x, 0.82, f.z);
  return { water, jet };
}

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
    parts.push({ x: kx, y: 0.36, z: kz, w: kw, h: 0.72, d: kd, color: "#E7E1D6" });
    parts.push({ x: kx, y: 0.76, z: kz, w: kw + 0.2, h: 0.06, d: kd + 0.2, color: "#DC2626" });
    parts.push({ x: kx + kw / 2 + 0.03, y: 0.45, z: kz, w: 0.06, h: 0.08, d: kd * 0.8, color: "#7C5A3A" });
    parts.push({ x: kx + kw / 2 + 0.01, y: 0.62, z: kz, w: 0.02, h: 0.2, d: kd * 0.7, color: "#FDE68A" });
  }
  const mesh = kit.instanced(unitBox, kit.lambert("#FFFFFF"), parts.length, { castShadow: true, name: "plaza-props" });
  parts.forEach((p, i) => {
    setInstance(mesh, i, p.x, p.y, p.z, 0, p.w, p.h, p.d);
    setInstanceColor(mesh, i, p.color);
  });
  finishInstances(mesh, parts.length);
}
