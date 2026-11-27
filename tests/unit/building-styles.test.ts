// Estilo arquitectónico de los edificios-servidor (T14, S14): explícito gana, hash estable,
// independiente del orden, sin repetir con ≤ 7 edificios y sin vecinos iguales con más.
import { describe, expect, it } from "vitest";
import { demoWorld } from "../../src/data/demo-world";
import {
  STYLE_HASH_SEED,
  explicitStyle,
  fallbackStyle,
  hashStyleId,
  hashedStyle,
  isBuildingStyle,
  resolveBuildingStyles,
} from "../../src/game/building-styles/resolve";
import { BUILDING_STYLES, type Building, type BuildingStyle, type World } from "../../src/lib/types";

function building(id: string, style?: BuildingStyle): Building {
  return {
    id,
    name: id,
    host: `${id}.local`,
    provider: "test",
    region: "test",
    os: "linux",
    state: "healthy",
    skin: { facadeColor: "#334155", accentColor: "#38BDF8", timeOfDay: "night", ...(style ? { style } : {}) },
    position: { x: 0, z: 0 },
    metrics: null,
    floors: [],
  };
}

function world(buildings: Building[]): World {
  return { id: "w", name: "w", ownerId: "o", buildings };
}

/** Ids deterministas variados (prefijos y longitudes distintas). */
function ids(n: number, prefix = "srv"): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}-${(i * 37 + 11).toString(36)}-${i}`);
}

/** Barajado determinista (Fisher–Yates con LCG). */
function shuffled<T>(list: readonly T[], seed: number): T[] {
  const out = [...list];
  let s = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    const a = out[i];
    const b = out[j];
    if (a === undefined || b === undefined) continue;
    out[i] = b;
    out[j] = a;
  }
  return out;
}

function sortedIds(w: World): string[] {
  return w.buildings.map((b) => b.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

describe("resolveBuildingStyles", () => {
  it("un estilo explícito siempre gana, aunque otro lo quiera por hash", () => {
    const list = ids(5).map((id) => building(id));
    const first = list[0];
    if (!first) throw new Error("sin edificios");
    // Fija en otro edificio el estilo que el hash daría al primero.
    const wanted = hashedStyle(first.id);
    list[3] = building(list[3]?.id ?? "x", wanted);
    const styles = resolveBuildingStyles(world(list));
    expect(styles.get(list[3]?.id ?? "")).toBe(wanted);
    // Con ≤ 7 edificios nadie más lo repite.
    const others = [...styles.entries()].filter(([id]) => id !== list[3]?.id).map(([, s]) => s);
    expect(others).not.toContain(wanted);
  });

  it("todos los edificios explícitos conservan su estilo (también repetido)", () => {
    const list = [building("a", "neon"), building("b", "neon"), building("c", "eco")];
    const styles = resolveBuildingStyles(world(list));
    expect(styles.get("a")).toBe("neon");
    expect(styles.get("b")).toBe("neon");
    expect(styles.get("c")).toBe("eco");
  });

  it("ignora un estilo desconocido (dato raro de la API)", () => {
    const odd = building("odd");
    // Borde de datos externos: la API podría mandar cualquier texto.
    (odd.skin as { style?: string }).style = "gothic";
    expect(explicitStyle(odd)).toBeNull();
    expect(isBuildingStyle("gothic")).toBe(false);
    expect(resolveBuildingStyles(world([odd])).get("odd")).toBe(hashedStyle("odd"));
  });

  it("es determinista: mismo mundo, mismo resultado (también con objetos nuevos)", () => {
    const a = resolveBuildingStyles(world(ids(6).map((id) => building(id))));
    const b = resolveBuildingStyles(world(ids(6).map((id) => building(id))));
    expect([...a.entries()]).toEqual([...b.entries()]);
    expect(hashStyleId("dokploy-01")).toBe(hashStyleId("dokploy-01"));
    expect(hashStyleId("dokploy-01", STYLE_HASH_SEED)).not.toBe(hashStyleId("dokploy-01", STYLE_HASH_SEED + 1));
  });

  it("no depende del orden de los edificios en el mundo", () => {
    for (const n of [3, 7, 12, 23]) {
      const list = ids(n).map((id, i) => building(id, i % 5 === 2 ? BUILDING_STYLES[i % 7] : undefined));
      const base = resolveBuildingStyles(world(list));
      for (const seed of [1, 2, 3, 99]) {
        const other = resolveBuildingStyles(world(shuffled(list, seed)));
        for (const b of list) expect(other.get(b.id)).toBe(base.get(b.id));
      }
    }
  });

  it("con ≤ 7 edificios no repite ningún estilo", () => {
    for (let n = 1; n <= 7; n++) {
      for (const prefix of ["srv", "node", "edge", "box"]) {
        const styles = resolveBuildingStyles(world(ids(n, prefix).map((id) => building(id))));
        expect(styles.size).toBe(n);
        expect(new Set(styles.values()).size).toBe(n);
      }
    }
    // Siete edificios = los siete estilos.
    const seven = resolveBuildingStyles(world(ids(7).map((id) => building(id))));
    expect([...new Set(seven.values())].sort()).toEqual([...BUILDING_STYLES].sort());
  });

  it("con ≤ 7 edificios, los del hash esquivan los estilos explícitos", () => {
    const list = ids(6).map((id) => building(id));
    list[0] = building(list[0]?.id ?? "a", "glass");
    list[1] = building(list[1]?.id ?? "b", "brick");
    const styles = resolveBuildingStyles(world(list));
    expect(new Set(styles.values()).size).toBe(6);
    expect(styles.get(list[0]?.id ?? "")).toBe("glass");
    expect(styles.get(list[1]?.id ?? "")).toBe("brick");
  });

  it("con más de 7, dos ids contiguos nunca comparten estilo y el reparto es equilibrado", () => {
    for (const n of [8, 9, 14, 15, 30, 61]) {
      const w = world(ids(n).map((id) => building(id)));
      const styles = resolveBuildingStyles(w);
      expect(styles.size).toBe(n);
      const order = sortedIds(w);
      for (let i = 1; i < order.length; i++) {
        expect(styles.get(order[i] ?? "")).not.toBe(styles.get(order[i - 1] ?? ""));
      }
      const counts = BUILDING_STYLES.map((s) => [...styles.values()].filter((v) => v === s).length);
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    }
  });

  it("con más de 7, un edificio del hash no copia al vecino explícito (anterior ni siguiente)", () => {
    const list = ids(12).map((id) => building(id));
    const w = world(list);
    const order = sortedIds(w);
    // Explícito en posiciones alternas: los del medio deben esquivar a ambos lados.
    const explicitIds = new Set(order.filter((_, i) => i % 2 === 0));
    const withExplicit = world(list.map((b) => (explicitIds.has(b.id) ? building(b.id, "classic") : b)));
    const styles = resolveBuildingStyles(withExplicit);
    for (let i = 1; i < order.length; i++) {
      expect(styles.get(order[i] ?? "")).not.toBe(styles.get(order[i - 1] ?? ""));
    }
    for (const id of explicitIds) expect(styles.get(id)).toBe("classic");
  });

  it("respaldo sin contexto: explícito o hash", () => {
    expect(fallbackStyle(building("x", "eco"))).toBe("eco");
    expect(fallbackStyle(building("x"))).toBe(hashedStyle("x"));
  });

  it("la demo recibe tres estilos distintos (también por el respaldo solo con hash)", () => {
    const styles = resolveBuildingStyles(demoWorld);
    expect(new Set(styles.values()).size).toBe(demoWorld.buildings.length);
    // Semilla documentada en resolve.ts: cristal / neón / ladrillo en el orden del mundo.
    expect(demoWorld.buildings.map((b) => styles.get(b.id))).toEqual(["glass", "neon", "brick"]);
    expect(demoWorld.buildings.map((b) => fallbackStyle(b))).toEqual(["glass", "neon", "brick"]);
  });
});
