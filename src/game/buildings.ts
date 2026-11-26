// Edificios: vestíbulo (planta baja), pisos de datos en corte abierto, hueco del ascensor con
// cabina, azotea con baliza de estado y rótulo. Las paredes tienen las cuatro caras y se
// desvanecen según el ángulo de la cámara para que el interior se vea desde cualquier lado.
import * as THREE from "three";
import type { Building, Floor, FloorKind, Selection } from "../lib/types";
import { DEPARTMENTS, SERVER_STATE_INFO } from "../lib/types";
import type { LabelBounds } from "./camera";
import { MaterialKit, MeshBatch, type SharedGeometries } from "./engine/resources";
import {
  CABIN_D,
  CABIN_H,
  CABIN_W,
  ENTRANCE_W,
  ENTRANCE_X,
  FLOOR_D,
  FLOOR_H,
  FLOOR_W,
  LOBBY_H,
  PLINTH_MARGIN,
  ROOF_T,
  SHAFT_D,
  SHAFT_GAP,
  SHAFT_W,
  SHAFT_X,
  SHAFT_Z,
  SLAB_T,
  WALL_T,
  sortedFloors,
  type BuildingLayout,
} from "./layout";
import { createGlowTexture, createLabelTexture, createWindowTexture, mixHex } from "./sprites";

/** Píxeles lógicos del rótulo por unidad de mundo. */
export const LABEL_PX_PER_UNIT = 56;
/** Altura del rótulo sobre la azotea. */
const LABEL_LIFT = 1.05;
/** Hueco de la puerta del ascensor en el lateral +x de cada nivel (z local). */
const DOOR_Z_MIN = SHAFT_Z - SHAFT_D / 2 + 0.03;
const DOOR_Z_MAX = SHAFT_Z + SHAFT_D / 2 - 0.03;
/** Altura de la puerta del vestíbulo (y del travesaño del escaparate). */
const LOBBY_DOOR_H = 1.3;
/** Dirección (x, z normalizada) del hueco del ascensor desde el centro del edificio. */
const SHAFT_DIR_X = SHAFT_X / Math.hypot(SHAFT_X, SHAFT_Z);
const SHAFT_DIR_Z = SHAFT_Z / Math.hypot(SHAFT_X, SHAFT_Z);
/** Atenuación mínima de un edificio sin foco (multiplica colores). */
export const DIM_FACTOR = 0.25;

export type WallSide = "front" | "back" | "left" | "right";
export const WALL_SIDES: readonly WallSide[] = ["front", "back", "left", "right"];

export interface WallEntry {
  mesh: THREE.Mesh;
  material: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial;
  side: WallSide;
  /** Opacidad máxima (1 = pared; < 1 = vidrio). */
  baseOpacity: number;
  /** Factor mínimo al desvanecerse (0 = desaparece; el vidrio conserva un reflejo). */
  minFactor: number;
  /** Seleccionable cuando está opaca (se deshabilita al desvanecerse). */
  pickable: boolean;
  /** Último factor aplicado (NaN = nunca). */
  applied: number;
}

export interface LevelView {
  level: number;
  group: THREE.Group;
  floorId: string | null;
  walls: WallEntry[];
}

export interface Animated {
  /** Avanza la animación; `t` en segundos. */
  update: (t: number) => void;
  /** Deja el objeto en su pose estática (movimiento reducido). */
  rest: () => void;
}

export interface BuildingView {
  building: Building;
  layout: BuildingLayout;
  group: THREE.Group;
  /** Índice = nivel (0 = vestíbulo). */
  levels: LevelView[];
  roof: THREE.Group;
  shaft: THREE.Group;
  label: THREE.Sprite;
  labelMaterial: THREE.SpriteMaterial;
  labelKey: string;
  /** Entrada del rótulo en el encuadre (su tamaño cuenta). */
  labelBounds: LabelBounds;
  /** Puntos de la huella que deben caber en el encuadre (mundo). */
  boundsPoints: THREE.Vector3[];
  lamp: THREE.MeshBasicMaterial;
  stateColor: THREE.Color;
  glow: THREE.Sprite;
  glowMaterial: THREE.SpriteMaterial;
  phase: number;
  kit: MaterialKit;
  animated: Animated[];
  /** Atenuación aplicada y objetivo (1 = normal). */
  dim: number;
  dimGoal: number;
  /** Último nivel visible (foco) o null si se ve entero. */
  cutLevel: number | null;
  /** Materiales del hueco y la cabina que se desvanecen cuando tapan el interior. */
  shaftFade: FadeEntry[];
  shaftApplied: number;
}

/** Material que se desvanece con el ángulo de la cámara. */
export interface FadeEntry {
  material: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial;
  baseOpacity: number;
  minFactor: number;
}

export interface BuildContext {
  geometries: SharedGeometries;
  /** Registra un objeto seleccionable del núcleo. */
  register: (object: THREE.Object3D, target: Selection) => void;
}

/* ------------------------------------------------------------------ */
/* Construcción                                                         */
/* ------------------------------------------------------------------ */

