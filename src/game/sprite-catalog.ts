// Catálogo puro de personajes pixel art de agents.city: paletas, acciones, looks y composición
// de píxeles. No importa three ni toca el DOM, así que se prueba en Node
// (tests/unit/sprites.test.ts); src/game/sprites.ts lo pinta en canvas y lo convierte en texturas.
//
// Convención de hojas (sprite sheets), la misma de los estados de la Fase 1:
//   - cada acción es UNA tira horizontal de `frames` celdas de 16×24 px (SPRITE_TILE);
//   - anclaje en los pies (SPRITE_ANCHOR = 8,24), fondo transparente, nearest-neighbor;
//   - para animar: clonar la textura, `repeat.set(1 / frames, 1)` y `offset.x = frame / frames`;
//   - las acciones laterales (`facing: "side"`) se dibujan mirando a la DERECHA; la versión que
//     mira a la izquierda es otra hoja cacheada con cada celda espejada (opción `flip`) y los
//     frames en el mismo orden, así que el consumidor anima igual en ambos sentidos;
//   - máximo 8 colores visibles por frame: 6 de la paleta + 2 de accesorio, efecto o sombra.
import type { AgentState, SpritePaletteName } from "../lib/types";

/* ------------------------------------------------------------------ */
/* Lienzo, paletas y animaciones de estado (docs/IMPLEMENTATION.md §6)  */
/* ------------------------------------------------------------------ */

/** Tamaño de un frame en píxeles y punto de anclaje (los pies). */
export const SPRITE_TILE = { width: 16, height: 24 } as const;
export const SPRITE_ANCHOR = { x: 8, y: 24 } as const;

export interface SpritePalette {
  skin: string;
  hair: string;
  shirt: string;
  accent: string;
  pants: string;
  shoe: string;
}

/** Paletas del pack "core". cobalt es la de referencia del documento; el resto, camisas muy distintas (RF-04). */
export const PALETTES: Record<SpritePaletteName, SpritePalette> = {
  cobalt: { skin: "#F3C9A5", hair: "#111827", shirt: "#2563EB", accent: "#93C5FD", pants: "#1E293B", shoe: "#0B1220" },
  ember: { skin: "#E0AC8A", hair: "#7C2D12", shirt: "#DC2626", accent: "#FCA5A5", pants: "#292524", shoe: "#0B1220" },
  moss: { skin: "#C68B63", hair: "#3F2A14", shirt: "#16A34A", accent: "#BBF7D0", pants: "#1F2937", shoe: "#0B1220" },
  violet: { skin: "#F3C9A5", hair: "#E7E5E4", shirt: "#7C3AED", accent: "#DDD6FE", pants: "#1E1B4B", shoe: "#0B1220" },
  amber: { skin: "#8D5A3B", hair: "#1C1917", shirt: "#F59E0B", accent: "#FEF3C7", pants: "#374151", shoe: "#0B1220" },
  rose: { skin: "#F1C27D", hair: "#4A1D1F", shirt: "#DB2777", accent: "#FBCFE8", pants: "#312E81", shoe: "#0B1220" },
  teal: { skin: "#E8B894", hair: "#FDE68A", shirt: "#0D9488", accent: "#99F6E4", pants: "#134E4A", shoe: "#0B1220" },
  slate: { skin: "#D8A47F", hair: "#EA580C", shirt: "#475569", accent: "#F8FAFC", pants: "#0F172A", shoe: "#0B1220" },
};

export interface AnimationInfo {
  row: number;
  frames: number;
  fps: number;
}

/** Animaciones de estado del pack (fila del atlas, frames, fps). Se mantienen como acciones homónimas. */
export const ANIMATIONS: Record<AgentState, AnimationInfo> = {
  idle: { row: 0, frames: 2, fps: 2 },
  working: { row: 1, frames: 4, fps: 6 },
  thinking: { row: 2, frames: 4, fps: 4 },
  error: { row: 3, frames: 2, fps: 6 },
  offline: { row: 4, frames: 1, fps: 1 },
};

