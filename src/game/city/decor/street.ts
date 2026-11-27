// Modelos del mobiliario urbano y de los detalles del parque y la plaza (decor/placement.ts
// decide dónde va cada uno). Todo se añade a los constructores fusionados compartidos: `solid`
// (lambert con colores de vértice) y `glow` (pantallas, rótulos y bombillas que brillan de
// noche). Ningún draw call nuevo por pieza; nada se mueve (sin coste por frame).
import * as THREE from "three";
import { ROAD_Y } from "../streets";
import type { DecorPlan, DecorProp } from "./placement";
import { MergeBuilder } from "./merge";

const FLOWERS = ["#F28AB2", "#FFD166", "#E85D4A", "#C3A6FF", "#FFFFFF", "#FF9F43"];
const CART_COLORS = ["#E85D4A", "#2A9D8F", "#3D7DCA", "#E9C46A"];
const NEWS_COLORS = ["#D64545", "#2F6FB5", "#3A9A5B"];
const WARM_BULB = "#FFE3A3";

function pick<T>(list: readonly T[], r: number, fallback: T): T {
  return list[Math.floor(r * list.length)] ?? fallback;
}

/** Marco local de una pieza: x a lo largo de la acera, z hacia la calle. */
class Local {
  private c = 1;
  private s = 0;
  private x = 0;
  private z = 0;
  rot = 0;

  set(p: DecorProp): this {
    this.x = p.x;
    this.z = p.z;
    this.rot = p.rotation;
    this.c = Math.cos(p.rotation);
    this.s = Math.sin(p.rotation);
    return this;
  }

  /** Punto local (lx, lz) → mundo. */
  px(lx: number, lz: number): number {
    return this.x + lx * this.c + lz * this.s;
  }

  pz(lx: number, lz: number): number {
    return this.z - lx * this.s + lz * this.c;
  }
}

const L = new Local();

function box(b: MergeBuilder, lx: number, y0: number, lz: number, w: number, h: number, d: number, color: string): void {
  b.boxOn(L.px(lx, lz), y0, L.pz(lx, lz), w, h, d, color, L.rot);
}

function cyl(b: MergeBuilder, lx: number, y0: number, lz: number, rTop: number, rBottom: number, h: number, seg: number, color: string): void {
  b.cylinder(L.px(lx, lz), y0, L.pz(lx, lz), rTop, rBottom, h, seg, color);
}

