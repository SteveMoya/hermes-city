// Art déco: pilastras de piedra crema con aletas doradas, impostas con filo dorado y friso de
// rombos, aletas doradas en las paredes, portal escalonado con marquesina lacada y faroles,
// hueco del ascensor con molduras doradas y azotea con remate escalonado y aguja.
import { FLOOR_W } from "../layout";
import {
  DOOR_MAX_X,
  DOOR_MIN_X,
  HALF_D,
  HALF_W,
  RIGHT_FREE_MIN_Z,
  SHAFT_MIN_Z,
  SHAFT_X,
  alongEdge,
  cornerPosts,
  framePen,
  lighten,
  parapet,
  roofSurface,
  shaftCladding,
  slabBand,
  tint,
  wallFins,
  type LevelInfo,
  type StyleContext,
  type StyleDefinition,
} from "./common";
import type { Paint, Pen } from "./kit";
import { roofGlow } from "./palette";

interface DecoPaints {
  stone: Paint;
  gold: Paint;
  lacquer: Paint;
}

/** Friso de rombos dorados en la cara exterior de la imposta (y local del centro del friso). */
function diamondFrieze(ctx: StyleContext, lv: LevelInfo, out: number, paint: Paint): void {
  const pen = framePen(ctx, lv.level);
  const y = lv.base + 0.02;
  const s = 0.055;
  const q = Math.PI / 4;
  const face = out + 0.006;
  for (const x of alongEdge(FLOOR_W, 0.32, 0.2)) {
    pen.tilted(s, s, 0.012, x, y, HALF_D + face, paint, 0, 0, q);
    pen.tilted(s, s, 0.012, x, y, -HALF_D - face, paint, 0, 0, q);
  }
  for (const z of alongEdge(HALF_D * 2, 0.32, 0.2)) pen.tilted(0.012, s, s, -HALF_W - face, y, z, paint, q, 0, 0);
  const len = HALF_D - RIGHT_FREE_MIN_Z;
  for (const dz of alongEdge(len, 0.32, 0.15)) {
    pen.tilted(0.012, s, s, HALF_W + face, y, RIGHT_FREE_MIN_Z + len / 2 + dz, paint, Math.PI / 4, 0, 0);
  }
}

/** Pilastras de esquina con dos aletas doradas en sus caras exteriores. */
function pilasters(ctx: StyleContext, lv: LevelInfo, p: DecoPaints): void {
  const s = 0.16;
  cornerPosts(ctx, lv, s, p.stone);
  const pen = framePen(ctx, lv.level);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const x = sx * (HALF_W - s / 2);
      const z = sz * (HALF_D - s / 2);
      pen.block(0.035, lv.height, 0.012, x, lv.base, z + sz * (s / 2 + 0.006), p.gold);
      pen.block(0.012, lv.height, 0.035, x + sx * (s / 2 + 0.006), lv.base, z, p.gold);
    }
  }
}

function lobby(ctx: StyleContext, p: DecoPaints): void {
  const pen = framePen(ctx, 0);
  const front = HALF_D;
  // Pilastras escalonadas a ambos lados de la puerta (por debajo del rótulo RECEPCIÓN).
  for (const [x, side] of [
    [DOOR_MIN_X - 0.12, -1],
    [DOOR_MAX_X + 0.12, 1],
  ] as const) {
    pen.block(0.16, 1.38, 0.08, x, 0.06, front + 0.04, p.stone);
    pen.block(0.1, 1.38, 0.13, x - side * 0.01, 0.06, front + 0.065, p.stone);
    pen.block(0.022, 1.2, 0.012, x - side * 0.01, 0.12, front + 0.136, p.gold);
    pen.block(0.18, 0.04, 0.15, x, 1.4, front + 0.075, p.gold);
    // Farol dorado de pared.
    pen.block(0.07, 0.16, 0.07, x + side * 0.15, 0.98, front + 0.06, p.gold);
    pen.block(0.05, 0.11, 0.05, x + side * 0.15, 1.005, front + 0.1, ctx.b.glow("#FFF1D6"));
  }
  // Marquesina lacada con canto dorado y focos.
  const x0 = DOOR_MIN_X - 0.26;
  const x1 = DOOR_MAX_X + 0.26;
  const cx = (x0 + x1) / 2;
  pen.block(x1 - x0, 0.05, 0.46, cx, 1.37, front + 0.23, p.lacquer);
  pen.block(x1 - x0 + 0.02, 0.03, 0.02, cx, 1.36, front + 0.465, p.gold);
  pen.block(x1 - x0 - 0.2, 0.012, 0.012, cx, 1.353, front + 0.4, p.gold);
  const lamp = ctx.b.glow("#FFF6E0");
  for (const x of [x0 + 0.2, cx, x1 - 0.2]) pen.block(0.06, 0.012, 0.06, x, 1.356, front + 0.28, lamp);
}

