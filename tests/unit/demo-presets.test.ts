// Presets de ciudad del modo demo: ids únicos, sin solapes y selección por ?preset=.
import { describe, expect, it } from "vitest";
import { DEFAULT_PRESET_ID, PRESETS, presetFromSearch, worldForPreset } from "../../src/data/presets";

describe("presets de ciudad demo", () => {
  it("expone demo, startup y metropolis; demo es el de siempre", () => {
    expect(PRESETS.map((p) => p.id)).toEqual(["demo", "startup", "metropolis"]);
    expect(DEFAULT_PRESET_ID).toBe("demo");
    expect(worldForPreset("demo").buildings).toHaveLength(3);
  });

  it("cada preset tiene ids únicos de edificio, piso y agente", () => {
    for (const preset of PRESETS) {
      const world = worldForPreset(preset.id);
      const ids = [
        ...world.buildings.map((b) => b.id),
        ...world.buildings.flatMap((b) => b.floors.map((f) => f.id)),
        ...world.buildings.flatMap((b) => b.floors.flatMap((f) => f.agents.map((a) => a.id))),
      ];
      expect(new Set(ids).size, preset.id).toBe(ids.length);
    }
  });

  it("los edificios no comparten posición y los pisos respetan su capacidad", () => {
    for (const preset of PRESETS) {
      const world = worldForPreset(preset.id);
      const spots = world.buildings.map((b) => `${b.position.x},${b.position.z}`);
      expect(new Set(spots).size, preset.id).toBe(spots.length);
      for (const b of world.buildings) for (const f of b.floors) expect(f.agents.length).toBeLessThanOrEqual(f.capacity);
    }
  });

  it("metropolis usa los packs de sprites bots y critters", () => {
    const packs = new Set(worldForPreset("metropolis").buildings.flatMap((b) => b.floors.flatMap((f) => f.agents.map((a) => a.sprite.pack))));
    expect(packs.has("bots")).toBe(true);
    expect(packs.has("critters")).toBe(true);
  });

  it("presetFromSearch lee ?preset= y cae a demo con valores desconocidos", () => {
    expect(presetFromSearch("?preset=startup")).toBe("startup");
    expect(presetFromSearch("?preset=otro")).toBe("demo");
    expect(presetFromSearch("")).toBe("demo");
  });
});