function buildProp(solid: MergeBuilder, glow: MergeBuilder, p: DecorProp): void {
  L.set(p);
  const v = p.variant;
  switch (p.kind) {
    case "hydrant": {
      const red = v < 0.7 ? "#D64545" : "#E0A030";
      cyl(solid, 0, 0, 0, 0.065, 0.07, 0.03, 8, "#8B2F2F");
      cyl(solid, 0, 0.03, 0, 0.05, 0.055, 0.16, 8, red);
      cyl(solid, 0, 0.19, 0, 0.06, 0.06, 0.025, 8, red);
      cyl(solid, 0, 0.215, 0, 0.015, 0.045, 0.05, 8, red);
      box(solid, 0, 0.11, 0, 0.15, 0.035, 0.035, "#B8BEC6");
      break;
    }
    case "mailbox": {
      box(solid, 0, 0, 0, 0.04, 0.12, 0.04, "#5A5F66");
      box(solid, 0, 0.12, 0, 0.15, 0.22, 0.12, "#F2C230");
      cyl(solid, 0, 0.34, 0, 0.06, 0.06, 0.04, 10, "#F2C230");
      box(solid, 0, 0.27, 0.061, 0.09, 0.012, 0.004, "#3A3A3A");
      box(solid, 0, 0.17, 0.062, 0.07, 0.05, 0.004, "#2F6FB5");
      break;
    }
    case "busStop": {
      const roof = "#4A5560";
      // Panel trasero (lado de la fachada), techo, postes y banco; panel publicitario iluminado.
      box(solid, 0, 0.05, -0.16, 0.92, 0.5, 0.02, "#BCD6E6");
      box(solid, 0, 0.66, 0, 1.0, 0.045, 0.4, roof);
      for (const sx of [-0.45, 0.45]) {
        box(solid, sx, 0, -0.15, 0.035, 0.66, 0.035, roof);
        box(solid, sx, 0, 0.12, 0.035, 0.66, 0.035, roof);
      }
      box(solid, 0.05, 0.18, -0.08, 0.6, 0.035, 0.12, "#8A6A4E");
      box(solid, -0.43, 0.08, -0.02, 0.03, 0.46, 0.3, "#3A4048");
      glow.boxOn(L.px(-0.41, -0.02), 0.11, L.pz(-0.41, -0.02), 0.012, 0.4, 0.26, pick(["#5CE1E6", "#FFD166", "#FF6B8B", "#9BF27A"], v, "#5CE1E6"), L.rot);
      // Poste con la señal de parada.
      cyl(solid, 0.62, 0, 0.12, 0.014, 0.014, 0.86, 6, "#8B949E");
      glow.boxOn(L.px(0.62, 0.12), 0.8, L.pz(0.62, 0.12), 0.16, 0.16, 0.025, "#2F7DE1", L.rot);
      break;
    }
    case "newsBox": {
      const c = pick(NEWS_COLORS, v, "#D64545");
      box(solid, 0, 0, 0, 0.13, 0.03, 0.11, "#5A5F66");
      box(solid, 0, 0.03, 0, 0.12, 0.2, 0.1, c);
      box(solid, 0, 0.13, 0.051, 0.09, 0.07, 0.004, "#E8EEF4");
      break;
    }
    case "foodCart": {
      const c = pick(CART_COLORS, v, "#E85D4A");
      box(solid, 0, 0.08, 0, 0.5, 0.24, 0.26, c);
      box(solid, 0, 0.32, 0, 0.52, 0.03, 0.28, "#ECE7DC");
      for (const sx of [-0.17, 0.17]) cyl(solid, sx, 0, 0.13, 0.05, 0.05, 0.1, 8, "#2C2F35");
      box(solid, 0.3, 0.2, 0, 0.12, 0.025, 0.025, "#8B949E");
      // Toldo a rayas sobre el carrito y vitrina iluminada.
      cyl(solid, -0.12, 0.35, 0, 0.01, 0.01, 0.24, 5, "#D8D8D8");
      cyl(solid, -0.12, 0.57, 0, 0.012, 0.3, 0.09, 12, c);
      cyl(solid, -0.12, 0.575, 0, 0.012, 0.2, 0.08, 12, "#F4F1EA");
      glow.boxOn(L.px(0.08, 0.131), 0.18, L.pz(0.08, 0.131), 0.26, 0.09, 0.006, "#FFE9B8", L.rot);
      for (let k = 0; k < 4; k++) box(solid, -0.15 + k * 0.1, 0.35, 0.05, 0.06, 0.05, 0.06, pick(FLOWERS, (v * 7 + k * 0.23) % 1, "#FFD166"));
      break;
    }
    case "planter": {
      const wood = v < 0.5;
      box(solid, 0, 0, 0, 0.38, 0.17, 0.24, wood ? "#8A6A4E" : "#B9B4AA");
      box(solid, 0, 0.17, 0, 0.34, 0.015, 0.2, "#5C4230");
      for (let k = 0; k < 6; k++) {
        const lx = -0.13 + (k % 3) * 0.13;
        const lz = k < 3 ? -0.05 : 0.05;
        box(solid, lx, 0.18, lz, 0.06, 0.06 + (k % 2) * 0.03, 0.06, pick(FLOWERS, (v * 13 + k * 0.17) % 1, "#F28AB2"));
      }
      solid.blob(L.px(0, 0), 0.27, L.pz(0, 0), 0.09, 0.08, 0.07, "#4C9A52");
      break;
    }
    case "bikeRack": {
      for (let k = 0; k < 3; k++) {
        const lx = -0.18 + k * 0.18;
        box(solid, lx - 0.06, 0, 0, 0.02, 0.18, 0.02, "#9AA3AD");
        box(solid, lx + 0.06, 0, 0, 0.02, 0.18, 0.02, "#9AA3AD");
        box(solid, lx, 0.18, 0, 0.14, 0.02, 0.02, "#9AA3AD");
      }
      // Una bici aparcada (cuadro y ruedas de vóxel).
      const bc = pick(["#D64545", "#2F6FB5", "#3A9A5B", "#E0A030"], v, "#D64545");
      box(solid, -0.18, 0.02, 0.06, 0.2, 0.12, 0.012, "#2C2F35");
      box(solid, -0.18, 0.1, 0.06, 0.2, 0.02, 0.016, bc);
      box(solid, -0.18, 0.13, 0.06, 0.12, 0.015, 0.014, bc);
      break;
    }
    case "streetSign": {
      cyl(solid, 0, 0, 0, 0.014, 0.016, 0.98, 6, "#8B949E");
      box(solid, 0.08, 0.86, 0, 0.3, 0.075, 0.014, "#2E7D4F");
      box(solid, 0.08, 0.885, 0.008, 0.22, 0.015, 0.002, "#E8F2EC");
      box(solid, 0, 0.76, 0.08, 0.014, 0.075, 0.28, "#2E7D4F");
      // Señal de dirección prohibida o de paso de peatones.
      if (v < 0.5) cyl(solid, 0, 0.6, 0.012, 0.07, 0.07, 0.012, 12, v < 0.25 ? "#D64545" : "#2F6FB5");
      break;
    }
    case "recycling": {
      const colors = ["#F2C230", "#2F6FB5", "#3A9A5B"];
      colors.forEach((c, k) => {
        const lx = -0.17 + k * 0.17;
        box(solid, lx, 0, 0, 0.15, 0.25, 0.15, c);
        box(solid, lx, 0.25, 0, 0.16, 0.03, 0.16, "#3A4048");
      });
      break;
    }
    case "totem": {
      box(solid, 0, 0, 0, 0.12, 0.62, 0.06, "#3A4048");
      glow.boxOn(L.px(0, 0.032), 0.22, L.pz(0, 0.032), 0.085, 0.3, 0.006, v < 0.5 ? "#5CE1E6" : "#9BF27A", L.rot);
      glow.boxOn(L.px(0, 0.032), 0.56, L.pz(0, 0.032), 0.05, 0.025, 0.006, "#F4F8FF", L.rot);
      break;
    }
    case "manhole": {
      solid.disc(p.x, ROAD_Y + 0.0035, p.z, 0.12, 12, "#4B515A");
      solid.annulus(p.x, ROAD_Y + 0.0045, p.z, 0.085, 0.1, 12, "#646B75");
      break;
    }
    case "picnicTable": {
      const wood = "#9A6B47";
      box(solid, 0, 0.22, 0, 0.62, 0.035, 0.3, wood);
      for (const sz of [-0.26, 0.26]) box(solid, 0, 0.13, sz, 0.62, 0.03, 0.1, wood);
      for (const sx of [-0.24, 0.24]) {
        box(solid, sx, 0, 0, 0.04, 0.22, 0.04, "#6B4A33");
        box(solid, sx, 0.1, 0, 0.04, 0.03, 0.6, "#6B4A33");
      }
      // Mantel o cesta.
      if (v < 0.5) box(solid, 0.1, 0.255, 0, 0.12, 0.05, 0.09, "#C8553D");
      break;
    }
    case "flowerBed": {
      solid.cylinder(p.x, 0, p.z, 0.44, 0.44, 0.05, 16, "#BDB6AA");
      solid.cylinder(p.x, 0.05, p.z, 0.4, 0.4, 0.012, 16, "#6B4A33");
      for (let k = 0; k < 16; k++) {
        const a = k * 2.399 + v * 6;
        const rr = 0.08 + ((k * 0.61803) % 1) * 0.28;
        solid.boxOn(p.x + Math.cos(a) * rr, 0.062, p.z + Math.sin(a) * rr, 0.06, 0.05 + (k % 3) * 0.02, 0.06, pick(FLOWERS, (v * 5 + k * 0.37) % 1, "#F28AB2"));
      }
      solid.blob(p.x, 0.12, p.z, 0.1, 0.08, 0.1, "#4C9A52");
      break;
    }
    case "hedge": {
      const len = p.length ?? 0.8;
      box(solid, 0, 0, 0, len, 0.22, 0.16, "#3F7F4A");
      box(solid, 0, 0.22, 0, len - 0.04, 0.03, 0.12, "#4E9A55");
      break;
    }
    case "chessTable": {
      cyl(solid, 0, 0, 0, 0.04, 0.07, 0.2, 8, "#9C9486");
      box(solid, 0, 0.2, 0, 0.32, 0.03, 0.32, "#D9D2C4");
      for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) {
          if ((i + j) % 2 === 0) box(solid, -0.105 + i * 0.07, 0.23, -0.105 + j * 0.07, 0.07, 0.004, 0.07, "#3A4048");
        }
      }
      for (const sz of [-0.3, 0.3]) cyl(solid, 0, 0, sz, 0.065, 0.065, 0.15, 10, "#9C9486");
      break;
    }
    case "stringPole": {
      cyl(solid, 0, 0, 0, 0.02, 0.026, 1.3, 6, "#4A4F57");
      cyl(solid, 0, 1.3, 0, 0.0, 0.03, 0.04, 6, "#4A4F57");
      break;
    }
  }
}

