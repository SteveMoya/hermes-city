// Packs de sprites definidos por datos (public/sprites/registry.json). Un pack NO es código: es
// una descripción validada (look + ajustes de color) que se aplica sobre el motor de píxeles de
// sprite-catalog. Añadir un pack = editar el JSON, sin recompilar el frontend.
// Puro: no importa three ni toca el DOM (se prueba en Node).
import { SPRITE_PALETTES, type SpritePaletteName, type SpriteRef } from "../lib/types";
import {
  BOTTOM_STYLES,
  HAIR_STYLES,
  HEADWEARS,
  PALETTES,
  TOP_STYLES,
  plainLook,
  type BottomStyle,
  type CharacterLook,
  type HairStyle,
  type Headwear,
  type SpritePalette,
  type TopStyle,
} from "./sprite-catalog";

/** Variantes de aspecto que un pack puede fijar (todas opcionales). */
export interface PackLook {
  hair?: HairStyle;
  headwear?: Headwear;
  top?: TopStyle;
  bottom?: BottomStyle;
  glasses?: boolean;
  beard?: boolean;
}

export interface SpritePack {
  id: string;
  label: string;
  look: PackLook;
  /** Colores aplicados a TODAS las paletas del pack (p. ej. piel metálica). */
  base: Partial<SpritePalette>;
  /** Ajustes por paleta, encima de `base`. */
  palettes: Partial<Record<SpritePaletteName, Partial<SpritePalette>>>;
}

export interface SpriteRegistry {
  version: 1;
  packs: SpritePack[];
}

export const REGISTRY_URL = "/sprites/registry.json";
export const MAX_PACKS = 16;
const PACK_ID = /^[a-z][a-z0-9-]{0,31}$/;
const HEX = /^#[0-9A-Fa-f]{6}$/;
const PALETTE_KEYS: readonly (keyof SpritePalette)[] = ["skin", "hair", "shirt", "accent", "pants", "shoe"];

/** Registro mínimo: solo `core` (el look plano de la Fase 1). Se usa si el JSON no carga o no valida. */
export const DEFAULT_REGISTRY: SpriteRegistry = {
  version: 1,
  packs: [{ id: "core", label: "Núcleo", look: {}, base: {}, palettes: {} }],
};

export type ParsedRegistry = { ok: true; registry: SpriteRegistry } | { ok: false; error: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function colors(value: unknown, where: string): { ok: true; value: Partial<SpritePalette> } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: {} };
  if (!isObject(value)) return { ok: false, error: `${where} debe ser un objeto` };
  const out: Partial<SpritePalette> = {};
  for (const [key, color] of Object.entries(value)) {
    const known = PALETTE_KEYS.find((k) => k === key);
    if (!known) return { ok: false, error: `${where}.${key}: color desconocido` };
    if (typeof color !== "string" || !HEX.test(color)) return { ok: false, error: `${where}.${key} debe ser #RRGGBB` };
    out[known] = color.toUpperCase();
  }
  return { ok: true, value: out };
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | undefined {
  return list.find((item) => item === value);
}

function parseLook(value: unknown, where: string): { ok: true; value: PackLook } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: {} };
  if (!isObject(value)) return { ok: false, error: `${where} debe ser un objeto` };
  const look: PackLook = {};
  for (const [key, raw] of Object.entries(value)) {
    switch (key) {
      case "hair": {
        const v = oneOf(HAIR_STYLES, raw);
        if (!v) return { ok: false, error: `${where}.hair debe ser uno de: ${HAIR_STYLES.join(", ")}` };
        look.hair = v;
        break;
      }
      case "headwear": {
        const v = oneOf(HEADWEARS, raw);
        if (!v) return { ok: false, error: `${where}.headwear debe ser uno de: ${HEADWEARS.join(", ")}` };
        look.headwear = v;
        break;
      }
      case "top": {
        const v = oneOf(TOP_STYLES, raw);
        if (!v) return { ok: false, error: `${where}.top debe ser uno de: ${TOP_STYLES.join(", ")}` };
        look.top = v;
        break;
      }
      case "bottom": {
        const v = oneOf(BOTTOM_STYLES, raw);
        if (!v) return { ok: false, error: `${where}.bottom debe ser uno de: ${BOTTOM_STYLES.join(", ")}` };
        look.bottom = v;
        break;
      }
      case "glasses":
      case "beard":
        if (typeof raw !== "boolean") return { ok: false, error: `${where}.${key} debe ser booleano` };
        look[key] = raw;
        break;
      default:
        return { ok: false, error: `${where}.${key}: campo desconocido` };
    }
  }
  return { ok: true, value: look };
}

