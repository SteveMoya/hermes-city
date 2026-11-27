// Catálogo de coches de vóxeles (S3 + "estilos de carros hechos con boxels de diferentes marcas").
// Marcas ficticias, cada una con su lenguaje de diseño (sin logotipos ni marcas reales):
//  - Voltra: eléctricos, morro cerrado sin parrilla, barra de luz de lado a lado, techo negro.
//  - Pomme: retro redondeado, faros redondos en las aletas, cromados, llantas crema, pastel.
//  - Kanzen: precisión japonesa, parrilla fina con barra cromada, moldura cromada lateral.
//  - Hartwell: clásico familiar, paneles de madera, techo crema, baca con maletas.
//  - Ironpine: todoterreno cuadrado, parrilla de ranuras, rueda de repuesto, baca, snorkel.
//  - Bravado: americano, gran parrilla cromada o negra, franjas de carreras, toma en el capó.
//  - Mistral: deportivo en cuña, alerón, tomas laterales, techo negro.
//  - Pakko (reparto), Metrovia (autobús), Rescata (ambulancia), Verdi (basuras),
//    Chispa (food truck de rosquillas).
// Convención: frente = +x (como el resto de vehículos), y desde la calzada, z = ancho. Las cajas
// se dan en vóxeles (VOXEL = 0,08) y cada modelo es una geometría fusionada (un InstancedMesh por
// modelo). Faros, pilotos y destellos son superposiciones instanciadas aparte (vehicles.ts): aquí
// solo se declaran su sitio y tamaño. Puro (sin DOM).
import type * as THREE from "three";
import { VOXEL, VoxelModel, wheels, type Slot } from "./voxel";

export type CarKind =
  | "hatchback"
  | "coupe"
  | "sedan"
  | "wagon"
  | "suv"
  | "pickup"
  | "sports"
  | "muscle"
  | "minivan"
  | "van"
  | "taxi"
  | "bus"
  | "police"
  | "ambulance"
  | "garbage"
  | "foodtruck";

/** Par de luces simétricas (unidades del mundo): x = cara delantera/trasera, z = desplazamiento lateral. */
export interface LampSpec {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
}

export type BeaconColor = "red" | "blue" | "amber";

/** Destello (rotativo) en coordenadas locales del mundo: centro y tamaño. */
export interface BeaconSpec {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  color: BeaconColor;
}

export interface CarModel {
  id: string;
  brand: string;
  name: string;
  kind: CarKind;
  /** Colores de carrocería (sRGB); uno solo = librea fija. */
  palette: readonly number[];
  /** Peso en el reparto del tráfico (0 = solo si se pide expresamente). */
  weight: number;
  /** ¿Puede aparcar en el aparcamiento? */
  parkable: boolean;
  /** Medidas (unidades del mundo). */
  length: number;
  width: number;
  height: number;
  head: LampSpec;
  tail: LampSpec;
  beacons: readonly BeaconSpec[];
  /** Geometría fusionada (posición, normal, color, paint, glow). Cada llamada crea una nueva. */
  geometry(): THREE.BufferGeometry;
}

interface VoxLamp {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
}

interface VoxBeacon {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  color: BeaconColor;
}

interface ModelDef {
  id: string;
  brand: string;
  name: string;
  kind: CarKind;
  palette: readonly number[];
  weight: number;
  parkable: boolean;
  /** Largo y ancho en vóxeles (la caja envolvente de la carrocería). */
  L: number;
  W: number;
  head: VoxLamp;
  tail: VoxLamp;
  beacons?: readonly VoxBeacon[];
  shape(m: VoxelModel): void;
}

const lamp = (l: VoxLamp): LampSpec => ({ x: l.x * VOXEL, y: l.y * VOXEL, z: l.z * VOXEL, w: l.w * VOXEL, h: l.h * VOXEL });
const beacon = (b: VoxBeacon): BeaconSpec => ({ x: b.x * VOXEL, y: b.y * VOXEL, z: b.z * VOXEL, sx: b.sx * VOXEL, sy: b.sy * VOXEL, sz: b.sz * VOXEL, color: b.color });

