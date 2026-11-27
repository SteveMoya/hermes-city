// Ecológico: estructura de madera con enredaderas en las esquinas, balcones corridos con
// jardineras en cada piso, pérgola de madera con trepadoras en la entrada y aparcabicis, hueco del
// ascensor de madera con plantas y cubierta verde, y azotea con huerto, placas solares y un
// aerogenerador pequeño (quieto con movimiento reducido).
import * as THREE from "three";
import {
  DOOR_MAX_X,
  DOOR_MIN_X,
  FLOOR_W,
  HALF_D,
  HALF_W,
  RIGHT_FREE_MIN_Z,
  ROOF_HALF_D,
  ROOF_HALF_W,
  SHAFT_MAX_X,
  SHAFT_MIN_X,
  SHAFT_MIN_Z,
  SHAFT_X,
  SHAFT_Z,
  SLAB_T,
  alongEdge,
  cornerPosts,
  darken,
  framePen,
  parapet,
  roofSurface,
  shaftCladding,
  slabBand,
  tint,
  type LevelInfo,
  type StyleContext,
  type StyleDefinition,
} from "./common";
import type { Paint, Pen } from "./kit";

interface EcoPaints {
  timber: Paint;
  timberDark: Paint;
  leaf: Paint;
  leaf2: Paint;
  flowers: readonly Paint[];
  metal: Paint;
}

/** Enredadera en los pilares de esquina: matas pequeñas a dos alturas por nivel. */
function vines(ctx: StyleContext, lv: LevelInfo, p: EcoPaints): void {
  const pen = framePen(ctx, lv.level);
  let k = lv.level;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const x = sx * (HALF_W - 0.02);
      const z = sz * (HALF_D - 0.02);
      for (const t of [0.3, 0.72, 1.12]) {
        if (lv.base + t > lv.base + lv.height - 0.1) continue;
        k++;
        pen.leaves(0.075, 0.13, x + sx * 0.03, lv.base + t + (k % 2) * 0.06, z + sz * 0.03, k % 3 === 0 ? p.leaf2 : p.leaf);
      }
    }
  }
}

/** Fila de plantas sobre una jardinera (a lo largo de x o de z). */
function plantRow(pen: Pen, p: EcoPaints, along: "x" | "z", length: number, cx: number, cz: number, y0: number, seed: number): void {
  let k = seed;
  for (const o of alongEdge(length, 0.2, 0.08)) {
    k++;
    const x = along === "x" ? cx + o : cx;
    const z = along === "z" ? cz + o : cz;
    pen.leaves(0.07, 0.08, x, y0, z, k % 3 === 0 ? p.leaf2 : p.leaf);
    if (k % 4 === 1) {
      const flower = p.flowers[k % p.flowers.length];
      if (flower) pen.ball(0.022, 0.022, 0.022, x + 0.03, y0 + 0.08, z + 0.02, flower);
    }
  }
}

/**
 * Balcón corrido con jardinera por fuera de la losa. El vuelo es fino y queda a ras de la losa
 * (no tapa el piso de abajo) y las plantas no suben más de 0,1 sobre el suelo del piso.
 */
