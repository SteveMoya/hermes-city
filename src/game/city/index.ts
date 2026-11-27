// Módulo del entorno de la ciudad (S3, S9): calles con carriles, pasos de cebra y aceras con
// bordillo alrededor de la manzana de servidores; manzanas de edificios de fondo, parque con
// fuente y parque infantil, plaza y aparcamiento; árboles, farolas, bancos; tráfico y peatones;
// y el ciclo día/noche (luces, cielo, niebla, farolas, faros y ventanas).
//
// Se construye a partir de `ctx.layout` (huellas, puertas) y solo se rehace si cambian las
// huellas. Nada es seleccionable: el picking del núcleo solo prueba objetos registrados.
// Sustituye el suelo con rejilla del núcleo (se oculta y se restaura al desmontar).
import * as THREE from "three";
import type { DayNightMode, World } from "../../lib/types";
import type { CityLayout } from "../layout";
import type { SceneContext, SceneModule } from "../modules";
import { planDecor } from "./decor/placement";
import { buildGround } from "./ground";
import { EnvKit } from "./kit";
import { DayNightController } from "./lighting";
import { buildPedestrians, type PedestrianSystem } from "./pedestrians";
import { buildProps, type PropsHandle } from "./props";
import { buildCityPlan, planInputFromLayout, planKey } from "./streets";
import { buildVehicles, type VehicleSystem } from "./vehicles";

/** Atenuación del entorno con un piso enfocado (el núcleo atenúa los otros edificios a 0,25). */
const FOCUS_DIM = 0.55;
/**
 * Oscurecimiento nocturno del entorno (no de los edificios servidores): de noche las luces
 * siguen siendo las de la Fase 1 para que los pisos se lean igual; el entorno se apaga a su
 * alrededor y quedan las farolas, los faros y las ventanas.
 */
const NIGHT_GRADE = 0.58;
/** Velocidad de esa atenuación (1/s), como la del núcleo. */
const DIM_RATE = 8;

interface Environment {
  kit: EnvKit;
  unitBox: THREE.BoxGeometry;
  props: PropsHandle;
  vehicles: VehicleSystem;
  pedestrians: PedestrianSystem;
}

export function createCityEnvironmentModule(): SceneModule {
  let ctx: SceneContext | null = null;
  let env: Environment | null = null;
  let key = "";
  let dayNight: DayNightController | null = null;
  let pendingMode: DayNightMode = "auto";
  let groundWasVisible = true;
  let defaults: { sky: number; sunColor: THREE.Color; sunIntensity: number } | null = null;
  let dim = 1;
  let lastNight = -1;
  let restPending = false;

  function build(c: SceneContext, layout: CityLayout): void {
    const input = planInputFromLayout(layout);
    const nextKey = planKey(input);
    if (env && nextKey === key) return;
    teardown();
    key = nextKey;
    const plan = buildCityPlan(input);
    const kit = new EnvKit("city-environment");
    const unitBox = kit.geometry(new THREE.BoxGeometry(1, 1, 1));
    buildGround(kit, plan, unitBox);
    // Mobiliario urbano, parque y plaza (reglas de exclusión en decor/placement.ts).
    const props = buildProps(kit, plan, unitBox, planDecor(plan, input));
    const vehicles = buildVehicles(kit, plan, unitBox);
    const pedestrians = buildPedestrians(kit, plan);
    c.groups.environment.add(kit.group);
    env = { kit, unitBox, props, vehicles, pedestrians };
    lastNight = -1;
    restPending = c.reducedMotion();
    c.requestShadowUpdate();
    c.requestRender();
  }

  function teardown(): void {
    if (!env) return;
    env.kit.dispose();
    env = null;
    key = "";
  }

  function applyNight(night: number): boolean {
    if (!env || Math.abs(night - lastNight) < 0.002) return false;
    lastNight = night;
    env.props.setNight(night);
    env.vehicles.setNight(night);
    env.kit.setTint(dim, 1 - NIGHT_GRADE * night, night);
    return true;
  }

  return {
    name: "city-environment",

    attach(c: SceneContext) {
      ctx = c;
      groundWasVisible = c.ground.visible;
      c.ground.visible = false;
      const bg = c.scene.background;
      defaults = {
        sky: bg instanceof THREE.Color ? bg.getHex() : 0x0a1120,
        sunColor: c.lights.sun.color.clone(),
        sunIntensity: c.lights.sun.intensity,
      };
      dayNight = new DayNightController(c);
      dayNight.setMode(pendingMode);
    },

    onWorld(_world: World, layout: CityLayout, structuralChange: boolean) {
      if (!ctx || !structuralChange) return;
      build(ctx, layout);
      // El núcleo rehízo edificios (materiales nuevos) y devolvió el sol a su sitio.
      dayNight?.onRebuild();
    },

    update(dt: number, elapsed: number) {
      const c = ctx;
      if (!c || !dayNight) return;
      const reduced = c.reducedMotion();
      let changed = dayNight.update(elapsed);
      if (applyNight(dayNight.nightFactor)) changed = true;

      // Atenuación del entorno con el foco en un piso (instantánea con movimiento reducido).
      const goal = c.focus() ? FOCUS_DIM : 1;
      if (dim !== goal) {
        const a = reduced ? 1 : 1 - Math.exp(-dt * DIM_RATE);
        dim = Math.abs(goal - dim) < 0.004 ? goal : dim + (goal - dim) * a;
        env?.kit.setTint(dim, 1 - NIGHT_GRADE * dayNight.nightFactor, dayNight.nightFactor);
        changed = true;
      }

      if (!env) return;
      if (reduced) {
        // Sin movimiento continuo: todo en su sitio, solo cambia al saltar la hora o el foco.
        if (restPending) {
          restPending = false;
          env.pedestrians.rest();
          env.props.rest();
          changed = true;
        }
        if (changed) c.requestRender();
        return;
      }
      env.vehicles.update(dt);
      env.pedestrians.update(dt, elapsed, c.cameraAngle());
      env.props.update(elapsed);
    },

    setDayNightMode(mode: DayNightMode) {
      pendingMode = mode;
      dayNight?.setMode(mode);
      ctx?.requestRender();
    },

    onReducedMotion(reduced: boolean) {
      if (reduced) restPending = true;
      ctx?.requestRender();
    },

    dispose() {
      teardown();
      if (ctx) {
        ctx.ground.visible = groundWasVisible;
        if (dayNight && defaults) dayNight.restore(defaults);
      }
      dayNight = null;
      ctx = null;
    },
  };
}
