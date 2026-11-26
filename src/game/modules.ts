// Puntos de extensión de la escena. Los módulos (entorno de ciudad, vida del edificio…) reciben
// un SceneContext al engancharse y el núcleo les avisa de cada mundo, frame, modo día/noche y
// cambio de movimiento reducido. El núcleo mantiene el aspecto por defecto (suelo, rejilla,
// niebla y luces nocturnas) para que la ciudad no se vea vacía con los módulos en blanco.
//
// Ciclo de vida:
//   attach(ctx)                          una vez, con la ciudad ya construida
//   onWorld(world, layout, true)         justo después de attach y tras cada reconstrucción
//   onWorld(world, layout, false)        cuando solo cambian datos (estados, tareas, métricas)
//   update(dt, elapsed)                  cada frame (también con movimiento reducido: el módulo
//                                        decide; si cambia algo en ese modo, ctx.requestRender())
//   setDayNightMode(mode)                al crear la escena y cuando la UI lo cambia
//   onReducedMotion(reduced)             al cambiar la preferencia
//   dispose()                            al destruir la escena (libera lo propio)
//
// Al reconstruir, el núcleo vacía `groups.buildings` y `groups.actors` y crea actores nuevos:
// los módulos deben volver a leer `ctx.layout` y `ctx.actors` en onWorld(…, true).
import type * as THREE from "three";
import type { DayNightMode, Selection, World } from "../lib/types";
import type { AgentActor } from "./actors";
import { createBuildingLifeModule } from "./building/index";
import { createCityEnvironmentModule } from "./city/index";
import type { SceneLights } from "./engine/renderer";
import type { CityLayout, FacingEdge } from "./layout";

export type { ActorAction, ActorFacing, ActorSheet, AgentActor } from "./actors";
export type { SceneLights } from "./engine/renderer";
export type {
  BuildingLayout,
  CityLayout,
  ElevatorLayout,
  FacingEdge,
  FloorLayout,
  LobbyLayout,
  Rect2,
} from "./layout";

export interface SkyColors {
  /** Color de fondo (cielo). */
  background: THREE.ColorRepresentation;
  /** Color de la niebla; por defecto, el del fondo. */
  fog?: THREE.ColorRepresentation;
}

export interface SceneGroups {
  /** Raíz de todo lo que depende del mundo. */
  readonly city: THREE.Group;
  /** Para el entorno (calles, árboles, vehículos…): el núcleo no lo toca al reconstruir. */
  readonly environment: THREE.Group;
  /** Edificios del núcleo: se vacía y se rellena en cada reconstrucción. */
  readonly buildings: THREE.Group;
  /** Objetos de los actores (coordenadas de mundo): se vacía en cada reconstrucción. */
  readonly actors: THREE.Group;
}

export interface SceneTime {
  /** Segundos desde que se creó la escena. */
  readonly elapsed: number;
  /** Segundos desde el frame anterior (acotado a 0,1 s). */
  readonly delta: number;
}

/** Foco actual de la cámara en un piso (null si no hay). */
export interface SceneFocus {
  readonly buildingId: string;
  readonly floorId: string;
  /** Nivel enfocado (1..n); los niveles superiores están ocultos. */
  readonly level: number;
}

export interface SceneContext {
  readonly scene: THREE.Scene;
  readonly camera: THREE.OrthographicCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly groups: SceneGroups;
  readonly lights: SceneLights;
  /** Niebla de la escena (el núcleo ajusta near/far con la distancia de la cámara). */
  readonly fog: THREE.Fog;
  /** Suelo por defecto (rejilla nocturna): el entorno puede ocultarlo o cambiar su material. */
  readonly ground: THREE.Mesh;
  /** Cambia el color del cielo (fondo + clear color) y de la niebla. */
  setSkyColors(colors: SkyColors): void;
  /** Layout actual (cambia tras cada reconstrucción). */
  readonly layout: CityLayout;
  /** Actores actuales por id de agente (mapa vivo: se repuebla al reconstruir). */
  readonly actors: ReadonlyMap<string, AgentActor>;
  world(): World;
  reducedMotion(): boolean;
  dayNightMode(): DayNightMode;
  /** Hace seleccionable un objeto del módulo (sobrevive a las reconstrucciones del núcleo). */
  registerPickable(object: THREE.Object3D, target: Selection): void;
  unregisterPickable(object: THREE.Object3D): void;
  /**
   * Inscribe los materiales de un objeto en la atenuación de su edificio (foco en otro piso)
   * y en su liberación al reconstruir. Útil para el mobiliario que añada un módulo.
   */
  trackBuildingMaterials(buildingId: string, object: THREE.Object3D): void;
  readonly time: SceneTime;
  /** Acimut de la cámara en radianes, [0, 2π) (π/4 = vista inicial). */
  cameraAngle(): number;
  /** Borde de los pisos que mira a la cámara (donde el núcleo coloca a los agentes). */
  facingEdge(): FacingEdge;
  focus(): SceneFocus | null;
  /** Pide un render (necesario si el módulo cambia algo con movimiento reducido). */
  requestRender(): void;
  /**
   * El mapa de sombras NO se recalcula cada frame (la ciudad es casi estática). El núcleo lo
   * rehace solo si cambian el sol (`lights.sun` posición/objetivo), las cabinas de ascensor
   * (`position.y`), las paredes visibles, el foco o la ciudad. Si un módulo mueve otros objetos
   * con `castShadow = true` (p. ej. vehículos), debe llamar a esto en cada frame que los mueva
   * —o mejor, dejarlos sin sombra proyectada—.
   */
  requestShadowUpdate(): void;
}

export interface SceneModule {
  readonly name: string;
  attach(ctx: SceneContext): void;
  onWorld?(world: World, layout: CityLayout, structuralChange: boolean): void;
  update?(dt: number, elapsed: number): void;
  setDayNightMode?(mode: DayNightMode): void;
  onReducedMotion?(reduced: boolean): void;
  dispose(): void;
}

/** Módulos activos, en orden de enganche (el entorno primero: el edificio puede apoyarse en él). */
export function createSceneModules(): SceneModule[] {
  return [createCityEnvironmentModule(), createBuildingLifeModule()];
}
