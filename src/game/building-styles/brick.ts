// Loft de ladrillo: pilares de ladrillo con cadenas de piedra, imposta de piedra en cada losa,
// escalera de incendios de hierro en el lateral izquierdo, toldo de lona y faroles en la entrada,
// hueco del ascensor forrado de ladrillo y azotea con depósito de agua, cartel sobre celosía,
// chimenea y lucernario.
import {
  DOOR_MAX_X,
  DOOR_MIN_X,
  HALF_D,
  HALF_W,
  ROOF_HALF_D,
  ROOF_HALF_W,
  darken,
  framePen,
  lighten,
  parapet,
  roofSurface,
  shaftCladding,
  slabBand,
  tint,
  type StyleContext,
  type StyleDefinition,
} from "./common";
import type { Paint } from "./kit";

interface BrickPaints {
  brick: Paint;
  stone: Paint;
  iron: Paint;
}

/** Pilares de ladrillo con cadenas de piedra alternas en las cuatro esquinas. */
function piers(ctx: StyleContext, p: BrickPaints): void {
  const s = 0.16;
  for (const lv of ctx.levels) {
    const pen = framePen(ctx, lv.level);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const x = sx * (HALF_W - s / 2);
        const z = sz * (HALF_D - s / 2);
        pen.block(s, lv.height, s, x, lv.base, z, p.brick);
        // Sillares: largo hacia un lado y luego hacia el otro.
        let k = 0;
        for (let y = lv.base + 0.22; y < lv.base + lv.height - 0.12; y += 0.26, k++) {
          const along = k % 2 === 0;
          pen.box(along ? s + 0.07 : s + 0.03, 0.1, along ? s + 0.03 : s + 0.07, x + sx * 0.012, y, z + sz * 0.012, p.stone);
        }
      }
    }
    if (lv.level > 0) slabBand(ctx, lv, -0.06, 0.03, p.stone, { out: 0.035 });
  }
}

/** Escalera de incendios en zigzag colgada del lateral izquierdo (cara exterior, hacia −x). */
function fireEscape(ctx: StyleContext, p: BrickPaints): void {
  const depth = 0.27;
  const x0 = -HALF_W - depth;
  const xc = -HALF_W - depth / 2;
  const z0 = 0.32;
  const z1 = 1.36;
  const data = ctx.levels.filter((lv) => lv.level > 0);
  for (const lv of data) {
    const pen = ctx.b.pen("side:left", lv.level);
    const y = lv.base + 0.06;
    // Rellano de rejilla con barandilla.
    pen.block(depth, 0.03, z1 - z0, xc, y, (z0 + z1) / 2, p.iron);
    pen.box(0.018, 0.018, z1 - z0, x0 + 0.01, y + 0.4, (z0 + z1) / 2, p.iron);
    for (const z of [z0 + 0.01, z1 - 0.01]) pen.box(depth, 0.018, 0.018, xc, y + 0.4, z, p.iron);
    for (let z = z0 + 0.01; z <= z1; z += 0.2) pen.block(0.012, 0.4, 0.012, x0 + 0.01, y, z, p.iron);
    // Tramo de escalera hasta el rellano de abajo (alterna el sentido en cada piso).
    const below = lv.level === 1 ? 0.62 : (ctx.levels[lv.level - 1]?.base ?? 0) + 0.09;
    const down = lv.level % 2 === 0;
    const zTop = down ? z0 + 0.12 : z1 - 0.12;
    const zBottom = down ? z1 - 0.12 : z0 + 0.12;
    if (lv.level === 1) {
      // Escalerilla de descuelgue que no llega al suelo.
      for (const z of [zTop - 0.1, zTop + 0.1]) pen.block(0.018, y - below, 0.018, xc, below, z, p.iron);
      for (let yy = below + 0.1; yy < y; yy += 0.12) pen.box(0.016, 0.016, 0.2, xc, yy, zTop, p.iron);
    } else {
      pen.span(xc, y + 0.015, zTop, xc, below, zBottom, 0.2, 0.025, p.iron);
      pen.bar(x0 + 0.02, y + 0.35, zTop, x0 + 0.02, below + 0.35, zBottom, 0.015, p.iron);
    }
  }
}

