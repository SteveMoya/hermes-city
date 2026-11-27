// Centro de datos: pilares y bandas de hormigón pesadas, lamas verticales en las paredes, portal
// de seguridad de hormigón con lector de tarjetas y bolardos, hueco del ascensor de hormigón y
// azotea con enfriadoras, mástil de celosía y antena parabólica.
import {
  DOOR_MAX_X,
  DOOR_MIN_X,
  HALF_D,
  HALF_W,
  ROOF_HALF_D,
  ROOF_HALF_W,
  SHAFT_MIN_Z,
  SHAFT_X,
  cornerPosts,
  framePen,
  lighten,
  parapet,
  roofSurface,
  shaftCladding,
  slabBand,
  tint,
  wallFins,
  type StyleContext,
  type StyleDefinition,
} from "./common";
import type { Paint } from "./kit";

interface DataPaints {
  concrete: Paint;
  dark: Paint;
  metal: Paint;
  /** LED de estado: azul (nunca verde, ámbar ni rojo, que son los colores de la baliza). */
  led: Paint;
}

function lobby(ctx: StyleContext, p: DataPaints): void {
  const pen = framePen(ctx, 0);
  const front = HALF_D;
  // Portal de hormigón alrededor de la puerta (el dintel queda bajo el rótulo RECEPCIÓN).
  const x0 = DOOR_MIN_X - 0.09;
  const x1 = DOOR_MAX_X + 0.09;
  for (const x of [x0, x1]) pen.block(0.14, 1.32, 0.22, x, 0.06, front + 0.11, p.concrete);
  pen.block(x1 - x0 + 0.14, 0.07, 0.22, (x0 + x1) / 2, 1.37, front + 0.11, p.concrete);
  pen.block(x1 - x0 - 0.1, 0.012, 0.012, (x0 + x1) / 2, 1.358, front + 0.2, p.led);
  // Lector de tarjetas a la izquierda de la puerta.
  const rx = DOOR_MIN_X - 0.32;
  const rz = front + 0.2;
  pen.block(0.05, 0.86, 0.05, rx, 0.06, rz, p.metal);
  pen.block(0.09, 0.13, 0.06, rx, 0.86, rz, p.dark);
  pen.block(0.03, 0.03, 0.012, rx, 0.93, rz + 0.032, p.led);
  // Bolardos a la izquierda (lejos del portero y del camino de entrada).
  for (const x of [-0.6, -1.0, -1.4]) {
    pen.cyl(0.05, 0.22, x, 0.06, front + 0.32, p.concrete);
    pen.cyl(0.055, 0.025, x, 0.28, front + 0.32, p.dark);
  }
  // Cámara de seguridad en la esquina delantera izquierda.
  pen.box(0.02, 0.02, 0.16, -HALF_W + 0.12, 1.5, front + 0.08, p.metal);
  pen.box(0.08, 0.07, 0.14, -HALF_W + 0.12, 1.47, front + 0.18, p.dark);
}

/** Enfriadora: carcasa con dos ventiladores arriba y un LED azul de estado. */
function chiller(ctx: StyleContext, p: DataPaints, x: number, z: number): void {
  const pen = ctx.b.pen("crown");
  const y0 = ctx.roofTop;
  const w = 0.6;
  const h = 0.3;
  const d = 0.62;
  pen.block(w, h, d, x, y0 + 0.04, z, p.metal);
  pen.block(w + 0.02, 0.04, d + 0.02, x, y0, z, p.dark);
  for (const dz of [-0.15, 0.15]) {
    pen.disc(0.13, 0.025, x, y0 + 0.04 + h, z + dz, p.dark);
    pen.ring(0.14, x, y0 + 0.04 + h + 0.03, z + dz, p.concrete);
    pen.box(0.24, 0.012, 0.02, x, y0 + 0.04 + h + 0.03, z + dz, p.concrete);
  }
  // Rejilla lateral y LED.
  for (let i = 0; i < 4; i++) pen.box(0.5, 0.012, 0.01, x, y0 + 0.1 + i * 0.05, z + d / 2 + 0.005, p.dark);
  pen.box(0.03, 0.03, 0.012, x + w / 2 - 0.06, y0 + 0.3, z + d / 2 + 0.008, p.led);
}