export function buildBuilding(ctx: BuildContext, building: Building, layout: BuildingLayout, bIndex: number): BuildingView {
  const kit = new MaterialKit();
  const group = new THREE.Group();
  group.name = `building:${building.id}`;
  group.position.set(layout.origin.x, 0, layout.origin.z);

  const facade = building.skin.facadeColor;
  const accent = building.skin.accentColor;
  const darkFacade = mixHex(facade, "#000000", 0.35);
  const buildingTarget: Selection = { level: "building", buildingId: building.id };
  const animated: Animated[] = [];
  const g = ctx.geometries;

  // Zócalo bajo toda la huella (incluido el hueco del ascensor).
  const base = new MeshBatch(g.unitBox);
  const plinthW = FLOOR_W + SHAFT_GAP + SHAFT_W + PLINTH_MARGIN * 2;
  const plinthCx = (FLOOR_W / 2 + SHAFT_GAP + SHAFT_W - FLOOR_W / 2) / 2;
  base.add(
    g.unitBox,
    kit.std("#16213A", 1),
    new THREE.Matrix4().makeScale(plinthW, 0.06, FLOOR_D + PLINTH_MARGIN * 2).setPosition(plinthCx, 0.03, 0),
    false,
    true,
  );
  base.flush(group);

  const floors = sortedFloors(building);
  const levels: LevelView[] = [];
  levels.push(buildLobby(ctx, kit, building, layout, bIndex, group));
  floors.forEach((floor, i) => levels.push(buildFloorLevel(ctx, kit, building, floor, i + 1, bIndex, group, animated)));

  const shaftFade: FadeEntry[] = [];
  const shaft = buildShaft(ctx, kit, building, layout, group, shaftFade);
  buildCabin(kit, g, building, layout, group, shaftFade);

  // Azotea: clic → edificio.
  const roof = new THREE.Group();
  roof.name = "roof";
  group.add(roof);
  const roofBase = layout.roofBaseY;
  const roofTop = layout.roofTopY;
  const roofBatch = new MeshBatch(g.unitBox);
  roofBatch.box(FLOOR_W + 0.14, ROOF_T, FLOOR_D + 0.14, 0, roofBase + ROOF_T / 2, 0, kit.std(darkFacade, 0.9));
  const parapetMat = kit.std(mixHex(facade, "#FFFFFF", 0.08));
  roofBatch.box(FLOOR_W + 0.14, 0.16, 0.08, 0, roofTop + 0.08, -FLOOR_D / 2 - 0.03, parapetMat);
  roofBatch.box(0.08, 0.16, FLOOR_D + 0.14, -FLOOR_W / 2 - 0.03, roofTop + 0.08, 0, parapetMat);
  roofBatch.box(FLOOR_W + 0.14, 0.04, 0.06, 0, roofTop + 0.02, FLOOR_D / 2 + 0.04, kit.basic(accent), false);
  roofBatch.box(0.06, 0.04, FLOOR_D + 0.14, FLOOR_W / 2 + 0.04, roofTop + 0.02, 0, kit.basic(accent), false);
  // Baliza de estado (RF-05): color por estado + halo pulsante.
  const bx = FLOOR_W / 2 - 0.55;
  const bz = -FLOOR_D / 2 + 0.55;
  roofBatch.box(0.08, 0.5, 0.08, bx, roofTop + 0.25, bz, kit.std("#475569", 0.6, 0.4));
  registerAll(ctx, roofBatch.flush(roof), buildingTarget);

  const stateHex = SERVER_STATE_INFO[building.state].color;
  const lamp = new THREE.MeshBasicMaterial({ color: stateHex, toneMapped: false });
  const bulb = new THREE.Mesh(g.ball, lamp);
  bulb.scale.setScalar(0.26);
  bulb.position.set(bx, roofTop + 0.6, bz);
  roof.add(bulb);
  ctx.register(bulb, buildingTarget);
  const glowMaterial = new THREE.SpriteMaterial({
    map: createGlowTexture(),
    color: stateHex,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const glow = new THREE.Sprite(glowMaterial);
  glow.position.copy(bulb.position);
  glow.scale.setScalar(1.1);
  roof.add(glow);

  // Rótulo: nombre + host + estado en texto (el estado nunca solo por color).
  const label = buildingLabelTexture(building);
  const labelMaterial = new THREE.SpriteMaterial({
    map: label.texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const labelSprite = new THREE.Sprite(labelMaterial);
  const lw = label.width / LABEL_PX_PER_UNIT;
  const lh = label.height / LABEL_PX_PER_UNIT;
  labelSprite.center.set(0.5, 0);
  labelSprite.scale.set(lw, lh, 1);
  labelSprite.position.set(0, roofTop + LABEL_LIFT, 0);
  labelSprite.renderOrder = 10;
  group.add(labelSprite);
  ctx.register(labelSprite, buildingTarget);

  // Puntos para el encuadre: huella completa (zócalo + ascensor) hasta el remate del hueco.
  const fp = layout.footprint;
  const boundsPoints: THREE.Vector3[] = [];
  for (const x of [fp.minX, fp.maxX]) {
    for (const z of [fp.minZ, fp.maxZ]) {
      for (const y of [0, Math.max(roofTop + 0.8, layout.elevator.topY)]) boundsPoints.push(new THREE.Vector3(x, y, z));
    }
  }

  return {
    building,
    layout,
    group,
    levels,
    roof,
    shaft,
    label: labelSprite,
    labelMaterial,
    labelKey: buildingLabelKey(building),
    labelBounds: { center: new THREE.Vector3(layout.origin.x, roofTop + LABEL_LIFT, layout.origin.z), w: lw, h: lh },
    boundsPoints,
    lamp,
    stateColor: new THREE.Color(stateHex),
    glow,
    glowMaterial,
    phase: bIndex * 1.7,
    kit,
    animated,
    dim: 1,
    dimGoal: 1,
    cutLevel: null,
    shaftFade,
    shaftApplied: Number.NaN,
  };
}

export function buildingLabelKey(building: Building): string {
  return `${building.name}\u0000${building.host}\u0000${building.state}`;
}

/** Textura del rótulo (cacheada en sprites.ts por contenido: no se libera al cambiarla). */
export function buildingLabelTexture(building: Building): ReturnType<typeof createLabelTexture> {
  return createLabelTexture(
    [
      { text: building.name, color: "#F1F5F9", size: 20, bold: true },
      { text: building.host, color: "#A3B3CC", size: 14 },
      {
        text: `● ${SERVER_STATE_INFO[building.state].label.toUpperCase()}`,
        color: SERVER_STATE_INFO[building.state].color,
        size: 13,
        bold: true,
      },
    ],
    building.skin.accentColor,
  );
}

/* ---------------- Paredes ---------------- */

interface WallSpec {
  side: WallSide;
  /** Centro local y tamaño de la caja. */
  x: number;
  z: number;
  length: number;
  height: number;
  y: number;
}

/** Pared con ventanas (material propio: se desvanece por separado). */
function windowWall(
  kit: MaterialKit,
  geometries: SharedGeometries,
  building: Building,
  spec: WallSpec,
  seed: number,
  darken: number,
): WallEntry {
  const facade = mixHex(building.skin.facadeColor, "#000000", darken);
  const texture = createWindowTexture({
    facadeColor: facade,
    accentColor: building.skin.accentColor,
    timeOfDay: building.skin.timeOfDay,
    seed,
  });
  const material = kit.track(
    new THREE.MeshStandardMaterial({
      map: texture,
      emissiveMap: texture,
      emissive: "#FFFFFF",
      emissiveIntensity: building.skin.timeOfDay === "night" ? 0.32 : 0.14,
      roughness: 0.9,
      // Siempre transparente: cambiar `transparent` en caliente obligaría a recompilar el shader.
      transparent: true,
    }),
  );
  const alongX = spec.side === "front" || spec.side === "back";
  const mesh = new THREE.Mesh(geometries.unitBox, material);
  mesh.scale.set(alongX ? spec.length : WALL_T, spec.height, alongX ? WALL_T : spec.length);
  mesh.position.set(spec.x, spec.y, spec.z);
  // Solo las caras del fondo proyectan sombra: con la cámara girada el interior sigue iluminado.
  mesh.castShadow = spec.side === "back" || spec.side === "left";
  mesh.receiveShadow = true;
  return { mesh, material, side: spec.side, baseOpacity: 1, minFactor: 0, pickable: true, applied: Number.NaN };
}

/** Panel de vidrio (vestíbulo). Un material por lado: cada lado se desvanece por separado. */
function glassWall(kit: MaterialKit, geometries: SharedGeometries, spec: WallSpec): WallEntry {
  const material = kit.custom(
    `lobby-glass:${spec.side}`,
    () => new THREE.MeshBasicMaterial({ color: "#9CC9F5", transparent: true, opacity: 0.2, depthWrite: false, toneMapped: false }),
  );
  const alongX = spec.side === "front" || spec.side === "back";
  const mesh = new THREE.Mesh(geometries.unitBox, material);
  mesh.scale.set(alongX ? spec.length : 0.04, spec.height, alongX ? 0.04 : spec.length);
  mesh.position.set(spec.x, spec.y, spec.z);
  mesh.renderOrder = 1;
  return { mesh, material, side: spec.side, baseOpacity: 0.2, minFactor: 0.45, pickable: false, applied: Number.NaN };
}

/** Cuatro paredes de un nivel; la derecha deja libre la puerta del ascensor. */
function levelWalls(
  kit: MaterialKit,
  geometries: SharedGeometries,
  building: Building,
  height: number,
  seedBase: number,
): WallEntry[] {
  const y = SLAB_T + height / 2;
  const rightLen = FLOOR_D / 2 - DOOR_Z_MAX;
  return [
    windowWall(kit, geometries, building, { side: "back", x: 0, z: -FLOOR_D / 2 + WALL_T / 2, length: FLOOR_W, height, y }, seedBase, 0),
    windowWall(kit, geometries, building, { side: "left", x: -FLOOR_W / 2 + WALL_T / 2, z: 0, length: FLOOR_D, height, y }, seedBase + 101, 0.12),
    windowWall(kit, geometries, building, { side: "front", x: 0, z: FLOOR_D / 2 - WALL_T / 2, length: FLOOR_W, height, y }, seedBase + 203, 0.06),
    windowWall(
      kit,
      geometries,
      building,
      { side: "right", x: FLOOR_W / 2 - WALL_T / 2, z: DOOR_Z_MAX + rightLen / 2, length: rightLen, height, y },
      seedBase + 307,
      0.18,
    ),
  ];
}

/* ---------------- Elementos comunes de cada nivel ---------------- */

/** Pilares de las cuatro esquinas, franja del departamento y marco de la puerta del ascensor. */
function levelFrame(batch: MeshBatch, kit: MaterialKit, building: Building, height: number, stripColor: string | null): void {
  const pillar = kit.std(mixHex(building.skin.facadeColor, "#000000", 0.35));
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      batch.box(0.14, height, 0.14, sx * (FLOOR_W / 2 - 0.07), height / 2, sz * (FLOOR_D / 2 - 0.07), pillar);
    }
  }
  if (stripColor) {
    // Franja del departamento en los cuatro bordes: se lee desde cualquier ángulo.
    const strip = kit.custom(`strip:${stripColor}`, () => new THREE.MeshBasicMaterial({ color: stripColor, toneMapped: false }));
    batch.box(FLOOR_W + 0.02, 0.1, 0.06, 0, SLAB_T - 0.05, FLOOR_D / 2 + 0.02, strip, false);
    batch.box(FLOOR_W + 0.02, 0.1, 0.06, 0, SLAB_T - 0.05, -FLOOR_D / 2 - 0.02, strip, false);
    batch.box(0.06, 0.1, FLOOR_D + 0.02, FLOOR_W / 2 + 0.02, SLAB_T - 0.05, 0, strip, false);
    batch.box(0.06, 0.1, FLOOR_D + 0.02, -FLOOR_W / 2 - 0.02, SLAB_T - 0.05, 0, strip, false);
  }
  // Marco de la puerta del ascensor (lateral +x, al fondo) + botón de llamada.
  const metal = kit.std("#64748B", 0.45, 0.6);
  const doorTop = SLAB_T + CABIN_H + 0.04;
  batch.box(0.06, doorTop - SLAB_T, 0.06, FLOOR_W / 2 - 0.03, (doorTop + SLAB_T) / 2, DOOR_Z_MIN, metal);
  batch.box(0.06, doorTop - SLAB_T, 0.06, FLOOR_W / 2 - 0.03, (doorTop + SLAB_T) / 2, DOOR_Z_MAX, metal);
  batch.box(0.06, 0.06, DOOR_Z_MAX - DOOR_Z_MIN + 0.06, FLOOR_W / 2 - 0.03, doorTop, SHAFT_Z, metal);
  batch.box(0.02, 0.06, 0.04, FLOOR_W / 2 - 0.07, SLAB_T + 0.6, DOOR_Z_MAX + 0.12, kit.basic(building.skin.accentColor), false);
}

/* ---------------- Vestíbulo ---------------- */

function buildLobby(
  ctx: BuildContext,
  kit: MaterialKit,
  building: Building,
  layout: BuildingLayout,
  bIndex: number,
  parent: THREE.Group,
): LevelView {
  const group = layout.lobby.group;
  group.position.set(0, 0, 0);
  parent.add(group);
  const g = ctx.geometries;
  const facade = building.skin.facadeColor;
  const accent = building.skin.accentColor;
  const wallH = LOBBY_H - SLAB_T;
  const target: Selection = { level: "building", buildingId: building.id };
  const batch = new MeshBatch(g.unitBox);

  // Losa y pavimento claro (piedra) con alfombra de la entrada al ascensor.
  batch.box(FLOOR_W, SLAB_T, FLOOR_D, 0, SLAB_T / 2, 0, kit.std(mixHex(facade, "#0B1220", 0.25), 0.9));
  batch.add(
    g.unitBox,
    kit.std(mixHex("#94A3B8", facade, 0.45), 0.7),
    new THREE.Matrix4().makeScale(FLOOR_W - 0.2, 0.01, FLOOR_D - 0.2).setPosition(0, SLAB_T + 0.005, 0),
    false,
    true,
  );
  const rug = kit.std(mixHex(accent, "#0B1220", 0.55), 1);
  batch.add(g.unitBox, rug, new THREE.Matrix4().makeScale(ENTRANCE_W - 0.2, 0.012, 1.3).setPosition(ENTRANCE_X, SLAB_T + 0.012, FLOOR_D / 2 - 0.75), false, true);
  batch.add(g.unitBox, rug, new THREE.Matrix4().makeScale(1.55, 0.012, 0.6).setPosition(1.3, SLAB_T + 0.012, SHAFT_Z + 0.15), false, true);
  levelFrame(batch, kit, building, LOBBY_H, null);

  // Escaparate en la fachada +z: puerta (marco + dintel), travesaño a la altura de la puerta y
  // montantes. Son piezas finas: no tapan el interior y dejan leer la entrada desde la vista
  // inicial, donde el vidrio (cara que mira a la cámara) queda casi transparente.
  const frame = kit.std(mixHex(facade, "#000000", 0.45), 0.55, 0.3);
  const zf = FLOOR_D / 2 - 0.04;
  const doorL = ENTRANCE_X - ENTRANCE_W / 2;
  const doorR = ENTRANCE_X + ENTRANCE_W / 2;
  const transomY = SLAB_T + LOBBY_DOOR_H;
  batch.box(0.07, LOBBY_H - SLAB_T, 0.07, doorL, (SLAB_T + LOBBY_H) / 2, zf, frame);
  batch.box(0.07, LOBBY_H - SLAB_T, 0.07, doorR, (SLAB_T + LOBBY_H) / 2, zf, frame);
  batch.box(FLOOR_W - 0.14, 0.05, 0.06, 0, transomY, zf, frame, false);
  for (const x of [-1.15, 1.75]) batch.box(0.045, LOBBY_H - SLAB_T, 0.045, x, (SLAB_T + LOBBY_H) / 2, zf, frame, false);
  // Lateral +x de vidrio: travesaño y montante.
  const sideLen = FLOOR_D / 2 - DOOR_Z_MAX;
  batch.box(0.06, 0.05, sideLen, FLOOR_W / 2 - 0.04, transomY, DOOR_Z_MAX + sideLen / 2, frame, false);
  batch.box(0.045, LOBBY_H - SLAB_T, 0.045, FLOOR_W / 2 - 0.04, (SLAB_T + LOBBY_H) / 2, DOOR_Z_MAX + sideLen / 2, frame, false);
  // Felpudo delante de la puerta (sobre el zócalo).
  batch.box(ENTRANCE_W + 0.2, 0.04, 0.32, ENTRANCE_X, 0.08, FLOOR_D / 2 + 0.17, kit.std(mixHex(accent, "#0B1220", 0.4), 0.95), false);

  registerAll(ctx, batch.flush(group), target);

  // Rótulo RECEPCIÓN sobre la puerta, mirando a la calle (de espaldas no se ve: no sale en espejo).
  const sign = createLabelTexture([{ text: "RECEPCIÓN", color: "#F1F5F9", size: 16, bold: true }], accent);
  const signMaterial = kit.track(new THREE.MeshBasicMaterial({ map: sign.texture, transparent: true, toneMapped: false }));
  const signMesh = new THREE.Mesh(g.plane, signMaterial);
  const signH = Math.min(0.3, LOBBY_H - transomY - 0.08);
  signMesh.scale.set((sign.width / sign.height) * signH, signH, 1);
  signMesh.position.set(ENTRANCE_X, transomY + 0.03 + signH / 2, FLOOR_D / 2 + 0.006);
  signMesh.renderOrder = 2;
  group.add(signMesh);
  ctx.register(signMesh, target);

  // Paredes: fondo y lateral con ventanas; fachadas +z/+x de vidrio con hueco de entrada.
  const y = SLAB_T + wallH / 2;
  const seed = bIndex * 11;
  const walls: WallEntry[] = [
    windowWall(kit, g, building, { side: "back", x: 0, z: -FLOOR_D / 2 + WALL_T / 2, length: FLOOR_W, height: wallH, y }, seed + 50, 0),
    windowWall(kit, g, building, { side: "left", x: -FLOOR_W / 2 + WALL_T / 2, z: 0, length: FLOOR_D, height: wallH, y }, seed + 151, 0.12),
  ];
  const leftEnd = doorL - 0.04;
  const rightStart = doorR + 0.04;
  walls.push(glassWall(kit, g, { side: "front", x: (-FLOOR_W / 2 + leftEnd) / 2, z: zf, length: leftEnd + FLOOR_W / 2, height: wallH, y }));
  walls.push(glassWall(kit, g, { side: "front", x: (rightStart + FLOOR_W / 2) / 2, z: zf, length: FLOOR_W / 2 - rightStart, height: wallH, y }));
  walls.push(glassWall(kit, g, { side: "right", x: FLOOR_W / 2 - 0.04, z: DOOR_Z_MAX + sideLen / 2, length: sideLen, height: wallH, y }));

  for (const wall of walls) {
    group.add(wall.mesh);
    if (wall.pickable) ctx.register(wall.mesh, target);
  }
  return { level: 0, group, floorId: null, walls };
}

function registerAll(ctx: BuildContext, meshes: THREE.Object3D[], target: Selection): void {
  for (const m of meshes) ctx.register(m, target);
}

/* ---------------- Pisos de datos ---------------- */

function buildFloorLevel(
  ctx: BuildContext,
  kit: MaterialKit,
  building: Building,
  floor: Floor,
  level: number,
  bIndex: number,
  parent: THREE.Group,
  animated: Animated[],
): LevelView {
  const group = new THREE.Group();
  group.name = `level:${level}`;
  group.position.y = LOBBY_H + (level - 1) * FLOOR_H;
  parent.add(group);

  const g = ctx.geometries;
  const dept = DEPARTMENTS[floor.kind];
  const facade = building.skin.facadeColor;
  const wallH = FLOOR_H - SLAB_T;
  const target: Selection = { level: "floor", buildingId: building.id, floorId: floor.id };
  const batch = new MeshBatch(g.unitBox);

  // Losa.
  batch.box(FLOOR_W, SLAB_T, FLOOR_D, 0, SLAB_T / 2, 0, kit.std(mixHex(facade, "#0B1220", 0.25), 0.9));
  // Pavimento interior ligeramente teñido con el color del departamento.
  batch.add(
    g.unitBox,
    kit.std(mixHex("#1E293B", dept.color, 0.12), 1),
    new THREE.Matrix4().makeScale(FLOOR_W - 0.2, 0.01, FLOOR_D - 0.2).setPosition(0, SLAB_T + 0.005, 0),
    false,
    true,
  );
  levelFrame(batch, kit, building, FLOOR_H, dept.color);
  addFurniture(batch, kit, g, group, floor.kind, dept.color, animated);
  // Todo lo estático del piso (losa, muebles, franjas) selecciona el piso.
  registerAll(ctx, batch.flush(group), target);

  const walls = levelWalls(kit, g, building, wallH, bIndex * 11 + level);
  for (const wall of walls) {
    group.add(wall.mesh);
    ctx.register(wall.mesh, target);
  }
  return { level, group, floorId: floor.id, walls };
}

/* ---------------- Mobiliario por tipo de piso ---------------- */

function addFurniture(
  batch: MeshBatch,
  kit: MaterialKit,
  g: SharedGeometries,
  group: THREE.Group,
  kind: FloorKind,
  deptColor: string,
  animated: Animated[],
): void {
  const y0 = SLAB_T;
  switch (kind) {
    case "infra": {
      const rackMat = kit.std("#0F172A", 0.6, 0.3);
      const ledColors = ["#34D399", "#38BDF8", "#34D399", "#FBBF24", "#34D399", "#38BDF8"];
      for (let r = 0; r < 4; r++) {
        const x = -1.45 + r * 0.82;
        batch.box(0.6, 1.0, 0.55, x, y0 + 0.5, -1.0, rackMat);
        for (let l = 0; l < 6; l++) {
          const color = ledColors[(l + r) % ledColors.length] ?? "#34D399";
          batch.box(0.06, 0.04, 0.02, x - 0.18 + (l % 2) * 0.1, y0 + 0.2 + Math.floor(l / 2) * 0.28, -0.72, kit.basic(color), false);
        }
        batch.box(0.44, 0.02, 0.02, x + 0.05, y0 + 0.86, -0.72, kit.basic(deptColor), false);
      }
      // Bandeja de cables.
      batch.box(3.3, 0.05, 0.2, -0.2, y0 + 1.12, -1.05, kit.std("#334155", 0.7, 0.4), false);
      break;
    }
    case "workspace":
    case "marketing":
    case "management": {
      const deskMat = kit.std(kind === "management" ? "#7C4A2D" : "#CBD5E1", 0.75);
      const legMat = kit.std("#334155", 0.6, 0.3);
      const screen = kit.basic(mixHex(deptColor, "#E0F2FE", 0.45));
      const desks = kind === "management" ? [0] : [-1.05, 1.05];
      const width = kind === "management" ? 1.8 : 1.15;
      for (const x of desks) {
        batch.box(width, 0.06, 0.6, x, y0 + 0.55, -0.55, deskMat);
        batch.box(0.05, 0.52, 0.5, x - width / 2 + 0.06, y0 + 0.26, -0.55, legMat);
        batch.box(0.05, 0.52, 0.5, x + width / 2 - 0.06, y0 + 0.26, -0.55, legMat);
        // Monitor.
        batch.box(0.06, 0.16, 0.06, x, y0 + 0.66, -0.7, legMat);
        batch.box(0.56, 0.34, 0.05, x, y0 + 0.9, -0.72, kit.std("#0F172A", 0.5));
        batch.box(0.5, 0.28, 0.01, x, y0 + 0.9, -0.69, screen, false);
        // Silla.
        batch.box(0.4, 0.06, 0.4, x, y0 + 0.36, 0.0, kit.std("#1E293B"));
        batch.box(0.4, 0.4, 0.06, x, y0 + 0.6, 0.18, kit.std("#1E293B"));
      }
      if (kind === "marketing") {
        // Panel de campaña en la pared del fondo.
        batch.box(0.9, 0.5, 0.02, 0, y0 + 0.95, -FLOOR_D / 2 + WALL_T + 0.02, kit.basic(mixHex(deptColor, "#FFFFFF", 0.2)), false);
      }
      if (kind === "management") addPlant(batch, kit, g, 1.45, -1.05, 1);
      break;
    }
    case "bar": {
      // Barra + estantería con botellas + taburetes.
      batch.box(3.0, 0.62, 0.5, 0, y0 + 0.31, -0.3, kit.std("#7C4A2D", 0.7));
      batch.box(3.1, 0.06, 0.58, 0, y0 + 0.65, -0.3, kit.std("#A16207", 0.4, 0.1));
      batch.box(3.2, 0.06, 0.3, 0, y0 + 0.75, -1.25, kit.std("#4B5563"));
      const bottleColors = ["#22C55E", "#F59E0B", "#38BDF8", "#EF4444", "#A78BFA", "#FDE68A"];
      for (let i = 0; i < 9; i++) {
        const mat = kit.std(bottleColors[i % bottleColors.length] ?? "#22C55E", 0.3, 0.1);
        batch.piece(g.cylinder, mat, -1.4 + i * 0.35, y0 + 0.93, -1.25, 0.1, 0.3, 0.1);
      }
      for (const x of [-1.0, 0, 1.0]) {
        batch.piece(g.cylinder, kit.std("#334155", 0.6, 0.3), x, y0 + 0.45, 0.25, 0.3, 0.06, 0.3, false);
        batch.box(0.05, 0.42, 0.05, x, y0 + 0.21, 0.25, kit.std("#1F2937"));
      }
      break;
    }
    case "disco": {
      // Pista de baile: 4 materiales que rotan sus colores.
      const palette = ["#E879F9", "#38BDF8", "#FDE047", "#A78BFA"];
      const tileMats = palette.map((c, i) =>
        kit.custom(`disco:${i}`, () => new THREE.MeshBasicMaterial({ color: c, toneMapped: false })),
      );
      for (let ix = 0; ix < 5; ix++) {
        for (let iz = 0; iz < 3; iz++) {
          const m = tileMats[(ix + iz) % tileMats.length];
          if (m) batch.box(0.6, 0.02, 0.6, -1.32 + ix * 0.66, y0 + 0.012, -1.0 + iz * 0.66, m, false);
        }
      }
      // Bola de espejos colgada del techo (se anima: no va en el lote).
      const ball = new THREE.Mesh(
        g.ball,
        kit.track(
          new THREE.MeshStandardMaterial({
            color: "#E5E7EB",
            metalness: 0.6,
            roughness: 0.25,
            flatShading: true,
            emissive: "#64748B",
            emissiveIntensity: 0.4,
          }),
        ),
      );
      ball.scale.setScalar(0.42);
      ball.position.set(0, FLOOR_H - 0.42, -0.4);
      // Gira: no proyecta sombra (el mapa de sombras solo se recalcula cuando algo cambia).
      ball.castShadow = false;
      group.add(ball);
      batch.box(0.02, 0.2, 0.02, 0, FLOOR_H - 0.1, -0.4, kit.std("#94A3B8"), false);
      // Altavoces (dejan libre el paso hacia la puerta del ascensor).
      batch.box(0.45, 0.8, 0.4, -1.55, y0 + 0.4, -1.1, kit.std("#111827", 0.5));
      batch.box(0.45, 0.8, 0.4, 1.55, y0 + 0.4, -1.1, kit.std("#111827", 0.5));
      let step = -1;
      const paint = (s: number): void => {
        const dim = kit.dim;
        tileMats.forEach((m, i) => m.color.set(palette[(i + s) % palette.length] ?? "#E879F9").multiplyScalar(dim));
      };
      animated.push({
        update: (t) => {
          ball.rotation.y = t * 0.8;
          const s = Math.floor(t * 2);
          if (s !== step) {
            step = s;
            paint(s);
          }
        },
        rest: () => {
          ball.rotation.y = 0;
          step = -1;
          paint(0);
        },
      });
      break;
    }
    case "recreation": {
      batch.box(2.6, 0.02, 1.4, 0, y0 + 0.012, -0.6, kit.std("#166534", 1), false);
      addPlant(batch, kit, g, -1.6, -1.0, 1.1);
      addPlant(batch, kit, g, 1.45, -1.0, 0.9);
      addPlant(batch, kit, g, -0.2, -1.15, 0.75);
      // Banco.
      batch.box(1.4, 0.07, 0.4, 0.6, y0 + 0.4, -0.45, kit.std("#92400E", 0.7));
      batch.box(1.4, 0.3, 0.06, 0.6, y0 + 0.6, -0.65, kit.std("#92400E", 0.7));
      batch.box(0.06, 0.38, 0.36, 0.0, y0 + 0.19, -0.45, kit.std("#1F2937"));
      batch.box(0.06, 0.38, 0.36, 1.2, y0 + 0.19, -0.45, kit.std("#1F2937"));
      break;
    }
  }
}

function addPlant(batch: MeshBatch, kit: MaterialKit, g: SharedGeometries, x: number, z: number, size: number): void {
  batch.piece(g.cylinder, kit.std("#9A3412", 0.8), x, SLAB_T + 0.15 * size, z, 0.3 * size, 0.3 * size, 0.3 * size);
  const leaves = kit.custom("leaves", () => new THREE.MeshStandardMaterial({ color: "#22C55E", flatShading: true, roughness: 0.8 }));
  batch.piece(g.leaf, leaves, x, SLAB_T + 0.55 * size, z, 0.55 * size, 0.7 * size, 0.55 * size);
}

/* ---------------- Hueco del ascensor y cabina ---------------- */

function buildShaft(
  ctx: BuildContext,
  kit: MaterialKit,
  building: Building,
  layout: BuildingLayout,
  parent: THREE.Group,
  fade: FadeEntry[],
): THREE.Group {
  const g = ctx.geometries;
  const shaft = new THREE.Group();
  shaft.name = "elevator-shaft";
  parent.add(shaft);
  const top = layout.elevator.topY;
  const batch = new MeshBatch(g.unitBox);
  // Estructura con material propio (siempre transparente): se desvanece cuando el hueco queda
  // entre la cámara y el interior del edificio.
  const frame = kit.custom(
    "shaft-frame",
    () => new THREE.MeshStandardMaterial({ color: mixHex(building.skin.facadeColor, "#000000", 0.45), roughness: 0.5, metalness: 0.4, transparent: true }),
  );
  fade.push({ material: frame, baseOpacity: 1, minFactor: 0.18 });
  const hx = SHAFT_W / 2;
  const hz = SHAFT_D / 2;
  // Postes de las esquinas de suelo a remate.
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) batch.box(0.06, top, 0.06, SHAFT_X + sx * (hx - 0.03), top / 2, SHAFT_Z + sz * (hz - 0.03), frame);
  }
  // Anillos a la altura de cada losa.
  for (let level = 0; level <= layout.levelCount; level++) {
    const y = level === layout.levelCount ? layout.roofBaseY : layout.levelBaseY(level) + SLAB_T / 2;
    batch.box(SHAFT_W, 0.05, 0.05, SHAFT_X, y, SHAFT_Z + hz - 0.025, frame, false);
    batch.box(SHAFT_W, 0.05, 0.05, SHAFT_X, y, SHAFT_Z - hz + 0.025, frame, false);
    batch.box(0.05, 0.05, SHAFT_D, SHAFT_X + hx - 0.025, y, SHAFT_Z, frame, false);
  }
  // Foso y cuarto de máquinas sobre la azotea.
  batch.box(SHAFT_W - 0.04, 0.04, SHAFT_D - 0.04, SHAFT_X, 0.02, SHAFT_Z, kit.std("#0F172A", 1), false);
  const capH = top - layout.roofBaseY;
  batch.box(SHAFT_W + 0.08, capH * 0.45, SHAFT_D + 0.08, SHAFT_X, top - capH * 0.225, SHAFT_Z, kit.std(mixHex(building.skin.facadeColor, "#000000", 0.3), 0.8));
  batch.box(SHAFT_W + 0.12, 0.04, SHAFT_D + 0.12, SHAFT_X, top + 0.02, SHAFT_Z, kit.basic(building.skin.accentColor), false);
  const target: Selection = { level: "building", buildingId: building.id };
  registerAll(ctx, batch.flush(shaft), target);

  // Vidrio del hueco: una caja translúcida (solo caras delanteras) que no tapa la cabina.
  const glassMaterial = kit.track(
    new THREE.MeshBasicMaterial({ color: "#7DD3FC", transparent: true, opacity: 0.12, depthWrite: false, toneMapped: false }),
  );
  fade.push({ material: glassMaterial, baseOpacity: 0.12, minFactor: 0.3 });
  const glass = new THREE.Mesh(g.unitBox, glassMaterial);
  glass.scale.set(SHAFT_W - 0.04, layout.roofBaseY, SHAFT_D - 0.04);
  glass.position.set(SHAFT_X, layout.roofBaseY / 2, SHAFT_Z);
  glass.renderOrder = 1;
  shaft.add(glass);
  return shaft;
}

