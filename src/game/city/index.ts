// Módulo del entorno de la ciudad (calles, aceras, árboles, parques, vehículos, peatones y
// ciclo día/noche). STUB: no hace nada; lo sustituye la siguiente ola (T6). Mientras tanto el
// núcleo mantiene el suelo, la rejilla, la niebla y la iluminación nocturna por defecto.
import type { SceneModule } from "../modules";

export function createCityEnvironmentModule(): SceneModule {
  return {
    name: "city-environment",
    attach: () => undefined,
    dispose: () => undefined,
  };
}