function define(def: ModelDef): CarModel {
  // Altura real a partir de la geometría (una vez, al definir el catálogo).
  const probe = new VoxelModel();
  def.shape(probe);
  const g = probe.build();
  const height = g.boundingBox ? g.boundingBox.max.y : 0;
  g.dispose();
  return {
    id: def.id,
    brand: def.brand,
    name: def.name,
    kind: def.kind,
    palette: def.palette,
    weight: def.weight,
    parkable: def.parkable,
    length: def.L * VOXEL,
    width: def.W * VOXEL,
    height,
    head: lamp(def.head),
    tail: lamp(def.tail),
    beacons: (def.beacons ?? []).map(beacon),
    geometry() {
      const m = new VoxelModel();
      def.shape(m);
      return m.build();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Piezas comunes                                                       */
/* ------------------------------------------------------------------ */

/** Retrovisores a ambos lados. */
function mirrors(m: VoxelModel, x: number, y: number, hw: number, slot: Slot = "paint"): void {
  m.pair(x, x + 0.6, y, y + 0.6, hw, hw + 0.5, slot);
}

/** Matrícula delantera y trasera. */
function plates(m: VoxelModel, front: number, back: number, y: number): void {
  m.box(front, front + 0.12, y, y + 0.6, -1, 1, "plate");
  m.box(back - 0.12, back, y, y + 0.6, -1, 1, "plate");
}

/** Banda de cuadros en los costados (taxi). */
function checkerBand(m: VoxelModel, x0: number, x1: number, y: number, hw: number): void {
  let k = 0;
  for (let x = x0; x < x1 - 1e-6; x += 1, k++) {
    const a: Slot = k % 2 === 0 ? "black" : "white";
    const b: Slot = k % 2 === 0 ? "white" : "black";
    m.pair(x, x + 1, y, y + 0.35, hw, hw + 0.08, a);
    m.pair(x, x + 1, y + 0.35, y + 0.7, hw, hw + 0.08, b);
  }
}

/* ------------------------------------------------------------------ */
/* Modelos                                                              */
/* ------------------------------------------------------------------ */

const voltraPulse = define({
  id: "voltra-pulse",
  brand: "Voltra",
  name: "Pulse",
  kind: "hatchback",
  palette: [0xeef1f4, 0xb9c0c9, 0x2d7ff9, 0x7fe0c0, 0xff7a59],
  weight: 3,
  parkable: true,
  L: 14,
  W: 8,
  head: { x: 6.8, y: 3.05, z: 2.1, w: 3.4, h: 0.45 },
  tail: { x: -6.8, y: 3.2, z: 2.1, w: 3.4, h: 0.45 },
  shape(m) {
    m.box(-6.9, 6.9, 1, 1.6, -3.9, 3.9, "trim");
    m.box(-6.8, 6.8, 1.6, 3.5, -4, 4, "paint");
    m.box(-6.8, 4.6, 3.5, 4, -4, 4, "paint");
    // Morro cerrado: solo una toma baja negra.
    m.box(6.8, 6.95, 1.7, 2.3, -2.4, 2.4, "grille");
    // Cabina hasta la cola (hatchback) con techo de cristal negro.
    m.box(-6.4, 3.6, 4, 5, -3.5, 3.5, "glass");
    m.box(-6, 2.4, 5, 6, -3.5, 3.5, "glass");
    m.box(-6, 2.4, 6, 6.5, -3.5, 3.5, "black");
    m.box(-3.2, -0.2, 6.5, 6.55, -2.6, 2.6, "glassHi");
    m.pair(-1.5, -0.8, 4, 6, 3.45, 3.6, "paint");
    m.pair(-6.4, -5.6, 4, 6, 3.45, 3.6, "paint");
    mirrors(m, 3, 4, 4, "black");
    plates(m, 6.9, -6.9, 1.8);
    wheels(m, [4.4, -4.4], 4, 1.5, "white");
  },
});

const pommeBulle = define({
  id: "pomme-bulle",
  brand: "Pomme",
  name: "Bulle",
  kind: "coupe",
  palette: [0x9fd8c4, 0x9cc8ea, 0xf08f7c, 0xf3d98b, 0xc3a6e0],
  weight: 3,
  parkable: true,
  L: 13,
  W: 8,
  head: { x: 6.1, y: 3.0, z: 3.4, w: 0.9, h: 0.9 },
  tail: { x: -6.1, y: 2.9, z: 3.4, w: 0.6, h: 0.8 },
  shape(m) {
    m.box(-3.2, 3.2, 1, 1.5, -4, 4, "trim");
    m.box(-5.6, 5.6, 1.5, 3.8, -3.5, 3.5, "paint");
    m.box(-4.8, 4.4, 3.8, 4.2, -3.3, 3.3, "paint");
    // Aletas abombadas sobre las ruedas.
    m.pair(2.4, 6.1, 1.3, 3.6, 3.2, 4.1, "paint");
    m.pair(-6.1, -2.4, 1.3, 3.6, 3.2, 4.1, "paint");
    m.pair(3, 5.5, 3.6, 3.9, 3.3, 3.9, "paint");
    m.pair(-5.5, -3, 3.6, 3.9, 3.3, 3.9, "paint");
    // Morro y cola redondeados.
    m.box(5.6, 6.3, 1.7, 3.2, -2.4, 2.4, "paint");
    m.box(-6.3, -5.6, 1.7, 3.4, -2.8, 2.8, "paint");
    m.box(-6.35, -6.3, 2.2, 3, -1.8, 1.8, "trim");
    // Cúpula de cristal y techo.
    m.box(-4, 2.4, 4.2, 5.4, -3, 3, "glass");
    m.box(-3.4, 1.4, 5.4, 6.2, -2.8, 2.8, "glass");
    m.box(-3, 1, 6.2, 6.8, -2.6, 2.6, "paint");
    m.pair(-1, -0.4, 4.2, 6.2, 2.75, 3.1, "paint");
    // Parachoques cromados.
    m.box(6.2, 6.7, 1.2, 1.8, -3.8, 3.8, "chrome");
    m.box(-6.7, -6.2, 1.2, 1.8, -3.8, 3.8, "chrome");
    m.box(5.9, 6.4, 3.2, 3.6, -0.3, 0.3, "chrome");
    wheels(m, [4.2, -4.2], 4, 1.5, "rimCream");
  },
});

const kanzenSora = define({
  id: "kanzen-sora",
  brand: "Kanzen",
  name: "Sora",
  kind: "sedan",
  palette: [0xf2f2ee, 0x4a4f57, 0xa3242b, 0x26407a, 0xcdbb94],
  weight: 4,
  parkable: true,
  L: 16,
  W: 8,
  head: { x: 7.8, y: 3.15, z: 3.0, w: 1.5, h: 0.5 },
  tail: { x: -7.8, y: 3.25, z: 2.9, w: 1.8, h: 0.5 },
  shape(m) {
    m.box(-7.9, 7.9, 1, 1.6, -3.9, 3.9, "trim");
    m.box(-7.8, 7.8, 1.6, 3.6, -4, 4, "paint");
    m.box(-7.6, 5.4, 3.6, 4, -4, 4, "paint");
    // Moldura cromada lateral: la firma de Kanzen.
    m.pair(-7, 7, 2.7, 2.9, 4, 4.08, "chrome");
    // Parrilla fina con barra cromada.
    m.box(7.8, 7.95, 2.2, 3.1, -2.3, 2.3, "grille");
    m.box(7.95, 8.05, 2.55, 2.75, -2.3, 2.3, "chrome");
    m.box(-4.6, 3, 4, 5, -3.5, 3.5, "glass");
    m.box(-3.8, 2, 5, 6, -3.5, 3.5, "glass");
    m.box(-3.8, 2, 6, 6.5, -3.5, 3.5, "paint");
    m.pair(-1.2, -0.6, 4, 6, 3.45, 3.6, "paint");
    mirrors(m, 2.8, 4, 4);
    plates(m, 7.9, -7.9, 1.9);
    wheels(m, [5, -5], 4);
  },
});

const hartwellWoodie = define({
  id: "hartwell-woodie",
  brand: "Hartwell",
  name: "Woodie",
  kind: "wagon",
  palette: [0x3e6b4a, 0x7c2e2e, 0x8db6d6, 0xd9c48f],
  weight: 2,
  parkable: true,
  L: 17,
  W: 8,
  head: { x: 8.3, y: 2.9, z: 3.1, w: 0.9, h: 0.9 },
  tail: { x: -8.3, y: 3.1, z: 3.2, w: 0.8, h: 1.0 },
  shape(m) {
    m.box(-8.4, 8.4, 1, 1.6, -3.9, 3.9, "trim");
    m.box(-8.3, 8.3, 1.6, 3.6, -4, 4, "paint");
    m.box(-8.3, 5.4, 3.6, 4, -4, 4, "paint");
    // Paneles de madera con marcos oscuros.
    m.pair(-7.8, 4.6, 1.9, 3.5, 4, 4.08, "wood");
    m.pair(-7.8, 4.6, 3.5, 3.7, 4, 4.12, "woodDark");
    m.pair(-7.8, 4.6, 1.8, 1.95, 4, 4.12, "woodDark");
    for (const x of [-7.8, -4.4, -0.8, 4.4]) m.pair(x, x + 0.25, 1.9, 3.5, 4.05, 4.14, "woodDark");
    // Gran parrilla cromada.
    m.box(8.3, 8.45, 2, 3.3, -2.6, 2.6, "chrome");
    m.box(8.45, 8.5, 2.2, 3.1, -2.3, 2.3, "grille");
    // Cabina larga, techo crema y baca con maletas.
    m.box(-8, 3, 4, 5.1, -3.5, 3.5, "glass");
    m.box(-7.8, 2, 5.1, 6.1, -3.5, 3.5, "glass");
    m.box(-8, 2.2, 6.1, 6.6, -3.6, 3.6, "cream");
    m.pair(-1, -0.4, 4, 6.1, 3.45, 3.6, "paint");
    m.pair(-4.8, -4.2, 4, 6.1, 3.45, 3.6, "paint");
    m.pair(-7.5, 1.5, 6.6, 7.0, 2.8, 3.2, "chrome");
    m.box(-6.2, -2.4, 6.6, 7.6, -2.2, 0.6, "brown");
    m.box(-2, 0.6, 6.6, 7.3, -0.6, 2.2, "teal");
    m.box(8.3, 8.8, 1.2, 1.9, -3.9, 3.9, "chrome");
    m.box(-8.8, -8.3, 1.2, 1.9, -3.9, 3.9, "chrome");
    wheels(m, [5.4, -5.4], 4, 1.5, "rimCream");
  },
});

const ironpineRidge = define({
  id: "ironpine-ridge",
  brand: "Ironpine",
  name: "Ridge",
  kind: "suv",
  palette: [0x6b7447, 0xc9b48a, 0xb8612e, 0xe9e9e4, 0x2f5d5a],
  weight: 3,
  parkable: true,
  L: 16,
  W: 9,
  head: { x: 7.6, y: 4.3, z: 3.3, w: 1.0, h: 1.0 },
  tail: { x: -7.6, y: 4.6, z: 3.7, w: 0.7, h: 1.4 },
  shape(m) {
    m.box(-7.5, 7.5, 1.6, 2.4, -4, 4, "trim");
    m.box(-7.6, 7.6, 2.4, 5.2, -4.4, 4.4, "paint");
    // Aletines negros y estribos.
    m.pair(3.1, 7.2, 1.6, 4.2, 4.4, 4.7, "trim");
    m.pair(-7.2, -3.1, 1.6, 4.2, 4.4, 4.7, "trim");
    m.pair(-2.6, 2.6, 1.8, 2.2, 4.2, 4.8, "black");
    // Cabina cuadrada con parabrisas recto.
    m.box(-7.3, 3.4, 5.2, 7.4, -4, 4, "glass");
    m.box(-7.5, 3.6, 7.4, 8, -4.2, 4.2, "paint");
    m.pair(2.8, 3.6, 5.2, 7.4, 3.95, 4.15, "paint");
    m.pair(-1.2, -0.4, 5.2, 7.4, 3.95, 4.15, "paint");
    m.pair(-7.6, -6.6, 5.2, 7.4, 3.95, 4.15, "paint");
    // Baca con carga.
    m.pair(-6.8, 2.8, 8, 8.4, 3.3, 3.7, "black");
    for (const x of [-6.4, -2.2, 2]) m.box(x, x + 0.4, 8, 8.4, -3.5, 3.5, "black");
    m.box(-5.6, -2, 8.4, 9.5, -2.8, 0.6, "brown");
    m.box(-1.4, 1.6, 8.4, 9.2, -0.6, 2.6, "grey");
    // Rueda de repuesto, parrilla de ranuras, defensa y snorkel.
    m.box(-8.6, -7.6, 3, 6.4, -1.7, 1.7, "tire");
    m.box(-8.8, -8.6, 4, 5.4, -0.7, 0.7, "rimDark");
    m.box(7.6, 7.75, 3.6, 4.9, -2.3, 2.3, "grille");
    for (let k = -2; k <= 2; k++) m.box(7.75, 7.85, 3.7, 4.8, k * 0.9 - 0.22, k * 0.9 + 0.22, "chrome");
    m.box(7.8, 8.4, 2, 2.6, -3.4, 3.4, "black");
    m.pair(7.8, 8.4, 2, 4.4, 2.2, 2.7, "black");
    m.box(3.1, 3.7, 3.4, 8.3, 4.4, 4.9, "black");
    plates(m, 7.6, -7.6, 2.6);
    wheels(m, [5, -5], 4.5, 1.9, "rimDark");
  },
});

const bravadoMule = define({
  id: "bravado-mule",
  brand: "Bravado",
  name: "Mule",
  kind: "pickup",
  palette: [0xb3262b, 0x23262c, 0xebebe6, 0x4a6f99, 0xd8762a],
  weight: 3,
  parkable: true,
  L: 18,
  W: 9,
  head: { x: 8.8, y: 4.0, z: 3.8, w: 0.9, h: 0.8 },
  tail: { x: -8.8, y: 4.9, z: 3.9, w: 0.7, h: 1.4 },
  shape(m) {
    m.box(-9, 9, 1.4, 2.2, -4.2, 4.2, "trim");
    m.box(-8.8, 8.8, 2.2, 4.6, -4.5, 4.5, "paint");
    // Cabina.
    m.box(-1.5, 3.4, 4.6, 5.6, -4, 4, "glass");
    m.box(-1.5, 2.8, 5.6, 6.8, -4, 4, "glass");
    m.box(-1.7, 2.8, 6.8, 7.4, -4.1, 4.1, "paint");
    m.box(-1.9, -1.5, 4.6, 7.4, -4.1, 4.1, "paint");
    m.pair(0.6, 1.2, 4.6, 6.8, 3.95, 4.15, "paint");
    // Caja de carga con portón, forro y carga.
    m.pair(-8.8, -1.9, 4.6, 5.8, 3.8, 4.5, "paint");
    m.box(-8.8, -8.2, 4.6, 5.8, -4.5, 4.5, "paint");
    m.box(-8.2, -1.9, 4.6, 4.7, -3.8, 3.8, "trim");
    m.box(-7.4, -4.6, 4.7, 6.6, -3.2, -0.4, "wood");
    m.box(-4.2, -2.4, 4.7, 5.9, 0.2, 3.2, "green");
    // Gran parrilla cromada (Bravado) y parachoques.
    m.box(8.8, 9, 2.6, 4.6, -3.2, 3.2, "chrome");
    m.box(9, 9.05, 2.9, 4.3, -2.8, 2.8, "grille");
    m.box(9.05, 9.15, 3.45, 3.75, -2.8, 2.8, "chrome");
    m.box(8.8, 9.4, 1.6, 2.6, -4.2, 4.2, "chrome");
    m.box(-9.3, -8.8, 1.6, 2.4, -4.2, 4.2, "trim");
    mirrors(m, 2.6, 5, 4.5, "black");
    wheels(m, [5.6, -5.6], 4.5, 1.8, "chrome");
  },
});

const mistralFulmine = define({
  id: "mistral-fulmine",
  brand: "Mistral",
  name: "Fulmine",
  kind: "sports",
  palette: [0xd42a1e, 0xf3c11a, 0x8fd14f, 0xf0f0ec, 0x2b2f36],
  weight: 2,
  parkable: true,
  L: 16,
  W: 8.5,
  head: { x: 7.8, y: 2.35, z: 3.0, w: 1.5, h: 0.4 },
  tail: { x: -7.8, y: 2.9, z: 2.6, w: 2.2, h: 0.4 },
  shape(m) {
    m.box(-7.9, 7.9, 1, 1.5, -4, 4, "trim");
    // Cuña: morro bajo, zaga alta.
    m.box(-7.8, 4, 1.5, 3.2, -4.25, 4.25, "paint");
    m.box(4, 7.8, 1.5, 2.8, -4.25, 4.25, "paint");
    m.box(-7.8, -3.4, 3.2, 3.6, -4.1, 4.1, "paint");
    m.box(4.6, 6.6, 2.8, 2.9, -1.5, -0.5, "black");
    m.box(4.6, 6.6, 2.8, 2.9, 0.5, 1.5, "black");
    // Cabina baja con techo negro.
    m.box(-3.4, 2.6, 3.2, 4.4, -3.4, 3.4, "glass");
    m.box(-2.8, 1.4, 4.4, 5, -3.2, 3.2, "glass");
    m.box(-2.6, 1.2, 5, 5.3, -3.2, 3.2, "black");
    // Tomas laterales, splitter, alerón y escapes.
    m.pair(-3.4, -1.8, 1.8, 2.8, 4.25, 4.32, "black");
    m.box(7.8, 8.2, 1, 1.4, -3.9, 3.9, "black");
    m.pair(-7.4, -6.8, 3.6, 4.6, 2.2, 2.6, "black");
    m.box(-7.9, -6.3, 4.6, 5, -4, 4, "black");
    m.pair(-7.9, -6.3, 4.1, 5.2, 3.9, 4.1, "paint");
    m.box(-8.2, -7.8, 1.4, 1.8, -1, -0.3, "chrome");
    m.box(-8.2, -7.8, 1.4, 1.8, 0.3, 1, "chrome");
    wheels(m, [5, -5], 4.25, 1.5, "rimDark");
  },
});

const bravadoStallion = define({
  id: "bravado-stallion",
  brand: "Bravado",
  name: "Stallion",
  kind: "muscle",
  palette: [0xe0661f, 0x2649b8, 0x1b1d22, 0xbf1e2d, 0x2e6b3a, 0xf0c419],
  weight: 2,
  parkable: true,
  L: 17,
  W: 8.5,
  head: { x: 8.45, y: 2.9, z: 3.0, w: 0.9, h: 0.9 },
  tail: { x: -8.3, y: 3.0, z: 2.5, w: 2.6, h: 0.6 },
  shape(m) {
    m.box(-8.4, 8.4, 1, 1.6, -4.1, 4.1, "trim");
    m.box(-8.3, 8.3, 1.6, 3.8, -4.25, 4.25, "paint");
    // Cabina retrasada (capó largo) y cola fastback con alerón.
    m.box(-5, 0.6, 3.8, 4.8, -3.6, 3.6, "glass");
    m.box(-4.4, -0.2, 4.8, 5.8, -3.6, 3.6, "glass");
    m.box(-4.4, -0.2, 5.8, 6.3, -3.6, 3.6, "paint");
    m.box(-6.4, -5, 3.8, 4.4, -3.6, 3.6, "paint");
    m.box(-8.3, -7.6, 3.8, 4.2, -4, 4, "black");
    // Toma de aire en el capó y franjas de carreras dobles.
    m.box(2.4, 5, 3.8, 4.5, -1.1, 1.1, "black");
    for (const z of [-1.6, 0.6]) {
      m.box(0.6, 8.3, 3.8, 3.86, z, z + 1, "white");
      m.box(-4.4, -0.2, 6.3, 6.36, z, z + 1, "white");
      m.box(-8.3, -6.4, 3.8, 3.86, z, z + 1, "white");
      m.box(-6.4, -5, 4.4, 4.46, z, z + 1, "white");
    }
    // Parrilla negra ancha con faros dobles y parachoques cromados.
    m.box(8.3, 8.45, 2.1, 3.6, -3.9, 3.9, "grille");
    m.pair(8.45, 8.5, 2.5, 3.3, 1.5, 2.3, "lens");
    m.box(8.3, 8.8, 1.3, 2.1, -4.2, 4.2, "chrome");
    m.box(-8.8, -8.3, 1.3, 2.1, -4.2, 4.2, "chrome");
    m.pair(-3, -1.6, 2.2, 3.2, 4.25, 4.35, "black");
    wheels(m, [5.4, -5.4], 4.25, 1.6, "chrome");
  },
});

const kanzenNido = define({
  id: "kanzen-nido",
  brand: "Kanzen",
  name: "Nido",
  kind: "minivan",
  palette: [0x7fb4dd, 0xd8c7a3, 0xb7bec6, 0x93ad8b, 0xb73a3a],
  weight: 3,
  parkable: true,
  L: 17,
  W: 8.5,
  head: { x: 8.3, y: 3.5, z: 3.1, w: 1.5, h: 0.6 },
  tail: { x: -8.3, y: 5.0, z: 3.6, w: 0.6, h: 2.2 },
  shape(m) {
    m.box(-8.4, 8.4, 1, 1.6, -4.1, 4.1, "trim");
    m.box(-8.3, 8.3, 1.6, 4, -4.25, 4.25, "paint");
    m.box(-8.3, 6, 4, 4.4, -4.25, 4.25, "paint");
    // Gran cabina con parabrisas inclinado y techo blanco (dos tonos de Kanzen).
    m.box(-8, 5.6, 4.4, 6.6, -3.75, 3.75, "glass");
    m.box(-7.8, 4, 6.6, 8.4, -3.75, 3.75, "glass");
    m.box(-8, 4, 8.4, 9, -3.9, 3.9, "white");
    m.pair(1, 1.6, 4.4, 8.4, 3.7, 3.85, "paint");
    m.pair(-4.5, -3.9, 4.4, 8.4, 3.7, 3.85, "paint");
    m.pair(-8.2, -7.6, 4.4, 8.4, 3.7, 3.85, "paint");
    m.pair(-3.8, 0.9, 5.9, 6.05, 4.25, 4.3, "trim");
    m.pair(-7, 3, 9, 9.4, 3.1, 3.5, "black");
    m.box(8.3, 8.45, 2.3, 3.2, -2.4, 2.4, "grille");
    m.box(8.45, 8.55, 2.65, 2.85, -2.4, 2.4, "chrome");
    m.pair(-7, 7, 2.7, 2.9, 4.25, 4.32, "chrome");
    mirrors(m, 4.8, 4.6, 4.25);
    plates(m, 8.4, -8.4, 2);
    wheels(m, [5.4, -5.4], 4.25);
  },
});

const pakkoExpress = define({
  id: "pakko-express",
  brand: "Pakko",
  name: "Express",
  kind: "van",
  palette: [0xf1f1ec, 0xdfe7ef, 0x2f53a8],
  weight: 3,
  parkable: true,
  L: 18,
  W: 9,
  head: { x: 8.8, y: 4.2, z: 3.4, w: 1.2, h: 0.8 },
  tail: { x: -9, y: 3.4, z: 3.9, w: 0.6, h: 2.2 },
  shape(m) {
    m.box(-9, 8.9, 1, 1.7, -4.3, 4.3, "trim");
    // Caja de carga alta y morro corto.
    m.box(-9, 4, 1.7, 10.5, -4.5, 4.5, "paint");
    m.box(4, 8.8, 1.7, 5, -4.5, 4.5, "paint");
    m.box(4, 7, 5, 8.6, -4.1, 4.1, "glass");
    m.box(4, 6.2, 8.6, 9.6, -4.1, 4.1, "glass");
    m.box(4, 6.2, 9.6, 10.5, -4.3, 4.3, "paint");
    m.pair(4, 4.6, 5, 9.6, 4.05, 4.3, "paint");
    // Banda amarilla de la marca con su sello rojo, rejilla del techo y puertas traseras.
    m.pair(-8.6, 3.6, 5.4, 7.4, 4.5, 4.6, "yellow");
    m.pair(-3, -1, 5.7, 7.1, 4.6, 4.66, "red");
    m.box(-4, -2, 10.5, 11, -1, 1, "grey");
    m.box(-9.1, -9, 2, 10, -0.1, 0.1, "trim");
    m.box(-9.15, -9.1, 5.5, 6.3, -1.2, -0.6, "chrome");
    m.box(8.8, 8.95, 2.4, 4, -2.8, 2.8, "grille");
    m.box(8.8, 9.3, 1.3, 2.4, -4.3, 4.3, "trim");
    mirrors(m, 6.4, 6.6, 4.5, "black");
    plates(m, 9.3, -9.1, 1.6);
    wheels(m, [5.8, -5.8], 4.5, 1.6, "rimDark");
  },
});

const kanzenCab = define({
  id: "kanzen-cab",
  brand: "Kanzen",
  name: "Cab",
  kind: "taxi",
  palette: [0xf5c518],
  weight: 3,
  parkable: false,
  L: 16,
  W: 8,
  head: { x: 7.8, y: 3.15, z: 3.0, w: 1.5, h: 0.5 },
  tail: { x: -7.8, y: 3.25, z: 2.9, w: 1.8, h: 0.5 },
  shape(m) {
    m.box(-7.9, 7.9, 1, 1.6, -3.9, 3.9, "trim");
    m.box(-7.8, 7.8, 1.6, 3.6, -4, 4, "paint");
    m.box(-7.6, 5.4, 3.6, 4, -4, 4, "paint");
    checkerBand(m, -6, 6, 2.6, 4);
    m.box(7.8, 7.95, 2.2, 3.1, -2.3, 2.3, "grille");
    m.box(7.95, 8.05, 2.55, 2.75, -2.3, 2.3, "chrome");
    m.box(-4.6, 3, 4, 5, -3.5, 3.5, "glass");
    m.box(-3.8, 2, 5, 6, -3.5, 3.5, "glass");
    m.box(-3.8, 2, 6, 6.5, -3.5, 3.5, "paint");
    m.pair(-1.2, -0.6, 4, 6, 3.45, 3.6, "paint");
    // Letrero del techo (brilla de noche).
    m.box(-2.2, 0.2, 6.5, 6.7, -1.7, 1.7, "black");
    m.box(-2, 0, 6.7, 7.7, -1.5, 1.5, "signLit");
    m.box(-1.6, -0.4, 7.7, 7.8, -1.2, 1.2, "yellow");
    mirrors(m, 2.8, 4, 4, "black");
    plates(m, 7.9, -7.9, 1.9);
    wheels(m, [5, -5], 4);
  },
});

const metroviaCity = define({
  id: "metrovia-city",
  brand: "Metrovia",
  name: "City",
  kind: "bus",
  palette: [0xf97316],
  weight: 0,
  parkable: false,
  L: 38,
  W: 10,
  head: { x: 18.8, y: 3.6, z: 3.8, w: 1.4, h: 0.8 },
  tail: { x: -18.8, y: 4.2, z: 4.1, w: 0.8, h: 2.0 },
  shape(m) {
    m.box(-19, 19, 1.2, 2.2, -4.8, 4.8, "trim");
    m.box(-18.8, 18.8, 2.2, 7, -5, 5, "paint");
    // Banda de ventanas (se iluminan de noche) con montantes.
    m.box(-18.4, 16.6, 7, 10.6, -4.9, 4.9, "window");
    for (let x = -17.2; x < 15; x += 3.6) m.pair(x, x + 0.5, 7, 10.6, 4.88, 5, "paint");
    m.box(-18.8, 18.8, 10.6, 12.2, -5, 5, "paint");
    m.pair(-18.8, 18.8, 6.4, 7, 5, 5.08, "white");
    // Frontal: parabrisas, letrero de destino y parachoques.
    m.box(16.6, 18.8, 7, 10.6, -4.9, 4.9, "paint");
    m.box(18.8, 18.95, 4.4, 10.4, -4.4, 4.4, "glass");
    m.box(18.8, 19, 10.7, 11.9, -3.6, 3.6, "signLit");
    for (const z of [-2.8, -1.6, -0.4, 0.8, 2]) m.box(19, 19.05, 11, 11.6, z, z + 0.7, "black");
    m.box(18.8, 19.3, 1.4, 2.6, -4.8, 4.8, "trim");
    // Puertas en el lado de la acera (+z) y faldón trasero con rejilla del motor.
    m.box(13.6, 16, 2.4, 10.4, 4.95, 5.06, "glass");
    m.box(14.75, 14.85, 2.4, 10.4, 5.06, 5.1, "trim");
    m.box(-1.6, 0.8, 2.4, 10.4, 4.95, 5.06, "glass");
    m.box(-0.45, -0.35, 2.4, 10.4, 5.06, 5.1, "trim");
    m.box(-19, -18.8, 3, 6, -3.5, 3.5, "grille");
    m.box(-18.95, -18.8, 7.5, 10.2, -4, 4, "window");
    // Climatización en el techo.
    m.box(-10, -4, 12.2, 13.2, -3, 3, "grey");
    m.box(2, 6, 12.2, 12.8, -2.5, 2.5, "grey");
    wheels(m, [13.4, -11], 5, 2, "rimDark");
  },
});

const bravadoPatrol = define({
  id: "bravado-patrol",
  brand: "Bravado",
  name: "Patrol",
  kind: "police",
  palette: [0x1d2534],
  weight: 0,
  parkable: true,
  L: 16,
  W: 8.5,
  head: { x: 7.8, y: 3.1, z: 3.2, w: 1.2, h: 0.6 },
  tail: { x: -7.8, y: 3.2, z: 3.0, w: 1.6, h: 0.6 },
  beacons: [
    { x: -0.8, y: 7.15, z: -1.45, sx: 1.8, sy: 0.7, sz: 2.6, color: "red" },
    { x: -0.8, y: 7.15, z: 1.45, sx: 1.8, sy: 0.7, sz: 2.6, color: "blue" },
  ],
  shape(m) {
    m.box(-7.9, 7.9, 1, 1.6, -4.1, 4.1, "trim");
    m.box(-7.8, 7.8, 1.6, 3.6, -4.25, 4.25, "paint");
    m.box(-7.6, 5.4, 3.6, 4, -4.25, 4.25, "paint");
    // Puertas y techo blancos (librea).
    m.pair(-3.4, 3.2, 1.8, 3.95, 4.25, 4.32, "white");
    m.box(-4.6, 3, 4, 5, -3.6, 3.6, "glass");
    m.box(-3.8, 2, 5, 6, -3.6, 3.6, "glass");
    m.box(-3.8, 2, 6, 6.5, -3.6, 3.6, "white");
    m.pair(-1.2, -0.6, 4, 6, 3.55, 3.7, "black");
    // Base de la barra de luces (los destellos son superposiciones) y antena.
    m.box(-1.9, 0.3, 6.5, 6.8, -2.9, 2.9, "black");
    m.box(-6, -5.8, 4, 6.6, 2.5, 2.7, "black");
    // Defensa delantera.
    m.box(7.8, 8.6, 1.6, 2.2, -2.6, 2.6, "black");
    m.pair(7.8, 8.6, 1.6, 3.6, 1.6, 2.1, "black");
    m.box(7.8, 7.95, 2.3, 3.2, -1.4, 1.4, "grille");
    plates(m, 8.6, -7.9, 2.2);
    wheels(m, [5, -5], 4.25, 1.5, "rimDark");
  },
});

const rescata = define({
  id: "rescata-medic",
  brand: "Rescata",
  name: "Medic",
  kind: "ambulance",
  palette: [0xf4f4f0],
  weight: 0,
  parkable: false,
  L: 20,
  W: 9.5,
  head: { x: 9.8, y: 4.2, z: 3.5, w: 1.1, h: 0.7 },
  tail: { x: -10, y: 3.2, z: 4.1, w: 0.6, h: 1.8 },
  beacons: [
    { x: 5.8, y: 9.7, z: -2.1, sx: 1.2, sy: 0.6, sz: 1.8, color: "red" },
    { x: 5.8, y: 9.7, z: 2.1, sx: 1.2, sy: 0.6, sz: 1.8, color: "blue" },
    { x: -9.5, y: 11.9, z: -4.1, sx: 0.8, sy: 0.6, sz: 0.8, color: "red" },
    { x: -9.5, y: 11.9, z: 4.1, sx: 0.8, sy: 0.6, sz: 0.8, color: "red" },
  ],
  shape(m) {
    m.box(-10, 10, 1, 1.8, -4.5, 4.5, "trim");
    // Cabina.
    m.box(4.4, 9.8, 1.8, 5, -4.6, 4.6, "paint");
    m.box(4.4, 7.4, 5, 8.4, -4.2, 4.2, "glass");
    m.box(4.4, 7.2, 8.4, 9.2, -4.4, 4.4, "paint");
    m.box(4.8, 6.8, 9.2, 9.4, -3.4, 3.4, "black");
    // Caja sanitaria con franja roja y banda de cuadros naranja.
    m.box(-10, 4.4, 1.8, 11.6, -4.75, 4.75, "paint");
    m.pair(-10, 9.8, 4.2, 5.4, 4.6, 4.84, "red");
    m.box(9.8, 9.9, 4.2, 5.4, -4.6, 4.6, "red");
    let k = 0;
    for (let x = -9.6; x < 4; x += 1.2, k++) m.pair(x, x + 1.2, 9.6, 10.4, 4.75, 4.83, k % 2 === 0 ? "orange" : "white");
    m.pair(-2.2, 1.6, 6.4, 8.8, 4.75, 4.84, "window");
    // Puertas traseras con ventanas, parrilla y parachoques.
    m.box(-10.1, -10, 2.2, 11, -0.08, 0.08, "trim");
    m.box(-10.1, -10, 7.4, 10, -3.6, -0.6, "window");
    m.box(-10.1, -10, 7.4, 10, 0.6, 3.6, "window");
    m.box(9.8, 9.95, 2.4, 3.9, -2.6, 2.6, "grille");
    m.box(9.8, 10.3, 1.2, 2.3, -4.5, 4.5, "trim");
    mirrors(m, 7.6, 6.4, 4.6, "black");
    wheels(m, [6.6, -6.3], 4.75, 1.7, "rimDark");
  },
});

const verdiRecycle = define({
  id: "verdi-recycle",
  brand: "Verdi",
  name: "Recycle",
  kind: "garbage",
  palette: [0x3f8f4f],
  weight: 0,
  parkable: false,
  L: 26,
  W: 10,
  head: { x: 12.8, y: 4.4, z: 4.0, w: 1.2, h: 0.8 },
  tail: { x: -13, y: 3.0, z: 4.1, w: 0.6, h: 1.2 },
  beacons: [{ x: 10, y: 10.5, z: 0, sx: 1.2, sy: 0.6, sz: 1.2, color: "amber" }],
  shape(m) {
    m.box(-13, 13, 1.4, 2.6, -4.6, 4.6, "trim");
    // Cabina adelantada.
    m.box(7.6, 12.8, 2.6, 6.2, -5, 5, "paint");
    m.box(7.9, 12.85, 6.2, 9.4, -4.7, 4.7, "glass");
    m.box(7.6, 12.8, 9.4, 10.2, -5, 5, "paint");
    m.box(9.4, 10.6, 10.2, 10.3, -0.8, 0.8, "black");
    // Compactador con costillas, panel blanco con símbolo verde y tolva trasera.
    m.box(-11.5, 7.2, 2.6, 12, -5, 5, "paint");
    for (let x = -10; x < 7; x += 3) m.pair(x, x + 0.5, 3, 11.6, 5, 5.12, "paintShade");
    m.pair(-6.4, 1.6, 6, 9.6, 5, 5.1, "white");
    m.pair(-3.6, -1.2, 6.6, 9, 5.1, 5.15, "green");
    m.box(-13, -11.5, 2.2, 11, -4.8, 4.8, "paintShade");
    m.box(-13.1, -12.9, 3, 6.4, -4, 4, "black");
    let k = 0;
    for (let z = -4.4; z < 4.4; z += 1.1, k++) m.box(-13.15, -13, 7, 10.6, z, z + 1.1, k % 2 === 0 ? "yellow" : "black");
    m.box(12.8, 12.95, 3, 5.4, -3.4, 3.4, "grille");
    m.box(12.8, 13.3, 1.4, 2.8, -4.6, 4.6, "trim");
    mirrors(m, 11, 7, 5, "black");
    wheels(m, [10, -4.2, -7.8], 5, 2, "rimDark");
  },
});

const chispaDonas = define({
  id: "chispa-donas",
  brand: "Chispa",
  name: "Donas",
  kind: "foodtruck",
  palette: [0xf6b8cf, 0x9fe0cf, 0xffd88a],
  weight: 0,
  parkable: false,
  L: 22,
  W: 9.5,
  head: { x: 10.8, y: 4.2, z: 3.4, w: 1.1, h: 0.8 },
  tail: { x: -11, y: 3.2, z: 4.1, w: 0.6, h: 1.8 },
  shape(m) {
    m.box(-11, 11, 1, 1.8, -4.5, 4.5, "trim");
    // Cabina y caja-cocina.
    m.box(6, 10.8, 1.8, 5, -4.75, 4.75, "paint");
    m.box(6, 8.6, 5, 8.6, -4.35, 4.35, "glass");
    m.box(6, 8.4, 8.6, 9.4, -4.6, 4.6, "paint");
    m.box(-11, 6, 1.8, 10.4, -4.75, 4.75, "paint");
    m.box(-11, 6, 10.4, 10.8, -4.85, 4.85, "white");
    // Ventanilla de servicio (lado de la acera, +z) con mostrador y toldo a rayas.
    m.box(-6, 2, 5.2, 8.6, 4.75, 4.85, "window");
    m.box(-6.4, 2.4, 4.8, 5.2, 4.75, 5.7, "white");
    let k = 0;
    for (let x = -6.6; x < 2.5; x += 1.15, k++) m.box(x, x + 1.15, 8.8, 9.2, 4.75, 6.3, k % 2 === 0 ? "red" : "white");
    // Pizarra del menú (lado izquierdo) con líneas que brillan de noche.
    m.box(-5, 1, 5.4, 8.6, -4.85, -4.75, "black");
    m.box(-4.4, 0.4, 7.6, 7.9, -4.9, -4.85, "signLitGreen");
    m.box(-4.4, -0.8, 6.6, 6.9, -4.9, -4.85, "signLit");
    m.box(-4.4, -1.6, 5.8, 6.1, -4.9, -4.85, "signLit");
    // Rosquilla gigante en el techo: anillo de vóxeles (masa abajo, glaseado rosa arriba).
    const cx = -2.5;
    const cy = 13;
    m.box(cx - 0.3, cx + 0.3, 10.8, 11.2, -0.3, 0.3, "grey");
    for (let i = -2; i <= 1; i++) {
      for (let j = -2; j <= 1; j++) {
        const ring = Math.max(Math.abs(i + 0.5), Math.abs(j + 0.5));
        if (ring < 1 || (Math.abs(i + 0.5) === 1.5 && Math.abs(j + 0.5) === 1.5)) continue;
        m.box(cx + i, cx + i + 1, cy + j, cy + j + 1, -0.9, 0.9, j >= 0 ? "pink" : "wood");
      }
    }
    for (const [i, j, s] of [[-2, 0, "yellow"], [0, 1, "blue"], [1, 0, "white"], [-1, 1, "teal"]] as const) {
      m.pair(cx + i + 0.3, cx + i + 0.7, cy + j + 0.3, cy + j + 0.7, 0.9, 1.0, s);
    }
    m.box(10.8, 10.95, 2.4, 4, -2.6, 2.6, "grille");
    m.box(10.8, 11.3, 1.2, 2.4, -4.5, 4.5, "chrome");
    mirrors(m, 8.4, 6.4, 4.75, "black");
    wheels(m, [7.6, -7], 4.75, 1.7, "rimCream");
  },
});

/** Los 16 modelos del catálogo. */
export const CAR_MODELS: readonly CarModel[] = [
  voltraPulse,
  pommeBulle,
  kanzenSora,
  hartwellWoodie,
  ironpineRidge,
  bravadoMule,
  mistralFulmine,
  bravadoStallion,
  kanzenNido,
  pakkoExpress,
  kanzenCab,
  metroviaCity,
  bravadoPatrol,
  rescata,
  verdiRecycle,
  chispaDonas,
];

export function carModel(id: string): CarModel | undefined {
  return CAR_MODELS.find((m) => m.id === id);
}
