// Neón: paneles oscuros con tiras LED en las aristas y bajo cada losa, entrada enmarcada por tubos
// de neón con banderola, hueco del ascensor con aristas luminosas y azotea con valla publicitaria
// de tubos que parpadean (quietos con movimiento reducido) y antena.
import * as THREE from "three";
import {
  DOOR_MAX_X,
  DOOR_MIN_X,
  HALF_D,
  HALF_W,
  ROOF_HALF_D,
  ROOF_HALF_W,
  SHAFT_MAX_X,
  SHAFT_MAX_Z,
  cornerPosts,
  darken,
  framePen,
  lighten,
  mast,
  parapet,
  roofSurface,
  shaftCladding,
  slabBand,
  tint,
  type StyleContext,
  type StyleDefinition,
} from "./common";
import type { Paint } from "./kit";
import { roofGlow, secondaryNeon } from "./palette";

interface NeonPaints {
  metal: Paint;
  led: Paint;
  led2: Paint;
}

/** Postes oscuros con tiras LED en las cuatro aristas e impostas con un filo de luz debajo. */
function frame(ctx: StyleContext, p: NeonPaints): void {
  const t = 0.022;
  for (const lv of ctx.levels) {
    cornerPosts(ctx, lv, 0.1, p.metal);
    const pen = framePen(ctx, lv.level);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) pen.block(t, lv.height, t, sx * (HALF_W + t / 2), lv.base, sz * (HALF_D + t / 2), p.led);
    }
    if (lv.level > 0) {
      slabBand(ctx, lv, -0.04, 0.035, p.metal, { out: 0.03 });
      slabBand(ctx, lv, -0.055, -0.04, p.led, { out: 0.034, sides: ["front", "left", "back"] });
    }
  }
}

function lobby(ctx: StyleContext, p: NeonPaints): void {
  const pen = framePen(ctx, 0);
  const front = HALF_D;
  // Marco de neón alrededor de la puerta (por debajo del rótulo RECEPCIÓN).
  const x0 = DOOR_MIN_X - 0.06;
  const x1 = DOOR_MAX_X + 0.06;
  pen.block(0.03, 1.2, 0.03, x0, 0.18, front + 0.05, p.led);
  pen.block(0.03, 1.2, 0.03, x1, 0.18, front + 0.05, p.led);
  pen.block(x1 - x0 + 0.03, 0.03, 0.03, (x0 + x1) / 2, 1.38, front + 0.05, p.led);
  // Marquesina oscura con filo LED.
  pen.block(x1 - x0 + 0.3, 0.035, 0.42, (x0 + x1) / 2, 1.42, front + 0.23, p.metal);
  pen.block(x1 - x0 + 0.3, 0.015, 0.015, (x0 + x1) / 2, 1.41, front + 0.44, p.led2);
  // Banderola vertical a la izquierda de la puerta con trazos de neón en ambas caras.
  const bx = -0.12;
  pen.block(0.05, 0.56, 0.34, bx, 0.86, front + 0.2, p.metal);
  for (const side of [-1, 1]) {
    const x = bx + side * 0.03;
    pen.block(0.012, 0.5, 0.012, x, 0.89, front + 0.05, p.led);
    pen.block(0.012, 0.5, 0.012, x, 0.89, front + 0.35, p.led);
    pen.block(0.012, 0.012, 0.3, x, 0.89, front + 0.2, p.led);
    pen.block(0.012, 0.012, 0.3, x, 1.39, front + 0.2, p.led);
    for (let i = 0; i < 3; i++) pen.block(0.012, 0.012, 0.16, x, 1.0 + i * 0.13, front + 0.2, p.led2);
  }
  // Línea de luz en el borde del zócalo hacia la calle.
  pen.block(HALF_W * 2 + 0.5, 0.012, 0.03, 0.4, 0.06, front + 0.27, p.led2);
}