function buildCabin(
  kit: MaterialKit,
  g: SharedGeometries,
  building: Building,
  layout: BuildingLayout,
  parent: THREE.Group,
  fade: FadeEntry[],
): void {
  const cabin = layout.elevator.cabin;
  cabin.position.set(SHAFT_X, layout.elevator.stopY(0), SHAFT_Z);
  parent.add(cabin);
  // Piezas sueltas en el grupo de la cabina (se mueve entera). Materiales propios y transparentes:
  // se desvanecen con el hueco; quien viaja dentro (sprite) sigue viéndose.
  const metal = kit.custom("cabin-metal", () => new THREE.MeshStandardMaterial({ color: "#CBD5E1", roughness: 0.35, metalness: 0.6, transparent: true }));
  const dark = kit.custom("cabin-dark", () => new THREE.MeshStandardMaterial({ color: "#334155", roughness: 0.6, metalness: 0.4, transparent: true }));
  fade.push({ material: metal, baseOpacity: 1, minFactor: 0.35 }, { material: dark, baseOpacity: 1, minFactor: 0.35 });
  const add = (w: number, h: number, d: number, x: number, y: number, z: number, m: THREE.Material): void => {
    const mesh = new THREE.Mesh(g.unitBox, m);
    mesh.scale.set(w, h, d);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    cabin.add(mesh);
  };
  add(CABIN_W, 0.05, CABIN_D, 0, 0.025, 0, dark);
  add(CABIN_W, 0.05, CABIN_D, 0, CABIN_H, 0, metal);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) add(0.04, CABIN_H, 0.04, sx * (CABIN_W / 2 - 0.02), CABIN_H / 2, sz * (CABIN_D / 2 - 0.02), metal);
  }
  // Panel trasero (−z) y pasamanos: el resto queda abierto para ver a quien viaja dentro.
  add(CABIN_W, CABIN_H - 0.05, 0.03, 0, CABIN_H / 2, -CABIN_D / 2 + 0.015, metal);
  add(0.03, 0.03, CABIN_D * 0.8, CABIN_W / 2 - 0.03, 0.5, 0, dark);
  const light = new THREE.Mesh(
    g.unitBox,
    kit.custom("cabin-light", () => new THREE.MeshBasicMaterial({ color: mixHex(building.skin.accentColor, "#FFFFFF", 0.6), toneMapped: false })),
  );
  light.scale.set(CABIN_W * 0.6, 0.02, CABIN_D * 0.5);
  light.position.set(0, CABIN_H - 0.035, 0);
  cabin.add(light);
}

