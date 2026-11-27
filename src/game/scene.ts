// Escena Three.js de agents.city: ciudad isométrica con cámara ortográfica orbital.
// Edificio = servidor (vestíbulo + pisos + ascensor), piso = departamento (corte abierto),
// agente = sprite pixel art. La escena no conoce React: recibe el mundo y avisa de las
// selecciones por callback. Este archivo compone el núcleo (engine/, camera, layout, buildings,
// actors, picking, selection) y engancha los módulos de modules.ts.
import * as THREE from "three";
import type { CitySceneHandle, CitySceneOptions, DayNightMode, Selection, World } from "../lib/types";
import { ActorSystem } from "./actors";
import {
  DIM_FACTOR,
  WALL_SIDES,
  animateBuilding,
  applyBuildingDim,
  applyShaftFade,
  applyWallFade,
  buildBuilding,
  disposeBuilding,
  resolveBuildingStyles,
  restBuilding,
  setBuildingCut,
  shaftFadeFactor,
  updateBuildingInPlace,
  type BuildingView,
  type WallSide,
} from "./buildings";
import { CameraRig, type FocusBox, type LabelBounds } from "./camera";
import { CanvasInput } from "./engine/input";
import {
  BACKGROUND,
  FrameLoop,
  createDefaultGround,
  createLights,
  createRenderer,
  fitSunToCity,
  mountNoWebglFallback,
} from "./engine/renderer";
import { createSharedGeometries, disposeSharedGeometries } from "./engine/resources";
import { FLOOR_D, FLOOR_W, SHAFT_GAP, SHAFT_W, computeCityLayout, worldStructureKey, type CityLayout } from "./layout";
import { createSceneModules, type SceneContext, type SceneFocus, type SceneGroups, type SkyColors } from "./modules";
import { Picking } from "./picking";
import { SelectionVisuals } from "./selection";
import { clearTextureCache } from "./sprites";

/** Distancia de la niebla respecto a la cámara (Fase 1: 38–80 con la cámara a ~25,4). */
const FOG_NEAR_OFFSET = 12.6;
const FOG_FAR_OFFSET = 54.6;
/** Velocidad de la atenuación de los edificios sin foco (1/s). */
const DIM_RATE = 8;
/** Paso máximo de simulación para los módulos (s): estable aunque un frame tarde mucho. */
const MAX_SIM_DT = 0.1;

interface ActiveFocus extends SceneFocus {
  /** Y de la base del nivel siguiente: lo que esté por encima se oculta. */
  readonly ceilY: number;
}

/** Interpolación suave de Hermite (0 fuera de [a, b] por abajo, 1 por arriba). */
function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function noop(): void {
  // Sin WebGL no hay escena que actualizar.
}

