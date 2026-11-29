// Packs de sprites definidos por datos (public/sprites/registry.json): validación y composición.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SPRITE_PALETTES } from "../../src/lib/types";
import { ANIMATIONS, CHARACTER_ACTIONS, PALETTES, composeCharacterPixels, plainLook } from "../../src/game/sprite-catalog";
import { DEFAULT_REGISTRY, lookForSprite, parseRegistry, spriteKey } from "../../src/game/sprite-packs";

const shipped: unknown = JSON.parse(readFileSync("public/sprites/registry.json", "utf8"));

describe("parseRegistry", () => {
  it("acepta el registro que se publica con el sitio: core, bots y critters", () => {
    const parsed = parseRegistry(shipped);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.registry.packs.map((p) => p.id)).toEqual(["core", "bots", "critters"]);
  });

  it.each([
    ["no es un objeto", 42],
    ["versión distinta de 1", { version: 2, packs: [] }],
    ["packs no es una lista", { version: 1, packs: {} }],
    ["id de pack inválido", { version: 1, packs: [{ id: "Mal Id", label: "x" }] }],
    ["id repetido", { version: 1, packs: [{ id: "a", label: "x" }, { id: "a", label: "y" }] }],
    ["color que no es #RRGGBB", { version: 1, packs: [{ id: "a", label: "x", base: { skin: "red" } }] }],
    ["peinado desconocido", { version: 1, packs: [{ id: "a", label: "x", look: { hair: "mohawk" } }] }],
    ["paleta desconocida", { version: 1, packs: [{ id: "a", label: "x", palettes: { fucsia: { skin: "#FFFFFF" } } }] }],
    ["demasiados packs", { version: 1, packs: Array.from({ length: 17 }, (_, i) => ({ id: `p${i}`, label: "x" })) }],
  ])("rechaza: %s", (_name, input) => {
    expect(parseRegistry(input).ok).toBe(false);
  });
});

describe("lookForSprite", () => {
  it("core es el look plano de siempre", () => {
    expect(lookForSprite(DEFAULT_REGISTRY, { pack: "core", palette: "ember" })).toEqual(plainLook(PALETTES.ember));
  });

  it("un pack desconocido cae a core (el Worker acepta cualquier identificador)", () => {
    expect(lookForSprite(DEFAULT_REGISTRY, { pack: "no-existe", palette: "moss" })).toEqual(plainLook(PALETTES.moss));
  });

  it("un pack cambia el look y los colores sin perder la identidad de la paleta (camisa)", () => {
    const parsed = parseRegistry(shipped);
    if (!parsed.ok) throw new Error(parsed.error);
    for (const palette of SPRITE_PALETTES) {
      const core = lookForSprite(parsed.registry, { pack: "core", palette });
      const bots = lookForSprite(parsed.registry, { pack: "bots", palette });
      expect(bots.palette.shirt).toBe(core.palette.shirt);
      expect(bots.palette.skin).not.toBe(core.palette.skin);
      expect(bots.hair).toBe("bald");
    }
  });

  it("los packs dibujan 16×24 con ≤8 colores por frame", () => {
    const parsed = parseRegistry(shipped);
    if (!parsed.ok) throw new Error(parsed.error);
    for (const pack of parsed.registry.packs) {
      const cells = composeCharacterPixels(lookForSprite(parsed.registry, { pack: pack.id, palette: "cobalt" }), "working", 0);
      expect(cells).toHaveLength(16 * 24);
      expect(new Set(cells.filter((c) => c !== null)).size).toBeLessThanOrEqual(8);
    }
  });
});

describe("spriteKey", () => {
  it("distingue pack y paleta (caché de texturas)", () => {
    expect(spriteKey({ pack: "bots", palette: "cobalt" })).not.toBe(spriteKey({ pack: "core", palette: "cobalt" }));
  });
});

describe("hojas por estado", () => {
  it("cada estado tiene los mismos frames como acción de personaje que en ANIMATIONS", () => {
    for (const [state, info] of Object.entries(ANIMATIONS)) {
      expect(CHARACTER_ACTIONS[state as keyof typeof CHARACTER_ACTIONS].frames).toBe(info.frames);
    }
  });
});