function lobby(ctx: StyleContext, p: BrickPaints, canvas: string): void {
  const pen = framePen(ctx, 0);
  const front = HALF_D;
  // Toldo de lona inclinado con faldón a rayas.
  const x0 = DOOR_MIN_X - 0.13;
  const x1 = DOOR_MAX_X + 0.13;
  const cx = (x0 + x1) / 2;
  const cloth = ctx.b.std(canvas, 0.95);
  const cream = ctx.b.std("#F1E7D3", 0.95);
  pen.span(cx, 1.43, front + 0.02, cx, 1.24, front + 0.48, x1 - x0, 0.025, cloth);
  const stripes = 7;
  const sw = (x1 - x0) / stripes;
  for (let i = 0; i < stripes; i++) pen.block(sw, 0.09, 0.02, x0 + sw * (i + 0.5), 1.15, front + 0.49, i % 2 === 0 ? cloth : cream);
  for (const x of [x0, x1]) pen.bar(x, 1.42, front + 0.02, x, 1.22, front + 0.47, 0.014, p.iron);
  // Faroles de pared a ambos lados de la puerta.
  const lamp = ctx.b.glow("#FFF2D0");
  for (const x of [DOOR_MIN_X - 0.13, DOOR_MAX_X + 0.13]) {
    pen.box(0.02, 0.02, 0.1, x, 1.2, front + 0.05, p.iron);
    pen.block(0.1, 0.025, 0.1, x, 1.2, front + 0.1, p.iron);
    pen.block(0.06, 0.12, 0.06, x, 1.075, front + 0.1, lamp);
    pen.block(0.1, 0.02, 0.1, x, 1.055, front + 0.1, p.iron);
  }
  // Barriles con plantas (fuera del paso de la puerta y del portero).
  const wood = ctx.b.std("#6B4A2F", 0.9);
  const leaf = ctx.b.flat("#4C7F3A");
  for (const x of [-0.22, 2.05]) {
    pen.cyl(0.13, 0.2, x, 0.06, front + 0.16, wood);
    pen.leaves(0.16, 0.26, x, 0.2, front + 0.16, leaf);
  }
}

