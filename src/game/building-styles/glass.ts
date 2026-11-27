// Torre de cristal: muro cortina con montantes finos de acero, cantos metálicos en cada losa,
// marquesina de vidrio con tirantes, puertas correderas y puerta giratoria, hueco del ascensor
// como tubo de vidrio y azotea con helipuerto, pretil de vidrio y antena.
import {
  DOOR_MAX_X,
  DOOR_MIN_X,
  HALF_D,
  ROOF_HALF_D,
  ROOF_HALF_W,
  cornerPosts,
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

function lobby(ctx: StyleContext, steel: Paint, glass: Paint, dark: Paint): void {
  const pen = framePen(ctx, 0);
  const front = HALF_D;
  // Marquesina de vidrio en voladizo sobre la puerta (por debajo del rótulo RECEPCIÓN).
  const x0 = DOOR_MIN_X - 0.15;
  const x1 = DOOR_MAX_X + 0.15;
  const cx = (x0 + x1) / 2;
  pen.block(x1 - x0, 0.03, 0.55, cx, 1.385, front + 0.3, glass);
  pen.block(x1 - x0, 0.045, 0.035, cx, 1.375, front + 0.565, steel);
  pen.block(0.035, 0.045, 0.55, x0, 1.375, front + 0.3, steel);
  pen.block(0.035, 0.045, 0.55, x1, 1.375, front + 0.3, steel);
  for (const x of [x0 + 0.04, x1 - 0.04]) pen.bar(x, 1.42, front + 0.55, x, 1.74, front + 0.03, 0.018, steel);
  // Puertas correderas abiertas: dos hojas recogidas junto a las jambas.
  for (const x of [DOOR_MIN_X + 0.12, DOOR_MAX_X - 0.12]) {
    pen.block(0.2, 1.26, 0.025, x, 0.15, front - 0.03, glass);
    pen.block(0.02, 1.26, 0.03, x - 0.1, 0.15, front - 0.03, steel);
    pen.block(0.02, 1.26, 0.03, x + 0.1, 0.15, front - 0.03, steel);
  }
  // Puerta giratoria a la izquierda de la entrada: tambor de vidrio, aspas y sombrerete. Sale casi
  // entera por fuera de la fachada (dentro apenas entra: el pasillo del vestíbulo queda libre).
  const rx = -0.3;
  const rz = front + 0.04;
  const r = 0.28;
  pen.disc(r, 1.24, rx, 0.14, rz, glass);
  pen.disc(r + 0.03, 0.07, rx, 1.38, rz, steel);
  // Peana del zócalo al suelo del vestíbulo (asoma 5 mm sobre la losa: sin parpadeo de profundidad).
  pen.disc(r + 0.03, 0.085, rx, 0.06, rz, dark);
  pen.cyl(0.02, 1.24, rx, 0.14, rz, steel);
  pen.box(r * 2 - 0.04, 1.16, 0.02, rx, 0.76, rz, glass, Math.PI / 4);
  pen.box(r * 2 - 0.04, 1.16, 0.02, rx, 0.76, rz, glass, -Math.PI / 4);
}

function crown(ctx: StyleContext, steel: Paint, glass: Paint, dark: Paint): void {
  const b = ctx.b;
  const pen = b.pen("crown");
  const y0 = ctx.roofTop;
  roofSurface(ctx, b.std(tint("#7D8B9B", ctx.facade, 0.25), 0.9), 0.05, 0.02);
  // Pretil de vidrio con pasamanos de acero.
  parapet(ctx, { h: 0.28, t: 0.03, paint: glass, coping: { paint: steel, h: 0.025, over: 0.012 } });
  // Helipuerto: plataforma sobre pilotes, anillo y "H" blancos, balizas de borde frías.
  const hx = -0.78;
  const hz = 0.18;
  const r = 1.02;
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    pen.cyl(0.03, 0.1, hx + Math.cos(a) * 0.75, y0 + 0.02, hz + Math.sin(a) * 0.75, steel);
  }
  pen.disc(r, 0.06, hx, y0 + 0.1, hz, dark);
  const white = b.std("#E9EEF3", 0.7);
  pen.ring(r * 0.86, hx, y0 + 0.165, hz, white);
  pen.block(0.08, 0.012, 0.52, hx - 0.15, y0 + 0.16, hz, white);
  pen.block(0.08, 0.012, 0.52, hx + 0.15, y0 + 0.16, hz, white);
  pen.block(0.3, 0.012, 0.08, hx, y0 + 0.16, hz, white);
  const edge = b.glow("#CFE8FF");
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    pen.ball(0.03, 0.02, 0.03, hx + Math.cos(a) * (r - 0.05), y0 + 0.175, hz + Math.sin(a) * (r - 0.05), edge);
  }
  // Caseta de escalera de acero y vidrio (delante a la derecha, baja: no tapa la baliza).
  const sx = 1.05;
  const sz = 0.98;
  pen.block(0.72, 0.44, 0.52, sx, y0, sz, dark);
  pen.block(0.66, 0.3, 0.02, sx, y0 + 0.06, sz + 0.265, glass);
  pen.block(0.78, 0.04, 0.58, sx, y0 + 0.44, sz, steel);
  // Unidad de clima pequeña junto al hueco.
  pen.block(0.46, 0.22, 0.36, 0.78, y0, -1.05, b.std(tint("#AEB8C4", ctx.facade, 0.15), 0.6, 0.2));
  pen.disc(0.12, 0.02, 0.78, y0 + 0.22, -1.05, dark);
  // Antenas en la esquina delantera izquierda (lejos de la baliza; la trasera izquierda queda
  // detrás del rótulo en la vista inicial).
  mast(ctx, -ROOF_HALF_W + 0.22, ROOF_HALF_D - 0.24, 0.92, steel, b.glow("#DDEEFF"), 2);
  mast(ctx, -ROOF_HALF_W + 0.5, ROOF_HALF_D - 0.17, 0.58, steel, null, 1);
}

export const glassStyle: StyleDefinition = {
  palette(skin) {
    return {
      plinth: tint("#1D2938", skin.facadeColor, 0.3),
      storefront: tint("#C6D0DA", skin.facadeColor, 0.18),
      roof: tint("#334050", skin.facadeColor, 0.3),
      wallRoughness: 0.5,
      windowGlow: 0.95,
      shaftGlass: { color: "#AEE0FF", opacity: 0.18 },
    };
  },
  build(ctx) {
    const b = ctx.b;
    const steel = b.std(tint("#CBD5DF", ctx.facade, 0.15), 0.4, 0.3);
    const dark = b.std(tint("#1C2633", ctx.facade, 0.3), 0.6, 0.2);
    const glass = b.glass(lighten(tint("#9FD3F5", ctx.accent, 0.12), 0.2), 0.3);
    // Marco: montantes finos en las esquinas y canto de acero bajo cada losa.
    for (const lv of ctx.levels) {
      cornerPosts(ctx, lv, 0.08, steel);
      if (lv.level > 0) slabBand(ctx, lv, -0.035, 0.035, steel, { out: 0.03 });
    }
    lobby(ctx, steel, glass, dark);
    // Tubo de vidrio: montantes de acero muy finos y travesaños a media altura de cada nivel.
    shaftCladding(ctx, { pier: 0.05, pierPaint: steel, bandH: 0.035, bandPaint: steel, backPaint: null, capPaint: dark, capTrim: steel });
    crown(ctx, steel, glass, dark);
  },
};
