// Contratos del exterior de cada estilo (T14): conteos por nivel para el foco, remate por debajo
// del rótulo, puerta y rótulo RECEPCIÓN libres, nada dentro de los interiores, baliza despejada,
// ninguna luz de la azotea con color de estado y animaciones con pose estática.
import * as THREE from "three";
import { afterAll, describe, expect, it } from "vitest";
import { demoWorld } from "../../src/data/demo-world";
import {
  DOOR_MAX_X,
  DOOR_MIN_X,
  HALF_D,
  HALF_W,
  beaconClearHeight,
  beaconDistance,
} from "../../src/game/building-styles/common";
import { buildStyleParts } from "../../src/game/building-styles/index";
import type { StyleAnimated, StyleParts } from "../../src/game/building-styles/kit";
import {
  SAFE_ROOF_GLOW,
  confusableWithState,
  hexToHsl,
  roofGlow,
  secondaryNeon,
} from "../../src/game/building-styles/palette";
import { MaterialKit, createSharedGeometries, disposeSharedGeometries } from "../../src/game/engine/resources";
import { FLOOR_H, LOBBY_H, PLINTH_MARGIN, SLAB_T, computeCityLayout, type BuildingLayout } from "../../src/game/layout";
import { BUILDING_STYLES, SERVER_STATE_INFO, type Building, type BuildingStyle } from "../../src/lib/types";

const geometries = createSharedGeometries();
afterAll(() => disposeSharedGeometries(geometries));

interface Built {
  parts: StyleParts;
  layout: BuildingLayout;
  targets: { building: THREE.Group; roof: THREE.Group; shaft: THREE.Group };
  kit: MaterialKit;
  animated: StyleAnimated[];
}

function build(style: BuildingStyle, building: Building): Built {
  const layout = computeCityLayout({ ...demoWorld, buildings: [building] }).byId.get(building.id);
  if (!layout) throw new Error(`sin layout para ${building.id}`);
  const targets = { building: new THREE.Group(), roof: new THREE.Group(), shaft: new THREE.Group() };
  const kit = new MaterialKit();
  const animated: StyleAnimated[] = [];
  const parts = buildStyleParts({ style, kit, geometries, building, layout, targets, shaftFade: [], animated });
  return { parts, layout, targets, kit, animated };
}

/** Cajas (locales del edificio) de cada instancia de una malla instanciada. */
function instanceBoxes(mesh: THREE.InstancedMesh): THREE.Box3[] {
  const geometry = mesh.geometry;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const base = geometry.boundingBox ?? new THREE.Box3();
  const m = new THREE.Matrix4();
  const boxes: THREE.Box3[] = [];
  for (let i = 0; i < mesh.count; i++) {
    mesh.getMatrixAt(i, m);
    boxes.push(base.clone().applyMatrix4(m));
  }
  return boxes;
}

function crownMeshes(built: Built): THREE.InstancedMesh[] {
  return built.targets.roof.children.filter((c): c is THREE.InstancedMesh => c instanceof THREE.InstancedMesh);
}

function levelRange(layout: BuildingLayout, level: number): [number, number] {
  const base = layout.levelBaseY(level);
  return [base, base + (level === 0 ? LOBBY_H : FLOOR_H)];
}

function intersects(box: THREE.Box3, min: [number, number, number], max: [number, number, number]): boolean {
  return box.intersectsBox(new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max)));
}

/** Para cada pieza por niveles: su nivel (índice en `prefix`) y su caja. */
function leveledPieces(built: Built): { level: number; box: THREE.Box3; side: string | null }[] {
  const out: { level: number; box: THREE.Box3; side: string | null }[] = [];
  for (const lm of built.parts.leveled) {
    const boxes = instanceBoxes(lm.mesh);
    let level = 0;
    boxes.forEach((box, i) => {
      while ((lm.prefix[level] ?? Infinity) <= i) level++;
      out.push({ level, box, side: lm.side });
    });
  }
  return out;
}

const sampleBuildings: Building[] = demoWorld.buildings;
const cases = BUILDING_STYLES.flatMap((style) => sampleBuildings.map((b) => [style, b] as const));

