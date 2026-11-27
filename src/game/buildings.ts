// Edificios: vestíbulo (planta baja), pisos de datos en corte abierto, hueco del ascensor con
// cabina, azotea con baliza de estado y rótulo. Las paredes tienen las cuatro caras y se
// desvanecen según el ángulo de la cámara para que el interior se vea desde cualquier lado.
// El exterior (fachada, marco, entrada, revestimiento del hueco y remate) depende del estilo
// arquitectónico del edificio (src/game/building-styles, T14).
import * as THREE from "three";
import type { Building, BuildingStyle, Floor, Selection } from "../lib/types";
import { DEPARTMENTS, SERVER_STATE_INFO } from "../lib/types";
import {
  LIGHT_VARIANTS,
  buildStyleParts,
  fallbackStyle,
  stylePalette,
  wallTextures,
  type LeveledMesh,
  type StylePalette,
  type WallKind,
} from "./building-styles/index";
import type { LabelBounds } from "./camera";
import { MaterialKit, MeshBatch, type SharedGeometries } from "./engine/resources";
import { buildInterior, type DecorWall } from "./interiors/index";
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
import { createGlowTexture, createLabelTexture, mixHex } from "./sprites";

// La escena resuelve los estilos de todo el mundo y los pasa en `BuildContext.styles`.
export { resolveBuildingStyles } from "./building-styles/index";

/** Píxeles lógicos del rótulo por unidad de mundo. */
export const LABEL_PX_PER_UNIT = 56;
/** Altura del rótulo sobre la azotea. */
const LABEL_LIFT = 1.05;
/** Holgura mínima entre lo más alto del remate y la base del rótulo. */
const LABEL_CROWN_GAP = 0.35;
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
  /** Decoración colgada de las paredes (pantallas, pizarras, neones): se oculta con su pared. */
  decor?: Readonly<Record<DecorWall, THREE.Group>>;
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
  /** Estilo arquitectónico con el que se construyó. */
  style: BuildingStyle;
  /** Marco y piezas de pared del estilo: un InstancedMesh por material con conteo por nivel. */
  styleMeshes: LeveledMesh[];
  /** Pared visible (factor ≥ 0,5) en los niveles normales y en el nivel enfocado. */
  sideOn: Record<WallSide, boolean>;
  focusSideOn: Record<WallSide, boolean>;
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
  /**
   * Estilos de todo el mundo (`resolveBuildingStyles`): sin repetir con ≤ 7 edificios. Si falta,
   * cada edificio usa su estilo explícito o el de su hash (`fallbackStyle`).
   */
  styles?: ReadonlyMap<string, BuildingStyle>;
}

/* ------------------------------------------------------------------ */
/* Construcción                                                         */
/* ------------------------------------------------------------------ */