function crown(ctx: StyleContext, p: DataPaints): void {
  const b = ctx.b;
  const pen = b.pen("crown");
  const y0 = ctx.roofTop;
  roofSurface(ctx, b.std(tint("#6B7178", ctx.facade, 0.15), 0.95), 0.1, 0.02);
  parapet(ctx, { h: 0.22, t: 0.1, paint: p.concrete, coping: { paint: p.dark, h: 0.025, over: 0.01 } });
  // Fila de enfriadoras (lejos de la baliza) unidas por una tubería.
  const xs = [-1.3, -0.6, 0.1];
  for (const x of xs) chiller(ctx, p, x, 0.5);
  pen.box(1.5, 0.05, 0.05, -0.6, y0 + 0.12, 0.13, p.metal);
  pen.box(0.05, 0.05, 0.7, 0.25, y0 + 0.12, -0.2, p.metal);
  // Mástil de celosía en la esquina delantera izquierda (la trasera izquierda queda detrás del
  // rótulo en la vista inicial): cuatro patas que convergen y riostras.
  const mx = -ROOF_HALF_W + 0.4;
  const mz = ROOF_HALF_D - 0.4;
  const mh = 1.0;
  const base = 0.17;
  const top = 0.035;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) pen.bar(mx + sx * base, y0, mz + sz * base, mx + sx * top, y0 + mh, mz + sz * top, 0.022, p.metal);
  }
  for (const k of [0.25, 0.5, 0.75]) {
    const r = base + (top - base) * k;
    const y = y0 + mh * k;
    pen.box(r * 2, 0.016, 0.016, mx, y, mz + r, p.metal);
    pen.box(r * 2, 0.016, 0.016, mx, y, mz - r, p.metal);
    pen.box(0.016, 0.016, r * 2, mx + r, y, mz, p.metal);
    pen.box(0.016, 0.016, r * 2, mx - r, y, mz, p.metal);
  }
  pen.cyl(0.012, 0.24, mx, y0 + mh, mz, p.metal);
  // Antenas de panel colgadas del mástil, mirando a la calle.
  for (const y of [0.62, 0.82]) pen.box(0.06, 0.16, 0.03, mx + 0.05, y0 + y, mz + 0.06, p.concrete);
  pen.ball(0.04, 0.04, 0.04, mx, y0 + mh + 0.26, mz, b.glow("#DBEAFE"));
  // Antena parabólica: pedestal, plato (cono con la base hacia arriba y hacia +z) y alimentador.
  const dx = 0.82;
  const dz = -0.2;
  pen.cyl(0.05, 0.26, dx, y0, dz, p.dark);
  pen.block(0.16, 0.04, 0.16, dx, y0, dz, p.dark);
  const tilt = -0.75 * Math.PI;
  b.add("crown", 0, b.x.cone, b.std(lighten(tint("#D7DCE2", ctx.facade, 0.1), 0.1), 0.6), dx, y0 + 0.36, dz, 0.6, 0.14, 0.6, tilt, 0, 0);
  const nY = Math.sin(Math.PI / 4);
  const fx = dx;
  const fy = y0 + 0.36 + nY * 0.3;
  const fz = dz + nY * 0.3;
  pen.bar(dx, y0 + 0.38, dz + 0.02, fx, fy, fz, 0.014, p.metal);
  pen.box(0.05, 0.05, 0.07, fx, fy, fz, p.dark);
  // Pasarela de rejilla hasta el hueco del ascensor.
  pen.block(1.1, 0.02, 0.26, 1.15, y0, 0.75, p.dark);
}

export const datacenterStyle: StyleDefinition = {
  palette(skin) {
    return {
      plinth: tint("#262A30", skin.facadeColor, 0.25),
      storefront: tint("#4B5563", skin.facadeColor, 0.2),
      roof: tint("#5A6068", skin.facadeColor, 0.2),
      wallRoughness: 0.9,
      windowGlow: 0.85,
      shaftGlass: { color: "#BFDBFE", opacity: 0.1 },
    };
  },
  build(ctx) {
    const b = ctx.b;
    const p: DataPaints = {
      concrete: b.std(tint("#9CA3AB", ctx.facade, 0.22), 0.9),
      dark: b.std(tint("#2A2F36", ctx.facade, 0.15), 0.6, 0.3),
      metal: b.std(tint("#B5BCC4", ctx.facade, 0.1), 0.6, 0.3),
      led: b.glow(lighten("#3B82F6", 0.25)),
    };
    for (const lv of ctx.levels) {
      cornerPosts(ctx, lv, 0.2, p.concrete);
      // Banda pesada: cuelga poco bajo la losa y no sube por encima de ella.
      if (lv.level > 0) slabBand(ctx, lv, -0.07, 0.14, p.concrete, { out: 0.07 });
      // Lamas verticales de hormigón (cuelgan de su pared).
      wallFins(ctx, lv, lv.level === 0 ? ["back", "left"] : ["back", "left", "front", "right"], {
        spacing: 0.42,
        margin: 0.3,
        w: 0.06,
        d: 0.12,
        paint: p.concrete,
      });
    }
    lobby(ctx, p);
    shaftCladding(ctx, {
      pier: 0.11,
      pierPaint: p.concrete,
      bandH: 0.09,
      bandPaint: p.concrete,
      backPaint: p.concrete,
      capPaint: p.concrete,
      capTrim: p.dark,
    });
    // Bandeja de cables por el panel trasero del hueco (detrás de la cabina).
    b.pen("shaft").block(0.1, ctx.roofBase, 0.03, SHAFT_X - 0.2, 0, SHAFT_MIN_Z + 0.065, p.dark);
    crown(ctx, p);
  },
};
