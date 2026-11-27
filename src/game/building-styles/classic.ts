// Clásico: pilastras de piedra con basa y capitel, cornisas con dentículos en cada losa,
// pilastras planas en las paredes, pórtico de columnas con entablamento y escalinata, faroles y
// urna, hueco del ascensor de piedra y azotea con mansarda de pizarra, buhardillas y cupulino.
import {
  DOOR_MAX_X,
  DOOR_MIN_X,
  FLOOR_W,
  HALF_D,
  HALF_W,
  RIGHT_FREE_MIN_Z,
  ROOF_HALF_D,
  ROOF_HALF_W,
  SHAFT_MAX_Z,
  SLAB_T,
  alongEdge,
  cornerPosts,
  framePen,
  lighten,
  shaftCladding,
  slabBand,
  tint,
  wallFins,
  type LevelInfo,
  type StyleContext,
  type StyleDefinition,
} from "./common";
import type { Paint, Pen } from "./kit";

interface ClassicPaints {
  stone: Paint;
  stoneLight: Paint;
  dark: Paint;
  iron: Paint;
}

/** Pilastras de esquina con basa y capitel. */
function pilasters(ctx: StyleContext, lv: LevelInfo, p: ClassicPaints): void {
  const s = 0.18;
  cornerPosts(ctx, lv, s, p.stone);
  const pen = framePen(ctx, lv.level);
  const foot = lv.base + (lv.level === 0 ? 0.06 : SLAB_T);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const x = sx * (HALF_W - s / 2);
      const z = sz * (HALF_D - s / 2);
      pen.block(s + 0.05, 0.08, s + 0.05, x, foot, z, p.stoneLight);
      pen.block(s + 0.05, 0.07, s + 0.05, x, lv.base + lv.height - 0.07, z, p.stoneLight);
    }
  }
}

/** Cornisa: faja, dentículos y corona; todo bajo el suelo del piso (nada sobresale por encima). */
function cornice(ctx: StyleContext, lv: LevelInfo, p: ClassicPaints): void {
  slabBand(ctx, lv, -0.07, 0.07, p.stone, { out: 0.05 });
  slabBand(ctx, lv, 0.07, SLAB_T, p.stoneLight, { out: 0.1 });
  const pen = framePen(ctx, lv.level);
  const y = lv.base + 0.0525;
  const w = 0.035;
  const h = 0.035;
  const d = 0.03;
  const face = 0.05 + d / 2;
  for (const x of alongEdge(FLOOR_W + 0.06, 0.09, 0.03)) {
    pen.box(w, h, d, x, y, HALF_D + face, p.stoneLight);
    pen.box(w, h, d, x, y, -HALF_D - face, p.stoneLight);
  }
  for (const z of alongEdge(HALF_D * 2, 0.09, 0.03)) pen.box(d, h, w, -HALF_W - face, y, z, p.stoneLight);
  const len = HALF_D - RIGHT_FREE_MIN_Z;
  for (const dz of alongEdge(len, 0.09, 0.03)) pen.box(d, h, w, HALF_W + face, y, RIGHT_FREE_MIN_Z + len / 2 + dz, p.stoneLight);
}

function lobby(ctx: StyleContext, p: ClassicPaints): void {
  const pen = framePen(ctx, 0);
  const front = HALF_D;
  const cx = (DOOR_MIN_X + DOOR_MAX_X) / 2;
  // Escalinata del zócalo al suelo del vestíbulo (no sale del zócalo).
  pen.block(1.4, 0.052, 0.3, cx, 0.06, front + 0.15, p.stoneLight);
  pen.block(1.4, 0.028, 0.16, cx, 0.112, front + 0.08, p.stoneLight);
  // Pórtico: dos columnas con basa y capitel y un entablamento bajo el rótulo RECEPCIÓN.
  for (const x of [DOOR_MIN_X - 0.15, DOOR_MAX_X + 0.15]) {
    const z = front + 0.18;
    pen.block(0.16, 0.05, 0.16, x, 0.112, z, p.stone);
    pen.cyl(0.06, 1.15, x, 0.162, z, p.stoneLight);
    pen.block(0.17, 0.06, 0.17, x, 1.31, z, p.stone);
  }
  pen.block(1.5, 0.07, 0.3, cx, 1.37, front + 0.15, p.stone);
  pen.block(1.54, 0.012, 0.32, cx, 1.428, front + 0.15, p.stoneLight);
  // Faroles a ambos lados (el derecho, por detrás y por encima del portero).
  const glow = ctx.b.glow("#FFEFC8");
  for (const x of [DOOR_MIN_X - 0.48, DOOR_MAX_X + 0.47]) {
    pen.box(0.02, 0.02, 0.1, x, 1.3, front + 0.05, p.iron);
    pen.block(0.09, 0.03, 0.09, x, 1.27, front + 0.1, p.iron);
    pen.block(0.065, 0.13, 0.065, x, 1.14, front + 0.1, glow);
    pen.block(0.09, 0.02, 0.09, x, 1.12, front + 0.1, p.iron);
  }
  // Urna con arbusto recortado a la izquierda.
  const ux = -0.62;
  const uz = front + 0.2;
  pen.block(0.16, 0.2, 0.16, ux, 0.06, uz, p.stone);
  pen.ball(0.1, 0.07, 0.1, ux, 0.32, uz, p.stoneLight);
  pen.leaves(0.12, 0.2, ux, 0.36, uz, ctx.b.flat("#4C7F3A", 0.9));
}