describe("building-styles: piezas por estilo", () => {
  it.each(cases)("%s / %s: prefijos por nivel coherentes (el foco solo acorta `count`)", (style, building) => {
    const built = build(style, building);
    expect(built.parts.leveled.length).toBeGreaterThan(0);
    for (const lm of built.parts.leveled) {
      expect(lm.prefix.length).toBe(built.layout.levelCount + 1);
      for (let k = 1; k < lm.prefix.length; k++) expect(lm.prefix[k] ?? 0).toBeGreaterThanOrEqual(lm.prefix[k - 1] ?? 0);
      expect(lm.prefix[lm.prefix.length - 1]).toBe(lm.mesh.count);
    }
    // Con el foco en el nivel k solo quedan las piezas de los niveles ≤ k: ninguna sube por encima
    // de su nivel (las escaleras y escalerillas sí bajan hacia el nivel de abajo).
    const floating: string[] = [];
    for (const piece of leveledPieces(built)) {
      if (piece.level >= built.layout.levelCount) continue;
      const [, y1] = levelRange(built.layout, piece.level);
      if (piece.box.max.y > y1 + 0.3 || piece.box.min.y < -0.01) floating.push(`nivel ${piece.level}: y ${piece.box.min.y.toFixed(2)}–${piece.box.max.y.toFixed(2)}`);
    }
    expect(floating).toEqual([]);
  });

  it.each(cases)("%s / %s: el remate queda por debajo de crownTop (rótulo y encuadre)", (style, building) => {
    const built = build(style, building);
    expect(built.parts.crownTop).toBeGreaterThanOrEqual(built.layout.roofTopY);
    expect(built.parts.crown.length).toBeGreaterThan(0);
    for (const mesh of crownMeshes(built)) {
      for (const box of instanceBoxes(mesh)) expect(box.max.y).toBeLessThanOrEqual(built.parts.crownTop + 1e-6);
    }
  });

  it.each(cases)("%s / %s: puerta, rótulo RECEPCIÓN e interiores libres", (style, building) => {
    const built = build(style, building);
    const problems: string[] = [];
    const where = (box: THREE.Box3): string =>
      `x ${box.min.x.toFixed(2)}–${box.max.x.toFixed(2)} y ${box.min.y.toFixed(2)}–${box.max.y.toFixed(2)} z ${box.min.z.toFixed(2)}–${box.max.z.toFixed(2)}`;
    for (const { level, box } of leveledPieces(built)) {
      // Paso de la puerta delante de la fachada, hasta por encima de la cabeza de los agentes (0,9).
      if (intersects(box, [DOOR_MIN_X + 0.05, 0.15, HALF_D + 0.01], [DOOR_MAX_X - 0.05, 1.1, HALF_D + PLINTH_MARGIN])) problems.push(`puerta: ${where(box)}`);
      // Rótulo RECEPCIÓN (sobre la puerta, y ≈ 1,47–1,75): lo que tiene delante queda por debajo de
      // la visual de la cámara (~19°) hacia el borde inferior del rótulo.
      if (intersects(box, [0.3, 1.47, HALF_D + 0.007], [1.2, 1.75, HALF_D + 0.6])) {
        const allowed = 1.47 + 0.346 * Math.max(0, box.min.z - HALF_D);
        if (box.max.y > allowed) problems.push(`rótulo: ${where(box)}`);
      }
      // Interior del nivel (mobiliario, recepcionista, agentes): nada del exterior dentro.
      if (level >= built.layout.levelCount) continue;
      const [y0, y1] = levelRange(built.layout, level);
      const zMax = level === 0 ? HALF_D - 0.3 : HALF_D - 0.25;
      if (intersects(box, [-HALF_W + 0.25, y0 + SLAB_T + 0.02, -HALF_D + 0.25], [HALF_W - 0.25, y1 - 0.08, zMax])) problems.push(`interior ${level}: ${where(box)}`);
    }
    expect(problems).toEqual([]);
  });

  it.each(cases)("%s / %s: ninguna pieza ancha de la azotea tapa la baliza", (style, building) => {
    const built = build(style, building);
    const roofTop = built.layout.roofTopY;
    for (const mesh of crownMeshes(built)) {
      for (const box of instanceBoxes(mesh)) {
        const wide = box.max.x - box.min.x > 0.08 && box.max.z - box.min.z > 0.08;
        if (!wide) continue;
        const d = beaconDistance(box.min.x, box.max.x, box.min.z, box.max.z);
        expect(box.max.y - roofTop).toBeLessThanOrEqual(beaconClearHeight(d) + 1e-3);
      }
    }
  });
});

