// Módulo de la vida del edificio (S4, S5): en cada vestíbulo un mostrador de recepción con una
// recepcionista que saluda a quien llega (y un portero en la entrada); un ascensor que funciona
// (cola de peticiones SCAN, capacidad 3, puertas, entrada y salida suaves) y agentes que van y
// vienen entre pisos según su estado: escapadas al bar o a recepción cuando trabajan o esperan,
// paseo pensativo, vuelta inmediata al puesto si fallan, y al vestíbulo si se desconectan.
//
// Piezas:
//   behavior.ts  cerebro puro y determinista de cada agente (qué hace)
//   elevator.ts  controlador puro del ascensor (SCAN + perfil trapezoidal)
//   paths.ts     rutas dentro de un nivel y sitios con nombre (coordenadas locales)
//   lobby.ts     mobiliario, recepcionista, portero y puertas de la cabina (three)
//   agents.ts    ejecuta los pasos sobre los actores del núcleo y sincroniza las cabinas
//
// Movimiento reducido: nadie camina ni viaja; cada agente en su puesto, la recepción quieta y
// las cabinas aparcadas en el vestíbulo.
import type * as THREE from "three";
import type { Selection, World } from "../../lib/types";
import { sortedFloors, type CityLayout } from "../layout";
import type { SceneContext, SceneModule } from "../modules";
import { canTravel, leisureLevels } from "./behavior";
import { BuildingLifeSystem } from "./agents";
import { CabinDoors, FrontDesk, createLifeGeometries, disposeLifeGeometries, type LifeGeometries } from "./lobby";

export function createBuildingLifeModule(): SceneModule {
  let ctx: SceneContext | null = null;
  let geometries: LifeGeometries | null = null;
  const system = new BuildingLifeSystem();
  /** Objetos seleccionables registrados por el módulo (se quitan al reconstruir). */
  const pickables: THREE.Object3D[] = [];
  let frozen = false;
  /** Había foco en el frame anterior (sin foco no se recorren las cabinas). */
  let focused = false;
  /** Último acimut aplicado (NaN = ninguno: se aplica en el primer frame tras construir). */
  let lastAzimuth = Number.NaN;

  function teardown(): void {
    if (ctx) for (const object of pickables) ctx.unregisterPickable(object);
    pickables.length = 0;
    system.clear();
    focused = false;
    lastAzimuth = Number.NaN;
  }

  /** Recepción, puertas, ascensor y cerebros para el mundo y layout actuales. */
  function build(world: World, layout: CityLayout): void {
    if (!ctx || !geometries) return;
    const now = ctx.time.elapsed;
    for (const building of world.buildings) {
      const bl = layout.byId.get(building.id);
      if (!bl) continue;
      const { facadeColor, accentColor } = building.skin;
      const desk = new FrontDesk(bl, facadeColor, accentColor, geometries);
      bl.lobby.group.add(desk.group);
      ctx.trackBuildingMaterials(building.id, desk.group);
      const target: Selection = { level: "building", buildingId: building.id };
      for (const object of desk.pickables) {
        ctx.registerPickable(object, target);
        pickables.push(object);
      }
      const doors = new CabinDoors(bl.elevator.cabin, accentColor, geometries);
      ctx.trackBuildingMaterials(building.id, doors.group);

      const floors = sortedFloors(building);
      const levels = floors.map((floor) => ({ level: bl.floorById.get(floor.id)?.level ?? 0, kind: floor.kind }));
      const venues = leisureLevels(levels);
      const life = system.addBuilding(bl, desk, doors, venues, levels);
      // El primer agente que puede viajar sale pronto (3–8 s): el ascensor se ve en marcha al cargar.
      let firstSoon = true;
      for (const floor of floors) {
        const fl = bl.floorById.get(floor.id);
        if (!fl) continue;
        for (const agent of floor.agents) {
          const actor = ctx.actors.get(agent.id);
          if (!actor) continue;
          const soon = firstSoon && canTravel(agent.state);
          if (soon) firstSoon = false;
          // Actividades en su propio piso (escritorio, racks, cámara, cabina de DJ…) entre escapadas.
          system.addMover(actor, life, { homeLevel: fl.level, venues, firstSoon: soon, homeActivity: true }, agent.state, now);
        }
      }
    }
    if (frozen) system.freeze();
  }

  function applyFocus(): void {
    if (!ctx) return;
    const focus = ctx.focus();
    // Con foco hay que comprobarlo cada frame (la cabina se mueve); sin foco, solo al quitarlo.
    if (focus === null && !focused) return;
    focused = focus !== null;
    if (system.applyFocus(focus ? focus.buildingId : null, focus ? focus.level : 0)) ctx.requestShadowUpdate();
  }

  return {
    name: "building-life",

    attach(context: SceneContext): void {
      ctx = context;
      geometries = createLifeGeometries();
      frozen = context.reducedMotion();
    },

    onWorld(world: World, layout: CityLayout, structuralChange: boolean): void {
      if (!ctx) return;
      if (structuralChange) {
        // Actores, cabinas y vestíbulos son objetos nuevos: se rehace todo y se olvidan los viajes.
        teardown();
        build(world, layout);
        ctx.requestRender();
        return;
      }
      if (frozen) return;
      const now = ctx.time.elapsed;
      for (const building of world.buildings) {
        for (const floor of building.floors) {
          for (const agent of floor.agents) system.setState(agent.id, agent.state, now);
        }
      }
    },

    update(dt: number, elapsed: number): void {
      if (!ctx) return;
      // El ángulo de la cámara importa también con movimiento reducido (la cámara gira igual).
      const azimuth = ctx.cameraAngle();
      if (azimuth !== lastAzimuth) {
        lastAzimuth = azimuth;
        if (system.setAzimuth(azimuth)) ctx.requestRender();
      }
      if (frozen) return;
      system.step(dt, elapsed, ctx.facingEdge());
      applyFocus();
    },

    onReducedMotion(reduced: boolean): void {
      if (!ctx || reduced === frozen) return;
      frozen = reduced;
      if (reduced) system.freeze();
      else system.resume(ctx.time.elapsed);
      ctx.requestRender();
    },

    dispose(): void {
      teardown();
      system.dispose();
      if (geometries) disposeLifeGeometries(geometries);
      geometries = null;
      ctx = null;
    },
  };
}
