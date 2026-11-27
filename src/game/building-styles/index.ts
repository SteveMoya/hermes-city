// Estilos arquitectónicos de los edificios-servidor (T14, S14: "dale variedad"). Misma huella y
// mismos niveles para todos; cambian la fachada (textura de las paredes), el marco y los cantos de
// las losas, la entrada del vestíbulo, el revestimiento del hueco del ascensor y el remate de la
// azotea. buildings.ts monta el núcleo (losas, paredes, interiores, cabina, baliza, rótulo) y
// llama aquí para el exterior.
//
//   resolve.ts   estilo de cada edificio (explícito o hash estable; puro)
//   kit.ts       StyleBuilder: lotes instanciados con color por instancia y conteo por nivel
//   common.ts    contexto, medidas y piezas compartidas (pilares, impostas, pretiles, hueco)
//   textures.ts  fachadas pintadas en canvas (día + luces de noche) por estilo
//   palette.ts   colores de luz que no compiten con la baliza (puro)
//   glass · brick · artdeco · datacenter · neon · eco · classic   un constructor por estilo
import type { Building, BuildingSkin, BuildingStyle } from "../../lib/types";
import type { MaterialKit, SharedGeometries } from "../engine/resources";
import type { BuildingLayout } from "../layout";
import { artdecoStyle } from "./artdeco";
import { brickStyle } from "./brick";
import { classicStyle } from "./classic";
import { createStyleContext, type StyleDefinition, type StylePalette } from "./common";
import { datacenterStyle } from "./datacenter";
import { ecoStyle } from "./eco";
import { glassStyle } from "./glass";
import { StyleBuilder, type FadeLike, type StyleAnimated, type StyleParts, type StyleTargets } from "./kit";
import { neonStyle } from "./neon";

export { fallbackStyle, resolveBuildingStyles } from "./resolve";
export { LIGHT_VARIANTS, wallTextures, type WallKind } from "./textures";
export type { StylePalette } from "./common";
export type { LeveledMesh, StyleParts, StyleSide } from "./kit";

const STYLES: Readonly<Record<BuildingStyle, StyleDefinition>> = {
  glass: glassStyle,
  brick: brickStyle,
  artdeco: artdecoStyle,
  datacenter: datacenterStyle,
  neon: neonStyle,
  eco: ecoStyle,
  classic: classicStyle,
};

export interface StyleBuildInput {
  style: BuildingStyle;
  kit: MaterialKit;
  geometries: SharedGeometries;
  building: Building;
  layout: BuildingLayout;
  targets: StyleTargets;
  /** Lista de desvanecimiento del hueco del ascensor (el revestimiento se añade aquí). */
  shaftFade: FadeLike[];
  /** Animaciones del edificio (se paran con movimiento reducido). */
  animated: StyleAnimated[];
}

/** Monta el exterior del estilo y devuelve las mallas por nivel, las del remate y su altura. */
export function buildStyleParts(input: StyleBuildInput): StyleParts {
  const b = new StyleBuilder(input.kit, input.geometries, input.targets, input.layout.levelCount, input.shaftFade, input.animated);
  STYLES[input.style].build(createStyleContext(b, input.building, input.layout));
  return b.finish();
}

/** Colores del núcleo (zócalo, escaparate, azotea, vidrio del hueco) para un estilo y una skin. */
export function stylePalette(style: BuildingStyle, skin: BuildingSkin): StylePalette {
  return STYLES[style].palette(skin);
}