describe("building-styles: luces y animaciones", () => {
  const stateLike: Building[] = Object.values(SERVER_STATE_INFO).map((info, i) => {
    const sample = sampleBuildings[0];
    if (!sample) throw new Error("demo vacía");
    return { ...sample, id: `estado-${i}`, skin: { ...sample.skin, accentColor: info.color } };
  });

  it.each(BUILDING_STYLES)("%s: ninguna luz de la azotea ni del hueco imita un color de estado", (style) => {
    for (const building of [...sampleBuildings, ...stateLike]) {
      const built = build(style, building);
      const color = new THREE.Color();
      const glowing = [...crownMeshes(built), ...built.targets.shaft.children].filter(
        (c): c is THREE.InstancedMesh => c instanceof THREE.InstancedMesh && c.material instanceof THREE.Material && c.material.userData["cityKeepEmissive"] === true,
      );
      for (const mesh of glowing) {
        for (let i = 0; i < mesh.count; i++) {
          mesh.getColorAt(i, color);
          expect(confusableWithState(`#${color.getHexString()}`), `${style} ${building.id} #${color.getHexString()}`).toBe(false);
        }
      }
    }
  });

  it("eco: el aerogenerador gira con movimiento y vuelve a la pose estática sin él", () => {
    const sample = sampleBuildings[0];
    if (!sample) throw new Error("demo vacía");
    const built = build("eco", sample);
    const turbine = built.targets.roof.getObjectByName("style:turbine");
    const spin = turbine?.children[0];
    expect(spin).toBeDefined();
    if (!spin) return;
    for (const a of built.animated) a.rest();
    const rest = spin.rotation.z;
    for (const a of built.animated) a.update(2);
    expect(spin.rotation.z).not.toBeCloseTo(rest, 3);
    for (const a of built.animated) a.rest();
    expect(spin.rotation.z).toBeCloseTo(rest, 6);
    // El remate llega hasta las palas: el rótulo queda por encima.
    expect(built.parts.crownTop).toBeGreaterThan(built.layout.roofTopY + 0.9);
  });

  it("neón: el parpadeo cambia el color del tubo y la pose estática lo deja fijo (con la atenuación)", () => {
    const sample = sampleBuildings[1] ?? sampleBuildings[0];
    if (!sample) throw new Error("demo vacía");
    const built = build("neon", sample);
    expect(built.animated.length).toBe(1);
    const [anim] = built.animated;
    if (!anim) return;
    const glow: THREE.MeshBasicMaterial[] = [];
    for (const mesh of crownMeshes(built)) {
      const m = mesh.material;
      if (m instanceof THREE.MeshBasicMaterial && m.userData["cityKeepEmissive"] === true && !glow.includes(m)) glow.push(m);
    }
    // Foco en otro edificio: el neón también se atenúa.
    built.kit.setDim(0.5);
    for (const m of glow) expect(m.color.r).toBeCloseTo(0.5, 6);
    let flicker: THREE.MeshBasicMaterial | undefined;
    for (let t = 0; t < 30 && !flicker; t += 0.37) {
      anim.update(t);
      flicker = glow.find((m) => Math.abs(m.color.r - 0.5) > 1e-3);
    }
    expect(flicker).toBeDefined();
    if (!flicker) return;
    expect(flicker.color.r).toBeLessThanOrEqual(0.5 + 1e-6);
    // Sin movimiento: tubo fijo, a la intensidad atenuada.
    anim.rest();
    expect(flicker.color.r).toBeCloseTo(0.5, 6);
  });
});

describe("building-styles: paleta de luces", () => {
  it("los colores de estado se detectan y se sustituyen por el violeta de respaldo", () => {
    for (const info of Object.values(SERVER_STATE_INFO)) {
      if (info.label === "Offline") continue;
      expect(confusableWithState(info.color)).toBe(true);
      expect(roofGlow(info.color)).toBe(SAFE_ROOF_GLOW);
    }
    expect(confusableWithState(SAFE_ROOF_GLOW)).toBe(false);
    expect(roofGlow("#38BDF8")).toBe("#38BDF8");
    expect(confusableWithState("#F8FAFC")).toBe(false);
  });

  it("el segundo neón contrasta con el acento", () => {
    expect(secondaryNeon("#38BDF8")).toBe("#F0ABFC");
    expect(secondaryNeon("#F472B6")).toBe("#7DD3FC");
    expect(hexToHsl("#FF0000").h).toBeCloseTo(0, 6);
    expect(hexToHsl("#00FF00").h).toBeCloseTo(120, 6);
  });
});
