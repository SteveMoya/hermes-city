// Interiores de ocio: bar (barra, taburetes, botellero iluminado, cafetera, neón, lámparas),
// discoteca (pista de baldosas animadas, cabina de DJ, altavoces, bola de espejos con focos y
// zona lounge) y recreación (ping-pong, recreativa, pufs, sofá, esterillas de yoga, libros).
import * as THREE from "three";
import { CEILING, FLOOR_Y, type InteriorBuilder, steppedColors } from "./kit";
import { BAR, DISCO, RECREATION } from "./spots";
import { neonTexture } from "./textures";
import { createGlowTexture } from "../sprites";

/* ------------------------------------------------------------------ */
/* Bar                                                                  */
/* ------------------------------------------------------------------ */

export function buildBar(b: InteriorBuilder): void {
  const c = BAR.counter;
  const front = b.std("#7C4A2D", 0.65);
  const top = b.std("#1C1917", 0.25, 0.3);
  // Barra con frente de madera, encimera oscura y tira de LED del departamento.
  b.box(2.3, 0.53, 0.4, c.x, 0, c.z, front);
  b.box(2.42, 0.05, 0.5, c.x, 0.53, c.z, top);
  b.box(2.3, 0.025, 0.012, c.x, 0.08, c.z + 0.206, b.glow(b.dept), false);
  for (let i = 0; i < 6; i++) b.box(0.02, 0.4, 0.012, c.x - 1.0 + i * 0.4, 0.1, c.z + 0.206, b.std("#5B341C", 0.7), false);
  // Taburetes altos delante de la barra.
  const seat = b.std(b.tint("#B91C1C", 0.15), 0.6);
  const chrome = b.std("#CBD5E1", 0.25, 0.8);
  for (const x of BAR.stools) {
    b.cyl(0.13, 0.05, x, 0.42, BAR.stoolZ, seat);
    b.cyl(0.025, 0.42, x, 0, BAR.stoolZ, chrome, false);
    b.cyl(0.1, 0.02, x, 0.0, BAR.stoolZ, chrome, false);
  }
  // Vasos y botellas sobre la barra.
  const glassMat = b.kit.custom("bar-glass", () => new THREE.MeshStandardMaterial({ color: "#E0F2FE", transparent: true, opacity: 0.55, roughness: 0.1 }));
  for (const x of [-1.15, -0.4, 0.2]) b.cyl(0.03, 0.08, x, 0.58, c.z + 0.08, glassMat, false);
  // Cafetera en el extremo de la barra.
  const m = BAR.coffee;
  b.box(0.24, 0.24, 0.2, m.x, 0.58, m.z, b.std("#334155", 0.35, 0.6));
  b.box(0.18, 0.05, 0.04, m.x, 0.7, m.z + 0.11, b.glow("#F97316"), false);
  b.cyl(0.035, 0.05, m.x, 0.6, m.z + 0.14, b.std("#F8FAFC", 0.5), false);
  // Botellero: dos baldas con botellas sobre un panel retroiluminado (pared del fondo).
  b.wallBox("back", 2.3, 0.62, 0.02, c.x, 0.42, b.glow(b.tint("#78350F", 0.25)));
  const shelf = b.std("#3F2715", 0.6);
  const bottles = ["#22C55E", "#F59E0B", "#38BDF8", "#EF4444", "#A78BFA", "#FDE68A", "#14B8A6"];
  for (const y of [0.45, 0.75]) {
    b.box(2.3, 0.03, 0.18, c.x, y, -1.31, shelf, false);
    for (let i = 0; i < 12; i++) {
      const color = bottles[(i * 3 + (y > 0.5 ? 1 : 0)) % bottles.length] ?? "#22C55E";
      const x = c.x - 1.05 + i * 0.19;
      b.cyl(0.035, 0.16, x, y + 0.03, -1.31, b.std(color, 0.25, 0.1), false);
      b.cyl(0.012, 0.05, x, y + 0.19, -1.31, b.std("#1C1917", 0.5), false);
    }
  }
  // Rótulo de neón.
  const neon = b.textured("neon:BAR", neonTexture("BAR", b.accent), true, true);
  b.wallPlane("back", neon, BAR.table.x - 0.05, 0.62, 0.62, 0.24, 0.03);
  // Lámparas colgantes sobre la barra.
  for (const x of BAR.lamps) {
    b.box(0.012, 0.3, 0.012, x, CEILING - 0.3, c.z, b.std("#0F172A", 0.6), false);
    b.piece(b.x.cone, b.std(b.tint("#0F172A", 0.2), 0.5, 0.4), x, FLOOR_Y + CEILING - 0.36, c.z, 0.2, 0.12, 0.2, 0, 0, 0, false);
    b.piece(b.x.sphere, b.glow("#FDE68A"), x, FLOOR_Y + CEILING - 0.42, c.z, 0.07, 0.07, 0.07, 0, 0, 0, false);
  }
  // Mesa redonda alta para dos.
  const t = BAR.table;
  b.cyl(0.2, 0.03, t.x, 0.5, t.z, top);
  b.cyl(0.025, 0.5, t.x, 0, t.z, chrome, false);
  b.cyl(0.14, 0.02, t.x, 0, t.z, chrome, false);
  b.cyl(0.03, 0.07, t.x - 0.05, 0.53, t.z, glassMat, false);
  b.plant(-1.95, -1.2, 1.0);
}

