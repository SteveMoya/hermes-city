// Interiores de trabajo: infraestructura (sala de máquinas), workspace (escritorios),
// marketing (estudio de contenido) y management (dirección). Muebles altos al fondo, piezas
// bajas y sitios de actividad en la mitad frontal (ver spots.ts).
import * as THREE from "three";
import { CEILING, FLOOR_Y, type InteriorBuilder, steppedColors } from "./kit";
import { INFRA, MANAGEMENT, MARKETING, WORKSPACE } from "./spots";
import { chartTexture } from "./textures";

/* ------------------------------------------------------------------ */
/* Infraestructura                                                      */
/* ------------------------------------------------------------------ */

/** LED de estado de los racks: tres grupos que parpadean por turnos. */
const LED_PALETTE = ["#34D399", "#0B3B2A", "#38BDF8", "#34D399", "#FBBF24", "#34D399"];

export function buildInfra(b: InteriorBuilder): void {
  const rackBody = b.std("#111827", 0.5, 0.35);
  const rackFace = b.std("#1F2937", 0.45, 0.4);
  const vent = b.std("#0B1220", 0.9);
  const leds = [0, 1, 2].map((i) => b.kit.custom(`infra-led:${i}`, () => new THREE.MeshBasicMaterial({ color: LED_PALETTE[i] ?? "#34D399", toneMapped: false })));
  const z = INFRA.rackZ;
  for (const [r, x] of INFRA.racks.entries()) {
    b.box(0.56, 1.0, 0.5, x, 0, z, rackBody);
    // Frontal con unidades de servidor (ranuras oscuras) y LED por unidad.
    b.box(0.5, 0.94, 0.02, x, 0.03, z + 0.255, rackFace, false);
    for (let u = 0; u < 7; u++) {
      const y = 0.08 + u * 0.125;
      b.box(0.46, 0.02, 0.012, x, y + 0.08, z + 0.268, vent, false);
      const led = leds[(u + r) % leds.length];
      if (led) b.box(0.035, 0.03, 0.012, x - 0.17 + ((u * 3 + r) % 3) * 0.05, y + 0.03, z + 0.268, led, false);
      b.box(0.08, 0.02, 0.012, x + 0.15, y + 0.03, z + 0.268, b.glow(b.tint("#1E3A5F", 0.3)), false);
    }
    // Rótulo del rack (franja del departamento).
    b.box(0.3, 0.035, 0.012, x, 0.96, z + 0.268, b.glow(b.dept), false);
  }
  b.animated.push(steppedColors(b.kit, leds, LED_PALETTE, 3));
  // Bandeja de cables sobre los racks y bajantes.
  const tray = b.std("#475569", 0.6, 0.5);
  b.box(2.6, 0.04, 0.24, -0.47, CEILING - 0.18, z, tray, false);
  b.box(2.6, 0.06, 0.02, -0.47, CEILING - 0.18, z - 0.11, tray, false);
  const cable = b.std("#F59E0B", 0.7);
  const cableBlue = b.std("#2563EB", 0.7);
  for (const [i, x] of INFRA.racks.entries()) b.box(0.03, CEILING - 1.18, 0.03, x + 0.18, 1.0, z - 0.05, i % 2 === 0 ? cable : cableBlue, false);
  // Unidad de refrigeración (CRAC) con rejilla y ventilador.
  const c = INFRA.cooling;
  b.box(0.5, 1.05, 0.7, c.x, 0, c.z, b.std("#CBD5E1", 0.5, 0.2));
  for (let i = 0; i < 5; i++) b.box(0.02, 0.05, 0.6, c.x + 0.26, 0.15 + i * 0.12, c.z, b.std("#64748B", 0.6), false);
  b.piece(b.x.disc, b.std("#334155", 0.5, 0.4), c.x + 0.26, FLOOR_Y + 0.85, c.z, 0.3, 0.03, 0.3, 0, 0, Math.PI / 2, false);
  b.box(0.012, 0.05, 0.12, c.x + 0.26, 0.95, c.z - 0.2, b.glow("#38BDF8"), false);
  // SAI (UPS): dos módulos con pantalla.
  for (const dz of [-0.12, 0.2]) {
    b.box(0.38, 0.42, 0.28, INFRA.ups.x, 0, INFRA.ups.z + dz, b.std("#1F2937", 0.6, 0.3));
    b.box(0.14, 0.06, 0.012, INFRA.ups.x, 0.3, INFRA.ups.z + dz + 0.145, b.glow("#34D399"), false);
  }
  // Consola KVM de pie (sitio "console", de perfil).
  const k = INFRA.console;
  b.box(0.08, 0.6, 0.08, k.x, 0, k.z, b.std("#334155", 0.5, 0.4));
  b.box(0.32, 0.04, 0.42, k.x - 0.04, 0.6, k.z, b.std("#1F2937", 0.5, 0.3));
  b.piece(b.g.unitBox, b.std("#0F172A", 0.5), k.x + 0.08, FLOOR_Y + 0.82, k.z, 0.03, 0.26, 0.4, 0, 0, -0.25);
  b.piece(b.g.unitBox, b.glow("#22D3EE"), k.x + 0.06, FLOOR_Y + 0.82, k.z, 0.012, 0.21, 0.34, 0, 0, -0.25, false);
  // Pared de monitorización en la pared izquierda (gráficas de estado).
  b.wallBox("left", 1.3, 0.62, 0.04, 0.45, 0.42, b.std("#0B1220", 0.5));
  b.wallPlane("left", b.textured("chart:status", chartTexture("status", b.dept), true), 0.45, 0.45, 1.22, 0.56, 0.045);
}