function balconies(ctx: StyleContext, lv: LevelInfo, p: EcoPaints): void {
  const pen = framePen(ctx, lv.level);
  const top = lv.base + SLAB_T;
  const ledge = 0.04;
  const out = 0.2;
  const trough = { h: 0.05, d: 0.08 };
  const zf = HALF_D + out / 2;
  const xs = HALF_W + out / 2;
  // Delante y detrás de esquina a esquina; a los lados solo entre ellos (sin solapes).
  for (const sz of [-1, 1]) {
    pen.block(FLOOR_W + out * 2, ledge, out, 0, top - ledge, sz * zf, p.timberDark);
    pen.block(FLOOR_W + out, trough.h, trough.d, 0, top, sz * (HALF_D + 0.15), p.timber);
    plantRow(pen, p, "x", FLOOR_W + out - 0.1, 0, sz * (HALF_D + 0.15), top + 0.02, lv.level * 7 + (sz > 0 ? 0 : 3));
  }
  pen.block(out, ledge, HALF_D * 2, -xs, top - ledge, 0, p.timberDark);
  pen.block(trough.d, trough.h, HALF_D * 2 - 0.1, -(HALF_W + 0.15), top, 0, p.timber);
  plantRow(pen, p, "z", HALF_D * 2 - 0.2, -(HALF_W + 0.15), 0, top + 0.02, lv.level * 5 + 1);
  // Derecha: solo por delante del hueco del ascensor.
  const len = HALF_D - RIGHT_FREE_MIN_Z;
  const mid = RIGHT_FREE_MIN_Z + len / 2;
  pen.block(out, ledge, len, xs, top - ledge, mid, p.timberDark);
  pen.block(trough.d, trough.h, len - 0.1, HALF_W + 0.15, top, mid - 0.05, p.timber);
  plantRow(pen, p, "z", len - 0.25, HALF_W + 0.15, mid - 0.05, top + 0.02, lv.level * 3 + 2);
}

function lobby(ctx: StyleContext, p: EcoPaints): void {
  const pen = framePen(ctx, 0);
  const front = HALF_D;
  // Pérgola de madera en voladizo (sin pies: no estorba al portero) con tirantes de acero.
  const x0 = DOOR_MIN_X - 0.12;
  const x1 = DOOR_MAX_X + 0.12;
  const cx = (x0 + x1) / 2;
  const reach = 0.55;
  for (const x of [x0, x1]) {
    pen.block(0.05, 0.06, reach, x, 1.36, front + reach / 2, p.timber);
    pen.bar(x, 1.42, front + reach - 0.03, x, 1.74, front + 0.02, 0.016, p.metal);
  }
  pen.block(x1 - x0 + 0.05, 0.06, 0.05, cx, 1.36, front + reach - 0.025, p.timber);
  for (let z = front + 0.08; z < front + reach - 0.04; z += 0.09) pen.block(x1 - x0 + 0.1, 0.03, 0.035, cx, 1.42, z, p.timberDark);
  // Trepadoras sobre la pérgola (bajas: el rótulo RECEPCIÓN queda libre).
  for (const [x, z] of [
    [x0, front + reach - 0.05],
    [x1, front + reach - 0.05],
    [x0 + 0.35, front + reach - 0.03],
    [x1 - 0.3, front + 0.35],
  ] as const) {
    pen.leaves(0.1, 0.09, x, 1.4, z, p.leaf);
  }
  for (const x of [x0 + 0.15, x1 - 0.2]) pen.leaves(0.05, 0.12, x, 1.25, front + reach - 0.03, p.leaf2);
  // Jardineras a los lados de la entrada (la derecha, más allá del portero).
  for (const [x, w] of [
    [-0.36, 0.44],
    [2.16, 0.3],
  ] as const) {
    pen.block(w, 0.2, 0.24, x, 0.06, front + 0.14, p.timber);
    pen.block(w - 0.04, 0.02, 0.2, x, 0.255, front + 0.14, p.timberDark);
    pen.leaves(0.12, 0.2, x - w / 4, 0.25, front + 0.14, p.leaf);
    pen.leaves(0.1, 0.16, x + w / 4, 0.25, front + 0.15, p.leaf2);
  }
  // Aparcabicis de tres arcos a la izquierda.
  for (const x of [-1.55, -1.3, -1.05]) {
    const z = front + 0.22;
    pen.block(0.018, 0.26, 0.018, x, 0.06, z - 0.1, p.metal);
    pen.block(0.018, 0.26, 0.018, x, 0.06, z + 0.1, p.metal);
    pen.block(0.018, 0.018, 0.218, x, 0.32, z, p.metal);
  }
}