/** Valida un registro cargado de la red. Nunca lanza: devuelve el primer error con su ruta. */
export function parseRegistry(input: unknown): ParsedRegistry {
  if (!isObject(input)) return { ok: false, error: "El registro debe ser un objeto" };
  if (input["version"] !== 1) return { ok: false, error: "version debe ser 1" };
  const list = input["packs"];
  if (!Array.isArray(list)) return { ok: false, error: "packs debe ser una lista" };
  if (list.length > MAX_PACKS) return { ok: false, error: `Máximo ${MAX_PACKS} packs` };
  const packs: SpritePack[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of list.entries()) {
    const where = `packs[${i}]`;
    if (!isObject(raw)) return { ok: false, error: `${where} debe ser un objeto` };
    const id = raw["id"];
    if (typeof id !== "string" || !PACK_ID.test(id)) return { ok: false, error: `${where}.id inválido (a-z, 0-9 y guion, máx. 32)` };
    if (seen.has(id)) return { ok: false, error: `${where}.id repetido: ${id}` };
    seen.add(id);
    const label = raw["label"];
    if (typeof label !== "string" || label.trim().length === 0 || label.length > 40) return { ok: false, error: `${where}.label debe tener 1-40 caracteres` };
    const look = parseLook(raw["look"], `${where}.look`);
    if (!look.ok) return look;
    const base = colors(raw["base"], `${where}.base`);
    if (!base.ok) return base;
    const palettes: SpritePack["palettes"] = {};
    const rawPalettes = raw["palettes"];
    if (rawPalettes !== undefined) {
      if (!isObject(rawPalettes)) return { ok: false, error: `${where}.palettes debe ser un objeto` };
      for (const [name, value] of Object.entries(rawPalettes)) {
        const known = oneOf(SPRITE_PALETTES, name);
        if (!known) return { ok: false, error: `${where}.palettes.${name}: paleta desconocida` };
        const c = colors(value, `${where}.palettes.${name}`);
        if (!c.ok) return c;
        palettes[known] = c.value;
      }
    }
    packs.push({ id, label: label.trim(), look: look.value, base: base.value, palettes });
  }
  return { ok: true, registry: { version: 1, packs } };
}

/**
 * Look de un agente según su pack y paleta. Un pack desconocido cae a `core`: el Worker acepta
 * cualquier identificador, así que un registro viejo o caído no puede romper la escena.
 */
export function lookForSprite(registry: SpriteRegistry, sprite: SpriteRef): CharacterLook {
  const pack = registry.packs.find((p) => p.id === sprite.pack);
  const palette: SpritePalette = { ...PALETTES[sprite.palette], ...pack?.base, ...pack?.palettes[sprite.palette] };
  return { ...plainLook(palette), ...pack?.look };
}

/** Clave estable para cachés de texturas (cambia con el pack y la paleta). */
export function spriteKey(sprite: SpriteRef): string {
  return `${sprite.pack}:${sprite.palette}`;
}

// --- Registro activo (un solo hilo; lo fija quien carga el JSON antes de crear la escena) ---

let active: SpriteRegistry = DEFAULT_REGISTRY;

export function setSpriteRegistry(registry: SpriteRegistry): void {
  active = registry;
}

export function getSpriteRegistry(): SpriteRegistry {
  return active;
}

/** Look del agente con el registro activo. */
export function activeLook(sprite: SpriteRef): CharacterLook {
  return lookForSprite(active, sprite);
}

/** Descarga y valida el registro; si falla por cualquier motivo, deja el registro por defecto. */
export async function loadSpriteRegistry(fetcher: typeof fetch = fetch): Promise<SpriteRegistry> {
  try {
    const response = await fetcher(REGISTRY_URL, { headers: { accept: "application/json" } });
    if (!response.ok) return active;
    const parsed = parseRegistry(await response.json());
    if (!parsed.ok) return active;
    const registry: SpriteRegistry = parsed.registry.packs.some((p) => p.id === "core")
      ? parsed.registry
      : { version: 1, packs: [...DEFAULT_REGISTRY.packs, ...parsed.registry.packs] };
    setSpriteRegistry(registry);
    return registry;
  } catch {
    return active;
  }
}