/** Interruptor de parpadeo del neón: casi siempre encendido, con caídas breves y un leve pulso. */
function flickerAt(t: number): number {
  const slot = Math.floor(t * 9);
  // Hash entero del intervalo: ~1 de cada 26 intervalos cae.
  const h = Math.imul(slot ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  if (h % 26 === 0) return 0.25;
  if (h % 26 === 1) return 0.6;
  return 0.9 + 0.1 * Math.sin(t * 2.3);
}

function crown(ctx: StyleContext, p: NeonPaints, tube: Paint, tube2: Paint): void {
  const b = ctx.b;
  const pen = b.pen("crown");
  const y0 = ctx.roofTop;
  const safe = roofGlow(ctx.accent);
  roofSurface(ctx, b.std(tint("#221D33", ctx.facade, 0.3), 0.6, 0.2), 0.07, 0.02);
  parapet(ctx, { h: 0.16, t: 0.06, paint: p.metal });
  // Filo LED en los pretiles delantero e izquierdo (lejos de la baliza).
  const edge = b.glow(safe);
  pen.block(ROOF_HALF_W * 2, 0.018, 0.03, 0, y0 + 0.17, ROOF_HALF_D - 0.03, edge);
  pen.block(0.03, 0.018, ROOF_HALF_D * 2, -ROOF_HALF_W + 0.03, y0 + 0.17, 0, edge);

  // Valla publicitaria en el borde izquierdo, de cara a +x.
  const bx = -ROOF_HALF_W + 0.22;
  const half = 1.12;
  const by0 = y0 + 0.4;
  const bh = 0.64;
  for (const z of [-0.8, 0.8]) {
    pen.cyl(0.035, 0.42, bx - 0.04, y0, z, p.metal);
    pen.bar(bx - 0.04, y0 + 0.02, z - 0.35, bx - 0.04, y0 + 0.4, z, 0.02, p.metal);
  }
  pen.block(0.06, bh, half * 2, bx, by0, 0, b.std(darken(tint("#1B1630", ctx.facade, 0.2), 0.2), 0.5, 0.2));
  pen.block(0.07, 0.03, half * 2 + 0.04, bx, by0 + bh, 0, p.metal);
  pen.block(0.07, 0.03, half * 2 + 0.04, bx, by0 - 0.03, 0, p.metal);
  // Tubos de neón: contorno (parpadea), rayo en zigzag y dos renglones.
  const fx = bx + 0.04;
  const t = 0.022;
  pen.block(t, t, half * 2 - 0.08, fx, by0 + bh - 0.05, 0, tube);
  pen.block(t, t, half * 2 - 0.08, fx, by0 + 0.04, 0, tube);
  pen.block(t, bh - 0.08, t, fx, by0 + 0.04, -half + 0.05, tube);
  pen.block(t, bh - 0.08, t, fx, by0 + 0.04, half - 0.05, tube);
  const zig: readonly (readonly [number, number])[] = [
    [-0.75, 0.52],
    [-0.45, 0.2],
    [-0.3, 0.4],
    [0.0, 0.1],
  ];
  for (let i = 0; i < zig.length - 1; i++) {
    const a = zig[i];
    const c = zig[i + 1];
    if (a && c) pen.bar(fx, by0 + a[1], a[0], fx, by0 + c[1], c[0], t, tube2);
  }
  for (const [y, len] of [
    [0.42, 0.7],
    [0.24, 0.5],
  ] as const) {
    pen.block(t, t, len, fx, by0 + y, 0.28 + len / 2, tube2);
  }
  // Pasarela y focos que iluminan la valla.
  pen.block(0.18, 0.02, half * 2 - 0.2, bx + 0.12, by0 - 0.06, 0, p.metal);
  const lens = b.glow("#F5F3FF");
  for (const z of [-0.6, 0.6]) {
    pen.bar(bx + 0.4, y0 + 0.02, z, bx + 0.32, y0 + 0.24, z, 0.025, p.metal);
    pen.box(0.08, 0.06, 0.08, bx + 0.32, y0 + 0.27, z, p.metal);
    pen.box(0.012, 0.045, 0.06, bx + 0.275, y0 + 0.28, z, lens);
  }
  // Antena delantera izquierda y extractores con anillo de luz (frío, lejos de la baliza).
  mast(ctx, -ROOF_HALF_W + 0.2, ROOF_HALF_D - 0.25, 0.8, p.metal, b.glow("#DDEEFF"), 2);
  for (const [x, z] of [
    [0.1, 0.75],
    [0.55, 0.95],
  ] as const) {
    pen.cyl(0.11, 0.16, x, y0, z, p.metal);
    pen.disc(0.115, 0.012, x, y0 + 0.16, z, b.glow("#C4B5FD"));
  }
}

export const neonStyle: StyleDefinition = {
  palette(skin) {
    return {
      plinth: tint("#16131F", skin.facadeColor, 0.3),
      storefront: tint("#2A2440", skin.facadeColor, 0.3),
      roof: tint("#1E1A2C", skin.facadeColor, 0.3),
      wallRoughness: 0.45,
      windowGlow: 1.1,
      // El vidrio del hueco está junto a la baliza: nunca de un color de estado.
      shaftGlass: { color: lighten(roofGlow(skin.accentColor), 0.5), opacity: 0.14 },
    };
  },
  build(ctx) {
    const b = ctx.b;
    // Las tiras suben hasta la azotea junto a la baliza: si el acento imita un color de estado
    // (verde, ámbar, rojo) se usa el violeta de respaldo.
    const safe = roofGlow(ctx.accent);
    const p: NeonPaints = {
      metal: b.std(tint("#2A2541", ctx.facade, 0.3), 0.45, 0.4),
      led: b.glow(safe),
      led2: b.glow(secondaryNeon(ctx.accent)),
    };
    frame(ctx, p);
    lobby(ctx, p);
    // Hueco: aristas luminosas en la cara que mira a la calle (solo hasta la azotea: la baliza
    // es la única luz de color arriba).
    shaftCladding(ctx, {
      pier: 0.06,
      pierPaint: p.metal,
      bandH: 0.04,
      bandPaint: p.metal,
      backPaint: b.std(darken(tint("#231E38", ctx.facade, 0.25), 0.1), 0.5, 0.3),
      capPaint: p.metal,
    });
    const shaftPen = b.pen("shaft");
    for (const x of [SHAFT_MAX_X + 0.011, SHAFT_MAX_X - 0.9 + 0.035]) {
      shaftPen.block(0.022, ctx.roofBase, 0.022, x, 0, SHAFT_MAX_Z + 0.011, b.glow(safe));
    }
    // Tubos de la valla: material propio que parpadea (con la atenuación del foco).
    const tube = b.glow(roofGlow(ctx.accent), ":flicker");
    const tube2 = b.glow(roofGlow(secondaryNeon(ctx.accent)), ":flicker");
    crown(ctx, p, tube, tube2);
    const material = b.materialFor("crown", tube);
    const white = new THREE.Color(1, 1, 1);
    b.animated.push({
      update: (t) => {
        material.color.copy(white).multiplyScalar(flickerAt(t) * b.kit.dim);
      },
      rest: () => {
        material.color.copy(white).multiplyScalar(b.kit.dim);
      },
    });
  },
};