/** Aerogenerador: mástil y góndola en el lote del remate; el rotor gira aparte (o se queda quieto). */
function windTurbine(ctx: StyleContext, p: EcoPaints, tx: number, tz: number): void {
  const b = ctx.b;
  const pen = b.pen("crown");
  const y0 = ctx.roofTop;
  const pole = 0.7;
  const yaw = Math.PI / 4;
  pen.block(0.14, 0.05, 0.14, tx, y0, tz, p.metal);
  pen.cyl(0.028, pole, tx, y0, tz, p.metal);
  const white = b.std("#EEF2F5", 0.6);
  pen.box(0.09, 0.08, 0.2, tx, y0 + pole + 0.04, tz, white, yaw);
  // Rotor: tres palas y el buje en una sola malla instanciada (un draw call) que gira entera.
  const material = b.materialFor("crown", white);
  const rotor = new THREE.InstancedMesh(b.g.unitBox, material, 4);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const axis = new THREE.Vector3(0, 0, 1);
  const blade = 0.32;
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    q.setFromAxisAngle(axis, -a);
    m.compose(new THREE.Vector3(Math.sin(a) * (blade / 2 + 0.02), Math.cos(a) * (blade / 2 + 0.02), 0), q, new THREE.Vector3(0.05, blade, 0.014));
    rotor.setMatrixAt(i, m);
    rotor.setColorAt(i, white.color);
  }
  m.compose(new THREE.Vector3(0, 0, 0.015), q.identity(), new THREE.Vector3(0.07, 0.07, 0.06));
  rotor.setMatrixAt(3, m);
  rotor.setColorAt(3, new THREE.Color(darken("#EEF2F5", 0.35)));
  rotor.instanceMatrix.needsUpdate = true;
  if (rotor.instanceColor) rotor.instanceColor.needsUpdate = true;
  rotor.computeBoundingSphere();
  rotor.computeBoundingBox();
  rotor.name = "style:rotor";
  // Las sombras no se recalculan cada frame: el rotor no proyecta (su sombra se quedaría quieta).
  rotor.castShadow = false;
  const spin = new THREE.Group();
  spin.add(rotor);
  const hub = new THREE.Group();
  hub.name = "style:turbine";
  hub.position.set(tx + Math.sin(yaw) * 0.12, y0 + pole + 0.04, tz + Math.cos(yaw) * 0.12);
  hub.rotation.y = yaw;
  hub.add(spin);
  b.looseCrown(hub, y0 + pole + 0.04 + blade + 0.04);
  const restAngle = 0.35;
  spin.rotation.z = restAngle;
  b.animated.push({
    update: (t) => {
      spin.rotation.z = restAngle - t * 1.6;
    },
    rest: () => {
      spin.rotation.z = restAngle;
    },
  });
}

function crown(ctx: StyleContext, p: EcoPaints): void {
  const b = ctx.b;
  const pen = b.pen("crown");
  const y0 = ctx.roofTop;
  roofSurface(ctx, b.flat(tint("#5F8F3E", ctx.facade, 0.12), 0.95), 0.08, 0.03);
  parapet(ctx, { h: 0.18, t: 0.08, paint: p.timber });
  // Huerto: dos bancales delante con plantas y flores.
  const soil = b.std("#4A3527", 1);
  for (const [x, w] of [
    [-1.3, 1.1],
    [-0.05, 0.9],
  ] as const) {
    const z = 0.88;
    pen.block(w, 0.14, 0.46, x, y0 + 0.03, z, p.timber);
    pen.block(w - 0.06, 0.02, 0.4, x, y0 + 0.165, z, soil);
    const seed = Math.round((x + 2) * 10);
    plantRow(pen, p, "x", w - 0.12, x, z - 0.1, y0 + 0.17, seed);
    plantRow(pen, p, "x", w - 0.12, x, z + 0.1, y0 + 0.17, seed + 2);
  }
  // Árbol pequeño delante a la derecha (lejos de la baliza).
  pen.cyl(0.18, 0.12, 0.98, y0 + 0.03, 0.8, p.timber);
  pen.cyl(0.035, 0.3, 0.98, y0 + 0.15, 0.8, b.std("#6B4A2F", 0.9));
  pen.leaves(0.26, 0.4, 0.98, y0 + 0.36, 0.8, p.leaf2);
  // Placas solares en dos filas detrás a la izquierda, inclinadas hacia +z.
  const panel = b.std(tint("#1D3557", ctx.accent, 0.08), 0.3, 0.3);
  const frame = b.std("#C9D1D9", 0.5, 0.3);
  for (const z of [-1.08, -0.5]) {
    for (const x of [-1.5, -0.92, -0.34]) {
      pen.span(x, y0 + 0.36, z - 0.17, x, y0 + 0.17, z + 0.17, 0.52, 0.025, panel);
      pen.span(x, y0 + 0.375, z - 0.17, x, y0 + 0.185, z + 0.17, 0.012, 0.012, frame);
      for (const dx of [-0.24, 0.24]) {
        pen.block(0.02, 0.34, 0.02, x + dx, y0, z - 0.15, p.metal);
        pen.block(0.02, 0.17, 0.02, x + dx, y0, z + 0.15, p.metal);
      }
    }
  }
  // Aerogenerador en la esquina delantera izquierda: en la vista inicial (acimut π/4) la esquina
  // trasera izquierda queda justo detrás del rótulo; esta se ve a su izquierda, lejos de la baliza.
  windTurbine(ctx, p, -ROOF_HALF_W + 0.3, ROOF_HALF_D - 0.3);
  // Compostador junto al huerto.
  pen.block(0.3, 0.22, 0.26, 0.85, y0, 0.15, p.timberDark);
}