/* ------------------------------------------------------------------ */
/* Estado en caliente                                                   */
/* ------------------------------------------------------------------ */

/** Actualiza baliza y rótulo sin reconstruir. Devuelve true si cambió el tamaño del rótulo. */
export function updateBuildingInPlace(view: BuildingView, building: Building): boolean {
  let resized = false;
  if (view.building.state !== building.state) {
    view.stateColor.set(SERVER_STATE_INFO[building.state].color);
    view.glowMaterial.color.copy(view.stateColor);
    applyBuildingDim(view);
  }
  view.building = building;
  const labelKey = buildingLabelKey(building);
  if (labelKey !== view.labelKey) {
    view.labelKey = labelKey;
    const label = buildingLabelTexture(building);
    view.labelMaterial.map = label.texture;
    const lw = label.width / LABEL_PX_PER_UNIT;
    const lh = label.height / LABEL_PX_PER_UNIT;
    view.label.scale.set(lw, lh, 1);
    if (lw !== view.labelBounds.w || lh !== view.labelBounds.h) {
      view.labelBounds.w = lw;
      view.labelBounds.h = lh;
      resized = true;
    }
  }
  return resized;
}

/** Aplica la atenuación actual a materiales, baliza y rótulo. */
export function applyBuildingDim(view: BuildingView): void {
  const d = view.dim;
  view.kit.setDim(d);
  view.lamp.color.copy(view.stateColor).multiplyScalar(d);
  view.glowMaterial.opacity = 0.85 * d;
  // El rótulo se atenúa menos: sigue siendo legible.
  view.labelMaterial.color.setScalar(0.55 + 0.45 * ((d - DIM_FACTOR) / (1 - DIM_FACTOR)));
}

