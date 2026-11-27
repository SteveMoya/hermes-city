// Estilo arquitectónico de cada edificio-servidor (T14, S14: "dale variedad"). Puro: sin three ni
// DOM, se prueba en Node.
//
// Reglas:
// - Un `skin.style` explícito (y válido) siempre gana.
// - Si falta, un hash estable del id elige el estilo. Los edificios se procesan ordenados por id
//   (orden de unidades de código, sin locale): el modo demo y el modo API dan lo mismo aunque el
//   mundo llegue en otro orden.
// - Con ≤ 7 edificios no se repite ningún estilo: si el del hash ya está cogido (por un explícito
//   o por un id anterior), se toma el siguiente libre de forma cíclica.
// - Con más de 7, dos ids contiguos en ese orden nunca comparten estilo y se prefieren los estilos
//   menos usados (el reparto queda equilibrado). Única excepción: dos explícitos iguales seguidos.
// - Nunca se fijan ids a mano: todo sale del hash.
import { BUILDING_STYLES, type Building, type BuildingStyle, type World } from "../../lib/types";

/**
 * Semilla del hash. Con 0, los tres ids de la demo (dokploy-01, hermes-local, workers-edge) caían
 * los tres en art déco (el reparto los separaba, pero el respaldo sin contexto los dejaba iguales).
 * 345 da torre de cristal / neón / ladrillo, que casan con sus skins (pizarra y cian; morado y
 * rosa; marrón y naranja) y además salen distintos solo por hash.
 */
export const STYLE_HASH_SEED = 345;

const STYLE_COUNT = BUILDING_STYLES.length;

/** FNV-1a de 32 bits con semilla + mezcla final (ids parecidos no caen en estilos contiguos). */
export function hashStyleId(id: string, seed = STYLE_HASH_SEED): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export function isBuildingStyle(value: unknown): value is BuildingStyle {
  return typeof value === "string" && (BUILDING_STYLES as readonly string[]).includes(value);
}

/** Estilo explícito del skin, si es uno de los conocidos (un valor raro de la API se ignora). */
export function explicitStyle(building: Building): BuildingStyle | null {
  const style: unknown = building.skin.style;
  return isBuildingStyle(style) ? style : null;
}

/** Estilo que propone el hash del id (sin mirar a los vecinos). */
export function hashedStyle(id: string): BuildingStyle {
  return styleAt(hashStyleId(id) % STYLE_COUNT);
}

/**
 * Estilo de un edificio suelto, sin conocer el resto del mundo: el explícito o el del hash.
 * Es el respaldo de la escena cuando no recibe el mapa completo de `resolveBuildingStyles`.
 */
export function fallbackStyle(building: Building): BuildingStyle {
  return explicitStyle(building) ?? hashedStyle(building.id);
}

function styleAt(index: number): BuildingStyle {
  return BUILDING_STYLES[((index % STYLE_COUNT) + STYLE_COUNT) % STYLE_COUNT] ?? "glass";
}

function compareIds(a: Building, b: Building): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Estilo de cada edificio del mundo (clave = id del edificio). */
export function resolveBuildingStyles(world: World): Map<string, BuildingStyle> {
  const sorted = [...world.buildings].sort(compareIds);
  const explicit = sorted.map(explicitStyle);
  const result = new Map<string, BuildingStyle>();

  if (sorted.length <= STYLE_COUNT) {
    // Los explícitos reservan su estilo primero; el resto toma el suyo o el siguiente libre.
    const used = new Set<BuildingStyle>();
    for (const style of explicit) if (style) used.add(style);
    sorted.forEach((building, i) => {
      const own = explicit[i];
      if (own) {
        result.set(building.id, own);
        return;
      }
      const start = hashStyleId(building.id) % STYLE_COUNT;
      for (let k = 0; k < STYLE_COUNT; k++) {
        const candidate = styleAt(start + k);
        if (used.has(candidate)) continue;
        used.add(candidate);
        result.set(building.id, candidate);
        return;
      }
      // Inalcanzable (n ≤ 7 siempre deja un estilo libre); por si acaso, el del hash.
      result.set(building.id, styleAt(start));
    });
    return result;
  }

  // Más de 7: vecinos distintos y reparto equilibrado (cuentan también los explícitos).
  const counts = new Map<BuildingStyle, number>();
  for (const style of BUILDING_STYLES) counts.set(style, 0);
  for (const style of explicit) if (style) counts.set(style, (counts.get(style) ?? 0) + 1);
  let previous: BuildingStyle | null = null;
  sorted.forEach((building, i) => {
    const own = explicit[i];
    if (own) {
      result.set(building.id, own);
      previous = own;
      return;
    }
    const next = explicit[i + 1] ?? null;
    const start = hashStyleId(building.id) % STYLE_COUNT;
    let best: BuildingStyle = styleAt(start);
    let bestCount = Number.POSITIVE_INFINITY;
    for (let k = 0; k < STYLE_COUNT; k++) {
      const candidate = styleAt(start + k);
      if (candidate === previous || candidate === next) continue;
      const count = counts.get(candidate) ?? 0;
      // Empates: gana el primero en orden cíclico desde el hash (estable).
      if (count < bestCount) {
        best = candidate;
        bestCount = count;
      }
    }
    counts.set(best, (counts.get(best) ?? 0) + 1);
    result.set(building.id, best);
    previous = best;
  });
  return result;
}