export function buildBuilding(ctx: BuildContext, building: Building, layout: BuildingLayout, bIndex: number): BuildingView {
  const kit = new MaterialKit();
  const group = new THREE.Group();
  group.name = `building:${building.id}`;
  group.position.set(layout.origin.x, 0, layout.origin.z);

  const buildingTarget: Selection = { level: "building", buildingId: building.id };
  const animated: Animated[] = [];
  const g = ctx.geometries;
  // Estilo: el del mundo resuelto (sin repetir) o, sin contexto, el explícito o el del hash.
  const style = ctx.styles?.get(building.id) ?? fallbackStyle(building);
  const palette = stylePalette(style, building.skin);

  // Zócalo bajo toda la huella (incluido el hueco del ascensor).
  const base = new MeshBatch(g.unitBox);
  const plinthW = FLOOR_W + SHAFT_GAP + SHAFT_W + PLINTH_MARGIN * 2;
  const plinthCx = (FLOOR_W / 2 + SHAFT_GAP + SHAFT_W - FLOOR_W / 2) / 2;
  base.add(
    g.unitBox,
    kit.std(palette.plinth, 1),
    new THREE.Matrix4().makeScale(plinthW, 0.06, FLOOR_D + PLINTH_MARGIN * 2).setPosition(plinthCx, 0.03, 0),
    false,
    true,
  );
  base.flush(group);

  const floors = sortedFloors(building);
  const levels: LevelView[] = [];
  const walls: WallLook = { style, palette, bIndex };
  levels.push(buildLobby(ctx, kit, building, layout, group, walls));
  floors.forEach((floor, i) => levels.push(buildFloorLevel(ctx, kit, building, floor, i + 1, group, animated, walls)));

  const shaftFade: FadeEntry[] = [];
  const shaft = buildShaft(ctx, kit, layout, group, shaftFade, palette);
  buildCabin(kit, g, building, layout, group, shaftFade);

  // Azotea: clic → edificio.
  const roof = new THREE.Group();
  roof.name = "roof";
  group.add(roof);
  const roofBase = layout.roofBaseY;
  const roofTop = layout.roofTopY;
  const roofBatch = new MeshBatch(g.unitBox);
  roofBatch.box(FLOOR_W + 0.14, ROOF_T, FLOOR_D + 0.14, 0, roofBase + ROOF_T / 2, 0, kit.std(palette.roof, 0.9));
  // Baliza de estado (RF-05): color por estado + halo pulsante. Los remates de los estilos la
  // respetan (ninguna pieza ancha entra en su cono de visión: building-styles/common.ts).
  const bx = FLOOR_W / 2 - 0.55;
  const bz = -FLOOR_D / 2 + 0.55;
  roofBatch.box(0.08, 0.5, 0.08, bx, roofTop + 0.25, bz, kit.std("#475569", 0.6, 0.4));
  registerAll(ctx, roofBatch.flush(roof), buildingTarget);

  // Exterior del estilo: marco (no seleccionable), piezas de pared, revestimiento del hueco
  // (se desvanece con él) y remate de la azotea (clic → edificio).
  const parts = buildStyleParts({
    style,
    kit,
    geometries: g,
    building,
    layout,
    targets: { building: group, roof, shaft },
    shaftFade,
    animated,
  });
  registerAll(ctx, parts.crown, buildingTarget);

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
  // RF-02: el rótulo queda siempre por encima de lo más alto del remate (nunca lo corta ni lo tapa).
  const labelY = Math.max(roofTop + LABEL_LIFT, parts.crownTop + LABEL_CROWN_GAP);
  labelSprite.position.set(0, labelY, 0);
  labelSprite.renderOrder = 10;
  group.add(labelSprite);
  ctx.register(labelSprite, buildingTarget);

  // Puntos para el encuadre: huella completa (zócalo + ascensor) hasta el remate (hueco o estilo).
  const fp = layout.footprint;
  const top = Math.max(roofTop + 0.8, layout.elevator.topY, parts.crownTop);
  const boundsPoints: THREE.Vector3[] = [];
  for (const x of [fp.minX, fp.maxX]) {
    for (const z of [fp.minZ, fp.maxZ]) {
      for (const y of [0, top]) boundsPoints.push(new THREE.Vector3(x, y, z));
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
    labelBounds: { center: new THREE.Vector3(layout.origin.x, labelY, layout.origin.z), w: lw, h: lh },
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
    style,
    styleMeshes: parts.leveled,
    sideOn: { front: true, back: true, left: true, right: true },
    focusSideOn: { front: true, back: true, left: true, right: true },
  };
}

export function buildingLabelKey(building: Building): string {
  return `${building.name}\u0000${building.host}\u0000${building.state}\u0000${building.publicView === true ? "public" : ""}`;
}

/**
 * Líneas del rótulo (RF-02): nombre, host y estado en texto (el estado nunca solo por color). En la
 * vista pública solo hay etiqueta genérica y «EN LÍNEA» / «SIN CONEXIÓN»: ni host ni salud.
 */
export function buildingLabelLines(building: Building): Array<{ text: string; color: string; size: number; bold?: boolean }> {
  if (building.publicView === true) {
    const online = building.state !== "offline";
    return [
      { text: building.name, color: "#F1F5F9", size: 20, bold: true },
      {
        text: online ? "● EN LÍNEA" : "● SIN CONEXIÓN",
        color: SERVER_STATE_INFO[online ? "healthy" : "offline"].color,
        size: 13,
        bold: true,
      },
    ];
  }
  const info = SERVER_STATE_INFO[building.state];
  return [
    { text: building.name, color: "#F1F5F9", size: 20, bold: true },
    { text: building.host, color: "#A3B3CC", size: 14 },
    { text: `● ${info.label.toUpperCase()}`, color: info.color, size: 13, bold: true },
  ];
}

/** Textura del rótulo (cacheada en sprites.ts por contenido: no se libera al cambiarla). */
export function buildingLabelTexture(building: Building): ReturnType<typeof createLabelTexture> {
  return createLabelTexture(buildingLabelLines(building), building.skin.accentColor);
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

/** Estilo de las paredes de un edificio (fachada pintada por estilo y variante de luces). */
interface WallLook {
  style: BuildingStyle;
  palette: StylePalette;
  bIndex: number;
}

const SIDE_INDEX: Readonly<Record<WallSide, number>> = { back: 0, left: 1, front: 2, right: 3 };

/** Textura según la longitud de la pared (las ventanas no se deforman entre paredes). */
function wallKindFor(side: WallSide, lobby: boolean): WallKind {
  if (side === "front" || side === "back") return lobby ? "lobbyLong" : "long";
  if (side === "left") return lobby ? "lobbyShort" : "short";
  return "right";
}

/**
 * Pared con fachada (material propio: se desvanece por separado). El mapa de día es la fachada del
 * estilo; el emisivo, sus ventanas encendidas (la fachada al ~30 %, como el brillo de la Fase 1),
 * con un patrón distinto por nivel y lado. `darken` sombrea cada lado (luz falsa).
 */
function windowWall(
  kit: MaterialKit,
  geometries: SharedGeometries,
  building: Building,
  spec: WallSpec,
  look: WallLook,
  level: number,
  darken: number,
): WallEntry {
  const skin = building.skin;
  const variant = (look.bIndex * 7 + level * 3 + SIDE_INDEX[spec.side]) % LIGHT_VARIANTS;
  const textures = wallTextures(
    look.style,
    wallKindFor(spec.side, level === 0),
    { facade: skin.facadeColor, accent: skin.accentColor, timeOfDay: skin.timeOfDay },
    variant,
  );
  const material = kit.track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color().setScalar(1 - darken),
      map: textures.map,
      emissiveMap: textures.lights,
      emissive: "#FFFFFF",
      emissiveIntensity: look.palette.windowGlow * (skin.timeOfDay === "night" ? 1 : 0.5),
      roughness: look.palette.wallRoughness,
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
  look: WallLook,
  level: number,
): WallEntry[] {
  const y = SLAB_T + height / 2;
  const rightLen = FLOOR_D / 2 - DOOR_Z_MAX;
  return [
    windowWall(kit, geometries, building, { side: "back", x: 0, z: -FLOOR_D / 2 + WALL_T / 2, length: FLOOR_W, height, y }, look, level, 0),
    windowWall(kit, geometries, building, { side: "left", x: -FLOOR_W / 2 + WALL_T / 2, z: 0, length: FLOOR_D, height, y }, look, level, 0.12),
    windowWall(kit, geometries, building, { side: "front", x: 0, z: FLOOR_D / 2 - WALL_T / 2, length: FLOOR_W, height, y }, look, level, 0.06),
    windowWall(
      kit,
      geometries,
      building,
      { side: "right", x: FLOOR_W / 2 - WALL_T / 2, z: DOOR_Z_MAX + rightLen / 2, length: rightLen, height, y },
      look,
      level,
      0.18,
    ),
  ];
}

/* ---------------- Elementos comunes de cada nivel ---------------- */

/**
 * Franja del departamento y marco de la puerta del ascensor. Los pilares de las esquinas los pone
 * el estilo (building-styles): un solo lote para todo el edificio.
 */
function levelFrame(batch: MeshBatch, kit: MaterialKit, building: Building, stripColor: string | null): void {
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
  parent: THREE.Group,
  look: WallLook,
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
  levelFrame(batch, kit, building, null);

  // Escaparate en la fachada +z: puerta (marco + dintel), travesaño a la altura de la puerta y
  // montantes. Son piezas finas: no tapan el interior y dejan leer la entrada desde la vista
  // inicial, donde el vidrio (cara que mira a la cámara) queda casi transparente. El color del
  // marco sale del estilo (acero, hierro, dorado…).
  const frame = kit.std(look.palette.storefront, 0.55, 0.3);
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

  // Paredes: fondo y lateral con la fachada del estilo; fachadas +z/+x de vidrio con la entrada.
  const y = SLAB_T + wallH / 2;
  const walls: WallEntry[] = [
    windowWall(kit, g, building, { side: "back", x: 0, z: -FLOOR_D / 2 + WALL_T / 2, length: FLOOR_W, height: wallH, y }, look, 0, 0),
    windowWall(kit, g, building, { side: "left", x: -FLOOR_W / 2 + WALL_T / 2, z: 0, length: FLOOR_D, height: wallH, y }, look, 0, 0.12),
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
  parent: THREE.Group,
  animated: Animated[],
  look: WallLook,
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

  // Losa (el pavimento y el mobiliario de cada departamento los pone src/game/interiors).
  batch.box(FLOOR_W, SLAB_T, FLOOR_D, 0, SLAB_T / 2, 0, kit.std(mixHex(facade, "#0B1220", 0.25), 0.9));
  levelFrame(batch, kit, building, dept.color);
  // Todo lo estático del piso (losa, muebles, franjas) selecciona el piso.
  registerAll(ctx, batch.flush(group), target);
  const interior = buildInterior({
    kind: floor.kind,
    kit,
    geometries: g,
    group,
    deptColor: dept.color,
    accentColor: building.skin.accentColor,
    animated,
  });
  registerAll(ctx, interior.pickables, target);

  const walls = levelWalls(kit, g, building, wallH, look, level);
  for (const wall of walls) {
    group.add(wall.mesh);
    ctx.register(wall.mesh, target);
  }
  return { level, group, floorId: floor.id, walls, decor: interior.decor };
}

/* ---------------- Hueco del ascensor y cabina ---------------- */

/**
 * Hueco del ascensor: foso y vidrio translúcido. Los pilares, anillos, panel trasero y cuarto de
 * máquinas los pone el estilo (revestimiento con materiales que se desvanecen con el hueco).
 */
function buildShaft(
  ctx: BuildContext,
  kit: MaterialKit,
  layout: BuildingLayout,
  parent: THREE.Group,
  fade: FadeEntry[],
  palette: StylePalette,
): THREE.Group {
  const g = ctx.geometries;
  const shaft = new THREE.Group();
  shaft.name = "elevator-shaft";
  parent.add(shaft);
  // Foso (bajo la cabina parada en el vestíbulo: no se ve, pero cierra el hueco).
  const pit = new THREE.Mesh(g.unitBox, kit.std("#0F172A", 1));
  pit.scale.set(SHAFT_W - 0.04, 0.04, SHAFT_D - 0.04);
  pit.position.set(SHAFT_X, 0.02, SHAFT_Z);
  pit.receiveShadow = true;
  shaft.add(pit);

  // Vidrio del hueco: una caja translúcida (solo caras delanteras) que no tapa la cabina.
  const glassMaterial = kit.track(
    new THREE.MeshBasicMaterial({
      color: palette.shaftGlass.color,
      transparent: true,
      opacity: palette.shaftGlass.opacity,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  fade.push({ material: glassMaterial, baseOpacity: palette.shaftGlass.opacity, minFactor: 0.3 });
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
  // El remate del estilo cuelga de la azotea: se oculta con ella.
  view.roof.visible = level === null;
  applyStyleCounts(view);
  return true;
}

/**
 * Marco y piezas de pared del estilo: cada malla tiene sus instancias ordenadas por nivel, así que
 * ocultar los niveles por encima del foco es acortar `count`. Las piezas colgadas de una pared se
 * ocultan con ella (en el nivel enfocado, con el factor más agresivo del foco).
 */
function applyStyleCounts(view: BuildingView): void {
  const cut = view.cutLevel;
  const meshes = view.styleMeshes;
  for (let i = 0; i < meshes.length; i++) {
    const lm = meshes[i];
    if (!lm) continue;
    const last = lm.prefix.length - 1;
    let count = lm.prefix[cut === null ? last : Math.min(cut, last)] ?? 0;
    if (lm.side) {
      if (!view.sideOn[lm.side]) count = 0;
      else if (cut !== null && !view.focusSideOn[lm.side]) count = cut > 0 ? (lm.prefix[Math.min(cut - 1, last)] ?? 0) : 0;
    }
    if (lm.mesh.count !== count) lm.mesh.count = count;
    lm.mesh.visible = count > 0;
  }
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
  // Piezas exteriores del estilo colgadas de cada pared: se ven si su pared se ve.
  let sidesChanged = false;
  for (let s = 0; s < WALL_SIDES.length; s++) {
    const side = WALL_SIDES[s];
    if (!side) continue;
    const on = sideFactor[side] >= 0.5;
    const focusOn = focusFactor[side] >= 0.5;
    if (view.sideOn[side] !== on || view.focusSideOn[side] !== focusOn) {
      view.sideOn[side] = on;
      view.focusSideOn[side] = focusOn;
      sidesChanged = true;
    }
  }
  if (sidesChanged) applyStyleCounts(view);
  // Bucles por índice: se ejecuta en cada frame mientras la cámara gira.
  for (let l = 0; l < view.levels.length; l++) {
    const lv = view.levels[l];
    if (!lv) continue;
    const factors = focusLevel !== null && lv.level === focusLevel ? focusFactor : sideFactor;
    // La decoración colgada (pantallas, pizarras, neones) desaparece con su pared: no flota.
    const decor = lv.decor;
    if (decor) {
      const back = factors.back >= 0.5;
      const left = factors.left >= 0.5;
      if (decor.back.visible !== back) {
        decor.back.visible = back;
        visibilityChanged = true;
      }
      if (decor.left.visible !== left) {
        decor.left.visible = left;
        visibilityChanged = true;
      }
    }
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