/* ------------------------------------------------------------------ */
/* Workspace                                                            */
/* ------------------------------------------------------------------ */

export function buildWorkspace(b: InteriorBuilder): void {
  const top = b.std("#E2E8F0", 0.55);
  const legs = b.std("#475569", 0.5, 0.4);
  const bezel = b.std("#0F172A", 0.45, 0.3);
  const screen = b.glow(b.tint("#BAE6FD", 0.25));
  const z = WORKSPACE.deskZ;
  for (const [i, x] of WORKSPACE.desks.entries()) {
    // Escritorio bajo: el agente se sienta detrás, de cara a la cámara.
    b.box(1.05, 0.04, 0.4, x, 0.34, z, top);
    b.box(0.04, 0.34, 0.36, x - 0.49, 0, z, legs);
    b.box(0.04, 0.34, 0.36, x + 0.49, 0, z, legs);
    b.box(0.98, 0.2, 0.02, x, 0.12, z + 0.17, b.std(b.tint("#94A3B8", 0.2), 0.7), false);
    // Dos monitores a los lados (de espaldas a la cámara) con su brillo sobre la mesa.
    for (const s of [-1, 1]) {
      const mx = x + s * 0.3;
      b.box(0.04, 0.1, 0.04, mx, 0.38, z - 0.1, legs, false);
      b.piece(b.g.unitBox, bezel, mx, FLOOR_Y + 0.6, z - 0.12, 0.34, 0.22, 0.03, 0, s * 0.25, 0);
      b.piece(b.g.unitBox, screen, mx - s * 0.004, FLOOR_Y + 0.6, z - 0.137, 0.3, 0.18, 0.005, 0, s * 0.25, 0, false);
    }
    b.box(0.3, 0.012, 0.12, x, 0.38, z + 0.04, b.std("#334155", 0.6), false);
    // Lámpara de escritorio en el extremo libre.
    const lx = x + (i === 0 ? -0.42 : 0.42);
    b.cyl(0.05, 0.02, lx, 0.38, z + 0.1, legs, false);
    b.box(0.02, 0.22, 0.02, lx, 0.4, z + 0.1, legs, false);
    b.piece(b.x.cone, b.std(b.dept, 0.5), lx, FLOOR_Y + 0.64, z + 0.08, 0.12, 0.08, 0.12, 0.3, 0, 0, false);
    b.chair(x, -0.22, "#1E293B", -0.36);
  }
  // Pizarra con notas adhesivas en la pared del fondo.
  const bx = WORKSPACE.board.x;
  b.wallBox("back", 1.25, 0.6, 0.03, bx, 0.42, b.std("#94A3B8", 0.4, 0.3));
  b.wallBox("back", 1.17, 0.52, 0.01, bx, 0.46, b.std("#F8FAFC", 0.3), 0.03);
  const notes = ["#FDE047", "#F472B6", "#34D399", "#38BDF8", "#FB923C"];
  for (let i = 0; i < 10; i++) {
    const nx = bx - 0.45 + (i % 5) * 0.22;
    const ny = 0.56 + Math.floor(i / 5) * 0.2 + ((i * 7) % 3) * 0.02;
    b.wallBox("back", 0.1, 0.09, 0.006, nx, ny, b.glow(notes[(i * 2) % notes.length] ?? "#FDE047"), 0.042);
  }
  b.wallBox("back", 0.5, 0.012, 0.006, bx - 0.2, 0.86, b.std("#2563EB", 0.5), 0.042);
  // Fuente de agua con garrafa azul.
  const c = WORKSPACE.cooler;
  b.box(0.26, 0.6, 0.26, c.x, 0, c.z, b.std("#E2E8F0", 0.5));
  b.cyl(0.11, 0.26, c.x, 0.6, c.z, b.kit.custom("water", () => new THREE.MeshStandardMaterial({ color: "#7DD3FC", transparent: true, opacity: 0.75, roughness: 0.1 })), false);
  b.box(0.05, 0.04, 0.03, c.x, 0.42, c.z + 0.14, b.std("#2563EB", 0.4), false);
  // Estantería, plantas.
  b.bookshelf(WORKSPACE.shelf.x, WORKSPACE.shelf.z, 0.8, 0.26, 1.0, false);
  b.plant(0.95, -1.2, 1.05);
  b.plant(1.35, -1.2, 0.75);
}