const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpP = new THREE.Vector3();
const tmpS = new THREE.Vector3();
const dir = new THREE.Vector3();
const X_AXIS = new THREE.Vector3(1, 0, 0);

/** Guirnaldas: cable en tramos rectos y bombillas cálidas a lo largo de la catenaria. */
function buildStrings(solid: MergeBuilder, glow: MergeBuilder, plan: DecorPlan): void {
  for (const s of plan.strings) {
    const len = Math.hypot(s.bx - s.ax, s.bz - s.az);
    const n = Math.max(4, Math.round(len / 0.22));
    let px = s.ax;
    let py = s.ay;
    let pz = s.az;
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const x = s.ax + (s.bx - s.ax) * t;
      const z = s.az + (s.bz - s.az) * t;
      const y = s.ay + (s.by - s.ay) * t - s.sag * 4 * t * (1 - t);
      // Tramo de cable de (px, py, pz) a (x, y, z): caja alargada orientada.
      dir.set(x - px, y - py, z - pz);
      const segLen = dir.length();
      dir.normalize();
      tmpQ.setFromUnitVectors(X_AXIS, dir);
      tmpM.compose(tmpP.set((x + px) / 2, (y + py) / 2, (z + pz) / 2), tmpQ, tmpS.set(segLen, 0.008, 0.008));
      solid.boxMatrix(tmpM, "#2F3338");
      if (k < n) glow.box(x, y - 0.025, z, 0.03, 0.035, 0.03, k % 3 === 0 ? "#FFD27A" : WARM_BULB);
      px = x;
      py = y;
      pz = z;
    }
  }
}

/** Añade todo el mobiliario del plan a los constructores fusionados. */
export function buildStreetDecor(solid: MergeBuilder, glow: MergeBuilder, plan: DecorPlan): void {
  for (const p of plan.props) buildProp(solid, glow, p);
  buildStrings(solid, glow, plan);
}