/** Pieza en el marco local de una buhardilla (z local = hacia fuera de la mansarda). */
function dormer(pen: Pen, p: ClassicPaints, slate: Paint, window: Paint, cx: number, cz: number, y0: number, ry: number): void {
  const c = Math.cos(ry);
  const s = Math.sin(ry);
  const at = (lx: number, lz: number): [number, number] => [cx + lx * c + lz * s, cz - lx * s + lz * c];
  let [x, z] = at(0, -0.15);
  pen.box(0.3, 0.26, 0.3, x, y0 + 0.13, z, p.stoneLight, ry);
  [x, z] = at(0, 0.004);
  pen.box(0.22, 0.2, 0.008, x, y0 + 0.13, z, p.stone, ry);
  [x, z] = at(0, 0.011);
  pen.box(0.15, 0.14, 0.008, x, y0 + 0.13, z, window, ry);
  // Tejadillo a dos aguas.
  for (const side of [-1, 1]) {
    [x, z] = at(side * 0.085, -0.13);
    pen.tilted(0.21, 0.025, 0.36, x, y0 + 0.315, z, slate, 0, ry, -side * 0.62);
  }
}

function crown(ctx: StyleContext, p: ClassicPaints): void {
  const b = ctx.b;
  const pen = b.pen("crown");
  const y0 = ctx.roofTop;
  const slate = b.std(tint("#4A5263", ctx.facade, 0.15), 0.75);
  const zinc = b.std(tint("#8A939E", ctx.facade, 0.1), 0.6, 0.3);
  const window = b.glow("#E2E8F0");
  const rise = 0.42;
  const inset = 0.34;
  const edge = 0.04;
  // Mansarda: faldones inclinados de pizarra (el derecho solo por delante del cuarto de máquinas).
  pen.span(0, y0, ROOF_HALF_D - edge, 0, y0 + rise, ROOF_HALF_D - edge - inset, ROOF_HALF_W * 2 - edge * 2, 0.05, slate);
  pen.span(0, y0, -ROOF_HALF_D + edge, 0, y0 + rise, -ROOF_HALF_D + edge + inset, ROOF_HALF_W * 2 - edge * 2, 0.05, slate);
  pen.span(-ROOF_HALF_W + edge, y0, 0, -ROOF_HALF_W + edge + inset, y0 + rise, 0, ROOF_HALF_D * 2 - edge * 2, 0.05, slate);
  const z0 = SHAFT_MAX_Z + 0.06;
  const z1 = ROOF_HALF_D - edge;
  pen.span(ROOF_HALF_W - edge, y0, (z0 + z1) / 2, ROOF_HALF_W - edge - inset, y0 + rise, (z0 + z1) / 2, z1 - z0, 0.05, slate);
  // Cierre junto al cuarto de máquinas (a la derecha de la baliza, por debajo de su visual).
  const deckHalfW = ROOF_HALF_W - inset - 0.02;
  const deckHalfD = ROOF_HALF_D - inset - 0.02;
  pen.block(ROOF_HALF_W - deckHalfW, rise, z0 - (-deckHalfD), (ROOF_HALF_W + deckHalfW) / 2, y0, (z0 - deckHalfD) / 2, slate);
  // Cubierta plana de zinc, moldura y crestería de hierro.
  pen.block(deckHalfW * 2, 0.06, deckHalfD * 2, 0, y0 + rise - 0.04, 0, zinc);
  pen.block(deckHalfW * 2 + 0.06, 0.035, 0.05, 0, y0 + rise - 0.02, deckHalfD, p.stoneLight);
  pen.block(deckHalfW * 2 + 0.06, 0.035, 0.05, 0, y0 + rise - 0.02, -deckHalfD, p.stoneLight);
  pen.block(0.05, 0.035, deckHalfD * 2, -deckHalfW, y0 + rise - 0.02, 0, p.stoneLight);
  pen.block(0.05, 0.035, deckHalfD * 2, deckHalfW, y0 + rise - 0.02, 0, p.stoneLight);
  const railY = y0 + rise + 0.02;
  pen.box(deckHalfW * 2, 0.012, 0.012, 0, railY + 0.05, deckHalfD - 0.02, p.iron);
  pen.box(0.012, 0.012, deckHalfD * 2, -deckHalfW + 0.02, railY + 0.05, 0, p.iron);
  for (const x of alongEdge(deckHalfW * 2, 0.16, 0.05)) pen.block(0.01, 0.06, 0.01, x, railY, deckHalfD - 0.02, p.iron);
  for (const z of alongEdge(deckHalfD * 2, 0.16, 0.05)) pen.block(0.01, 0.06, 0.01, -deckHalfW + 0.02, railY, z, p.iron);
  // Buhardillas: delante, a la izquierda y detrás (ninguna junto a la baliza).
  const yD = y0 + 0.06;
  for (const x of [-1.6, -0.6, 0.4, 1.4]) dormer(pen, p, slate, window, x, ROOF_HALF_D - 0.1, yD, 0);
  for (const z of [-0.6, 0.5]) dormer(pen, p, slate, window, -ROOF_HALF_W + 0.1, z, yD, -Math.PI / 2);
  for (const x of [-1.2, 0]) dormer(pen, p, slate, window, x, -ROOF_HALF_D + 0.1, yD, Math.PI);
  // Chimeneas de piedra a la izquierda.
  for (const z of [-0.8, 0.75]) {
    pen.block(0.16, 0.3, 0.16, -1.55, y0 + rise + 0.02, z, p.stone);
    pen.block(0.2, 0.04, 0.2, -1.55, y0 + rise + 0.32, z, p.stoneLight);
  }
  // Cupulino: tambor, franja de ventanas, cornisa, cúpula de cobre y remate dorado.
  const kx = -0.45;
  const kz = 0.05;
  let y = y0 + rise + 0.02;
  pen.octagon(0.24, 0.24, kx, y, kz, p.stoneLight);
  pen.octagon(0.245, 0.09, kx, y + 0.08, kz, p.dark);
  y += 0.24;
  pen.disc(0.28, 0.035, kx, y, kz, p.stone);
  y += 0.035;
  pen.dome(0.25, 0.22, kx, y, kz, b.std(tint("#7FA59A", ctx.accent, 0.1), 0.6, 0.2));
  y += 0.22;
  pen.cyl(0.015, 0.12, kx, y - 0.02, kz, b.std("#C9A24A", 0.4, 0.3));
  pen.ball(0.03, 0.03, 0.03, kx, y + 0.12, kz, b.std("#C9A24A", 0.4, 0.3));
}