/* ------------------------------------------------------------------ */
/* Marketing                                                            */
/* ------------------------------------------------------------------ */

export function buildMarketing(b: InteriorBuilder): void {
  // Ciclorama del estudio: fondo de color con curva al suelo y dos focos de pie.
  const bd = MARKETING.backdrop;
  const sweep = b.std(b.tint("#FBCFE8", 0.45), 0.9);
  b.box(1.3, 1.0, 0.04, bd.x, 0, bd.z, sweep);
  b.box(1.3, 0.012, 0.5, bd.x, 0, bd.z + 0.25, sweep, false);
  b.box(0.05, 1.08, 0.05, bd.x - 0.68, 0, bd.z, b.std("#334155", 0.5, 0.4));
  b.box(0.05, 1.08, 0.05, bd.x + 0.68, 0, bd.z, b.std("#334155", 0.5, 0.4));
  // Cámara en trípode mirando al presentador.
  const t = MARKETING.tripod;
  const metal = b.std("#1F2937", 0.4, 0.5);
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    b.piece(b.g.cylinder, metal, t.x + Math.sin(a) * 0.08, FLOOR_Y + 0.25, t.z + Math.cos(a) * 0.08, 0.025, 0.52, 0.025, Math.cos(a) * 0.3, 0, -Math.sin(a) * 0.3, false);
  }
  b.box(0.16, 0.13, 0.22, t.x, 0.5, t.z, metal);
  b.piece(b.g.cylinder, b.std("#0F172A", 0.3, 0.5), t.x, FLOOR_Y + 0.565, t.z - 0.15, 0.1, 0.1, 0.1, Math.PI / 2, 0, 0, false);
  b.box(0.03, 0.03, 0.012, t.x + 0.05, 0.6, t.z + 0.115, b.glow("#EF4444"), false);
  // Aro de luz (anillo emisivo sobre un pie).
  const r = MARKETING.ringLight;
  b.box(0.03, 0.78, 0.03, r.x, 0, r.z, metal, false);
  b.piece(b.x.torus, b.glow("#FFF7ED"), r.x, FLOOR_Y + 0.92, r.z, 0.32, 0.32, 0.32, 0, -0.5, 0, false);
  // Mural de ideas (corcho con tarjetas) en la pared del fondo.
  const mx = MARKETING.moodBoard.x;
  b.wallBox("back", 1.0, 0.56, 0.03, mx, 0.42, b.std("#B7814A", 0.9));
  const cards = ["#F472B6", "#FDE047", "#38BDF8", "#F8FAFC", "#A78BFA", "#34D399"];
  for (let i = 0; i < 9; i++) {
    b.wallBox("back", 0.17, 0.12, 0.006, mx - 0.36 + (i % 3) * 0.3 + ((i * 5) % 3) * 0.02, 0.5 + Math.floor(i / 3) * 0.15, b.glow(cards[i % cards.length] ?? "#F472B6"), 0.032);
  }
  // Pósteres de campaña en la pared izquierda.
  for (const [i, zc] of [-0.75, 0.15].entries()) {
    b.wallBox("left", 0.42, 0.56, 0.02, zc, 0.38, b.std(i === 0 ? "#7C3AED" : "#DB2777", 0.8));
    b.wallBox("left", 0.3, 0.18, 0.006, zc, 0.7, b.glow(i === 0 ? "#FDE047" : "#F8FAFC"), 0.02);
    b.wallBox("left", 0.3, 0.05, 0.006, zc, 0.48, b.glow(i === 0 ? "#22D3EE" : "#FDE047"), 0.02);
  }
  // Escritorio alto con portátil (sitio de perfil).
  const s = MARKETING.standingDesk;
  b.box(0.36, 0.04, 0.6, s.x, 0.6, s.z, b.std("#F1F5F9", 0.5));
  b.box(0.05, 0.6, 0.05, s.x, 0, s.z - 0.24, metal);
  b.box(0.05, 0.6, 0.05, s.x, 0, s.z + 0.24, metal);
  b.piece(b.g.unitBox, b.std("#94A3B8", 0.4, 0.4), s.x - 0.04, FLOOR_Y + 0.74, s.z, 0.02, 0.18, 0.28, 0, 0, 0.3);
  b.piece(b.g.unitBox, b.glow("#F472B6"), s.x - 0.03, FLOOR_Y + 0.74, s.z, 0.006, 0.15, 0.24, 0, 0, 0.3, false);
  // Sofá de dos plazas para las ideas.
  const c = MARKETING.couch;
  const fabric = b.std(b.tint("#334155", 0.35), 0.95);
  b.box(1.0, 0.2, 0.42, c.x, 0, c.z, fabric);
  b.box(1.0, 0.3, 0.12, c.x, 0.18, c.z - 0.18, fabric);
  b.box(0.1, 0.3, 0.42, c.x - 0.5, 0.06, c.z, fabric);
  b.box(0.1, 0.3, 0.42, c.x + 0.5, 0.06, c.z, fabric);
  b.box(0.18, 0.12, 0.05, c.x - 0.25, 0.22, c.z - 0.1, b.std("#FDE047", 0.9), false);
  b.plant(-1.95, -1.2, 1.0);
}

