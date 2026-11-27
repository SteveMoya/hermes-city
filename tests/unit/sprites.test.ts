// Pruebas del catálogo de personajes (S6): datos puros, sin canvas ni three.
import { describe, expect, it } from "vitest";
import { AGENT_STATES, SPRITE_PALETTES } from "../../src/lib/types";
import {
  ANIMATIONS,
  BOTTOM_STYLES,
  CHARACTER_ACTIONS,
  CHARACTER_ACTION_NAMES,
  HAIR_STYLES,
  MIN_SKIN_SHIRT_DISTANCE,
  NPC_PALETTE_NAMES,
  PALETTES,
  PARTY_ACTIONS,
  PEDESTRIAN_ACTIONS,
  RECEPTIONIST_ACTIONS,
  RECEPTIONIST_LOOK,
  SECURITY_LOOK,
  SPRITE_ANCHOR,
  SPRITE_TILE,
  STATE_ACTIONS,
  actionFrameAt,
  composeAgentPixels,
  composeCharacterPixels,
  defaultActionForState,
  hashString,
  lookForAgent,
  lookKey,
  mirrorPixels,
  plainLook,
  randomPedestrianLook,
} from "../../src/game/sprite-catalog";
import type { CharacterAction, CharacterLook, PixelCell } from "../../src/game/sprite-catalog";

const W = SPRITE_TILE.width;
const H = SPRITE_TILE.height;

/** Muestra de looks: agentes (todas las paletas), personal y 40 peatones. */
const SAMPLE_LOOKS: CharacterLook[] = [
  ...SPRITE_PALETTES.map((p) => plainLook(PALETTES[p])),
  ...SPRITE_PALETTES.map((p, i) => lookForAgent(p, `agent-${i}`)),
  RECEPTIONIST_LOOK,
  SECURITY_LOOK,
  ...Array.from({ length: 40 }, (_, i) => randomPedestrianLook(i)),
];

function frames(look: CharacterLook, action: CharacterAction): PixelCell[][] {
  return Array.from({ length: CHARACTER_ACTIONS[action].frames }, (_, f) => composeCharacterPixels(look, action, f));
}

function key(cells: readonly PixelCell[]): string {
  return cells.map((c) => c ?? "").join(",");
}

function row(cells: readonly PixelCell[], y: number): PixelCell[] {
  return cells.slice(y * W, (y + 1) * W);
}

describe("catálogo de acciones", () => {
  it("toda acción tiene frames, fps y orientación válidos", () => {
    expect(Object.keys(CHARACTER_ACTIONS).sort()).toEqual([...CHARACTER_ACTION_NAMES].sort());
    for (const action of CHARACTER_ACTION_NAMES) {
      const info = CHARACTER_ACTIONS[action];
      expect(info.frames, action).toBeGreaterThan(0);
      expect(info.fps, action).toBeGreaterThan(0);
      expect(["front", "side"]).toContain(info.facing);
      expect(info.label.length, action).toBeGreaterThan(0);
    }
  });

  it("la caminata es lateral, en bucle y con al menos 6 frames", () => {
    expect(CHARACTER_ACTIONS.walk).toMatchObject({ facing: "side", loop: true });
    expect(CHARACTER_ACTIONS.walk.frames).toBeGreaterThanOrEqual(6);
  });

  it("los estados del pack siguen siendo acciones con los mismos frames y fps", () => {
    for (const state of AGENT_STATES) {
      expect(CHARACTER_ACTIONS[state].frames).toBe(ANIMATIONS[state].frames);
      expect(CHARACTER_ACTIONS[state].fps).toBe(ANIMATIONS[state].fps);
    }
  });

  it("cada AgentState tiene una acción por defecto existente (la homónima)", () => {
    for (const state of AGENT_STATES) {
      const action = defaultActionForState(state);
      expect(CHARACTER_ACTION_NAMES).toContain(action);
      expect(action).toBe(state);
      for (const alt of STATE_ACTIONS[state]) expect(CHARACTER_ACTION_NAMES).toContain(alt);
    }
    // Un agente en error u offline no celebra ni saluda.
    expect(STATE_ACTIONS.error).not.toContain("celebrate");
    expect(STATE_ACTIONS.offline).toEqual(["offline"]);
  });

  it("los repertorios de recepción y peatones solo usan acciones del catálogo", () => {
    for (const action of [...RECEPTIONIST_ACTIONS, ...PEDESTRIAN_ACTIONS]) expect(CHARACTER_ACTION_NAMES).toContain(action);
  });

  it("actionFrameAt da la vuelta en bucle y se queda en el último frame sin bucle", () => {
    expect(actionFrameAt("walk", 0)).toBe(0);
    expect(actionFrameAt("walk", 0.65)).toBe(0); // 6,5 ticks a 10 fps → frame 6 % 6
    expect(actionFrameAt("walk", 0.35)).toBe(3);
    expect(CHARACTER_ACTIONS.point.loop).toBe(false);
    expect(actionFrameAt("point", 100)).toBe(CHARACTER_ACTIONS.point.frames - 1);
    expect(actionFrameAt("point", -5)).toBe(0);
  });
});