export const ecoStyle: StyleDefinition = {
  palette(skin) {
    return {
      plinth: tint("#2F3A2C", skin.facadeColor, 0.25),
      storefront: tint("#6B4F35", skin.facadeColor, 0.15),
      roof: tint("#3A4A34", skin.facadeColor, 0.2),
      wallRoughness: 0.85,
      windowGlow: 0.95,
      shaftGlass: { color: "#E0F2FE", opacity: 0.1 },
    };
  },
  build(ctx) {
    const b = ctx.b;
    const p: EcoPaints = {
      timber: b.std(tint("#A0703F", ctx.facade, 0.18), 0.85),
      timberDark: b.std(tint("#6E4A2A", ctx.facade, 0.15), 0.85),
      leaf: b.flat("#4E8A3A", 0.9),
      leaf2: b.flat("#6DA544", 0.9),
      flowers: [b.flat("#F9A8D4", 0.9), b.flat("#F8FAFC", 0.9), b.flat("#C4B5FD", 0.9)],
      metal: b.std("#3F4750", 0.6, 0.3),
    };
    for (const lv of ctx.levels) {
      cornerPosts(ctx, lv, 0.12, p.timber);
      vines(ctx, lv, p);
      if (lv.level > 0) {
        slabBand(ctx, lv, -0.05, 0.1, p.timber, { out: 0.03 });
        balconies(ctx, lv, p);
      }
    }
    lobby(ctx, p);
    shaftCladding(ctx, {
      pier: 0.08,
      pierPaint: p.timber,
      bandH: 0.05,
      bandPaint: p.timber,
      backPaint: p.timberDark,
      capPaint: p.timber,
      capTrim: p.leaf,
    });
    // Plantas trepando por los pilares traseros del hueco (nunca delante de la cabina).
    const shaftPen = b.pen("shaft");
    let k = 0;
    for (let y = 0.5; y < ctx.roofBase - 0.2; y += 0.62) {
      for (const x of [SHAFT_MIN_X + 0.04, SHAFT_MAX_X - 0.04]) {
        k++;
        shaftPen.leaves(0.08, 0.14, x, y + (k % 2) * 0.18, SHAFT_MIN_Z + 0.04, k % 2 === 0 ? p.leaf : p.leaf2);
      }
    }
    // Cubierta verde del cuarto de máquinas.
    const capPen = b.pen("shaftCap");
    for (const [dx, dz] of [
      [-0.22, -0.2],
      [0.18, 0.1],
      [-0.05, 0.28],
    ] as const) {
      capPen.leaves(0.12, 0.1, SHAFT_X + dx, ctx.shaftTop + 0.03, SHAFT_Z + dz, p.leaf2);
    }
    crown(ctx, p);
  },
};