/* ------------------------------------------------------------------ */
/* Utilidades de color                                                  */
/* ------------------------------------------------------------------ */

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const value = Number.parseInt(clean.length === 3 ? clean.replace(/(.)/g, "$1$1") : clean, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const to = (n: number): string => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`;
}

/** Mezcla lineal entre dos colores hex (t = 0 → a, t = 1 → b). */
export function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return rgbToHex(ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t);
}

/** Desatura un color hacia su gris de luminancia (para agentes offline). */
function desaturate(hex: string, amount: number, dim: number): string {
  const [r, g, b] = hexToRgb(hex);
  const grey = 0.299 * r + 0.587 * g + 0.114 * b;
  const mix = (c: number): number => (c + (grey - c) * amount) * dim;
  return rgbToHex(mix(r), mix(g), mix(b));
}

function offlinePalette(p: SpritePalette): SpritePalette {
  return {
    skin: desaturate(p.skin, 0.7, 0.85),
    hair: desaturate(p.hair, 0.7, 0.85),
    shirt: desaturate(p.shirt, 0.7, 0.85),
    accent: desaturate(p.accent, 0.7, 0.85),
    pants: desaturate(p.pants, 0.7, 0.85),
    shoe: p.shoe,
  };
}

/** Tono de las extremidades lejanas en las vistas laterales (da profundidad a la caminata). */
function farShade(hex: string): string {
  return mixHex(hex, "#000000", 0.35);
}

/* ------------------------------------------------------------------ */
/* Azar determinista                                                    */
/* ------------------------------------------------------------------ */

/** PRNG determinista (mulberry32): mismas semillas → mismos resultados en cada render. */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Hash FNV-1a de 32 bits: convierte un id de texto en semilla estable. */
export function hashString(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

type NonEmpty<T> = readonly [T, ...T[]];

function pick<T>(random: () => number, items: NonEmpty<T>): T {
  return items[Math.floor(random() * items.length)] ?? items[0];
}

function weighted<T>(random: () => number, entries: NonEmpty<readonly [T, number]>): T {
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = random() * total;
  for (const [value, weight] of entries) {
    roll -= weight;
    if (roll < 0) return value;
  }
  return entries[0][0];
}

/* ------------------------------------------------------------------ */
/* Catálogo de acciones                                                 */
/* ------------------------------------------------------------------ */

export const CHARACTER_ACTION_NAMES = [
  // Estados del pack (mismos frames y fps que ANIMATIONS).
  "idle",
  "working",
  "thinking",
  "error",
  "offline",
  // Desplazamiento (vista lateral, mirando a la derecha).
  "walk",
  "carry",
  "think_pace",
  // Saludos, gestos y vida de oficina (vista frontal).
  "wave",
  "talk",
  "point",
  "shrug",
  "bow",
  "celebrate",
  "coffee",
  "sit_type",
  "elevator",
  // Actividades de los pisos (T11, S11): fiesta, bar, descanso, reuniones y trabajo.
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
] as const;
export type CharacterAction = (typeof CHARACTER_ACTION_NAMES)[number];

/** Orientación del dibujo: "side" mira a la derecha (usa `flip` para la izquierda). */
export type CharacterFacing = "front" | "side";

export interface CharacterActionInfo {
  frames: number;
  fps: number;
  /** false = se reproduce una vez y se queda en el último frame. */
  loop: boolean;
  facing: CharacterFacing;
  /** Nombre visible en la UI (español). */
  label: string;
}

export const CHARACTER_ACTIONS: Readonly<Record<CharacterAction, CharacterActionInfo>> = {
  idle: { frames: 2, fps: 2, loop: true, facing: "front", label: "En espera" },
  working: { frames: 4, fps: 6, loop: true, facing: "front", label: "Trabajando" },
  thinking: { frames: 4, fps: 4, loop: true, facing: "front", label: "Pensando" },
  error: { frames: 2, fps: 6, loop: true, facing: "front", label: "Error" },
  offline: { frames: 1, fps: 1, loop: true, facing: "front", label: "Offline" },
  walk: { frames: 6, fps: 10, loop: true, facing: "side", label: "Caminar" },
  carry: { frames: 6, fps: 10, loop: true, facing: "side", label: "Cargar caja" },
  think_pace: { frames: 6, fps: 5, loop: true, facing: "side", label: "Pensar caminando" },
  wave: { frames: 4, fps: 6, loop: true, facing: "front", label: "Saludar" },
  talk: { frames: 4, fps: 6, loop: true, facing: "front", label: "Hablar" },
  point: { frames: 3, fps: 6, loop: false, facing: "front", label: "Señalar" },
  shrug: { frames: 2, fps: 3, loop: true, facing: "front", label: "Encogerse de hombros" },
  bow: { frames: 3, fps: 4, loop: false, facing: "front", label: "Reverencia" },
  celebrate: { frames: 4, fps: 8, loop: true, facing: "front", label: "Celebrar" },
  coffee: { frames: 4, fps: 3, loop: true, facing: "front", label: "Tomar café" },
  sit_type: { frames: 4, fps: 8, loop: true, facing: "front", label: "Sentado tecleando" },
  elevator: { frames: 2, fps: 1, loop: true, facing: "front", label: "En el ascensor" },
  dance_a: { frames: 4, fps: 6, loop: true, facing: "front", label: "Bailar (brazos arriba)" },
  dance_b: { frames: 4, fps: 5, loop: true, facing: "front", label: "Bailar (disco)" },
  dance_c: { frames: 4, fps: 8, loop: true, facing: "front", label: "Bailar (saltitos)" },
  dj: { frames: 4, fps: 8, loop: true, facing: "front", label: "Pinchar música" },
  cheers: { frames: 4, fps: 4, loop: true, facing: "front", label: "Brindar" },
  drink: { frames: 4, fps: 3, loop: true, facing: "front", label: "Beber algo" },
  sit_relax: { frames: 2, fps: 1, loop: true, facing: "front", label: "Relajarse sentado" },
  sit_chat: { frames: 4, fps: 5, loop: true, facing: "front", label: "Charlar sentado" },
  nap: { frames: 2, fps: 1, loop: true, facing: "front", label: "Echar una siesta" },
  read: { frames: 4, fps: 2, loop: true, facing: "front", label: "Leer" },
  stretch: { frames: 4, fps: 3, loop: true, facing: "front", label: "Estirarse" },
  yoga: { frames: 4, fps: 1, loop: true, facing: "front", label: "Yoga" },
  laugh: { frames: 4, fps: 8, loop: true, facing: "front", label: "Reírse" },
  high_five: { frames: 4, fps: 6, loop: true, facing: "side", label: "Chocar los cinco" },
  play_pingpong: { frames: 4, fps: 8, loop: true, facing: "side", label: "Jugar al ping-pong" },
  play_arcade: { frames: 4, fps: 8, loop: true, facing: "front", label: "Jugar a la recreativa" },
  present: { frames: 4, fps: 4, loop: true, facing: "front", label: "Presentar" },
  phone: { frames: 4, fps: 4, loop: true, facing: "front", label: "Hablar por teléfono" },
  type_standing: { frames: 4, fps: 8, loop: true, facing: "side", label: "Teclear de pie" },
  inspect: { frames: 4, fps: 3, loop: true, facing: "front", label: "Revisar equipos" },
};

/** Acciones de fiesta: nunca para un agente en error u offline. */
export const PARTY_ACTIONS: readonly CharacterAction[] = ["celebrate", "dance_a", "dance_b", "dance_c", "dj", "cheers", "high_five", "laugh"];

/**
 * Acciones coherentes con cada estado del agente. La primera es la acción por defecto
 * (la animación de estado de siempre); el resto son alternativas para dar vida a la escena
 * sin mentir sobre el estado (un agente en error nunca celebra ni baila).
 */
export const STATE_ACTIONS: Readonly<Record<AgentState, NonEmpty<CharacterAction>>> = {
  working: [
    "working",
    "sit_type",
    "talk",
    "carry",
    "point",
    "type_standing",
    "present",
    "phone",
    "inspect",
    "coffee",
    "drink",
    "sit_chat",
    "laugh",
    "high_five",
  ],
  thinking: ["thinking", "think_pace", "coffee", "read"],
  idle: [
    "idle",
    "coffee",
    "wave",
    "talk",
    "shrug",
    "walk",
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
  ],
  error: ["error", "shrug", "phone"],
  offline: ["offline"],
};

/** Acción por defecto de un estado (= la animación de estado del pack). */
export function defaultActionForState(state: AgentState): CharacterAction {
  return STATE_ACTIONS[state][0];
}

/** Repertorio del personal del vestíbulo (recepción y seguridad). */
export const RECEPTIONIST_ACTIONS: NonEmpty<CharacterAction> = ["idle", "wave", "bow", "talk", "point", "sit_type"];

/** Repertorio de los peatones de la ciudad. */
export const PEDESTRIAN_ACTIONS: NonEmpty<CharacterAction> = ["walk", "carry", "think_pace", "idle", "coffee", "talk", "wave"];

/**
 * Frame que toca a los `seconds` de empezar la acción: en bucle da la vuelta; sin bucle se
 * queda en el último frame.
 */
export function actionFrameAt(action: CharacterAction, seconds: number): number {
  const { frames, fps, loop } = CHARACTER_ACTIONS[action];
  const tick = Math.max(0, Math.floor(seconds * fps));
  return loop ? tick % frames : Math.min(tick, frames - 1);
}

/* ------------------------------------------------------------------ */
/* Looks: peinado, prendas y accesorios                                 */
/* ------------------------------------------------------------------ */

export const HAIR_STYLES = ["short", "long", "bun", "bald", "afro"] as const;
export type HairStyle = (typeof HAIR_STYLES)[number];

export const HEADWEARS = ["none", "cap", "beanie"] as const;
export type Headwear = (typeof HEADWEARS)[number];

export const TOP_STYLES = ["tee", "stripes", "jacket", "uniform"] as const;
export type TopStyle = (typeof TOP_STYLES)[number];

export const BOTTOM_STYLES = ["pants", "shorts", "skirt"] as const;
export type BottomStyle = (typeof BOTTOM_STYLES)[number];

/**
 * Aspecto completo de un personaje. Los colores salen de la paleta (6); la gorra usa el color de
 * la camisa y el gorro, el acento, para no pasar de 8 colores visibles por frame.
 */
export interface CharacterLook {
  readonly palette: Readonly<SpritePalette>;
  readonly hair: HairStyle;
  readonly headwear: Headwear;
  /** Auriculares con micrófono (recepción). */
  readonly headset: boolean;
  readonly glasses: boolean;
  readonly beard: boolean;
  readonly top: TopStyle;
  readonly bottom: BottomStyle;
}

/** Look sin variantes: con él, las acciones de estado salen idénticas a drawAgentFrame. */
export function plainLook(palette: Readonly<SpritePalette>): CharacterLook {
  return {
    palette: { ...palette },
    hair: "short",
    headwear: "none",
    headset: false,
    glasses: false,
    beard: false,
    top: "tee",
    bottom: "pants",
  };
}

/** Clave estable de un look (caché de texturas). */
export function lookKey(look: CharacterLook): string {
  const p = look.palette;
  return [
    p.skin,
    p.hair,
    p.shirt,
    p.accent,
    p.pants,
    p.shoe,
    look.hair,
    look.headwear,
    look.headset ? "hs" : "-",
    look.glasses ? "gl" : "-",
    look.beard ? "bd" : "-",
    look.top,
    look.bottom,
  ].join(".");
}

/**
 * Paletas solo para NPC (peatones y personal). No se añaden a SPRITE_PALETTES: ese contrato
 * (src/lib/types.ts) es el de los agentes y no cambia.
 */
export const NPC_PALETTE_NAMES = [
  "mint",
  "coral",
  "indigo",
  "sand",
  "olive",
  "plum",
  "sky",
  "charcoal",
  "mustard",
  "cloud",
] as const;
export type NpcPaletteName = (typeof NPC_PALETTE_NAMES)[number];

export const NPC_PALETTES: Readonly<Record<NpcPaletteName, Readonly<SpritePalette>>> = {
  mint: { skin: "#E8B894", hair: "#3F2A14", shirt: "#34D399", accent: "#D1FAE5", pants: "#1F2937", shoe: "#0B1220" },
  coral: { skin: "#F3C9A5", hair: "#7C2D12", shirt: "#FB7185", accent: "#FFE4E6", pants: "#334155", shoe: "#0B1220" },
  indigo: { skin: "#8D5A3B", hair: "#1C1917", shirt: "#4F46E5", accent: "#C7D2FE", pants: "#1E1B4B", shoe: "#0B1220" },
  sand: { skin: "#C68B63", hair: "#111827", shirt: "#D6B88A", accent: "#FEF3C7", pants: "#57534E", shoe: "#0B1220" },
  olive: { skin: "#F1C27D", hair: "#4A1D1F", shirt: "#65A30D", accent: "#ECFCCB", pants: "#3F3F46", shoe: "#0B1220" },
  plum: { skin: "#D8A47F", hair: "#1C1917", shirt: "#A21CAF", accent: "#F5D0FE", pants: "#27272A", shoe: "#0B1220" },
  sky: { skin: "#E0AC8A", hair: "#FDE68A", shirt: "#38BDF8", accent: "#E0F2FE", pants: "#1E3A8A", shoe: "#0B1220" },
  charcoal: { skin: "#6B4226", hair: "#0F0F0F", shirt: "#374151", accent: "#D1D5DB", pants: "#111827", shoe: "#0B1220" },
  mustard: { skin: "#F3C9A5", hair: "#A16207", shirt: "#CA8A04", accent: "#FEF08A", pants: "#44403C", shoe: "#0B1220" },
  cloud: { skin: "#A86B48", hair: "#E7E5E4", shirt: "#E5E7EB", accent: "#94A3B8", pants: "#1E40AF", shoe: "#0B1220" },
};

/** Tonos de piel, pelo y pantalón para variar a los peatones. */
const SKIN_TONES: NonEmpty<string> = ["#F3C9A5", "#E0AC8A", "#C68B63", "#8D5A3B", "#F1C27D", "#E8B894", "#D8A47F", "#6B4226", "#A86B48"];
const HAIR_COLORS: NonEmpty<string> = ["#111827", "#3F2A14", "#7C2D12", "#E7E5E4", "#1C1917", "#4A1D1F", "#FDE68A", "#EA580C", "#6B7280", "#A16207"];
const PANTS_COLORS: NonEmpty<string> = ["#1E40AF", "#1E293B", "#57534E", "#3F3F46", "#78716C", "#14532D", "#7F1D1D", "#312E81"];

/** Recepcionista: uniforme azul marino, pañuelo y placa dorados, moño y auriculares. */
export const RECEPTIONIST_LOOK: CharacterLook = {
  palette: { skin: "#C68B63", hair: "#1C1917", shirt: "#1E3A8A", accent: "#FBBF24", pants: "#0F172A", shoe: "#0B1220" },
  hair: "bun",
  headwear: "none",
  headset: true,
  glasses: false,
  beard: false,
  top: "uniform",
  bottom: "skirt",
};

/** Seguridad / portero: uniforme gris oscuro con gorra y placa clara. */
export const SECURITY_LOOK: CharacterLook = {
  palette: { skin: "#8D5A3B", hair: "#111827", shirt: "#334155", accent: "#E2E8F0", pants: "#0F172A", shoe: "#0B1220" },
  hair: "short",
  headwear: "cap",
  headset: false,
  glasses: false,
  beard: true,
  top: "uniform",
  bottom: "pants",
};

/**
 * Look determinista de un agente: conserva su paleta (la identidad por color, RF-04) y elige
 * peinado y accesorios a partir de su id, así dos agentes con la misma paleta se distinguen.
 */
export function lookForAgent(palette: SpritePaletteName, seed: string): CharacterLook {
  const random = seededRandom(hashString(`agent:${seed}`));
  // Orden fijo de tiradas: cambiarlo cambia el aspecto de todos los agentes existentes.
  const hair = weighted<HairStyle>(random, [["short", 4], ["long", 3], ["bun", 2], ["bald", 1], ["afro", 2]]);
  const headwear = weighted<Headwear>(random, [["none", 8], ["cap", 1], ["beanie", 1]]);
  const glasses = random() < 0.3;
  const beard = random() < 0.2;
  const top = weighted<TopStyle>(random, [["tee", 5], ["jacket", 3], ["stripes", 2]]);
  const bottom = weighted<BottomStyle>(random, [["pants", 7], ["skirt", 2], ["shorts", 1]]);
  return { palette: { ...PALETTES[palette] }, hair, headwear, headset: false, glasses, beard, top, bottom };
}

/** Distancia euclídea en RGB entre dos colores hex (0 = iguales, ~441 = blanco/negro). */
function colorDistance(a: string, b: string): number {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return Math.hypot(ar - br, ag - bg, ab - bb);
}

/** Por debajo de esta distancia, a 16×24 la camisa se confunde con la piel (camisas beige). */
export const MIN_SKIN_SHIRT_DISTANCE = 70;

/** Primer tono de piel, rotando desde `start`, que contrasta con la camisa. */
function contrastingSkin(start: number, shirt: string): string {
  for (let k = 0; k < SKIN_TONES.length; k++) {
    const tone = SKIN_TONES[(start + k) % SKIN_TONES.length];
    if (tone !== undefined && colorDistance(tone, shirt) >= MIN_SKIN_SHIRT_DISTANCE) return tone;
  }
  return SKIN_TONES[start % SKIN_TONES.length] ?? SKIN_TONES[0];
}

/** Peatón determinista: paleta NPC con piel, pelo y pantalón variados, y prendas al azar. */
export function randomPedestrianLook(seed: number): CharacterLook {
  const random = seededRandom(hashString(`pedestrian:${Math.trunc(seed)}`));
  const base = NPC_PALETTES[pick(random, NPC_PALETTE_NAMES)];
  const skin = contrastingSkin(Math.floor(random() * SKIN_TONES.length), base.shirt);
  const hairColor = pick(random, HAIR_COLORS);
  const ownPants = random() < 0.5;
  const pantsColor = pick(random, PANTS_COLORS);
  const hair = weighted<HairStyle>(random, [["short", 4], ["long", 3], ["bun", 2], ["bald", 1], ["afro", 2]]);
  const headwear = weighted<Headwear>(random, [["none", 6], ["cap", 2], ["beanie", 2]]);
  const glasses = random() < 0.25;
  const beard = random() < 0.2;
  const top = weighted<TopStyle>(random, [["tee", 4], ["stripes", 3], ["jacket", 3]]);
  const bottom = weighted<BottomStyle>(random, [["pants", 5], ["shorts", 2], ["skirt", 3]]);
  return {
    palette: { ...base, skin, hair: hairColor, pants: ownPants ? base.pants : pantsColor },
    hair,
    headwear,
    headset: false,
    glasses,
    beard,
    top,
    bottom,
  };
}

/* ------------------------------------------------------------------ */
/* Rejilla de píxeles + contorno automático                             */
/* ------------------------------------------------------------------ */

/** Color de un píxel (hex) o null = transparente. Las rejillas van por filas (y·16 + x). */
export type PixelCell = string | null;

const TILE_W = SPRITE_TILE.width;
const TILE_H = SPRITE_TILE.height;

/** Colores de efectos (sin contorno) y de accesorios (con contorno). */
const FX_THINK = "#E2E8F0";
const FX_ERROR = "#F87171";
const FX_SLEEP = "#94A3B8";
const FX_SPEECH = "#F8FAFC";
const FX_CONFETTI = "#FDE047";
const FX_STEAM = "#CBD5E1";
const PROP_MUG = "#F8FAFC";
const PROP_LAPTOP = "#94A3B8";
const PROP_CHAIR = "#334155";
const PROP_BOX = "#B7814A";
// Accesorios y efectos de las actividades de los pisos (T11). Cada acción usa como mucho dos.
const FX_NOTE = "#FDE047";
const FX_SPARK = "#F8FAFC";
const FX_SCREEN_A = "#22D3EE";
const FX_SCREEN_B = "#F472B6";
const PROP_DRINK = "#F59E0B";
const PROP_FOAM = "#F8FAFC";
const PROP_DECK = "#334155";
const PROP_VINYL = "#22D3EE";
const PROP_POINTER = "#E2E8F0";
const PROP_PHONE = "#1F2937";
const PROP_MAT = "#14B8A6";
const PROP_BOOK = "#B45309";
const PROP_PAGE = "#F8FAFC";
const PROP_PADDLE = "#DC2626";
const PROP_BALL = "#F8FAFC";
const PROP_KEYS = "#94A3B8";
const PROP_TABLET = "#1E293B";
const FX_SCAN = "#34D399";

/** `body` recibe contorno; `fx` (efectos) no. */
interface PixelGrid {
  body: PixelCell[];
  fx: PixelCell[];
}

function createGrid(): PixelGrid {
  const size = TILE_W * TILE_H;
  return { body: new Array<PixelCell>(size).fill(null), fx: new Array<PixelCell>(size).fill(null) };
}

function rect(layer: PixelCell[], x: number, y: number, w: number, h: number, color: string): void {
  for (let j = y; j < y + h; j++) {
    for (let i = x; i < x + w; i++) {
      if (i < 0 || j < 0 || i >= TILE_W || j >= TILE_H) continue;
      layer[j * TILE_W + i] = color;
    }
  }
}

function dot(layer: PixelCell[], x: number, y: number, color: string): void {
  rect(layer, x, y, 1, 1, color);
}

/** Contorno de 1 px (color de zapato) alrededor de la silueta del cuerpo. */
function outline(body: readonly PixelCell[], color: string): PixelCell[] {
  const out = body.slice();
  for (let y = 0; y < TILE_H; y++) {
    for (let x = 0; x < TILE_W; x++) {
      const i = y * TILE_W + x;
      if (body[i] !== null) continue;
      const n =
        (x > 0 && body[i - 1] !== null) ||
        (x < TILE_W - 1 && body[i + 1] !== null) ||
        (y > 0 && body[i - TILE_W] !== null) ||
        (y < TILE_H - 1 && body[i + TILE_W] !== null);
      if (n) out[i] = color;
    }
  }
  return out;
}

/** Espeja cada fila (personaje mirando al lado contrario). */
export function mirrorPixels(cells: readonly PixelCell[]): PixelCell[] {
  const out = new Array<PixelCell>(cells.length).fill(null);
  for (let y = 0; y < TILE_H; y++) {
    for (let x = 0; x < TILE_W; x++) out[y * TILE_W + (TILE_W - 1 - x)] = cells[y * TILE_W + x] ?? null;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Piezas del cuerpo                                                    */
/* ------------------------------------------------------------------ */

/** Lo que necesita cada pieza: la rejilla, el look y la paleta efectiva (offline = desaturada). */
interface Paint {
  readonly g: PixelGrid;
  readonly look: CharacterLook;
  readonly p: Readonly<SpritePalette>;
}

type Eyes = "open" | "closed" | "right" | "up" | "down";

interface Face {
  eyes: Eyes;
  mouthOpen: boolean;
  /** Filas de coronilla visibles al inclinar la cabeza (reverencia). */
  bow?: number;
}

const FACE_OPEN: Face = { eyes: "open", mouthOpen: false };

/** Con gorra o gorro, el moño y el afro quedan recogidos bajo la prenda. */
function effectiveHair(look: CharacterLook): HairStyle {
  if (look.headwear !== "none" && (look.hair === "bun" || look.hair === "afro")) return "short";
  return look.hair;
}

/* ----- Vista frontal ----- */

/** Piernas y zapatos; `j` desplaza todo el cuerpo (negativo = en el aire). */
function frontLegs(c: Paint, j: number): void {
  const b = c.g.body;
  const { p } = c;
  if (c.look.bottom === "pants") {
    rect(b, 5, 17 + j, 3, 4, p.pants);
    rect(b, 8, 17 + j, 3, 4, p.pants);
  } else {
    // Falda (más ancha) o pantalón corto; debajo, dos piernas de piel separadas por el contorno.
    if (c.look.bottom === "skirt") rect(b, 4, 17 + j, 8, 2, p.pants);
    else rect(b, 5, 17 + j, 6, 2, p.pants);
    rect(b, 5, 19 + j, 2, 2, p.skin);
    rect(b, 9, 19 + j, 2, 2, p.skin);
  }
  rect(b, 4, 21 + j, 4, 2, p.shoe);
  rect(b, 8, 21 + j, 4, 2, p.shoe);
}

/** Melena por detrás de los hombros (se dibuja antes que el torso). */
function frontHairBack(c: Paint, yy: number): void {
  if (effectiveHair(c.look) !== "long") return;
  rect(c.g.body, 4, 4 + yy, 1, 7, c.p.hair);
  rect(c.g.body, 11, 4 + yy, 1, 7, c.p.hair);
}

/** Torso, cuello y cinturón. `y0` hunde el tronco superior; `j` mueve todo el cuerpo. */
function frontTorso(c: Paint, y0: number, j: number): void {
  const b = c.g.body;
  const { p } = c;
  const top = 11 + y0 + j;
  rect(b, 4, top, 8, 6 - y0, p.shirt);
  if (c.look.top === "stripes") {
    rect(b, 4, top + 2, 8, 1, p.accent);
    rect(b, 4, top + 4, 8, 1, p.accent);
  } else if (c.look.top === "jacket") {
    rect(b, 7, top + 1, 2, 4 - y0, p.accent); // camisa bajo la chaqueta abierta
  }
  rect(b, 7, 10 + y0 + j, 2, 1, p.skin); // cuello
  rect(b, 7, top, 2, 1, p.accent); // cuello de la camisa
  if (c.look.top === "uniform") {
    rect(b, 6, top, 4, 1, p.accent); // pañuelo
    rect(b, 7, top + 1, 2, 1, p.accent);
    dot(b, 10, top + 2, p.accent); // placa
  }
  rect(b, 5, 16 + j, 6, 1, p.pants); // cinturón
}

function frontHead(c: Paint, y0: number, j: number, face: Face): void {
  const b = c.g.body;
  const { p, look } = c;
  const yy = y0 + j;
  rect(b, 5, 4 + yy, 6, 6, p.skin);
  switch (effectiveHair(look)) {
    case "short":
      rect(b, 5, 3 + yy, 6, 2, p.hair);
      rect(b, 5, 5 + yy, 1, 2, p.hair);
      rect(b, 10, 5 + yy, 1, 1, p.hair);
      break;
    case "long":
      rect(b, 5, 3 + yy, 6, 2, p.hair);
      rect(b, 5, 5 + yy, 1, 3, p.hair);
      rect(b, 10, 5 + yy, 1, 3, p.hair);
      break;
    case "bun":
      rect(b, 7, 1 + yy, 2, 2, p.hair);
      rect(b, 5, 3 + yy, 6, 2, p.hair);
      rect(b, 5, 5 + yy, 1, 1, p.hair);
      rect(b, 10, 5 + yy, 1, 1, p.hair);
      break;
    case "bald":
      rect(b, 5, 5 + yy, 1, 2, p.hair);
      rect(b, 10, 5 + yy, 1, 2, p.hair);
      break;
    case "afro":
      rect(b, 4, 2 + yy, 8, 3, p.hair);
      rect(b, 4, 5 + yy, 1, 3, p.hair);
      rect(b, 11, 5 + yy, 1, 3, p.hair);
      rect(b, 5, 5 + yy, 1, 1, p.hair);
      rect(b, 10, 5 + yy, 1, 1, p.hair);
      break;
  }
  const bow = face.bow ?? 0;
  if (bow > 0) rect(b, 5, 5 + yy, 6, bow, look.hair === "bald" ? p.skin : p.hair);
  if (look.headwear === "cap") {
    rect(b, 5, 2 + yy, 6, 2, p.shirt);
    rect(b, 4, 4 + yy, 8, 1, p.shirt); // visera
  } else if (look.headwear === "beanie") {
    rect(b, 7, 1 + yy, 2, 1, p.accent); // pompón
    rect(b, 5, 2 + yy, 6, 2, p.accent);
    rect(b, 5, 4 + yy, 6, 1, p.shirt); // vuelta del gorro
  }
  switch (face.eyes) {
    case "closed":
      rect(b, 6, 7 + yy, 2, 1, p.hair);
      rect(b, 9, 7 + yy, 2, 1, p.hair);
      break;
    case "right":
      dot(b, 7, 7 + yy, p.hair);
      dot(b, 10, 7 + yy, p.hair);
      break;
    case "up":
      dot(b, 6, 6 + yy, p.hair);
      dot(b, 9, 6 + yy, p.hair);
      break;
    case "down":
      // Mirando hacia abajo (leer, una tableta).
      dot(b, 6, 8 + yy, p.hair);
      dot(b, 9, 8 + yy, p.hair);
      break;
    case "open":
      rect(b, 6, 7 + yy, 1, 1, p.hair);
      rect(b, 9, 7 + yy, 1, 1, p.hair);
      break;
  }
  if (look.glasses) {
    rect(b, 5, 7 + yy, 6, 1, p.shoe); // montura
    dot(b, 6, 7 + yy, p.accent); // cristales
    dot(b, 9, 7 + yy, p.accent);
  }
  if (look.beard) {
    rect(b, 5, 9 + yy, 6, 1, p.hair);
    dot(b, 5, 8 + yy, p.hair);
    dot(b, 10, 8 + yy, p.hair);
    rect(b, 7, 8 + yy, 2, 1, p.hair); // bigote
  }
  if (face.mouthOpen) rect(b, 7, 9 + yy, 2, 1, p.shoe);
  if (look.headset) {
    rect(b, 5, 2 + yy, 6, 1, p.accent); // diadema
    rect(b, 4, 5 + yy, 1, 3, p.accent); // auricular
    dot(b, 5, 8 + yy, p.shoe); // micrófono hacia la boca
    dot(b, 6, 9 + yy, p.accent);
  }
}

/** Cuerpo frontal completo sin brazos (cada acción pone los suyos). */
function frontBody(c: Paint, y0: number, j: number, face: Face): void {
  frontLegs(c, j);
  frontHairBack(c, y0 + j);
  frontTorso(c, y0, j);
  frontHead(c, y0, j, face);
}

/** Brazos colgando (pose de espera del pack). */
function armsHang(c: Paint, y0: number): void {
  armHang(c, "left", y0);
  armHang(c, "right", y0);
}

function armHang(c: Paint, side: "left" | "right", y0: number): void {
  const x = side === "left" ? 3 : 12;
  rect(c.g.body, x, 12 + y0, 1, 4 - y0, c.p.shirt);
  rect(c.g.body, x, 16, 1, 1, c.p.skin);
}

/* ----- Vista lateral (mirando a la derecha) ----- */

type LegPose = "front" | "back" | "under" | "push" | "lift";

type LegPart = "thigh" | "shin" | "shoe";

/**
 * Rectángulos [x, y, ancho, alto, parte] de cada pose; la cadera está en x 7–8. En el contacto
 * los pies quedan a 4 px: como el zapato comparte color con el contorno, menos separación
 * fundiría los dos pies en una sola barra oscura.
 */
const LEG_POSES: Readonly<Record<LegPose, readonly (readonly [number, number, number, number, LegPart])[]>> = {
  front: [
    [8, 17, 2, 2, "thigh"],
    [9, 19, 2, 1, "shin"],
    [10, 20, 2, 1, "shin"],
    [10, 21, 3, 2, "shoe"],
  ],
  back: [
    [6, 17, 2, 2, "thigh"],
    [5, 19, 2, 1, "shin"],
    [4, 20, 2, 1, "shin"],
    [3, 21, 3, 2, "shoe"],
  ],
  under: [
    [7, 17, 2, 2, "thigh"],
    [7, 19, 2, 2, "shin"],
    [7, 21, 3, 2, "shoe"],
  ],
  push: [
    [7, 17, 2, 2, "thigh"],
    [6, 19, 2, 2, "shin"],
    [5, 21, 3, 2, "shoe"],
  ],
  lift: [
    [7, 17, 2, 2, "thigh"],
    [6, 19, 2, 1, "shin"],
    [5, 20, 3, 2, "shoe"],
  ],
};

function sideLeg(c: Paint, pose: LegPose, far: boolean): void {
  const { p, look } = c;
  const cloth = far ? farShade(p.pants) : p.pants;
  // Con falda el muslo queda bajo la tela; con pantalón corto la espinilla es piel.
  const colors: Record<LegPart, string> = {
    thigh: look.bottom === "skirt" ? p.skin : cloth,
    shin: look.bottom === "pants" ? cloth : p.skin,
    shoe: p.shoe,
  };
  for (const [x, y, w, h, part] of LEG_POSES[pose]) rect(c.g.body, x, y, w, h, colors[part]);
}

type ArmPose = "back" | "backHalf" | "down" | "frontHalf" | "front";

/** Píxeles de manga y mano de cada pose (hombro en x 8, fila 12). */
const ARM_POSES: Readonly<Record<ArmPose, { sleeve: readonly (readonly [number, number])[]; hand: readonly [number, number] }>> = {
  back: { sleeve: [[7, 12], [6, 13], [5, 14]], hand: [4, 15] },
  backHalf: { sleeve: [[7, 12], [7, 13], [6, 14]], hand: [5, 15] },
  down: { sleeve: [[8, 12], [8, 13], [8, 14], [8, 15]], hand: [8, 16] },
  frontHalf: { sleeve: [[9, 12], [9, 13], [10, 14]], hand: [11, 15] },
  front: { sleeve: [[9, 12], [10, 13], [11, 14]], hand: [12, 15] },
};

function sideArm(c: Paint, pose: ArmPose, y0: number, far: boolean): void {
  const { sleeve, hand } = ARM_POSES[pose];
  const color = far ? farShade(c.p.shirt) : c.p.shirt;
  for (const [x, y] of sleeve) dot(c.g.body, x, y + y0, color);
  dot(c.g.body, hand[0], hand[1] + y0, c.p.skin);
}

/**
 * Sombra de 1 px detrás de la manga cercana (a su izquierda, porque mira a la derecha): sin
 * ella, una manga del color de la camisa desaparece sobre el torso y el balanceo no se lee.
 * Reutiliza el tono del brazo lejano, así que no añade colores.
 */
function separateArm(c: Paint, pose: ArmPose, y0: number): void {
  const { sleeve } = ARM_POSES[pose];
  const shade = farShade(c.p.shirt);
  const own = new Set(sleeve.map(([x, y]) => (y + y0) * TILE_W + x));
  for (const [x, y] of sleeve) {
    const i = (y + y0) * TILE_W + x - 1;
    if (x - 1 < 0 || own.has(i)) continue;
    if (c.g.body[i] === c.p.shirt) c.g.body[i] = shade;
  }
}

function sideHairBack(c: Paint, yy: number): void {
  const hair = effectiveHair(c.look);
  if (hair === "long") rect(c.g.body, 4, 4 + yy, 3, 8, c.p.hair);
  else if (hair === "bun") rect(c.g.body, 3, 4 + yy, 2, 2, c.p.hair);
}

function sideTorso(c: Paint, y0: number): void {
  const b = c.g.body;
  const { p } = c;
  const top = 11 + y0;
  rect(b, 6, top, 4, 6 - y0, p.shirt);
  if (c.look.top === "stripes") {
    rect(b, 6, top + 2, 4, 1, p.accent);
    rect(b, 6, top + 4, 4, 1, p.accent);
  } else if (c.look.top === "jacket") {
    rect(b, 9, top + 1, 1, 4 - y0, p.accent);
  }
  rect(b, 7, 10 + y0, 2, 1, p.skin); // cuello
  rect(b, 8, top, 2, 1, p.accent); // cuello de la camisa
  if (c.look.top === "uniform") {
    dot(b, 9, top + 1, p.accent);
    dot(b, 8, top + 2, p.accent); // placa
  }
  rect(b, 6, 16, 4, 1, p.pants); // cinturón
}

function sideHead(c: Paint, y0: number, face: Face): void {
  const b = c.g.body;
  const { p, look } = c;
  const yy = y0;
  rect(b, 5, 4 + yy, 6, 6, p.skin);
  dot(b, 11, 7 + yy, p.skin); // nariz
  switch (effectiveHair(look)) {
    case "short":
    case "long":
    case "bun":
      rect(b, 5, 3 + yy, 6, 2, p.hair);
      rect(b, 5, 5 + yy, 2, 3, p.hair);
      dot(b, 7, 5 + yy, p.hair);
      break;
    case "bald":
      rect(b, 5, 5 + yy, 2, 2, p.hair);
      break;
    case "afro":
      rect(b, 4, 2 + yy, 7, 3, p.hair);
      rect(b, 4, 5 + yy, 3, 3, p.hair);
      break;
  }
  if (look.headwear === "cap") {
    rect(b, 5, 2 + yy, 5, 2, p.shirt);
    rect(b, 5, 4 + yy, 8, 1, p.shirt); // visera hacia delante
  } else if (look.headwear === "beanie") {
    dot(b, 7, 1 + yy, p.accent);
    rect(b, 5, 2 + yy, 6, 2, p.accent);
    rect(b, 5, 4 + yy, 6, 1, p.shirt);
  }
  if (face.eyes === "closed") rect(b, 9, 7 + yy, 2, 1, p.hair);
  else dot(b, 9, (face.eyes === "up" ? 6 : 7) + yy, p.hair);
  if (look.glasses) {
    rect(b, 7, 7 + yy, 2, 1, p.shoe); // patilla
    dot(b, 9, 7 + yy, p.accent);
    dot(b, 10, 7 + yy, p.shoe);
  }
  if (look.beard) {
    rect(b, 7, 8 + yy, 1, 2, p.hair);
    rect(b, 8, 9 + yy, 3, 1, p.hair);
    dot(b, 10, 8 + yy, p.hair);
  }
  if (face.mouthOpen) dot(b, 10, 9 + yy, p.shoe);
  if (look.headset) {
    rect(b, 7, 2 + yy, 1, 4, p.accent); // diadema
    rect(b, 7, 6 + yy, 1, 2, p.accent); // auricular
    rect(b, 8, 9 + yy, 2, 1, p.shoe); // micrófono
  }
}

/** Paso de la caminata lateral: piernas, brazo cercano y lejano, y cabeceo. */
interface WalkStep {
  near: LegPose;
  far: LegPose;
  arm: ArmPose;
  farArm: ArmPose | null;
  y0: number;
}

/** Ciclo de 6 frames: contacto, recogida (cuerpo abajo), paso; y lo mismo con la otra pierna. */
const WALK_STEPS: NonEmpty<WalkStep> = [
  { near: "front", far: "back", arm: "back", farArm: "front", y0: 0 },
  { near: "under", far: "push", arm: "backHalf", farArm: "frontHalf", y0: 1 },
  { near: "under", far: "lift", arm: "down", farArm: null, y0: 0 },
  { near: "back", far: "front", arm: "front", farArm: "back", y0: 0 },
  { near: "push", far: "under", arm: "frontHalf", farArm: "backHalf", y0: 1 },
  { near: "lift", far: "under", arm: "down", farArm: null, y0: 0 },
];

function walkStep(f: number): WalkStep {
  return WALK_STEPS[f % WALK_STEPS.length] ?? WALK_STEPS[0];
}

/** Cuerpo lateral sin el brazo cercano; `withFarArm` dibuja el brazo lejano (más oscuro). */
function sideBody(c: Paint, step: WalkStep, face: Face, withFarArm: boolean): void {
  if (withFarArm && step.farArm !== null) sideArm(c, step.farArm, step.y0, true);
  sideLeg(c, step.far, true);
  sideLeg(c, step.near, false);
  if (c.look.bottom === "skirt") rect(c.g.body, 5, 17, 6, 2, c.p.pants);
  sideHairBack(c, step.y0);
  sideTorso(c, step.y0);
  sideHead(c, step.y0, face);
}

/* ------------------------------------------------------------------ */
/* Acciones                                                             */
/* ------------------------------------------------------------------ */

/** Puntos de pensamiento (1–3) en la fila superior. */
function thinkDots(fx: PixelCell[], count: number): void {
  for (let i = 0; i < count; i++) rect(fx, 8 + i * 3, 0, 2, 2, FX_THINK);
}

/** Confeti: columnas laterales que caen 2 px por frame, en tres colores. */
const CONFETTI: readonly (readonly [number, number])[] = [
  [0, 1],
  [2, 5],
  [1, 9],
  [14, 0],
  [15, 4],
  [13, 8],
  [3, 0],
  [12, 3],
];

/* ----- Piezas de las actividades de los pisos (T11) ----- */

/** Nota musical de 4 px (plica + cabeza) con la plica en (x, y..y+2). */
function note(fx: PixelCell[], x: number, y: number): void {
  rect(fx, x, y, 1, 3, FX_NOTE);
  dot(fx, x - 1, y + 2, FX_NOTE);
}

/**
 * Cuerpo sentado de frente SIN silla (el asiento lo pone la escena: sofá, puf, taburete). Mismas
 * piernas en escorzo que `sit_type`; `drop` hunde la cabeza (siesta).
 */
function seatedBody(c: Paint, face: Face, drop = 0): void {
  const b = c.g.body;
  const { p, look } = c;
  const seat = 3;
  frontHairBack(c, seat + drop);
  frontTorso(c, 0, seat);
  frontHead(c, drop, seat, face);
  const shin = look.bottom === "pants" ? p.pants : p.skin;
  rect(b, 4, 18, 8, 2, p.pants);
  rect(b, 4, 20, 2, 1, shin);
  rect(b, 10, 20, 2, 1, shin);
  rect(b, 3, 21, 3, 2, p.shoe);
  rect(b, 10, 21, 3, 2, p.shoe);
}

/** Vaso con espuma: 2×2 de bebida con la espuma encima, esquina superior izquierda en (x, y). */
function glass(b: PixelCell[], x: number, y: number): void {
  rect(b, x, y, 2, 1, PROP_FOAM);
  rect(b, x, y + 1, 2, 2, PROP_DRINK);
}

/** Brazo derecho (lado x 12) que sube un vaso: 0 = pecho, 1 = hombro, 2 = alto. */
function raiseGlass(c: Paint, height: 0 | 1 | 2): void {
  const b = c.g.body;
  const { p } = c;
  if (height === 0) {
    rect(b, 12, 12, 1, 3, p.shirt);
    dot(b, 13, 14, p.skin);
    glass(b, 13, 11);
  } else if (height === 1) {
    rect(b, 12, 11, 1, 2, p.shirt);
    dot(b, 13, 10, p.shirt);
    dot(b, 13, 9, p.skin);
    glass(b, 13, 6);
  } else {
    rect(b, 12, 8, 1, 4, p.shirt);
    dot(b, 12, 7, p.skin);
    glass(b, 12, 4);
  }
}

/**
 * Piernas de pie para las posturas de yoga. `pose`: firme, árbol (pie derecho en la rodilla
 * izquierda) o guerrero (piernas abiertas). Siempre con un pie centrado en el suelo.
 */
function yogaLegs(c: Paint, pose: "stand" | "tree" | "warrior"): void {
  const b = c.g.body;
  const { p, look } = c;
  const thigh = p.pants;
  const shin = look.bottom === "pants" ? p.pants : p.skin;
  if (pose === "stand") {
    frontLegs(c, 0);
    return;
  }
  if (pose === "tree") {
    if (look.bottom === "skirt") rect(b, 5, 17, 7, 2, thigh);
    rect(b, 6, 17, 3, 2, thigh);
    rect(b, 6, 19, 3, 2, shin);
    rect(b, 5, 21, 4, 2, p.shoe);
    // Pierna doblada: muslo hacia fuera, rodilla y pie apoyado en la otra rodilla.
    rect(b, 9, 17, 2, 1, thigh);
    rect(b, 11, 18, 1, 2, thigh);
    rect(b, 9, 19, 2, 1, shin);
    return;
  }
  if (look.bottom === "skirt") rect(b, 4, 17, 8, 2, thigh);
  rect(b, 5, 17, 2, 2, thigh);
  rect(b, 9, 17, 2, 2, thigh);
  rect(b, 4, 19, 2, 2, shin);
  rect(b, 10, 19, 2, 2, shin);
  rect(b, 2, 21, 4, 2, p.shoe);
  rect(b, 10, 21, 4, 2, p.shoe);
}

/** Cuerpo de espaldas (jugando a la recreativa): nuca, pelo y prendas vistas por detrás. */
function backBody(c: Paint, y0: number): void {
  const b = c.g.body;
  const { p, look } = c;
  frontLegs(c, 0);
  const top = 11 + y0;
  rect(b, 4, top, 8, 6 - y0, p.shirt);
  if (look.top === "stripes") {
    rect(b, 4, top + 2, 8, 1, p.accent);
    rect(b, 4, top + 4, 8, 1, p.accent);
  }
  rect(b, 5, 16, 6, 1, p.pants); // cinturón
  rect(b, 7, 10 + y0, 2, 1, p.skin); // nuca
  const hair = effectiveHair(look);
  // Cabeza vista por detrás: casi todo pelo (salvo calvo) y las orejas a los lados.
  rect(b, 5, 4 + y0, 6, 6, hair === "bald" ? p.skin : p.hair);
  dot(b, 4, 7 + y0, p.skin);
  dot(b, 11, 7 + y0, p.skin);
  switch (hair) {
    case "short":
      rect(b, 5, 3 + y0, 6, 1, p.hair);
      rect(b, 6, 9 + y0, 4, 1, p.skin);
      break;
    case "long":
      rect(b, 5, 3 + y0, 6, 1, p.hair);
      rect(b, 4, 8 + y0, 8, 4, p.hair);
      break;
    case "bun":
      rect(b, 5, 3 + y0, 6, 1, p.hair);
      rect(b, 7, 1 + y0, 2, 2, p.hair);
      break;
    case "bald":
      rect(b, 5, 7 + y0, 6, 2, p.hair);
      break;
    case "afro":
      rect(b, 4, 2 + y0, 8, 7, p.hair);
      break;
  }
  if (look.headwear === "cap") rect(b, 5, 2 + y0, 6, 3, p.shirt);
  else if (look.headwear === "beanie") {
    dot(b, 7, 1 + y0, p.accent);
    rect(b, 5, 2 + y0, 6, 2, p.accent);
    rect(b, 5, 4 + y0, 6, 1, p.shirt);
  }
  if (look.headset) rect(b, 5, 2 + y0, 6, 1, p.accent);
}

/** Paso quieto de pie en vista lateral (pierna lejana un poco atrás, sin brazo lejano). */
const STAND_SIDE: WalkStep = { near: "under", far: "push", arm: "down", farArm: null, y0: 0 };

type Composer = (c: Paint, f: number) => void;

const COMPOSERS: Readonly<Record<CharacterAction, Composer>> = {
  /* ----- Estados del pack: mismos píxeles que drawAgentFrame con plainLook ----- */
  idle: (c, f) => {
    const y0 = f % 2; // respiración
    frontBody(c, y0, 0, FACE_OPEN);
    armsHang(c, y0);
  },
  working: (c, f) => {
    const y0 = f % 2 === 0 ? 0 : 1;
    frontBody(c, y0, 0, FACE_OPEN);
    // Brazos al frente sobre un portátil; las manos alternan (tecleo).
    const b = c.g.body;
    const { p } = c;
    rect(b, 3, 12 + y0, 1, 3, p.shirt);
    rect(b, 12, 12 + y0, 1, 3, p.shirt);
    rect(b, 4, 15, 8, 2, p.accent);
    const left = f % 2 === 0 ? 5 : 6;
    const right = Math.floor(f / 2) % 2 === 0 ? 10 : 9;
    rect(b, left, 14, 1, 1, p.skin);
    rect(b, right, 14, 1, 1, p.skin);
  },
  thinking: (c, f) => {
    frontBody(c, 0, 0, FACE_OPEN);
    // Mano en la barbilla.
    const b = c.g.body;
    const { p } = c;
    rect(b, 3, 12, 1, 4, p.shirt);
    rect(b, 3, 16, 1, 1, p.skin);
    rect(b, 12, 11, 1, 3, p.shirt);
    rect(b, 11, 10, 1, 1, p.skin);
    thinkDots(c.g.fx, [1, 2, 3, 2][f % 4] ?? 1);
  },
  error: (c, f) => {
    frontBody(c, 0, 0, { eyes: "open", mouthOpen: true });
    // Brazos en alto (pánico); las manos suben y bajan.
    const b = c.g.body;
    const { p } = c;
    const up = f % 2;
    rect(b, 3, 8 - up, 1, 4 + up, p.shirt);
    rect(b, 12, 8 - up, 1, 4 + up, p.shirt);
    rect(b, 3, 7 - up, 1, 1, p.skin);
    rect(b, 12, 7 - up, 1, 1, p.skin);
    if (f % 2 === 0) {
      rect(c.g.fx, 13, 0, 2, 4, FX_ERROR);
      rect(c.g.fx, 13, 5, 2, 1, FX_ERROR);
    }
  },
  offline: (c) => {
    frontBody(c, 1, 0, { eyes: "closed", mouthOpen: false });
    armsHang(c, 1);
    // Zz de sueño.
    rect(c.g.fx, 12, 0, 3, 1, FX_SLEEP);
    rect(c.g.fx, 13, 1, 1, 1, FX_SLEEP);
    rect(c.g.fx, 12, 2, 3, 1, FX_SLEEP);
  },

  /* ----- Desplazamiento lateral ----- */
  walk: (c, f) => {
    const step = walkStep(f);
    sideBody(c, step, FACE_OPEN, true);
    sideArm(c, step.arm, step.y0, false);
    separateArm(c, step.arm, step.y0);
  },
  carry: (c, f) => {
    const step = walkStep(f);
    sideBody(c, step, FACE_OPEN, false);
    const b = c.g.body;
    const { p } = c;
    const top = 11 + step.y0;
    rect(b, 9, top, 5, 4, PROP_BOX); // caja de cartón
    rect(b, 11, top, 1, 2, p.accent); // cinta
    // Brazo cercano por debajo de la caja.
    rect(b, 9, top + 3, 2, 1, p.shirt);
    dot(b, 11, top + 3, p.skin);
  },
  think_pace: (c, f) => {
    const step = walkStep(f);
    sideBody(c, step, { eyes: "up", mouthOpen: false }, false);
    // Mano en la barbilla mientras camina despacio.
    const b = c.g.body;
    dot(b, 9, 12 + step.y0, c.p.shirt);
    dot(b, 10, 11 + step.y0, c.p.shirt);
    dot(b, 10, 10 + step.y0, c.p.skin);
    thinkDots(c.g.fx, [1, 2, 3, 3, 2, 1][f % 6] ?? 1);
  },

  /* ----- Saludos y gestos (frontal) ----- */
  wave: (c, f) => {
    const out = f % 2 === 1;
    frontBody(c, 0, 0, { eyes: "open", mouthOpen: f < 2 });
    armHang(c, "left", 0);
    const b = c.g.body;
    const { p } = c;
    if (out) {
      // Mano inclinada hacia fuera.
      rect(b, 12, 10, 1, 2, p.shirt);
      dot(b, 13, 9, p.shirt);
      rect(b, 13, 7, 2, 2, p.skin);
    } else {
      // Brazo vertical, mano a la altura de la cabeza.
      rect(b, 12, 9, 1, 3, p.shirt);
      rect(b, 12, 7, 2, 2, p.skin);
    }
  },
  talk: (c, f) => {
    frontBody(c, 0, 0, { eyes: "open", mouthOpen: f % 2 === 0 });
    armHang(c, "left", 0);
    const b = c.g.body;
    const { p } = c;
    // Gesto con la palma arriba: la mano sube y baja al ritmo de la frase.
    const hy = [14, 13, 14, 12][f % 4] ?? 14;
    rect(b, 12, 12, 1, 3, p.shirt);
    rect(b, 13, hy, 1, 15 - hy, p.shirt);
    dot(b, 13, hy - 1, p.skin);
    // Bocadillo con puntos suspensivos que se van escribiendo.
    const fx = c.g.fx;
    rect(fx, 9, 0, 7, 3, FX_SPEECH);
    dot(fx, 11, 3, FX_SPEECH);
    const dots = [1, 2, 3, 3][f % 4] ?? 1;
    for (let i = 0; i < dots; i++) dot(fx, 10 + i * 2, 1, p.shoe);
  },
  point: (c, f) => {
    frontBody(c, 0, 0, { eyes: f === 0 ? "open" : "right", mouthOpen: f === 2 });
    armHang(c, "left", 0);
    const b = c.g.body;
    const { p } = c;
    if (f === 0) {
      // Brazo subiendo en diagonal.
      dot(b, 12, 12, p.shirt);
      dot(b, 13, 13, p.shirt);
      dot(b, 14, 14, p.skin);
    } else {
      // Brazo extendido a la altura del hombro, con el índice.
      rect(b, 12, 12, 2, 1, p.shirt);
      rect(b, 14, 12, 2, 1, p.skin);
    }
  },
  shrug: (c, f) => {
    const full = f % 2 === 1;
    frontBody(c, 0, 0, { eyes: full ? "up" : "open", mouthOpen: false });
    const b = c.g.body;
    const { p } = c;
    if (full) {
      // Hombros subidos junto al cuello; codos pegados, antebrazos hacia fuera y palmas arriba.
      rect(b, 4, 10, 3, 1, p.shirt);
      rect(b, 9, 10, 3, 1, p.shirt);
      rect(b, 3, 12, 1, 2, p.shirt);
      dot(b, 2, 13, p.shirt);
      dot(b, 1, 12, p.skin);
      rect(b, 12, 12, 1, 2, p.shirt);
      dot(b, 13, 13, p.shirt);
      dot(b, 14, 12, p.skin);
    } else {
      rect(b, 3, 12, 1, 3, p.shirt);
      dot(b, 2, 15, p.skin);
      rect(b, 12, 12, 1, 3, p.shirt);
      dot(b, 13, 15, p.skin);
    }
  },
  bow: (c, f) => {
    // La cabeza baja y se ve la coronilla; ojos cerrados al inclinarse.
    const depth = [0, 1, 2][f % 3] ?? 0;
    frontBody(c, depth, 0, { eyes: depth === 0 ? "open" : "closed", mouthOpen: false, bow: depth });
    armsHang(c, depth);
  },
  celebrate: (c, f) => {
    const crouch = f % 4 === 0;
    const j = [0, -2, -3, -2][f % 4] ?? 0;
    const y0 = crouch ? 1 : 0;
    frontBody(c, y0, j, { eyes: "open", mouthOpen: true });
    const b = c.g.body;
    const { p } = c;
    if (crouch) {
      // Agachado, brazos doblados listos para saltar.
      dot(b, 3, 13, p.shirt);
      dot(b, 2, 12, p.shirt);
      dot(b, 2, 11, p.skin);
      dot(b, 12, 13, p.shirt);
      dot(b, 13, 12, p.shirt);
      dot(b, 13, 11, p.skin);
    } else {
      // Salto con los brazos en V.
      dot(b, 3, 11 + j, p.shirt);
      dot(b, 2, 10 + j, p.shirt);
      dot(b, 2, 9 + j, p.shirt);
      rect(b, 1, 7 + j, 2, 2, p.skin);
      dot(b, 12, 11 + j, p.shirt);
      dot(b, 13, 10 + j, p.shirt);
      dot(b, 13, 9 + j, p.shirt);
      rect(b, 13, 7 + j, 2, 2, p.skin);
    }
    const colors: NonEmpty<string> = [FX_CONFETTI, p.accent, p.shirt];
    CONFETTI.forEach(([x, y], i) => {
      dot(c.g.fx, x, (y + f * 2) % 12, colors[i % colors.length] ?? FX_CONFETTI);
    });
  },
  coffee: (c, f) => {
    const sip = f % 4 === 2;
    frontBody(c, 0, 0, { eyes: sip ? "closed" : "open", mouthOpen: false });
    armHang(c, "left", 0);
    const b = c.g.body;
    const { p } = c;
    if (sip) {
      // Taza en los labios.
      rect(b, 12, 11, 1, 2, p.shirt);
      dot(b, 12, 10, p.skin);
      rect(b, 11, 8, 2, 2, PROP_MUG);
    } else {
      // Codo pegado al cuerpo, mano bajo la taza a la altura del pecho; el vapor sube ondulando.
      rect(b, 12, 12, 1, 3, p.shirt);
      dot(b, 13, 14, p.skin);
      rect(b, 13, 12, 2, 2, PROP_MUG);
      const wiggle = f % 4 === 0 ? 0 : 1;
      dot(c.g.fx, 13 + wiggle, 11, FX_STEAM);
      dot(c.g.fx, 14 - wiggle, 10, FX_STEAM);
      dot(c.g.fx, 13 + wiggle, 9, FX_STEAM);
    }
  },
  sit_type: (c, f) => {
    const b = c.g.body;
    const { p, look } = c;
    const seat = 3; // el tronco baja 3 px al sentarse
    rect(b, 3, 10, 10, 5, PROP_CHAIR); // respaldo
    rect(b, 7, 20, 2, 3, PROP_CHAIR); // pie de la silla
    frontHairBack(c, seat);
    frontTorso(c, 0, seat);
    frontHead(c, 0, seat, FACE_OPEN);
    // Muslos en escorzo, espinillas y zapatos.
    const shin = look.bottom === "pants" ? p.pants : p.skin;
    rect(b, 4, 18, 8, 2, p.pants);
    rect(b, 4, 20, 2, 1, shin);
    rect(b, 10, 20, 2, 1, shin);
    rect(b, 3, 21, 3, 2, p.shoe);
    rect(b, 10, 21, 3, 2, p.shoe);
    // Tapa del portátil (vista por detrás) con el logo.
    rect(b, 5, 15, 6, 3, PROP_LAPTOP);
    rect(b, 7, 16, 2, 1, p.accent);
    // Brazos y manos que teclean a ritmo alterno.
    rect(b, 3, 15, 1, 2, p.shirt);
    rect(b, 12, 15, 1, 2, p.shirt);
    const left = [17, 16, 17, 17][f % 4] ?? 17;
    const right = [17, 17, 17, 16][f % 4] ?? 17;
    dot(b, 4, left, p.skin);
    dot(b, 11, right, p.skin);
  },
  elevator: (c, f) => {
    // De frente, manos juntas, mirando el indicador de planta de vez en cuando.
    frontBody(c, 0, 0, { eyes: f % 2 === 1 ? "up" : "open", mouthOpen: false });
    const b = c.g.body;
    const { p } = c;
    rect(b, 3, 12, 1, 3, p.shirt);
    rect(b, 12, 12, 1, 3, p.shirt);
    rect(b, 7, 15, 2, 1, p.skin);
  },

  /* ----- Fiesta (discoteca) ----- */
  dance_a: (c, f) => {
    // Brazos arriba alternos con flexión de rodillas entre medias; notas que suben.
    const bend = f % 2 === 1 ? 1 : 0;
    frontBody(c, bend, 0, { eyes: bend === 1 ? "closed" : "open", mouthOpen: bend === 0 });
    const b = c.g.body;
    const { p } = c;
    if (f === 0 || f === 2) {
      const up = f === 0 ? 3 : 12;
      const down = f === 0 ? 12 : 3;
      rect(b, up, 8, 1, 4, p.shirt);
      dot(b, up, 7, p.skin);
      armHang(c, down === 3 ? "left" : "right", 0);
    } else {
      // Codos fuera, manos a la altura del pecho.
      dot(b, 3, 12, p.shirt);
      dot(b, 2, 13, p.shirt);
      dot(b, 2, 12, p.skin);
      dot(b, 12, 12, p.shirt);
      dot(b, 13, 13, p.shirt);
      dot(b, 13, 12, p.skin);
    }
    note(c.g.fx, f < 2 ? 14 : 2, f % 2 === 0 ? 1 : 0);
  },
  dance_b: (c, f) => {
    // Paso disco: brazo en diagonal señalando arriba, la otra mano en la cadera.
    const right = f < 2;
    const bend = f % 2 === 1 ? 1 : 0;
    frontBody(c, bend, 0, { eyes: right ? "right" : "up", mouthOpen: bend === 0 });
    const b = c.g.body;
    const { p } = c;
    const s = right ? 1 : -1;
    const sx = right ? 12 : 3; // hombro del brazo que señala
    if (bend === 0) {
      dot(b, sx, 11, p.shirt);
      dot(b, sx + s, 10, p.shirt);
      dot(b, sx + 2 * s, 9, p.shirt);
      dot(b, sx + 3 * s, 8, p.skin);
    } else {
      rect(b, sx, 12, 1, 2, p.shirt);
      dot(b, sx + s, 11, p.shirt);
      dot(b, sx + s, 10, p.skin);
    }
    // Mano en la cadera (codo hacia fuera).
    const hx = right ? 3 : 12;
    dot(b, hx, 12, p.shirt);
    dot(b, hx - s, 13, p.shirt);
    dot(b, hx, 14, p.skin);
    if (bend === 0) note(c.g.fx, right ? 3 : 13, 1);
  },
  dance_c: (c, f) => {
    // Saltitos sin despegar: brazos que bombean arriba y abajo, cuerpo que rebota.
    const pose = f % 4;
    const y0 = pose === 1 || pose === 3 ? 1 : 0;
    frontBody(c, y0, 0, { eyes: "open", mouthOpen: pose === 2 });
    const b = c.g.body;
    const { p } = c;
    if (pose === 0 || pose === 2) {
      // Brazos en V (más abiertos en el 2).
      const o = pose === 2 ? 1 : 0;
      dot(b, 3, 11, p.shirt);
      dot(b, 3 - o, 10, p.shirt);
      dot(b, 2 - o, 9, p.skin);
      dot(b, 12, 11, p.shirt);
      dot(b, 12 + o, 10, p.shirt);
      dot(b, 13 + o, 9, p.skin);
    } else {
      // Puños al pecho.
      rect(b, 3, 12 + y0, 1, 2, p.shirt);
      dot(b, 4, 13 + y0, p.skin);
      rect(b, 12, 12 + y0, 1, 2, p.shirt);
      dot(b, 11, 13 + y0, p.skin);
    }
    note(c.g.fx, pose < 2 ? 13 : 3, pose % 2 === 0 ? 0 : 2);
  },
  dj: (c, f) => {
    // Detrás de los platos: cascos, una mano rasca el vinilo y la otra marca el ritmo.
    const bob = f % 2;
    frontBody(c, bob, 0, { eyes: f === 2 ? "closed" : "open", mouthOpen: false });
    const b = c.g.body;
    const { p } = c;
    // Cascos: diadema de acento y auriculares oscuros.
    rect(b, 5, 2 + bob, 6, 1, p.accent);
    rect(b, 4, 5 + bob, 1, 3, p.shoe);
    rect(b, 11, 5 + bob, 1, 3, p.shoe);
    // Mesa de mezclas a la altura de la cintura con dos vinilos.
    rect(b, 2, 15, 12, 3, PROP_DECK);
    rect(b, 3, 15, 3, 1, PROP_VINYL);
    rect(b, 10, 15, 3, 1, PROP_VINYL);
    rect(b, 3, 12, 1, 3, p.shirt);
    dot(b, f === 1 || f === 2 ? 5 : 4, 14, p.skin);
    if (f % 2 === 0) {
      rect(b, 12, 8, 1, 4, p.shirt);
      dot(b, 12, 7, p.skin);
    } else {
      rect(b, 12, 12, 1, 2, p.shirt);
      dot(b, 11, 14, p.skin);
    }
  },

  /* ----- Bar ----- */
  cheers: (c, f) => {
    // Brindis: el vaso sube, choca arriba (destello) y vuelve.
    const height = ([0, 1, 2, 1] as const)[f % 4] ?? 0;
    frontBody(c, 0, 0, { eyes: f === 3 ? "closed" : "open", mouthOpen: f >= 2 });
    armHang(c, "left", 0);
    raiseGlass(c, height);
    if (f === 2) {
      dot(c.g.fx, 14, 2, FX_SPARK);
      dot(c.g.fx, 15, 4, FX_SPARK);
      dot(c.g.fx, 11, 2, FX_SPARK);
    }
  },
  drink: (c, f) => {
    // Sorbo de un vaso (como el café, pero con bebida fría y espuma).
    const sip = f === 2;
    frontBody(c, 0, 0, { eyes: sip || f === 3 ? "closed" : "open", mouthOpen: false });
    armHang(c, "left", 0);
    const b = c.g.body;
    const { p } = c;
    if (sip) {
      rect(b, 12, 11, 1, 2, p.shirt);
      dot(b, 12, 10, p.skin);
      glass(b, 10, 7);
    } else if (f === 1 || f === 3) {
      rect(b, 12, 11, 1, 3, p.shirt);
      dot(b, 13, 11, p.skin);
      glass(b, 13, f === 1 ? 8 : 9);
    } else {
      raiseGlass(c, 0);
    }
  },

  /* ----- Descanso (sofá, puf, hamaca) ----- */
  sit_relax: (c, f) => {
    // Recostado con las manos detrás de la cabeza; parpadeo lento y respiración (codos).
    seatedBody(c, { eyes: f === 1 ? "closed" : "open", mouthOpen: false });
    const b = c.g.body;
    const { p } = c;
    const breath = f === 1 ? 1 : 0;
    rect(b, 3, 10 + breath, 1, 4 - breath, p.shirt);
    dot(b, 4, 9 + breath, p.shirt);
    rect(b, 12, 10 + breath, 1, 4 - breath, p.shirt);
    dot(b, 11, 9 + breath, p.shirt);
  },
  sit_chat: (c, f) => {
    // Sentado charlando: mira a su pareja, gesticula y el bocadillo aparece y desaparece.
    seatedBody(c, { eyes: f === 3 ? "open" : "right", mouthOpen: f % 2 === 0 });
    const b = c.g.body;
    const { p } = c;
    rect(b, 3, 15, 1, 2, p.shirt);
    dot(b, 4, 17, p.skin);
    const hy = [13, 12, 14, 13][f % 4] ?? 13;
    rect(b, 12, 15, 1, 2, p.shirt);
    rect(b, 13, hy, 1, 16 - hy, p.shirt);
    dot(b, 13, hy - 1, p.skin);
    if (f % 2 === 0) {
      const fx = c.g.fx;
      rect(fx, 10, 2, 6, 3, FX_SPEECH);
      dot(fx, 11, 5, FX_SPEECH);
      dot(fx, 11 + (f === 0 ? 1 : 2), 3, p.shoe);
      dot(fx, 14, 3, p.shoe);
    }
  },
  nap: (c, f) => {
    // Siesta sentado: cabeza caída, brazos sobre las piernas y Zz que suben.
    seatedBody(c, { eyes: "closed", mouthOpen: f === 1 }, 1);
    const b = c.g.body;
    const { p } = c;
    rect(b, 3, 15, 1, 3, p.shirt);
    dot(b, 4, 18, p.skin);
    rect(b, 12, 15, 1, 3, p.shirt);
    dot(b, 11, 18, p.skin);
    const fx = c.g.fx;
    const top = f === 0 ? 4 : 1;
    rect(fx, 12, top, 3, 1, FX_SLEEP);
    dot(fx, 13, top + 1, FX_SLEEP);
    rect(fx, 12, top + 2, 3, 1, FX_SLEEP);
    if (f === 1) {
      rect(fx, 10, 5, 2, 1, FX_SLEEP);
      rect(fx, 10, 6, 2, 1, FX_SLEEP);
    }
  },
  read: (c, f) => {
    // Libro abierto a la altura del pecho; pasa una página y levanta la vista.
    frontBody(c, 0, 0, { eyes: f === 3 ? "open" : "down", mouthOpen: false });
    const b = c.g.body;
    const { p } = c;
    rect(b, 3, 12, 1, 2, p.shirt);
    rect(b, 12, 12, 1, 2, p.shirt);
    rect(b, 5, 12, 6, 1, PROP_PAGE);
    rect(b, 5, 13, 6, 3, PROP_BOOK);
    dot(b, 4, 14, p.skin);
    dot(b, 11, 14, p.skin);
    if (f === 1) dot(b, 9, 11, PROP_PAGE);
    if (f === 2) dot(b, 7, 11, PROP_PAGE);
  },
  stretch: (c, f) => {
    // Estiramiento: brazos arriba y balanceo a un lado y al otro.
    frontBody(c, 0, 0, { eyes: f % 2 === 1 ? "closed" : "open", mouthOpen: f === 1 });
    const b = c.g.body;
    const { p } = c;
    if (f % 2 === 0) {
      rect(b, 4, 4, 1, 7, p.shirt);
      rect(b, 11, 4, 1, 7, p.shirt);
      dot(b, 5, 3, p.skin);
      dot(b, 10, 3, p.skin);
      if (f === 2) dot(c.g.fx, 8, 0, FX_SPARK);
    } else {
      // Inclinación: un brazo por encima de la cabeza hacia el otro lado.
      const s = f === 1 ? -1 : 1;
      const near = s < 0 ? 12 : 3;
      rect(b, near, 6, 1, 6, p.shirt);
      dot(b, near - s, 5, p.shirt);
      dot(b, near - 2 * s, 4, p.skin);
      armHang(c, s < 0 ? "left" : "right", 0);
    }
  },
  yoga: (c, f) => {
    // Esterilla bajo los pies: saludo, árbol, guerrero y árbol con los ojos cerrados.
    const pose = (["stand", "tree", "warrior", "tree"] as const)[f % 4] ?? "stand";
    yogaLegs(c, pose);
    frontHairBack(c, 0);
    frontTorso(c, 0, 0);
    frontHead(c, 0, 0, { eyes: f === 0 || f === 3 ? "closed" : "open", mouthOpen: false });
    const b = c.g.body;
    const { p } = c;
    if (f === 0) {
      // Manos juntas delante del pecho.
      rect(b, 3, 12, 1, 2, p.shirt);
      rect(b, 12, 12, 1, 2, p.shirt);
      rect(b, 7, 12, 2, 2, p.skin);
    } else if (f === 2) {
      rect(b, 0, 12, 4, 1, p.shirt);
      rect(b, 12, 12, 4, 1, p.shirt);
      dot(b, 0, 12, p.skin);
      dot(b, 15, 12, p.skin);
    } else {
      // Brazos estirados sobre la cabeza, manos juntas.
      rect(b, 4, 3, 1, 8, p.shirt);
      rect(b, 11, 3, 1, 8, p.shirt);
      rect(b, 5, 1, 2, 2, p.skin);
      rect(b, 9, 1, 2, 2, p.skin);
      if (f === 3) rect(b, 7, 1, 2, 1, p.skin);
    }
    rect(c.g.fx, 1, 23, 14, 1, PROP_MAT);
  },
  laugh: (c, f) => {
    // Carcajada: ojos cerrados, boca abierta, mano en la barriga y sacudida.
    const y0 = f % 2;
    frontBody(c, y0, 0, { eyes: "closed", mouthOpen: true });
    const b = c.g.body;
    const { p } = c;
    rect(b, 12, 12 + y0, 1, 2, p.shirt);
    dot(b, 11, 14, p.skin);
    if (f < 2) armHang(c, "left", y0);
    else {
      rect(b, 3, 11 + y0, 1, 2, p.shirt);
      dot(b, 4, 10 + y0, p.skin);
    }
    const fx = c.g.fx;
    const side = f % 2 === 0 ? 13 : 1;
    rect(fx, side, 3, 2, 1, FX_SPEECH);
    rect(fx, side + 1, 1, 1, 1, FX_SPEECH);
  },
  high_five: (c, f) => {
    // De perfil hacia la pareja: el brazo sube y choca (destello) a la altura de la cabeza.
    const b = c.g.body;
    const { p } = c;
    sideBody(c, STAND_SIDE, { eyes: "open", mouthOpen: f >= 2 }, false);
    if (f === 0) sideArm(c, "down", 0, false);
    else if (f === 1) {
      dot(b, 9, 12, p.shirt);
      dot(b, 10, 11, p.shirt);
      dot(b, 11, 10, p.shirt);
      dot(b, 12, 9, p.skin);
    } else {
      dot(b, 9, 11, p.shirt);
      dot(b, 10, 10, p.shirt);
      dot(b, 10, 9, p.shirt);
      dot(b, 11, 8, p.shirt);
      rect(b, 12, f === 2 ? 6 : 7, 1, 2, p.skin);
    }
    if (f === 2) {
      dot(c.g.fx, 14, 4, FX_CONFETTI);
      dot(c.g.fx, 15, 6, FX_CONFETTI);
      dot(c.g.fx, 13, 3, FX_CONFETTI);
      dot(c.g.fx, 15, 3, FX_CONFETTI);
    } else if (f === 3) {
      dot(c.g.fx, 14, 5, FX_CONFETTI);
    }
  },

  /* ----- Recreación ----- */
  play_pingpong: (c, f) => {
    // De perfil, piernas abiertas y rodillas flexionadas; la pala va de atrás a delante.
    const b = c.g.body;
    const { p } = c;
    const y0 = 1;
    sideLeg(c, "back", false);
    sideLeg(c, "front", false);
    if (c.look.bottom === "skirt") rect(b, 5, 17, 6, 2, p.pants);
    sideHairBack(c, y0);
    sideTorso(c, y0);
    sideHead(c, y0, { eyes: "open", mouthOpen: f === 2 });
    const fx = c.g.fx;
    switch (f % 4) {
      case 0:
        sideArm(c, "back", y0, false);
        rect(b, 2, 15, 2, 2, PROP_PADDLE);
        dot(fx, 13, 9, PROP_BALL);
        break;
      case 1:
        sideArm(c, "down", y0, false);
        rect(b, 7, 18, 2, 2, PROP_PADDLE);
        dot(fx, 14, 12, PROP_BALL);
        break;
      case 2:
        sideArm(c, "front", y0, false);
        rect(b, 13, 14, 2, 2, PROP_PADDLE);
        dot(fx, 15, 13, PROP_BALL);
        break;
      default:
        dot(b, 9, 12, p.shirt);
        dot(b, 10, 11, p.shirt);
        dot(b, 11, 10, p.skin);
        rect(b, 11, 8, 2, 2, PROP_PADDLE);
        break;
    }
  },
  play_arcade: (c, f) => {
    // De espaldas frente a la máquina: los codos aporrean los botones y la pantalla destella.
    const b = c.g.body;
    const { p } = c;
    backBody(c, 0);
    const left = f % 2 === 0 ? 12 : 13;
    const right = f % 2 === 0 ? 13 : 12;
    rect(b, 3, 12, 1, 1, p.shirt);
    dot(b, 3, left, p.shirt);
    rect(b, 12, 12, 1, 1, p.shirt);
    dot(b, 12, right, p.shirt);
    const flash = f < 2 ? FX_SCREEN_A : FX_SCREEN_B;
    const fx = c.g.fx;
    if (f % 2 === 0) {
      dot(fx, 2, 1, flash);
      dot(fx, 13, 0, flash);
      dot(fx, 14, 2, flash);
    } else {
      dot(fx, 1, 3, flash);
      dot(fx, 3, 0, flash);
      dot(fx, 13, 2, flash);
    }
  },

  /* ----- Oficina (management, marketing, workspace, infra) ----- */
  present: (c, f) => {
    // Delante de la pantalla: brazo alzado con el puntero y la otra mano explicando.
    frontBody(c, 0, 0, { eyes: "right", mouthOpen: f === 1 || f === 2 });
    const b = c.g.body;
    const { p } = c;
    if (f === 3) {
      rect(b, 12, 11, 1, 2, p.shirt);
      dot(b, 13, 11, p.shirt);
      dot(b, 14, 11, p.skin);
      dot(b, 15, 10, PROP_POINTER);
    } else {
      dot(b, 12, 11, p.shirt);
      dot(b, 13, 10, p.shirt);
      dot(b, 14, 9, p.skin);
      rect(b, 15, f === 1 ? 7 : 6, 1, 3, PROP_POINTER);
    }
    if (f === 2) {
      rect(b, 3, 12, 1, 2, p.shirt);
      dot(b, 2, 13, p.shirt);
      dot(b, 2, 12, p.skin);
    } else {
      armHang(c, "left", 0);
    }
  },
  phone: (c, f) => {
    // Teléfono en la oreja (mano izquierda) y gesto con la otra mano.
    frontBody(c, 0, 0, { eyes: f === 3 ? "up" : "open", mouthOpen: f % 2 === 0 });
    const b = c.g.body;
    const { p } = c;
    rect(b, 3, 11, 1, 3, p.shirt);
    dot(b, 4, 10, p.shirt);
    dot(b, 4, 9, p.skin);
    rect(b, 4, 6, 1, 3, PROP_PHONE);
    const hy = [13, 12, 14, 13][f % 4] ?? 13;
    rect(b, 12, 12, 1, 3, p.shirt);
    rect(b, 13, hy, 1, 15 - hy, p.shirt);
    dot(b, 13, hy - 1, p.skin);
  },
  type_standing: (c, f) => {
    // De perfil ante un escritorio alto: antebrazo horizontal y dedos que teclean.
    const b = c.g.body;
    const { p } = c;
    const y0 = f >= 2 ? 1 : 0;
    sideBody(c, { ...STAND_SIDE, y0 }, { eyes: "open", mouthOpen: false }, false);
    dot(b, 9, 12 + y0, p.shirt);
    dot(b, 9, 13 + y0, p.shirt);
    dot(b, 10, 14, p.shirt);
    dot(b, f % 2 === 0 ? 11 : 12, 14, p.skin);
    rect(b, 11, 15, 5, 1, PROP_KEYS);
  },
  inspect: (c, f) => {
    // Revisión de equipos con una tableta: mira la pantalla y levanta la vista hacia el rack.
    frontBody(c, 0, 0, { eyes: f === 2 ? "up" : f === 3 ? "right" : "down", mouthOpen: false });
    const b = c.g.body;
    const { p } = c;
    rect(b, 3, 12, 1, 2, p.shirt);
    rect(b, 12, 12, 1, 2, p.shirt);
    rect(b, 5, 13, 6, 3, PROP_TABLET);
    dot(b, 4, 14, p.skin);
    dot(b, 11, 14, p.skin);
    dot(c.g.fx, 6 + (f % 4), 14, FX_SCAN);
  },
};

/* ------------------------------------------------------------------ */
/* API de composición                                                   */
/* ------------------------------------------------------------------ */

/**
 * Píxeles finales (16×24, por filas) de un frame: cuerpo + contorno + efectos.
 * El frame se normaliza al rango de la acción. Las acciones laterales miran a la derecha.
 */
export function composeCharacterPixels(look: CharacterLook, action: CharacterAction, frame: number): PixelCell[] {
  const { frames } = CHARACTER_ACTIONS[action];
  const n = Math.trunc(frame) % frames;
  const f = n < 0 ? n + frames : n;
  const p = action === "offline" ? offlinePalette(look.palette) : look.palette;
  const g = createGrid();
  COMPOSERS[action]({ g, look, p }, f);
  const body = outline(g.body, p.shoe);
  return body.map((cell, i) => g.fx[i] ?? cell);
}

/** Píxeles del pack de la Fase 1 (paleta × estado), idénticos a los de siempre. */
export function composeAgentPixels(palette: Readonly<SpritePalette>, state: AgentState, frame: number): PixelCell[] {
  return composeCharacterPixels(plainLook(palette), state, frame);
}