/* ------------------------------------------------------------------ */
/* Discoteca                                                            */
/* ------------------------------------------------------------------ */

const TILE_PALETTE = ["#E879F9", "#38BDF8", "#FDE047", "#A78BFA", "#34D399", "#F472B6"];
const SPOT_COLORS = ["#F472B6", "#38BDF8", "#FDE047", "#A78BFA", "#34D399", "#FB923C"];

export function buildDisco(b: InteriorBuilder): void {
  // Pista: cada baldosa usa uno de 6 materiales que rotan de color por turnos.
  const tileMats = TILE_PALETTE.map((color, i) => b.kit.custom(`disco-tile:${i}`, () => new THREE.MeshBasicMaterial({ color, toneMapped: false })));
  const s = DISCO.tile;
  const frame = b.std("#0F0A1A", 0.4, 0.4);
  DISCO.tilesZ.forEach((z, iz) => {
    DISCO.tilesX.forEach((x, ix) => {
      const m = tileMats[(ix * 2 + iz * 3) % tileMats.length];
      if (m) b.box(s, 0.02, s, x, 0.004, z, m, false);
    });
  });
  const minX = (DISCO.tilesX[0] ?? 0) - s / 2 - 0.04;
  const maxX = (DISCO.tilesX[DISCO.tilesX.length - 1] ?? 0) + s / 2 + 0.04;
  const minZ = (DISCO.tilesZ[0] ?? 0) - s / 2 - 0.04;
  const maxZ = (DISCO.tilesZ[DISCO.tilesZ.length - 1] ?? 0) + s / 2 + 0.04;
  b.box(maxX - minX, 0.012, maxZ - minZ, (minX + maxX) / 2, 0, (minZ + maxZ) / 2, frame, false);
  b.animated.push(steppedColors(b.kit, tileMats, TILE_PALETTE, 2));
  // Cabina de DJ: mueble con LED, platos, mesa de mezclas y portátil.
  const booth = DISCO.booth;
  b.box(1.1, 0.52, 0.36, booth.x, 0, booth.z, b.std("#1E1B4B", 0.5, 0.3));
  b.box(1.1, 0.04, 0.012, booth.x, 0.3, booth.z + 0.186, b.glow(b.dept), false);
  b.box(1.16, 0.03, 0.42, booth.x, 0.52, booth.z, b.std("#0F172A", 0.3, 0.4));
  for (const dx of [-0.3, 0.3]) {
    b.cyl(0.12, 0.02, booth.x + dx, 0.55, booth.z, b.std("#111827", 0.3, 0.5), false);
    b.cyl(0.05, 0.022, booth.x + dx, 0.552, booth.z, b.glow("#22D3EE"), false);
  }
  b.box(0.16, 0.04, 0.2, booth.x, 0.55, booth.z, b.std("#334155", 0.4, 0.4), false);
  // Altavoces de columna con conos.
  for (const sp of DISCO.speakers) {
    b.box(0.42, 0.9, 0.36, sp.x, 0, sp.z, b.std("#111827", 0.5));
    for (const [y, r] of [
      [0.25, 0.15],
      [0.6, 0.09],
    ] as const) {
      b.piece(b.x.disc, b.std("#334155", 0.4, 0.4), sp.x, FLOOR_Y + y, sp.z + 0.185, r * 2, 0.02, r * 2, Math.PI / 2, 0, 0, false);
    }
    b.box(0.3, 0.02, 0.012, sp.x, 0.84, sp.z + 0.186, b.glow(b.accent), false);
  }
  // Zona lounge: banco corrido contra el lateral, mirando a la pista.
  const l = DISCO.lounge;
  const velvet = b.std(b.tint("#4C1D95", 0.2), 0.95);
  b.box(0.42, 0.2, 1.0, l.x, 0, l.z, velvet);
  b.box(0.1, 0.34, 1.0, l.x + 0.2, 0.18, l.z, velvet);
  b.cyl(0.12, 0.3, l.x - 0.42, 0, l.z, b.std("#0F172A", 0.3, 0.5));
  b.cyl(0.03, 0.08, l.x - 0.42, 0.3, l.z, b.glow("#F472B6"), false);
  // Bola de espejos que gira + focos de colores que barren la pista (piezas animadas).
  const ballMat = b.kit.track(
    new THREE.MeshStandardMaterial({ color: "#E5E7EB", metalness: 0.7, roughness: 0.2, flatShading: true, emissive: "#94A3B8", emissiveIntensity: 0.45 }),
  );
  const ball = b.loose(new THREE.Mesh(b.g.ball, ballMat));
  ball.scale.setScalar(0.36);
  ball.position.set(DISCO.ball.x, FLOOR_Y + CEILING - 0.32, DISCO.ball.z);
  ball.castShadow = false;
  b.box(0.015, 0.14, 0.015, DISCO.ball.x, CEILING - 0.14, DISCO.ball.z, b.std("#94A3B8", 0.5), false);
  const spots = new THREE.Group();
  spots.name = "disco-spots";
  spots.position.set(DISCO.ball.x, FLOOR_Y + 0.025, DISCO.ball.z);
  const glowMap = createGlowTexture();
  SPOT_COLORS.forEach((color, i) => {
    const mat = b.kit.custom(`disco-spot:${i}`, () =>
      new THREE.MeshBasicMaterial({ color, map: glowMap, transparent: true, opacity: 0.85, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
    );
    const disc = new THREE.Mesh(b.g.plane, mat);
    const a = (i / SPOT_COLORS.length) * Math.PI * 2;
    const r = 0.45 + (i % 2) * 0.35;
    disc.position.set(Math.cos(a) * r, (i % 3) * 0.002, Math.sin(a) * r * 0.75);
    disc.rotation.x = -Math.PI / 2;
    disc.scale.setScalar(0.42);
    disc.renderOrder = 2;
    spots.add(disc);
  });
  b.loose(spots, false);
  b.animated.push({
    update: (t) => {
      ball.rotation.y = t * 0.9;
      spots.rotation.y = -t * 0.6;
    },
    rest: () => {
      ball.rotation.y = 0;
      spots.rotation.y = 0;
    },
  });
  // Neón "DJ" sobre la cabina.
  b.wallPlane("back", b.textured("neon:DJ", neonTexture("DJ", b.dept), true, true), booth.x, 0.72, 0.5, 0.2, 0.03);
}

/* ------------------------------------------------------------------ */
/* Recreación                                                           */
/* ------------------------------------------------------------------ */

export function buildRecreation(b: InteriorBuilder): void {
  // Mesa de ping-pong (larga en x) con red y patas.
  const p = RECREATION.pingpong;
  const table = b.std("#1D4ED8", 0.5);
  const white = b.std("#F8FAFC", 0.5);
  b.box(1.0, 0.04, 0.56, p.x, 0.3, p.z, table);
  b.box(1.0, 0.006, 0.012, p.x, 0.342, p.z, white, false);
  b.box(0.012, 0.006, 0.56, p.x - 0.494, 0.342, p.z, white, false);
  b.box(0.012, 0.006, 0.56, p.x + 0.494, 0.342, p.z, white, false);
  b.box(0.012, 0.08, 0.6, p.x, 0.34, p.z, b.std("#0F172A", 0.6), false);
  for (const dx of [-0.42, 0.42]) for (const dz of [-0.22, 0.22]) b.box(0.04, 0.3, 0.04, p.x + dx, 0, p.z + dz, b.std("#334155", 0.5, 0.4), false);
  // Máquina recreativa con pantalla que destella.
  const a = RECREATION.arcade;
  const cabinet = b.std(b.tint("#7C3AED", 0.2), 0.5);
  b.box(0.42, 0.92, 0.36, a.x, 0, a.z, cabinet);
  b.box(0.38, 0.06, 0.2, a.x, 0.5, a.z + 0.25, b.std("#0F172A", 0.5), false);
  b.cyl(0.02, 0.05, a.x - 0.08, 0.56, a.z + 0.28, b.std("#EF4444", 0.4), false);
  b.box(0.04, 0.02, 0.04, a.x + 0.06, 0.56, a.z + 0.28, b.std("#FDE047", 0.4), false);
  const screenMats = [0, 1].map((i) => b.kit.custom(`arcade-screen:${i}`, () => new THREE.MeshBasicMaterial({ color: i === 0 ? "#22D3EE" : "#F472B6", toneMapped: false })));
  const sA = screenMats[0];
  if (sA) b.piece(b.g.unitBox, sA, a.x, FLOOR_Y + 0.72, a.z + 0.185, 0.3, 0.24, 0.012, -0.12, 0, 0, false);
  b.box(0.42, 0.08, 0.37, a.x, 0.86, a.z, b.glow("#FDE047"), false);
  b.animated.push(steppedColors(b.kit, screenMats.slice(0, 1), ["#22D3EE", "#F472B6", "#34D399", "#FDE047"], 1.5));
  // Pufs de colores.
  const bagColors = ["#F97316", "#0EA5E9"];
  RECREATION.beanbags.forEach((bag, i) => {
    const m = b.kit.custom(`beanbag:${i}`, () => new THREE.MeshStandardMaterial({ color: bagColors[i] ?? "#F97316", roughness: 0.95, flatShading: true }));
    b.piece(b.g.ball, m, bag.x, FLOOR_Y + 0.12, bag.z - 0.06, 0.52, 0.28, 0.5);
    b.piece(b.g.ball, m, bag.x, FLOOR_Y + 0.22, bag.z - 0.2, 0.44, 0.3, 0.2);
  });
  // Sofá al fondo y estantería baja con libros.
  const sofa = RECREATION.sofa;
  const fabric = b.std(b.tint("#0F766E", 0.15), 0.95);
  b.box(1.2, 0.2, 0.42, sofa.x, 0, sofa.z, fabric);
  b.box(1.2, 0.32, 0.12, sofa.x, 0.18, sofa.z - 0.17, fabric);
  b.box(0.1, 0.3, 0.42, sofa.x - 0.6, 0.06, sofa.z, fabric);
  b.box(0.1, 0.3, 0.42, sofa.x + 0.6, 0.06, sofa.z, fabric);
  b.box(0.2, 0.14, 0.06, sofa.x + 0.32, 0.22, sofa.z - 0.08, b.std("#FDE047", 0.9), false);
  b.bookshelf(RECREATION.shelf.x, RECREATION.shelf.z, 0.75, 0.24, 0.72, true);
  // Esterillas de yoga en la parte delantera.
  const matColors = ["#14B8A6", "#A78BFA"];
  RECREATION.mats.forEach((x, i) => b.box(0.34, 0.012, 0.62, x, 0, RECREATION.matZ - 0.05, b.std(matColors[i] ?? "#14B8A6", 0.95), false));
  for (const pl of RECREATION.plants) b.plant(pl.x, pl.z, pl.size);
}