/* ------------------------------------------------------------------ */
/* Management                                                           */
/* ------------------------------------------------------------------ */

export function buildManagement(b: InteriorBuilder): void {
  const wood = b.std("#5B3A21", 0.55);
  const darkWood = b.std("#3F2715", 0.6);
  // Mesa de reuniones (centro rectangular y extremos redondeados) con portátiles y café.
  const t = MANAGEMENT.table;
  b.box(1.0, 0.04, 0.56, t.x, 0.34, t.z, wood);
  b.cyl(0.28, 0.04, t.x - 0.5, 0.34, t.z, wood);
  b.cyl(0.28, 0.04, t.x + 0.5, 0.34, t.z, wood);
  b.box(0.12, 0.34, 0.3, t.x - 0.3, 0, t.z, darkWood);
  b.box(0.12, 0.34, 0.3, t.x + 0.3, 0, t.z, darkWood);
  for (const x of MANAGEMENT.backSeats) {
    b.chair(x, -0.66, "#1E1B4B", -0.8);
    b.box(0.16, 0.012, 0.11, x, 0.38, t.z - 0.12, b.std("#CBD5E1", 0.4, 0.4), false);
  }
  b.chair(t.x - 1.02, t.z, "#1E1B4B", t.z - 0.14);
  b.chair(t.x + 0.99, t.z, "#1E1B4B", t.z - 0.14);
  b.cyl(0.03, 0.06, t.x + 0.1, 0.38, t.z + 0.12, b.std("#F8FAFC", 0.5), false);
  b.cyl(0.03, 0.06, t.x - 0.55, 0.38, t.z + 0.05, b.std("#F8FAFC", 0.5), false);
  // Pantalla grande con gráficas en la pared del fondo.
  const sx = MANAGEMENT.screen.x;
  b.wallBox("back", 1.4, 0.72, 0.04, sx, 0.36, b.std("#0B1220", 0.4));
  b.wallPlane("back", b.textured("chart:charts", chartTexture("charts", b.dept), true), sx, 0.39, 1.32, 0.66, 0.045);
  // Escritorio de dirección con monitor, lámpara y sillón.
  const d = MANAGEMENT.execDesk;
  b.box(0.85, 0.05, 0.42, d.x, 0.36, d.z, darkWood);
  b.box(0.8, 0.34, 0.04, d.x, 0.02, d.z + 0.18, wood);
  b.box(0.05, 0.36, 0.38, d.x - 0.4, 0, d.z, wood);
  b.box(0.05, 0.36, 0.38, d.x + 0.4, 0, d.z, wood);
  b.piece(b.g.unitBox, b.std("#0F172A", 0.4), d.x + 0.25, FLOOR_Y + 0.55, d.z - 0.08, 0.3, 0.2, 0.03, 0, 0.3, 0);
  b.cyl(0.04, 0.02, d.x - 0.3, 0.41, d.z + 0.05, b.std("#FBBF24", 0.4, 0.5), false);
  b.box(0.015, 0.2, 0.015, d.x - 0.3, 0.42, d.z + 0.05, b.std("#FBBF24", 0.4, 0.5), false);
  b.piece(b.x.cone, b.glow("#FEF3C7"), d.x - 0.3, FLOOR_Y + 0.66, d.z + 0.05, 0.12, 0.08, 0.12, 0, 0, 0, false);
  b.chair(d.x, -0.24, "#111827", -0.38);
  b.box(0.34, 0.12, 0.05, d.x, 0.6, -0.38, b.std("#111827", 0.7), false);
  // Estantería, alfombra y plantas.
  b.bookshelf(MANAGEMENT.shelf.x, MANAGEMENT.shelf.z, 0.8, 0.26, 1.05, false);
  b.box(2.2, 0.008, 1.15, t.x, 0.0, t.z - 0.1, b.std(b.tint("#312E81", 0.3), 1), false);
  b.plant(1.3, -1.2, 1.1);
  b.plant(0.75, -1.25, 0.7);
}