function crown(ctx: StyleContext, p: BrickPaints, accent: string): void {
  const b = ctx.b;
  const pen = b.pen("crown");
  const y0 = ctx.roofTop;
  roofSurface(ctx, b.std(tint("#3A393C", ctx.facade, 0.2), 1), 0.12, 0.025);
  parapet(ctx, { h: 0.24, t: 0.12, paint: p.brick, coping: { paint: p.stone, h: 0.035, over: 0.02 } });

  // Depósito de agua de madera sobre patas de hierro.
  const tx = -1.3;
  const tz = -0.45;
  const legs = 0.44;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) pen.cyl(0.024, legs, tx + sx * 0.22, y0, tz + sz * 0.22, p.iron);
  }
  pen.bar(tx - 0.22, y0 + 0.05, tz + 0.22, tx + 0.22, y0 + legs - 0.04, tz + 0.22, 0.016, p.iron);
  pen.bar(tx + 0.22, y0 + 0.05, tz + 0.22, tx - 0.22, y0 + legs - 0.04, tz + 0.22, 0.016, p.iron);
  pen.bar(tx + 0.22, y0 + 0.05, tz - 0.22, tx + 0.22, y0 + legs - 0.04, tz + 0.22, 0.016, p.iron);
  pen.disc(0.35, 0.03, tx, y0 + legs, tz, p.iron);
  const wood = b.std(tint("#8A5A3B", ctx.facade, 0.18), 0.9);
  pen.cyl(0.32, 0.42, tx, y0 + legs + 0.03, tz, wood);
  for (const y of [0.1, 0.24, 0.38]) pen.disc(0.328, 0.02, tx, y0 + legs + 0.03 + y, tz, p.iron);
  pen.cone(0.36, 0.2, tx, y0 + legs + 0.45, tz, b.std(darken("#6E4630", 0.1), 0.9));
  pen.ball(0.03, 0.03, 0.03, tx, y0 + legs + 0.67, tz, p.iron);

  // Cartel sobre celosía de hierro, de cara a la calle (+z), en la esquina delantera izquierda.
  const sx0 = -ROOF_HALF_W + 0.2;
  const sx1 = -0.55;
  const sz = ROOF_HALF_D - 0.5;
  const scx = (sx0 + sx1) / 2;
  const sw = sx1 - sx0;
  for (const x of [sx0 + 0.15, sx1 - 0.15]) {
    pen.block(0.03, 0.86, 0.03, x, y0, sz - 0.06, p.iron);
    pen.bar(x, y0 + 0.02, sz - 0.42, x, y0 + 0.62, sz - 0.07, 0.018, p.iron);
  }
  pen.bar(sx0 + 0.15, y0 + 0.2, sz - 0.07, sx1 - 0.15, y0 + 0.62, sz - 0.07, 0.014, p.iron);
  pen.block(sw, 0.42, 0.05, scx, y0 + 0.42, sz, b.std(darken(accent, 0.55), 0.8));
  pen.block(sw + 0.04, 0.025, 0.06, scx, y0 + 0.84, sz, p.iron);
  pen.block(sw + 0.04, 0.025, 0.06, scx, y0 + 0.4, sz, p.iron);
  // "Letras" del cartel en bloques claros y bombillas blancas (nunca ámbar: es color de estado).
  const letter = b.std(lighten(accent, 0.55), 0.7);
  const n = 5;
  for (let i = 0; i < n; i++) {
    const lx = sx0 + 0.16 + (i * (sw - 0.32)) / (n - 1);
    pen.block(0.16, 0.24, 0.02, lx, y0 + 0.51, sz + 0.03, letter);
  }
  const bulb = b.glow("#F8FAFC");
  for (let i = 0; i < 9; i++) pen.ball(0.018, 0.018, 0.018, sx0 + 0.06 + (i * (sw - 0.12)) / 8, y0 + 0.885, sz + 0.03, bulb);

  // Chimenea de ladrillo con remate de piedra, lucernario a dos aguas y respiraderos.
  pen.block(0.22, 0.56, 0.22, 0.32, y0, -1.12, p.brick);
  pen.block(0.27, 0.05, 0.27, 0.32, y0 + 0.56, -1.12, p.stone);
  const glassPane = b.glass("#BFDDF2", 0.45);
  const lx = 0.62;
  const lz = 0.5;
  pen.block(0.62, 0.08, 0.5, lx, y0, lz, p.brick);
  pen.span(lx, y0 + 0.26, lz, lx, y0 + 0.09, lz + 0.25, 0.6, 0.02, glassPane);
  pen.span(lx, y0 + 0.26, lz, lx, y0 + 0.09, lz - 0.25, 0.6, 0.02, glassPane);
  pen.box(0.62, 0.025, 0.025, lx, y0 + 0.265, lz, p.iron);
  for (const [x, z] of [
    [-0.25, -1.05],
    [-0.05, -1.18],
  ] as const) {
    pen.cyl(0.05, 0.12, x, y0, z, p.iron);
    pen.ball(0.065, 0.05, 0.065, x, y0 + 0.14, z, p.iron);
  }
}

export const brickStyle: StyleDefinition = {
  palette(skin) {
    return {
      plinth: tint("#2E2420", skin.facadeColor, 0.3),
      storefront: "#1E2226",
      roof: tint("#3A3230", skin.facadeColor, 0.25),
      wallRoughness: 0.92,
      windowGlow: 0.95,
      shaftGlass: { color: "#9CC9F5", opacity: 0.1 },
    };
  },
  build(ctx) {
    const b = ctx.b;
    const paints: BrickPaints = {
      brick: b.std(tint("#97462F", ctx.facade, 0.3), 0.92),
      stone: b.std(tint("#D8CFC0", ctx.facade, 0.12), 0.85),
      iron: b.std("#23272C", 0.6, 0.3),
    };
    piers(ctx, paints);
    fireEscape(ctx, paints);
    lobby(ctx, paints, tint(ctx.accent, "#7A2E1F", 0.25));
    shaftCladding(ctx, {
      pier: 0.1,
      pierPaint: paints.brick,
      bandH: 0.07,
      bandPaint: paints.stone,
      backPaint: paints.brick,
      capPaint: paints.brick,
      capTrim: paints.stone,
    });
    crown(ctx, paints, ctx.accent);
  },
};