describe("looks", () => {
  it("lookForAgent es determinista y conserva la paleta del agente", () => {
    for (const palette of SPRITE_PALETTES) {
      const a = lookForAgent(palette, "hermes-local:seo-bot");
      const b = lookForAgent(palette, "hermes-local:seo-bot");
      expect(a).toEqual(b);
      expect(a.palette).toEqual(PALETTES[palette]);
      expect(a.headset).toBe(false);
    }
  });

  it("lookForAgent varía entre ids con la misma paleta", () => {
    const keys = new Set(Array.from({ length: 40 }, (_, i) => lookKey(lookForAgent("cobalt", `agent-${i}`))));
    expect(keys.size).toBeGreaterThanOrEqual(15);
    const hair = new Set(Array.from({ length: 60 }, (_, i) => lookForAgent("cobalt", `a${i}`).hair));
    expect(hair.size).toBe(HAIR_STYLES.length);
  });

  it("randomPedestrianLook es determinista y diverso", () => {
    expect(randomPedestrianLook(7)).toEqual(randomPedestrianLook(7));
    const looks = Array.from({ length: 60 }, (_, i) => randomPedestrianLook(i));
    expect(new Set(looks.map(lookKey)).size).toBe(60);
    expect(new Set(looks.map((l) => l.hair)).size).toBe(HAIR_STYLES.length);
    expect(new Set(looks.map((l) => l.bottom)).size).toBe(BOTTOM_STYLES.length);
    expect(new Set(looks.map((l) => l.palette.shirt)).size).toBeGreaterThanOrEqual(8);
    expect(new Set(looks.map((l) => l.palette.skin)).size).toBeGreaterThanOrEqual(6);
  });

  it("la camisa de cada peatón contrasta con su piel", () => {
    const rgb = (hex: string): number[] => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    for (let seed = 0; seed < 200; seed++) {
      const { skin, shirt } = randomPedestrianLook(seed).palette;
      const [a, b] = [rgb(skin), rgb(shirt)];
      const distance = Math.hypot(...a.map((v, i) => v - (b[i] ?? 0)));
      expect(distance, `peatón ${seed}`).toBeGreaterThanOrEqual(MIN_SKIN_SHIRT_DISTANCE);
    }
  });

  it("las paletas NPC no invaden el contrato SPRITE_PALETTES", () => {
    for (const name of NPC_PALETTE_NAMES) expect(SPRITE_PALETTES as readonly string[]).not.toContain(name);
  });

  it("recepcionista con uniforme y auriculares; seguridad con gorra", () => {
    expect(RECEPTIONIST_LOOK).toMatchObject({ top: "uniform", headset: true });
    expect(SECURITY_LOOK).toMatchObject({ top: "uniform", headwear: "cap" });
    expect(lookKey(RECEPTIONIST_LOOK)).not.toBe(lookKey(SECURITY_LOOK));
  });

  it("hashString es estable (semillas de looks)", () => {
    expect(hashString("")).toBe(0x811c9dc5);
    expect(hashString("agents.city")).toBe(hashString("agents.city"));
    expect(hashString("a")).not.toBe(hashString("b"));
  });
});