/**
 * Oculta los niveles por encima de `level` y la azotea (foco en un piso). null = todo visible.
 * Devuelve true si cambió algo (hay que rehacer las sombras).
 */
export function setBuildingCut(view: BuildingView, level: number | null): boolean {
  if (view.cutLevel === level) return false;
  view.cutLevel = level;
  for (const lv of view.levels) lv.group.visible = level === null || lv.level <= level;
  view.roof.visible = level === null;
  return true;
}

/** Pulso de la baliza (con movimiento). */
export function animateBuilding(view: BuildingView, t: number): void {
  const pulse = 0.5 + 0.5 * Math.sin(t * 3 + view.phase);
  view.glow.scale.setScalar(0.9 + pulse * 0.6);
  view.glowMaterial.opacity = (0.45 + pulse * 0.5) * view.dim;
  const animated = view.animated;
  for (let i = 0; i < animated.length; i++) animated[i]?.update(t);
}

/** Pose estática (movimiento reducido). */
export function restBuilding(view: BuildingView): void {
  view.glow.scale.setScalar(1.1);
  view.glowMaterial.opacity = 0.85 * view.dim;
  for (const a of view.animated) a.rest();
}

/**
 * Desvanece las paredes según el ángulo: `sideFactor[side]` (0..1) para todos los niveles y
 * `focusFactor` para el nivel enfocado (más agresivo: se ve el piso entero).
 * Devuelve true si alguna pared apareció o desapareció (cambian las sombras).
 */
