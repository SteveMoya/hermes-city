// Preferencia del selector día/noche (auto por defecto; cycle no se ofrece ni se restaura).
import { describe, expect, it } from "vitest";
import { DAY_NIGHT_CHOICES, loadDayNightPref, saveDayNightPref } from "../../src/lib/day-night-pref";

function memoryStorage(initial: Record<string, string> = {}): Pick<Storage, "getItem" | "setItem"> {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

describe("day-night-pref", () => {
  it("ofrece solo auto, día y noche", () => {
    expect([...DAY_NIGHT_CHOICES]).toEqual(["auto", "day", "night"]);
  });

  it("por defecto es auto", () => {
    expect(loadDayNightPref(memoryStorage())).toBe("auto");
  });

  it("restaura un valor guardado", () => {
    const storage = memoryStorage();
    saveDayNightPref("night", storage);
    expect(loadDayNightPref(storage)).toBe("night");
    saveDayNightPref("day", storage);
    expect(loadDayNightPref(storage)).toBe("day");
  });

  it("ignora valores desconocidos o el modo cycle", () => {
    expect(loadDayNightPref(memoryStorage({ "hermes-city:day-night": "cycle" }))).toBe("auto");
    expect(loadDayNightPref(memoryStorage({ "hermes-city:day-night": "<script>" }))).toBe("auto");
  });

  it("no falla si el almacenamiento no está disponible", () => {
    const broken = {
      getItem: () => {
        throw new Error("denegado");
      },
      setItem: () => {
        throw new Error("denegado");
      },
    };
    expect(loadDayNightPref(broken)).toBe("auto");
    expect(() => saveDayNightPref("night", broken)).not.toThrow();
    expect(loadDayNightPref(undefined)).toBe("auto");
  });
});