describe("composición de píxeles", () => {
  it("compatibilidad: el pack de la Fase 1 sale idéntico (hash dorado de 104 frames)", () => {
    // Hash FNV-1a capturado con el composeCharacter original antes de la refactorización.
    const parts: string[] = [];
    for (const palette of SPRITE_PALETTES) {
      for (const state of AGENT_STATES) {
        for (let f = 0; f < ANIMATIONS[state].frames; f++) parts.push(key(composeAgentPixels(PALETTES[palette], state, f)));
      }
    }
    expect(parts).toHaveLength(104);
    expect(hashString(parts.join("|")).toString(16).padStart(8, "0")).toBe("d959bbbe");
  });

  it("plainLook reproduce drawAgentFrame en las acciones de estado", () => {
    for (const state of AGENT_STATES) {
      for (let f = 0; f < ANIMATIONS[state].frames; f++) {
        expect(composeCharacterPixels(plainLook(PALETTES.teal), state, f)).toEqual(composeAgentPixels(PALETTES.teal, state, f));
      }
    }
  });

  it("cada frame es 16×24, con colores hex y como mucho 8 colores visibles", () => {
    for (const look of SAMPLE_LOOKS) {
      for (const action of CHARACTER_ACTION_NAMES) {
        for (const cells of frames(look, action)) {
          expect(cells).toHaveLength(W * H);
          const colors = new Set(cells.filter((c): c is string => c !== null));
          for (const c of colors) expect(c).toMatch(/^#[0-9A-Fa-f]{6}$/);
          expect(colors.size, `${lookKey(look)} ${action}`).toBeLessThanOrEqual(8);
        }
      }
    }
  });

  it("los pies tocan el anclaje (fila 23) salvo en el aire al celebrar", () => {
    for (const look of SAMPLE_LOOKS) {
      for (const action of CHARACTER_ACTION_NAMES) {
        frames(look, action).forEach((cells, f) => {
          const grounded = row(cells, SPRITE_ANCHOR.y - 1).some((c) => c !== null);
          if (action === "celebrate" && f > 0) expect(grounded).toBe(false);
          else expect(grounded, `${action} f${f}`).toBe(true);
          // Centrado horizontal alrededor del anclaje x = 8.
          const xs = row(cells, SPRITE_ANCHOR.y - 2).flatMap((c, x) => (c === null ? [] : [x]));
          if (xs.length > 0) {
            const mid = (Math.min(...xs) + Math.max(...xs) + 1) / 2;
            expect(Math.abs(mid - SPRITE_ANCHOR.x)).toBeLessThanOrEqual(2);
          }
        });
      }
    }
  });

  it("las animaciones cambian entre frames consecutivos", () => {
    for (const look of [plainLook(PALETTES.cobalt), RECEPTIONIST_LOOK, randomPedestrianLook(3)]) {
      for (const action of CHARACTER_ACTION_NAMES) {
        const list = frames(look, action).map(key);
        for (let f = 1; f < list.length; f++) expect(list[f], `${action} ${f}`).not.toBe(list[f - 1]);
      }
    }
  });

  it("la caminata tiene 6 frames distintos con las piernas alternando", () => {
    const list = frames(plainLook(PALETTES.cobalt), "walk");
    expect(new Set(list.map(key)).size).toBe(6);
    // En los frames de contacto (0 y 3) hay hueco transparente entre los dos pies.
    for (const f of [0, 3]) {
      const ground = row(list[f] ?? [], 21);
      expect(ground.slice(7, 9).every((c) => c === null), `contacto f${f}`).toBe(true);
    }
  });

  it("los gestos se distinguen de la pose de espera", () => {
    const look = plainLook(PALETTES.cobalt);
    const idle = key(composeCharacterPixels(look, "idle", 0));
    for (const action of ["wave", "talk", "point", "shrug", "celebrate", "coffee", "sit_type"] as const) {
      for (let f = 0; f < CHARACTER_ACTIONS[action].frames; f++) {
        expect(key(composeCharacterPixels(look, action, f)), `${action} f${f}`).not.toBe(idle);
      }
    }
  });

  it("los looks cambian la silueta respecto al look plano", () => {
    const base = key(composeCharacterPixels(plainLook(PALETTES.cobalt), "idle", 0));
    for (const variant of [
      { hair: "long" },
      { hair: "bun" },
      { hair: "afro" },
      { headwear: "cap" },
      { glasses: true },
      { beard: true },
      { bottom: "skirt" },
      { top: "stripes" },
      { headset: true },
    ] as const) {
      const look: CharacterLook = { ...plainLook(PALETTES.cobalt), ...variant };
      expect(key(composeCharacterPixels(look, "idle", 0)), JSON.stringify(variant)).not.toBe(base);
    }
  });

  it("el frame se normaliza al rango de la acción", () => {
    const look = randomPedestrianLook(11);
    expect(composeCharacterPixels(look, "walk", 7)).toEqual(composeCharacterPixels(look, "walk", 1));
    expect(composeCharacterPixels(look, "walk", -1)).toEqual(composeCharacterPixels(look, "walk", 5));
  });

  it("actividades de los pisos (T11): existen, con etiqueta en español y distintas entre sí", () => {
    const activities: CharacterAction[] = [
      "dance_a",
      "dance_b",
      "dance_c",
      "dj",
      "cheers",
      "drink",
      "sit_relax",
      "sit_chat",
      "nap",
      "read",
      "stretch",
      "yoga",
      "laugh",
      "high_five",
      "play_pingpong",
      "play_arcade",
      "present",
      "phone",
      "type_standing",
      "inspect",
    ];
    for (const action of activities) {
      expect(CHARACTER_ACTION_NAMES).toContain(action);
      expect(CHARACTER_ACTIONS[action].label).toMatch(/[a-záéíóúñ]/i);
    }
    // Tres bailes de verdad distintos (ningún frame coincide entre variantes).
    const look = plainLook(PALETTES.violet);
    const dances = (["dance_a", "dance_b", "dance_c"] as const).map((a) => new Set(frames(look, a).map(key)));
    for (let i = 0; i < dances.length; i++) {
      for (let j = i + 1; j < dances.length; j++) {
        for (const k of dances[i] ?? []) expect(dances[j]?.has(k)).toBe(false);
      }
    }
    // Las acciones de pareja se dibujan de perfil para poder mirarse (flip).
    for (const action of ["high_five", "play_pingpong", "type_standing"] as const) expect(CHARACTER_ACTIONS[action].facing).toBe("side");
  });

  it("estado → acciones: en error u offline nunca se baila ni se celebra", () => {
    for (const action of PARTY_ACTIONS) {
      expect(STATE_ACTIONS.error).not.toContain(action);
      expect(STATE_ACTIONS.offline).not.toContain(action);
    }
    expect(STATE_ACTIONS.idle).toEqual(expect.arrayContaining(["dance_a", "dance_b", "dance_c", "sit_relax", "nap", "play_pingpong"]));
    expect(STATE_ACTIONS.working).toEqual(expect.arrayContaining(["type_standing", "present", "phone", "inspect"]));
  });

  it("yoga se hace sobre una esterilla y la siesta lleva Zz", () => {
    const look = plainLook(PALETTES.teal);
    for (const cells of frames(look, "yoga")) expect(row(cells, 23).filter((c) => c !== null).length).toBeGreaterThanOrEqual(12);
    for (const cells of frames(look, "nap")) expect(cells.slice(0, 7 * W).some((c) => c === "#94A3B8")).toBe(true);
  });

  it("mirrorPixels espeja cada fila y es involutivo", () => {
    const cells = composeCharacterPixels(randomPedestrianLook(5), "walk", 0);
    const mirrored = mirrorPixels(cells);
    expect(mirrored).not.toEqual(cells);
    expect(mirrorPixels(mirrored)).toEqual(cells);
    expect(mirrored[0 * W + (W - 1)]).toBe(cells[0]);
    expect(mirrored[10 * W + 3]).toBe(cells[10 * W + (W - 1 - 3)]);
  });
});
