// Catálogo de coches de vóxeles (T12): variedad de tipos y marcas ficticias, medidas que caben
// en el carril, geometrías fusionadas con color por vértice, máscara de carrocería y luces en
// las caras del vehículo. Puro (sin WebGL).
import { describe, expect, it } from "vitest";
import { CAR_MODELS, SLOTS, VOXEL, VoxelModel } from "../../src/game/city/cars";
import { ROAD_W } from "../../src/game/city/streets";

const KINDS = [
  "hatchback",
  "coupe",
  "sedan",
  "wagon",
  "suv",
  "pickup",
  "sports",
  "muscle",
  "minivan",
  "van",
  "taxi",
  "bus",
  "police",
  "ambulance",
  "garbage",
  "foodtruck",
] as const;

describe("catálogo de coches", () => {
  it("tiene al menos 12 modelos, todos los tipos pedidos y varias marcas", () => {
    expect(CAR_MODELS.length).toBeGreaterThanOrEqual(12);
    const kinds = new Set(CAR_MODELS.map((m) => m.kind));
    for (const k of KINDS) expect(kinds.has(k)).toBe(true);
    expect(new Set(CAR_MODELS.map((m) => m.id)).size).toBe(CAR_MODELS.length);
    expect(new Set(CAR_MODELS.map((m) => m.brand)).size).toBeGreaterThanOrEqual(8);
    for (const m of CAR_MODELS) expect(m.palette.length).toBeGreaterThan(0);
  });

  it("caben en su carril y no tapan los edificios (altura acotada)", () => {
    for (const m of CAR_MODELS) {
      expect(m.width).toBeLessThan(ROAD_W / 2 - 0.4);
      expect(m.length).toBeGreaterThan(0.9);
      expect(m.length).toBeLessThan(3.2);
      expect(m.height).toBeGreaterThan(0.35);
      const tall = m.kind === "bus" || m.kind === "garbage" || m.kind === "foodtruck" || m.kind === "van" || m.kind === "ambulance";
      expect(m.height).toBeLessThanOrEqual(tall ? 1.25 : 0.82);
    }
  });

  it("cada modelo es una geometría fusionada con color, máscara de carrocería y brillo", () => {
    for (const m of CAR_MODELS) {
      const g = m.geometry();
      const pos = g.getAttribute("position");
      const color = g.getAttribute("color");
      const paint = g.getAttribute("paint");
      const glow = g.getAttribute("glow");
      expect(pos.count).toBeGreaterThan(24 * 10);
      expect(color.count).toBe(pos.count);
      expect(paint.count).toBe(pos.count);
      expect(glow.count).toBe(pos.count);
      let painted = 0;
      let fixed = 0;
      for (let i = 0; i < paint.count; i++) {
        if (paint.getX(i) > 0.5) painted++;
        else fixed++;
      }
      // Carrocería recoloreable y piezas de color fijo (cristal, neumáticos…).
      expect(painted).toBeGreaterThan(0);
      expect(fixed).toBeGreaterThan(0);
      // Frente = +x: la caja envolvente coincide con el largo y está centrada.
      g.computeBoundingBox();
      const bb = g.boundingBox;
      expect(bb).not.toBeNull();
      if (!bb) continue;
      expect(bb.min.y).toBeGreaterThanOrEqual(-1e-6);
      expect(bb.max.x).toBeGreaterThan(m.length / 2 - 0.05);
      expect(bb.min.x).toBeLessThan(-m.length / 2 + 0.05);
      expect(Math.abs(bb.max.z + bb.min.z)).toBeLessThan(0.2);
      expect(bb.max.z - bb.min.z).toBeLessThan(m.width + 0.2);
      g.dispose();
    }
  });

  it("faros delante, pilotos detrás y destellos solo en servicios", () => {
    for (const m of CAR_MODELS) {
      expect(m.head.x).toBeGreaterThan(m.length / 2 - 0.1);
      expect(m.tail.x).toBeLessThan(-m.length / 2 + 0.1);
      for (const l of [m.head, m.tail]) {
        expect(l.z + l.w / 2).toBeLessThanOrEqual(m.width / 2 + 1e-6);
        expect(l.y).toBeGreaterThan(0.1);
        expect(l.y).toBeLessThan(m.height);
      }
      const service = m.kind === "police" || m.kind === "ambulance" || m.kind === "garbage";
      expect(m.beacons.length > 0).toBe(service);
    }
  });

  it("el constructor de vóxeles orienta las caras hacia fuera", () => {
    const g = new VoxelModel().box(0, 2, 0, 1, -1, 1, "paint").build();
    const pos = g.getAttribute("position");
    const nor = g.getAttribute("normal");
    const index = g.getIndex();
    expect(index).not.toBeNull();
    if (!index) return;
    expect(pos.getX(0)).toBeCloseTo(2 * VOXEL, 6);
    // Cada triángulo: (b − a) × (c − a) apunta como la normal.
    for (let t = 0; t < index.count; t += 3) {
      const a = index.getX(t);
      const b = index.getX(t + 1);
      const c = index.getX(t + 2);
      const ux = pos.getX(b) - pos.getX(a);
      const uy = pos.getY(b) - pos.getY(a);
      const uz = pos.getZ(b) - pos.getZ(a);
      const vx = pos.getX(c) - pos.getX(a);
      const vy = pos.getY(c) - pos.getY(a);
      const vz = pos.getZ(c) - pos.getZ(a);
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      expect(nx * nor.getX(a) + ny * nor.getY(a) + nz * nor.getZ(a)).toBeGreaterThan(0);
    }
    expect(SLOTS.paint.paint).toBe(1);
    expect(SLOTS.glass.paint).toBe(0);
  });
});