/** Escalón del remate con canto dorado y aletas en sus cuatro caras. */
function tier(pen: Pen, x0: number, x1: number, z0: number, z1: number, y0: number, h: number, p: DecoPaints, glow: Paint | null): void {
  const w = x1 - x0;
  const d = z1 - z0;
  const cx = (x0 + x1) / 2;
  const cz = (z0 + z1) / 2;
  pen.block(w, h, d, cx, y0, cz, p.stone);
  pen.block(w + 0.04, 0.03, d + 0.04, cx, y0 + h, cz, p.gold);
  const fh = h - 0.06;
  for (const x of alongEdge(w, 0.3, 0.15)) {
    pen.block(0.03, fh, 0.012, cx + x, y0 + 0.03, z1 + 0.006, p.gold);
    pen.block(0.03, fh, 0.012, cx + x, y0 + 0.03, z0 - 0.006, p.gold);
  }
  for (const z of alongEdge(d, 0.3, 0.15)) {
    pen.block(0.012, fh, 0.03, x0 - 0.006, y0 + 0.03, cz + z, p.gold);
    pen.block(0.012, fh, 0.03, x1 + 0.006, y0 + 0.03, cz + z, p.gold);
  }
  if (glow) {
    // Filo de luz bajo el canto dorado (de noche dibuja el escalón).
    pen.block(w + 0.01, 0.014, 0.014, cx, y0 + h - 0.02, z1 + 0.012, glow);
    pen.block(w + 0.01, 0.014, 0.014, cx, y0 + h - 0.02, z0 - 0.012, glow);
    pen.block(0.014, 0.014, d + 0.01, x0 - 0.012, y0 + h - 0.02, cz, glow);
    pen.block(0.014, 0.014, d + 0.01, x1 + 0.012, y0 + h - 0.02, cz, glow);
  }
}

function crown(ctx: StyleContext, p: DecoPaints): void {
  const b = ctx.b;
  const pen = b.pen("crown");
  const y0 = ctx.roofTop;
  roofSurface(ctx, b.std(tint("#3B3631", ctx.facade, 0.2), 0.9), 0.1, 0.02);
  parapet(ctx, { h: 0.2, t: 0.1, paint: p.stone, coping: { paint: p.gold, h: 0.025, over: 0.015 } });
  // Remate escalonado desplazado a la izquierda: ningún escalón entra en la visual de la baliza
  // (esquina trasera derecha) y la aguja queda lejos del rótulo.
  const light = b.glow(roofGlow(lighten(ctx.accent, 0.35)));
  tier(pen, -1.9, 0.9, -1.1, 1.1, y0, 0.24, p, null);
  tier(pen, -1.6, 0.5, -0.8, 0.8, y0 + 0.24, 0.2, p, light);
  tier(pen, -1.25, 0.15, -0.5, 0.5, y0 + 0.44, 0.18, p, light);
  // Aguja: zócalo octogonal dorado, tambor de piedra, cono dorado y punta con luz fría.
  const sx = -0.55;
  const sz = 0;
  let y = y0 + 0.62;
  pen.octagon(0.2, 0.1, sx, y, sz, p.gold);
  y += 0.1;
  pen.octagon(0.13, 0.12, sx, y, sz, p.stone);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    pen.block(0.02, 0.12, 0.02, sx + Math.cos(a) * 0.125, y, sz + Math.sin(a) * 0.125, p.gold);
  }
  y += 0.12;
  pen.cone(0.09, 0.3, sx, y, sz, p.gold);
  y += 0.3;
  pen.cyl(0.012, 0.12, sx, y - 0.02, sz, p.gold);
  pen.ball(0.03, 0.03, 0.03, sx, y + 0.11, sz, b.glow("#E0F2FE"));
}

export const artdecoStyle: StyleDefinition = {
  palette(skin) {
    return {
      plinth: tint("#24201E", skin.facadeColor, 0.25),
      storefront: tint("#A8843C", skin.accentColor, 0.15),
      roof: tint("#3D3834", skin.facadeColor, 0.25),
      wallRoughness: 0.65,
      windowGlow: 1,
      shaftGlass: { color: "#E7E5E4", opacity: 0.12 },
    };
  },
  build(ctx) {
    const b = ctx.b;
    const p: DecoPaints = {
      stone: b.std(tint("#E6DCC8", ctx.facade, 0.28), 0.8),
      gold: b.std(tint("#E0B04A", ctx.accent, 0.18), 0.4, 0.3),
      // Laca mate: con brillo reflejaba el cielo y la marquesina se veía azul claro.
      lacquer: b.std(tint("#1E1B22", ctx.facade, 0.2), 0.8),
    };
    for (const lv of ctx.levels) {
      pilasters(ctx, lv, p);
      if (lv.level > 0) {
        slabBand(ctx, lv, -0.06, 0.1, p.stone, { out: 0.04 });
        slabBand(ctx, lv, -0.075, -0.06, p.gold, { out: 0.045 });
        diamondFrieze(ctx, lv, 0.04, p.gold);
      }
      // Aletas doradas en las paredes (en el vestíbulo solo en las de fachada).
      wallFins(ctx, lv, lv.level === 0 ? ["back", "left"] : ["back", "left", "front", "right"], {
        spacing: 0.55,
        margin: 0.3,
        w: 0.035,
        d: 0.05,
        paint: p.gold,
      });
    }
    lobby(ctx, p);
    shaftCladding(ctx, {
      pier: 0.09,
      pierPaint: p.stone,
      bandH: 0.05,
      bandPaint: p.gold,
      backPaint: p.lacquer,
      capPaint: p.stone,
      capTrim: p.gold,
    });
    // Dos filetes dorados en el panel trasero del hueco (detrás de la cabina).
    const shaftPen = b.pen("shaft");
    for (const dx of [-0.18, 0.18]) shaftPen.block(0.02, ctx.roofBase, 0.012, SHAFT_X + dx, 0, SHAFT_MIN_Z + 0.056, p.gold);
    crown(ctx, p);
  },
};
