// Preferencia del selector día/noche. «auto» sigue la hora local; «cycle» (ciclo acelerado de demo)
// sigue existiendo en la escena pero no se ofrece ni se restaura.
import type { DayNightMode } from "./types";

export const DAY_NIGHT_CHOICES = ["auto", "day", "night"] as const satisfies readonly DayNightMode[];
export type DayNightChoice = (typeof DAY_NIGHT_CHOICES)[number];

const STORAGE_KEY = "hermes-city:day-night";

type Store = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): Store | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function isChoice(value: string | null): value is DayNightChoice {
  return DAY_NIGHT_CHOICES.some((choice) => choice === value);
}

export function loadDayNightPref(storage: Store | undefined = browserStorage()): DayNightChoice {
  try {
    const value = storage?.getItem(STORAGE_KEY) ?? null;
    return isChoice(value) ? value : "auto";
  } catch {
    return "auto";
  }
}

export function saveDayNightPref(mode: DayNightChoice, storage: Store | undefined = browserStorage()): void {
  try {
    storage?.setItem(STORAGE_KEY, mode);
  } catch {
    // Sin almacenamiento (modo privado): la preferencia solo dura la sesión.
  }
}
