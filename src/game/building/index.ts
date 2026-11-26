// Módulo de la vida del edificio (recepcionista en el vestíbulo, ascensor y agentes que se
// mueven según su estado). STUB: no hace nada; lo sustituye la siguiente ola (T7). Mientras
// tanto el núcleo deja a cada agente en su puesto animando su estado (Fase 1).
import type { SceneModule } from "../modules";

export function createBuildingLifeModule(): SceneModule {
  return {
    name: "building-life",
    attach: () => undefined,
    dispose: () => undefined,
  };
}