export function createCityScene(options: CitySceneOptions): CitySceneHandle {
  const { container } = options;
  let currentWorld = options.world;
  let currentSelection: Selection = { level: "world" };
  let reducedMotion = options.reducedMotion;
  // Vista pública: la escena solo se mira (la cámara sí se mueve).
  const interactive = options.interactive ?? true;
  let dayNight: DayNightMode = "auto";
  // Estado del bucle: se declara antes que cualquier función que marque `dirty`.
  let dirty = true;
  let wallsDirty = true;
  let firstFrame = true;
  /**
   * Estado observable desde el DOM (`data-camera` en el contenedor): "moving" mientras la cámara
   * o la atenuación de un foco están en transición, "still" cuando todo se ha asentado. Las
   * pruebas y capturas pueden esperar a "still" antes de fotografiar.
   */
  let cameraState = "";
  let disposed = false;
  let resizePending = false;
  // El mapa de sombras solo se recalcula cuando cambia algo que proyecta sombra (ver tick).
  let shadowsDirty = true;
  let focus: ActiveFocus | null = null;

  if (getComputedStyle(container).position === "static") container.style.position = "relative";

  // --- Renderer -------------------------------------------------------
  const bundle = createRenderer(container);
  if (!bundle) {
    // Sin WebGL: el inspector sigue siendo la vía completa para recorrer la ciudad.
    const fallback = mountNoWebglFallback(container);
    return {
      setWorld: noop,
      setSelection: noop,
      setViewportInset: noop,
      setReducedMotion: noop,
      rotateBy: noop,
      resetView: noop,
      setDayNightMode: noop,
      dispose: () => fallback.remove(),
    };
  }
  const { renderer, canvas } = bundle;
  // La ciudad es casi estática: rehacer el mapa de sombras en cada frame duplicaba los draw calls.
  renderer.shadowMap.autoUpdate = false;

  // --- Escena, cámara, luces y suelo ---------------------------------
  const scene = new THREE.Scene();
  const sky = new THREE.Color(BACKGROUND);
  scene.background = sky;
  const fog = new THREE.Fog(BACKGROUND, 38, 80);
  scene.fog = fog;

  const rig = new CameraRig();
  rig.reducedMotion = reducedMotion;
  const camera = rig.camera;
  const lights = createLights(scene);
  const ground = createDefaultGround();
  scene.add(ground);

  const city = new THREE.Group();
  city.name = "city";
  const environment = new THREE.Group();
  environment.name = "environment";
  const buildingsGroup = new THREE.Group();
  buildingsGroup.name = "buildings";
  const actorsGroup = new THREE.Group();
  actorsGroup.name = "actors";
  city.add(environment, buildingsGroup, actorsGroup);
  scene.add(city);
  const groups: SceneGroups = { city, environment, buildings: buildingsGroup, actors: actorsGroup };

  const geometries = createSharedGeometries();
  const picking = new Picking();
  const registerCore = (object: THREE.Object3D, target: Selection): void => picking.register(object, target, "core");
  const setPickable = (object: THREE.Object3D, enabled: boolean): void => picking.setEnabled(object, enabled);
  const actorSystem = new ActorSystem(actorsGroup, registerCore);
  const selection = new SelectionVisuals(scene, container, geometries);

  // --- Ciudad -----------------------------------------------------------
  let layout: CityLayout = computeCityLayout(currentWorld);
  let structureKey = worldStructureKey(currentWorld);
  const views = new Map<string, BuildingView>();
  /** Mismos edificios en un array: los bucles por frame no crean iteradores. */
  const viewList: BuildingView[] = [];
  const dimOf = (buildingId: string): number => views.get(buildingId)?.dim ?? 1;

  /** (Re)construye edificios y actores. `recompute` = recalcular el layout (no hace falta al crear). */
  function buildCity(recompute = true): void {
    for (const view of views.values()) {
      buildingsGroup.remove(view.group);
      disposeBuilding(view);
    }
    views.clear();
    viewList.length = 0;
    picking.clear("core");
    if (recompute) layout = computeCityLayout(currentWorld);
    // Los estilos se resuelven sobre el mundo entero para que los vecinos no repitan (T14).
    const ctx = { geometries, register: registerCore, styles: resolveBuildingStyles(currentWorld) };
    currentWorld.buildings.forEach((building, index) => {
      const bl = layout.byId.get(building.id);
      if (!bl) return;
      const view = buildBuilding(ctx, building, bl, index);
      buildingsGroup.add(view.group);
      views.set(building.id, view);
      viewList.push(view);
    });
    actorSystem.build(currentWorld, layout);
    actorSystem.setAzimuth(rig.rawAzimuth);
    fitSunToCity(lights.sun, layout.bounds, layout.maxHeight);
    refreshBounds();
    fadeAzimuth = Number.NaN;
    wallsDirty = true;
    shadowsDirty = true;
    cabinY.clear();
    if (reducedMotion) restAll();
  }

  /** Puntos y rótulos del encuadre; la niebla sigue a la distancia de la cámara. */
  function refreshBounds(): void {
    const points: THREE.Vector3[] = [];
    const labels: LabelBounds[] = [];
    for (const view of views.values()) {
      points.push(...view.boundsPoints);
      labels.push(view.labelBounds);
    }
    const b = layout.bounds;
    const radius = Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ) / 2 + layout.maxHeight;
    rig.setBounds(points, labels, radius);
    fog.near = rig.cameraDistance + FOG_NEAR_OFFSET;
    fog.far = rig.cameraDistance + FOG_FAR_OFFSET;
    dirty = true;
  }

  // --- Paredes según el ángulo ------------------------------------------
  const sideFactor: Record<WallSide, number> = { front: 1, back: 1, left: 1, right: 1 };
  const focusFactor: Record<WallSide, number> = { front: 1, back: 1, left: 1, right: 1 };
  let fadeAzimuth = Number.NaN;

  /** Una pared se desvanece cuando queda entre la cámara y el interior (mira a la cámara). */
  function updateWallFactors(azimuth: number): void {
    const s = Math.sin(azimuth);
    const c = Math.cos(azimuth);
    for (const side of WALL_SIDES) {
      const dot = side === "front" ? c : side === "back" ? -c : side === "right" ? s : -s;
      sideFactor[side] = 1 - smoothstep(-0.02, 0.22, dot);
      // Piso enfocado: también se apartan las paredes casi de canto.
      focusFactor[side] = 1 - smoothstep(-0.4, -0.15, dot);
    }
  }

  let shaftFactor = 1;

  function applyWalls(): void {
    for (let i = 0; i < viewList.length; i++) {
      const view = viewList[i];
      if (!view) continue;
      const focusLevel = focus !== null && focus.buildingId === view.building.id ? focus.level : null;
      if (applyWallFade(view, sideFactor, focusLevel, focusFactor, setPickable)) shadowsDirty = true;
      applyShaftFade(view, shaftFactor);
    }
  }

  // Fuentes de cambio de sombras que pueden mover los módulos: el sol y las cabinas.
  const lastSun = new THREE.Vector3(Number.NaN, 0, 0);
  const lastSunTarget = new THREE.Vector3();
  const cabinY = new Map<string, number>();

  function checkShadowSources(): void {
    const sun = lights.sun;
    if (!sun.position.equals(lastSun) || !sun.target.position.equals(lastSunTarget)) {
      lastSun.copy(sun.position);
      lastSunTarget.copy(sun.target.position);
      shadowsDirty = true;
    }
    for (let i = 0; i < viewList.length; i++) {
      const view = viewList[i];
      if (!view) continue;
      const y = view.layout.elevator.cabin.position.y;
      if (cabinY.get(view.building.id) !== y) {
        cabinY.set(view.building.id, y);
        shadowsDirty = true;
      }
    }
  }

  // --- Selección y foco --------------------------------------------------
  /** Caja del piso con el hueco del ascensor (está a su lado): se centra y se encuadra entera. */
  function focusBoxFor(view: BuildingView, baseY: number, height: number): FocusBox {
    const o = view.layout.origin;
    const min = new THREE.Vector3(o.x - FLOOR_W / 2, baseY, o.z - FLOOR_D / 2);
    const max = new THREE.Vector3(o.x + FLOOR_W / 2 + SHAFT_GAP + SHAFT_W, baseY + height, o.z + FLOOR_D / 2);
    return { center: min.clone().add(max).multiplyScalar(0.5), min, max };
  }

  /**
   * Refleja la selección: volumen + chip; piso/agente → foco (cámara al piso, pisos superiores
   * ocultos con fantasma, resto de edificios atenuados). Edificio/mundo → se restaura todo.
   */
  function setSelection(next: Selection, refocus = false): void {
    currentSelection = next;
    selection.clear();
    let nextFocus: ActiveFocus | null = null;
    let box: FocusBox | null = null;

    if (next.level === "building") {
      const view = views.get(next.buildingId);
      if (view) selection.showBuilding(view.layout, view.building.skin.accentColor);
    } else if (next.level === "floor" || next.level === "agent") {
      const view = views.get(next.buildingId);
      const fl = view?.layout.floorById.get(next.floorId);
      const floor = view?.building.floors.find((f) => f.id === next.floorId);
      if (view && fl && floor) {
        const ceilY = fl.baseY + fl.height;
        nextFocus = { buildingId: view.building.id, floorId: fl.floorId, level: fl.level, ceilY };
        box = focusBoxFor(view, fl.baseY, fl.height);
        selection.showFloor(view.layout, fl, floor, true);
        selection.showGhost(view.layout, ceilY);
        if (next.level === "agent") {
          const actor = actorSystem.get(next.agentId);
          if (actor) selection.showAgent(actor);
        }
      }
    }

    const same = focus !== null && nextFocus !== null && focus.buildingId === nextFocus.buildingId && focus.floorId === nextFocus.floorId;
    focus = nextFocus;
    for (const view of views.values()) {
      const focused = nextFocus !== null && view.building.id === nextFocus.buildingId;
      if (setBuildingCut(view, focused && nextFocus ? nextFocus.level : null)) shadowsDirty = true;
      view.dimGoal = nextFocus === null || focused ? 1 : DIM_FACTOR;
      // Con el zoom del foco los rótulos quedarían cortados por el borde: se ocultan (el chip y
      // la miga de pan del inspector nombran piso y edificio). Vuelven al salir del foco.
      view.label.visible = nextFocus === null;
    }
    if (box) {
      if (!same || refocus) rig.focus(box);
    } else {
      rig.unfocus();
    }
    wallsDirty = true;
    dirty = true;
    syncCameraState();
  }

  // --- Encuadre e interacción ------------------------------------------
  function resize(): void {
    const rect = container.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    renderer.setSize(w, h);
    rig.setViewport(w, h);
    selection.remeasureChip();
    dirty = true;
  }

  buildCity(false);
  resize();
  const observer = new ResizeObserver(() => {
    resizePending = true;
  });
  observer.observe(container);

  const input = new CanvasInput(canvas, {
    pan: (dx, dy) => {
      rig.pan(dx, dy);
      dirty = true;
    },
    rotate: (radians) => {
      rig.rotateBy(radians);
      dirty = true;
    },
    zoomBy: (factor) => {
      rig.zoomBy(factor);
      dirty = true;
    },
    setZoom: (value) => {
      rig.setZoom(value);
      dirty = true;
    },
    getZoom: () => rig.currentZoom,
    click: (x, y) => {
      if (!interactive) return false;
      const target = picking.pick(x, y, canvas, camera);
      if (!target) return false;
      options.onSelect(target);
      return true;
    },
    hoverTest: (x, y) => interactive && picking.pick(x, y, canvas, camera) !== null,
  }, interactive);

  // --- Módulos ----------------------------------------------------------
  const time = { elapsed: 0, delta: 0 };
  const context: SceneContext = {
    scene,
    camera,
    renderer,
    groups,
    lights,
    fog,
    ground,
    setSkyColors(colors: SkyColors) {
      sky.set(colors.background);
      scene.background = sky;
      renderer.setClearColor(sky, 1);
      fog.color.set(colors.fog ?? colors.background);
      dirty = true;
    },
    get layout() {
      return layout;
    },
    actors: actorSystem.actors,
    world: () => currentWorld,
    reducedMotion: () => reducedMotion,
    dayNightMode: () => dayNight,
    registerPickable: (object, target) => picking.register(object, target, "module"),
    unregisterPickable: (object) => picking.unregister(object),
    trackBuildingMaterials: (buildingId, object) => {
      views.get(buildingId)?.kit.trackObject(object);
    },
    time,
    cameraAngle: () => rig.angle,
    facingEdge: () => actorSystem.facingEdge,
    focus: () => focus,
    requestRender: () => {
      dirty = true;
    },
    requestShadowUpdate: () => {
      shadowsDirty = true;
    },
  };
  const modules = createSceneModules();
  for (const module of modules) {
    module.attach(context);
    module.setDayNightMode?.(dayNight);
    module.onWorld?.(currentWorld, layout, true);
  }

  // --- Bucle ---------------------------------------------------------------
  function restAll(): void {
    actorSystem.rest();
    for (const view of views.values()) restBuilding(view);
    dirty = true;
  }

  function stepDims(dt: number): void {
    const a = reducedMotion ? 1 : 1 - Math.exp(-dt * DIM_RATE);
    for (let i = 0; i < viewList.length; i++) {
      const view = viewList[i];
      if (!view || view.dim === view.dimGoal) continue;
      const d = view.dimGoal - view.dim;
      view.dim = Math.abs(d) < 0.005 ? view.dimGoal : view.dim + d * a;
      applyBuildingDim(view);
      dirty = true;
    }
  }

  /**
   * Publica `data-camera` (solo si cambia). Se llama al final de cada frame y, de forma síncrona,
   * tras cualquier orden que arranque una transición: así una prueba que espera "still" justo
   * después de un click no lo lee antes de que la transición empiece.
   */
  function syncCameraState(): void {
    let moving = rig.animating;
    for (let i = 0; !moving && i < viewList.length; i++) {
      const view = viewList[i];
      if (view && view.dim !== view.dimGoal) moving = true;
    }
    const next = moving ? "moving" : "still";
    if (next === cameraState) return;
    cameraState = next;
    container.dataset["camera"] = next;
  }

  function tick(dt: number, elapsed: number): void {
    if (disposed) return;
    // La cámara y la atenuación siguen el reloj real; los módulos simulan con un paso acotado.
    const simDt = Math.min(dt, MAX_SIM_DT);
    time.delta = simDt;
    time.elapsed = elapsed;
    if (resizePending) {
      resizePending = false;
      resize();
    }
    input.flushHover();
    if (rig.update(dt)) {
      dirty = true;
      const azimuth = rig.rawAzimuth;
      if (azimuth !== fadeAzimuth) {
        fadeAzimuth = azimuth;
        updateWallFactors(azimuth);
        shaftFactor = shaftFadeFactor(azimuth);
        actorSystem.setAzimuth(azimuth);
        wallsDirty = true;
      }
    }
    stepDims(dt);
    syncCameraState();
    const animate = !reducedMotion;
    actorSystem.update(elapsed, animate, dimOf, focus);
    if (animate) {
      for (let i = 0; i < viewList.length; i++) {
        const view = viewList[i];
        if (view) animateBuilding(view, elapsed);
      }
      dirty = true;
    }
    selection.update(elapsed, animate);
    for (let i = 0; i < modules.length; i++) modules[i]?.update?.(simDt, elapsed);
    if (wallsDirty) {
      wallsDirty = false;
      applyWalls();
      dirty = true;
    }
    checkShadowSources();
    if (shadowsDirty) {
      shadowsDirty = false;
      renderer.shadowMap.needsUpdate = true;
      dirty = true;
    }
    if (!dirty) return;
    dirty = false;
    renderer.render(scene, camera);
    selection.updateChip(camera, rig.width, rig.height, rig.visibleRect(), rig.bottomInset);
    if (firstFrame) {
      firstFrame = false;
      container.dataset["ready"] = "true";
    }
  }

  if (reducedMotion) restAll();
  const loop = new FrameLoop(tick);
  loop.run();

  /* ---------------- Mundo en vivo (Fase 2) ---------------- */

  /**
   * Aplica un mundo nuevo. Si la estructura (edificios, pisos y agentes por id/orden, skins,
   * posiciones) no cambió, actualiza en sitio; si cambió, reconstruye los edificios conservando
   * ángulo, zoom, desplazamiento y selección (si el elemento seleccionado sigue existiendo).
   */
  function setWorld(next: World): void {
    if (disposed || next === currentWorld) return;
    currentWorld = next;
    const key = worldStructureKey(next);
    const structural = key !== structureKey;
    if (structural) {
      structureKey = key;
      buildCity();
    } else {
      updateInPlace(next);
    }
    for (const module of modules) module.onWorld?.(next, layout, structural);
    // Reaplica la selección con los registros actuales: si el id ya no existe, se quitan chip y foco.
    setSelection(currentSelection, structural);
  }

  function updateInPlace(next: World): void {
    let labelResized = false;
    for (const building of next.buildings) {
      const view = views.get(building.id);
      if (view && updateBuildingInPlace(view, building)) labelResized = true;
    }
    actorSystem.updateInPlace(next);
    if (labelResized) refreshBounds();
    // Con movimiento reducido el tinte por estado solo se aplica en la pose estática.
    if (reducedMotion) restAll();
    dirty = true;
  }

  /* ---------------- API pública ---------------- */

  return {
    setWorld,
    setSelection: (next: Selection) => setSelection(next),
    setViewportInset(bottomPx: number) {
      rig.setInset(bottomPx);
      dirty = true;
    },
    setReducedMotion(reduced: boolean) {
      if (reduced === reducedMotion) return;
      reducedMotion = reduced;
      rig.reducedMotion = reduced;
      if (reduced) restAll();
      for (const module of modules) module.onReducedMotion?.(reduced);
      dirty = true;
    },
    rotateBy(radians: number) {
      rig.rotateBy(radians);
      syncCameraState();
      dirty = true;
    },
    resetView() {
      rig.resetView();
      syncCameraState();
      dirty = true;
    },
    setDayNightMode(mode: DayNightMode) {
      dayNight = mode;
      for (const module of modules) module.setDayNightMode?.(mode);
      dirty = true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      loop.stop();
      observer.disconnect();
      input.dispose();
      for (const module of modules) module.dispose();
      for (const view of views.values()) {
        buildingsGroup.remove(view.group);
        disposeBuilding(view);
      }
      views.clear();
      viewList.length = 0;
      actorSystem.clear();
      selection.dispose();

      // Lo que quede (suelo, restos de módulos): geometrías no compartidas, materiales y mapas.
      const shared = new Set<THREE.BufferGeometry>(Object.values(geometries));
      const ownGeometries = new Set<THREE.BufferGeometry>();
      const materials = new Set<THREE.Material>();
      const textures = new Set<THREE.Texture>();
      scene.traverse((object) => {
        if (object instanceof THREE.Mesh || object instanceof THREE.LineSegments || object instanceof THREE.Sprite) {
          if (!shared.has(object.geometry)) ownGeometries.add(object.geometry);
          const mat: THREE.Material | THREE.Material[] = object.material;
          for (const m of Array.isArray(mat) ? mat : [mat]) materials.add(m);
        }
      });
      for (const m of materials) {
        // Borde Three.js: los materiales exponen sus mapas como propiedades heterogéneas.
        const maybe = m as unknown as Record<string, unknown>;
        for (const key of ["map", "emissiveMap"]) {
          const tex = maybe[key];
          if (tex instanceof THREE.Texture) textures.add(tex);
        }
      }
      for (const g of ownGeometries) g.dispose();
      for (const m of materials) m.dispose();
      for (const tx of textures) tx.dispose();
      disposeSharedGeometries(geometries);
      clearTextureCache();
      lights.sun.shadow.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      delete container.dataset["ready"];
      delete container.dataset["camera"];
    },
  };
}
