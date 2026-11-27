// Suelo de la ciudad: calzada (plano de asfalto bajo todo), manzanas elevadas cuyo canto hace de
// bordillo, superficies interiores (patios, césped, plaza, aparcamiento), paseos del parque y
// marcas viales (eje discontinuo, pasos de cebra, plazas de aparcamiento). Todo estático e
// instanciado: un puñado de draw calls para toda la ciudad.
import * as THREE from "three";
import type { Rect2 } from "../layout";
import { EnvKit, finishInstances, setInstance, setInstanceColor, varyColor } from "./kit";
import { ROAD_Y, SIDEWALK_W, inset, type BlockKind, type CityPlan } from "./streets";
import { createNoiseTexture } from "./textures";

/** Paleta del suelo (sRGB). Tonos fríos y algo oscuros: los edificios servidores mandan. */
export const GROUND_COLORS = {
  asphalt: ["#3A3F4B", "#353A45", "#40454F", "#323641"],
  sidewalk: "#8D94A1",
  serverSidewalk: "#9A9CA6",
  entryWalk: "#6E7584",
  courtyard: "#59606C",
  plaza: "#A79F92",
  parkingLot: "#3D424D",
  grass: ["#3F7A45", "#3A7241", "#47834B", "#356A3C"],
  path: "#B3A68F",
  marking: "#E4E7EC",
  dash: "#E9CF6E",
} as const;

const SURFACE_H = 0.012;
const MARK_H = 0.004;

function interiorColor(kind: BlockKind): string | null {
  switch (kind) {
    case "buildings":
      return GROUND_COLORS.courtyard;
    case "garden":
      return GROUND_COLORS.grass[0];
    case "plaza":
      return GROUND_COLORS.plaza;
    case "parking":
      return GROUND_COLORS.parkingLot;
    default:
      return null;
  }
}

function boxAt(mesh: THREE.InstancedMesh, i: number, r: Rect2, y0: number, h: number): void {
  setInstance(mesh, i, (r.minX + r.maxX) / 2, y0 + h / 2, (r.minZ + r.maxZ) / 2, 0, r.maxX - r.minX, h, r.maxZ - r.minZ);
}

export function buildGround(kit: EnvKit, plan: CityPlan, unitBox: THREE.BoxGeometry): void {
  // Calzada: un plano de asfalto bajo toda la ciudad (y más allá, hasta la niebla).
  const margin = 45;
  const w = plan.extent.maxX - plan.extent.minX + margin * 2;
  const d = plan.extent.maxZ - plan.extent.minZ + margin * 2;
  const asphaltTex = kit.texture(createNoiseTexture(GROUND_COLORS.asphalt, 0xa5f, 64));
  asphaltTex.repeat.set(w / 4, d / 4);
  const road = kit.mesh(kit.geometry(new THREE.PlaneGeometry(w, d)), kit.lambert("#FFFFFF", { map: asphaltTex }), { name: "city-asphalt" });
  road.rotation.x = -Math.PI / 2;
  road.position.set((plan.extent.minX + plan.extent.maxX) / 2, ROAD_Y, (plan.extent.minZ + plan.extent.maxZ) / 2);

  // Manzanas: losa de acera desde la calzada hasta y = 0 (su canto es el bordillo).
  const curbH = -ROAD_Y;
  const blocks = kit.instanced(unitBox, kit.lambert("#FFFFFF"), plan.blocks.length, { name: "city-blocks" });
  plan.blocks.forEach((block, i) => {
    boxAt(blocks, i, block.rect, ROAD_Y - 0.0005, curbH);
    setInstanceColor(blocks, i, block.kind === "server" ? GROUND_COLORS.serverSidewalk : varyColor(GROUND_COLORS.sidewalk, 0.025, (i * 37) % 11 / 10));
  });
  finishInstances(blocks, plan.blocks.length);

  // Superficies interiores (patios, plaza, aparcamiento, jardines) + paseos y accesos.
  const surfaces: { r: Rect2; y: number; color: string | number }[] = [];
  for (const block of plan.blocks) {
    const color = interiorColor(block.kind);
    if (color) surfaces.push({ r: inset(block.rect, SIDEWALK_W), y: 0, color });
  }
  for (const walk of plan.entryWalks) surfaces.push({ r: walk, y: 0, color: GROUND_COLORS.entryWalk });
  if (plan.park) {
    for (const p of plan.park.paths) surfaces.push({ r: p, y: SURFACE_H, color: GROUND_COLORS.path });
  }
  if (plan.parking) {
    for (const line of plan.parking.lines) surfaces.push({ r: line, y: SURFACE_H, color: GROUND_COLORS.marking });
  }
  const surfaceMesh = kit.instanced(unitBox, kit.lambert("#FFFFFF"), surfaces.length, { name: "city-surfaces" });
  surfaces.forEach((s, i) => {
    boxAt(surfaceMesh, i, s.r, s.y, SURFACE_H);
    setInstanceColor(surfaceMesh, i, s.color);
  });
  finishInstances(surfaceMesh, surfaces.length);

  // Césped del parque con textura (repetida en unidades de mundo) y plazoleta de la fuente.
  if (plan.park) {
    const lawn = plan.park.lawn;
    const lw = lawn.maxX - lawn.minX;
    const ld = lawn.maxZ - lawn.minZ;
    const grassTex = kit.texture(createNoiseTexture(GROUND_COLORS.grass, 0x9a55, 32));
    grassTex.repeat.set(lw / 2, ld / 2);
    const lawnMesh = kit.mesh(kit.geometry(new THREE.PlaneGeometry(lw, ld)), kit.lambert("#FFFFFF", { map: grassTex }), { name: "park-lawn" });
    lawnMesh.rotation.x = -Math.PI / 2;
    lawnMesh.position.set((lawn.minX + lawn.maxX) / 2, 0.006, (lawn.minZ + lawn.maxZ) / 2);
    const f = plan.park.fountain;
    const ring = kit.mesh(kit.geometry(new THREE.CylinderGeometry(f.radius + 0.5, f.radius + 0.5, SURFACE_H, 28)), kit.lambert(GROUND_COLORS.path), { name: "fountain-plaza" });
    // Algo por encima de los paseos (que llegan a 2·SURFACE_H): sin z-fighting en el cruce.
    ring.position.set(f.x, SURFACE_H * 1.75, f.z);
  }

  // Marcas viales sobre el asfalto: eje discontinuo (amarillo) y pasos de cebra (blanco).
  const marks = plan.dashes.length + plan.crosswalkStripes.length;
  const markMesh = kit.instanced(unitBox, kit.lambert("#FFFFFF"), marks, { name: "road-markings" });
  let k = 0;
  for (const r of plan.dashes) {
    boxAt(markMesh, k, r, ROAD_Y + 0.0015, MARK_H);
    setInstanceColor(markMesh, k++, GROUND_COLORS.dash);
  }
  for (const r of plan.crosswalkStripes) {
    boxAt(markMesh, k, r, ROAD_Y + 0.0015, MARK_H);
    setInstanceColor(markMesh, k++, GROUND_COLORS.marking);
  }
  finishInstances(markMesh, k);
}