export function applyWallFade(
  view: BuildingView,
  sideFactor: Readonly<Record<WallSide, number>>,
  focusLevel: number | null,
  focusFactor: Readonly<Record<WallSide, number>>,
  setPickable: (object: THREE.Object3D, enabled: boolean) => void,
): boolean {
  let visibilityChanged = false;
  // Bucles por índice: se ejecuta en cada frame mientras la cámara gira.
  for (let l = 0; l < view.levels.length; l++) {
    const lv = view.levels[l];
    if (!lv) continue;
    const factors = focusLevel !== null && lv.level === focusLevel ? focusFactor : sideFactor;
    for (let w = 0; w < lv.walls.length; w++) {
      const wall = lv.walls[w];
      if (!wall) continue;
      const f = factors[wall.side];
      if (f === wall.applied) continue;
      wall.applied = f;
      const o = wall.baseOpacity * Math.max(wall.minFactor, f);
      wall.material.opacity = o;
      wall.material.depthWrite = wall.baseOpacity >= 1 && f >= 0.98;
      const visible = o > 0.01;
      if (visible !== wall.mesh.visible) {
        wall.mesh.visible = visible;
        visibilityChanged = true;
      }
      if (wall.pickable) setPickable(wall.mesh, f >= 0.5);
    }
  }
  return visibilityChanged;
}

