// Sitios de actividad de los interiores (T11): datos coherentes con las zonas libres del piso.
import { describe, expect, it } from "vitest";
import { FLOOR_KINDS } from "../../src/lib/types";
import { INTERIOR_SPOTS, pairsAreSymmetric, spotsFor, visibleFrom } from "../../src/game/interiors/spots";
import { CHARACTER_ACTION_NAMES } from "../../src/game/sprite-catalog";
import { FLOOR_D, FLOOR_W } from "../../src/game/layout";

describe("sitios de actividad por tipo de piso", () => {
  it("todo tipo de piso tiene sitios, con ids únicos y acciones del catálogo", () => {
    for (const kind of FLOOR_KINDS) {
      const spots = INTERIOR_SPOTS[kind];
      expect(spots.length, kind).toBeGreaterThan(0);
      expect(new Set(spots.map((s) => s.id)).size, kind).toBe(spots.length);
      for (const s of spots) {
        expect(s.capacity).toBeGreaterThanOrEqual(1);
        for (const a of s.actions) expect(CHARACTER_ACTION_NAMES).toContain(a);
      }
    }
  });

  it("los sitios caen dentro del piso y fuera de la fila de puestos y de la columna del ascensor", () => {
    for (const kind of FLOOR_KINDS) {
      for (const s of INTERIOR_SPOTS[kind]) {
        expect(Math.abs(s.x), s.id).toBeLessThan(FLOOR_W / 2 - 0.1);
        expect(Math.abs(s.z), s.id).toBeLessThan(FLOOR_D / 2 - 0.1);
        expect(s.z, `${s.id} invade la fila de puestos`).toBeLessThan(0.95);
        expect(s.x > 1.55 && s.z < 0.9, `${s.id} tapa la puerta del ascensor`).toBe(false);
      }
    }
  });

  it("las parejas son simétricas (ping-pong, mesa para dos, sofás)", () => {
    for (const kind of FLOOR_KINDS) expect(pairsAreSymmetric(kind), kind).toBe(true);
    const pp = INTERIOR_SPOTS.recreation.filter((s) => s.kind === "pingpong");
    expect(pp).toHaveLength(2);
    expect(pp.map((s) => s.facing).sort()).toEqual(["left", "right"]);
  });

  it("los pisos de ocio ofrecen sitios a las visitas y los de trabajo a su gente", () => {
    for (const kind of ["bar", "disco", "recreation"] as const) expect(spotsFor(kind, "visit").length, kind).toBeGreaterThanOrEqual(4);
    for (const kind of ["infra", "workspace", "marketing", "management"] as const) {
      expect(spotsFor(kind, "home").length, kind).toBeGreaterThanOrEqual(2);
      expect(spotsFor(kind, "visit"), kind).toHaveLength(0);
    }
    expect(INTERIOR_SPOTS.disco.filter((s) => s.kind === "dj")).toHaveLength(1);
    expect(INTERIOR_SPOTS.disco.filter((s) => s.kind === "dance").length).toBeGreaterThanOrEqual(8);
  });

  it("visibleFrom prefiere la mitad que mira a la cámara", () => {
    expect(visibleFrom({ x: 0, z: 0.4 }, "front")).toBe(true);
    expect(visibleFrom({ x: 0, z: -1.0 }, "front")).toBe(false);
    expect(visibleFrom({ x: 1.0, z: -1.0 }, "right")).toBe(true);
    expect(visibleFrom({ x: -1.0, z: 0 }, "left")).toBe(true);
  });
});