export const classicStyle: StyleDefinition = {
  palette(skin) {
    return {
      plinth: tint("#3A3631", skin.facadeColor, 0.2),
      storefront: tint("#3B2F25", skin.facadeColor, 0.1),
      roof: tint("#454B55", skin.facadeColor, 0.15),
      wallRoughness: 0.85,
      windowGlow: 0.95,
      shaftGlass: { color: "#E7E5E4", opacity: 0.1 },
    };
  },
  build(ctx) {
    const b = ctx.b;
    const p: ClassicPaints = {
      stone: b.std(tint("#D9D0C1", ctx.facade, 0.25), 0.85),
      stoneLight: b.std(lighten(tint("#E8E1D3", ctx.facade, 0.18), 0.1), 0.85),
      dark: b.std(tint("#22262C", ctx.facade, 0.1), 0.6, 0.3),
      iron: b.std("#24282E", 0.6, 0.3),
    };
    for (const lv of ctx.levels) {
      pilasters(ctx, lv, p);
      if (lv.level > 0) cornice(ctx, lv, p);
      wallFins(ctx, lv, lv.level === 0 ? ["back", "left"] : ["back", "left", "front", "right"], {
        spacing: 1.1,
        margin: 0.5,
        w: 0.11,
        d: 0.03,
        paint: p.stone,
      });
    }
    lobby(ctx, p);
    shaftCladding(ctx, {
      pier: 0.1,
      pierPaint: p.stone,
      bandH: 0.06,
      bandPaint: p.stoneLight,
      backPaint: p.stone,
      capPaint: p.stone,
      capTrim: p.stoneLight,
    });
    crown(ctx, p);
  },
};