/**
 * Factor (0..1) del hueco del ascensor según el acimut: 1 = opaco; baja cuando el hueco queda
 * entre la cámara y el interior (cámara por el lado +x, p. ej. tras girar 90°).
 */
export function shaftFadeFactor(azimuth: number): number {
  const dot = Math.sin(azimuth) * SHAFT_DIR_X + Math.cos(azimuth) * SHAFT_DIR_Z;
  const t = Math.max(0, Math.min(1, (dot - 0.55) / 0.3));
  return 1 - t * t * (3 - 2 * t);
}

export function applyShaftFade(view: BuildingView, factor: number): void {
  if (factor === view.shaftApplied) return;
  view.shaftApplied = factor;
  for (let i = 0; i < view.shaftFade.length; i++) {
    const entry = view.shaftFade[i];
    if (!entry) continue;
    const f = Math.max(entry.minFactor, factor);
    entry.material.opacity = entry.baseOpacity * f;
    entry.material.depthWrite = entry.baseOpacity >= 1 && f >= 0.98;
  }
}

/** Libera materiales propios del edificio y los lotes instanciados. */
export function disposeBuilding(view: BuildingView): void {
  view.group.traverse((object) => {
    if (object instanceof THREE.InstancedMesh) object.dispose();
  });
  view.kit.dispose();
  view.lamp.dispose();
  view.glowMaterial.dispose();
  view.labelMaterial.dispose();
}
