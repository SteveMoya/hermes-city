// Interiores de los pisos (T11, S11): un constructor por departamento (PRD §10) sobre un kit
// low-poly compartido. El núcleo (buildings.ts) llama a `buildInterior` al montar cada piso; los
// sitios de actividad (spots.ts) son datos puros que también lee la vida del edificio.
//
//   kit.ts        InteriorBuilder (lotes instanciados, piezas de pared, plantas, sillas, libros)
//   textures.ts   suelos, pantallas con gráficas y neones (canvas cacheado)
//   offices.ts    infra · workspace · marketing · management
//   leisure.ts    bar · disco · recreation
//   spots.ts      sitios de actividad por tipo de piso (puro)
import * as THREE from "three";
import type { FloorKind } from "../../lib/types";
import type { MaterialKit, SharedGeometries } from "../engine/resources";
import { FLOOR_D, FLOOR_W } from "../layout";
import { FLOOR_Y, InteriorBuilder, type InteriorAnimated, type InteriorParts } from "./kit";
import { buildBar, buildDisco, buildRecreation } from "./leisure";
import { buildInfra, buildManagement, buildMarketing, buildWorkspace } from "./offices";
import { floorTexture } from "./textures";

export type { DecorWall, InteriorAnimated, InteriorParts } from "./kit";
export { INTERIOR_SPOTS, spotsFor, spotById, visibleFrom, type ActivitySpot, type SpotFacing, type SpotKind } from "./spots";

const BUILDERS: Readonly<Record<FloorKind, (b: InteriorBuilder) => void>> = {
  infra: buildInfra,
  workspace: buildWorkspace,
  marketing: buildMarketing,
  management: buildManagement,
  bar: buildBar,
  disco: buildDisco,
  recreation: buildRecreation,
};

export interface InteriorOptions {
  kind: FloorKind;
  kit: MaterialKit;
  geometries: SharedGeometries;
  /** Grupo del nivel (y = 0 en la base de la losa, coordenadas locales del edificio). */
  group: THREE.Group;
  deptColor: string;
  accentColor: string;
  /** Lista de animaciones del edificio (se pausa con movimiento reducido). */
  animated: InteriorAnimated[];
}

/** Monta el suelo y el mobiliario de un piso. Devuelve lo seleccionable y la decoración de pared. */
export function buildInterior(o: InteriorOptions): InteriorParts {
  const b = new InteriorBuilder(o.kind, o.kit, o.geometries, o.group, o.accentColor, o.deptColor, o.animated);
  // Pavimento propio del departamento (textura repetida sobre un plano).
  const floor = new THREE.Mesh(o.geometries.plane, b.textured(`floor:${o.kind}`, floorTexture(o.kind, o.deptColor), false));
  floor.scale.set(FLOOR_W - 0.2, FLOOR_D - 0.2, 1);
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, FLOOR_Y + 0.004, 0);
  floor.receiveShadow = true;
  b.loose(floor);
  BUILDERS[o.kind](b);
  return b.finish();
}
