// Escena Three.js de agents.city: ciudad isométrica con cámara ortográfica.
// Edificio = servidor, piso = departamento (corte abierto), agente = sprite pixel art.
// La escena no conoce React: recibe el mundo y avisa de las selecciones por callback.
import * as THREE from "three";
import type {
  Agent,
  AgentState,
  Building,
  CitySceneHandle,
  CitySceneOptions,
  Floor,
  FloorKind,
  Selection,
  World,
} from "../lib/types";
import { AGENT_STATE_INFO, DEPARTMENTS, SERVER_STATE_INFO } from "../lib/types";
import {
  ANIMATIONS,
  LABEL_FONT,
  clearTextureCache,
  createAgentTexture,
  createGlowTexture,
  createGroundTexture,
  createLabelTexture,
  createWindowTexture,
  mixHex,
} from "./sprites";

/* ------------------------------------------------------------------ */
/* Medidas del mundo (unidades de Three.js)                             */
/* ------------------------------------------------------------------ */

const FLOOR_W = 4.4; // ancho del piso (eje x)
const FLOOR_D = 3.0; // fondo del piso (eje z)
const FLOOR_H = 1.4; // altura entre losas
const SLAB_T = 0.14; // grosor de la losa
const WALL_T = 0.1;
const ROOF_T = 0.24;
const AGENT_Z = 1.22; // borde frontal: el forjado superior no tapa al sprite
const AGENT_W = 0.6;
const AGENT_H = 0.9; // 16×24 px → proporción 2:3
const LABEL_PX_PER_UNIT = 56; // píxeles lógicos del rótulo por unidad de mundo

const CAMERA_POSITION = new THREE.Vector3(17, 11.5, 17); // ~19° de elevación: no subir
const CAMERA_TARGET = new THREE.Vector3(0, 3.2, 0);
const ZOOM_MIN = 0.72;
const ZOOM_MAX = 1.9;
const DRAG_THRESHOLD_PX = 5;
const BACKGROUND = "#0A1120";
// Márgenes (px CSS) que ocupa el HUD superpuesto: marca/contadores arriba, leyenda/hint abajo.
const HUD_PAD_TOP = 96;
const HUD_PAD_BOTTOM = 64;
const HUD_PAD_TOP_COMPACT = 136;
const HUD_PAD_BOTTOM_COMPACT = 84;

// Tintes de los sprites por estado (se usan ya durante la construcción).
const ERROR_TINT = new THREE.Color("#FF6B6B");
const ERROR_REST_TINT = new THREE.Color("#FFB4B4");
const OFFLINE_TINT = new THREE.Color("#8C95A6");
const WHITE = new THREE.Color("#FFFFFF");

/* ------------------------------------------------------------------ */
/* Registros internos                                                   */
/* ------------------------------------------------------------------ */

type PickTarget =
  | { level: "building"; buildingId: string }
  | { level: "floor"; buildingId: string; floorId: string }
  | { level: "agent"; buildingId: string; floorId: string; agentId: string };

interface FloorRecord {
  floor: Floor;
  building: Building;
  /** Altura de la base del piso (mundo). */
  baseY: number;
  color: string;
  /** Anclas del chip a la derecha/izquierda del edificio (mundo). */
  anchorRight: THREE.Vector3;
  anchorLeft: THREE.Vector3;
}

interface AgentRecord {
  agent: Agent;
  sprite: THREE.Sprite;
  material: THREE.SpriteMaterial;
  texture: THREE.Texture;
  state: AgentState;
  frames: number;
  fps: number;
  baseY: number;
  phase: number;
  frame: number;
}

interface BuildingRecord {
  building: Building;
  roofTop: number;
  glow: THREE.Sprite;
  glowMaterial: THREE.SpriteMaterial;
  lamp: THREE.MeshBasicMaterial;
  phase: number;
  /** Rótulo con nombre, host y estado: se redibuja si cambia alguno de los tres. */
  label: THREE.Sprite;
  labelMaterial: THREE.SpriteMaterial;
  labelKey: string;
  /** Entrada del rótulo en boundsLabels (su tamaño cuenta para el encuadre). */
  labelBounds: { center: THREE.Vector3; w: number; h: number };
}

interface Animated {
  /** Avanza la animación; `t` en segundos. */
  update: (t: number) => void;
  /** Deja el objeto en su pose estática (movimiento reducido). */
  rest: () => void;
}

/**
 * Firma de todo lo que define la geometría: ids y orden de edificios, pisos (por posición) y
 * agentes, además de posiciones, skins y tipo de piso. Si coincide, setWorld actualiza en sitio.
 */
function worldStructureKey(world: World): string {
  const parts: string[] = [];
  for (const b of world.buildings) {
    const s = b.skin;
    parts.push(`B:${b.id}|${b.position.x},${b.position.z}|${s.facadeColor},${s.accentColor},${s.timeOfDay}`);
    const floors = [...b.floors].sort((x, y) => x.position - y.position);
    for (const f of floors) {
      parts.push(`F:${f.id}|${f.position}|${f.kind}`);
      for (const a of f.agents) parts.push(`A:${a.id}`);
    }
  }
  return parts.join("\n");
}

/* ------------------------------------------------------------------ */
/* Escena                                                               */
/* ------------------------------------------------------------------ */

export function createCityScene(options: CitySceneOptions): CitySceneHandle {
  const { container } = options;
  let currentWorld = options.world;
  let currentSelection: Selection = { level: "world" };
  let reducedMotion = options.reducedMotion;
  // Estado del bucle: se declara antes que cualquier función que marque `dirty`.
  let dirty = true;
  let raf = 0;
  let firstFrame = true;
  let disposed = false;

  if (getComputedStyle(container).position === "static") container.style.position = "relative";

  // --- Renderer -------------------------------------------------------
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  } catch {
    // Sin WebGL: el inspector sigue siendo la vía completa para recorrer la ciudad.
    const fallback = document.createElement("p");
    fallback.textContent = "WebGL no está disponible: usa el inspector para recorrer la ciudad.";
    fallback.style.cssText = "margin:0;padding:24px;font-family:" + LABEL_FONT + ";color:#E2E8F0;";
    container.appendChild(fallback);
    container.dataset["ready"] = "no-webgl";
    return {
      setWorld: () => undefined,
      setSelection: () => undefined,
      setViewportInset: () => undefined,
      setReducedMotion: () => undefined,
      dispose: () => fallback.remove(),
    };
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.35;
  renderer.shadowMap.enabled = true;
  // PCFSoftShadowMap se eliminó en three r187 (avisa por consola): PCF + radius da la sombra suave.
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.setClearColor(BACKGROUND, 1);

  const canvas = renderer.domElement;
  canvas.setAttribute("data-testid", "city-canvas");
  // El canvas no tiene nombre accesible: el inspector es la vía de teclado y lector de pantalla.
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.display = "block";
  canvas.style.touchAction = "none";
  canvas.style.cursor = "grab";
  container.appendChild(canvas);

  // --- Escena, cámara y luces ----------------------------------------
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BACKGROUND);
  scene.fog = new THREE.Fog(BACKGROUND, 38, 80);

  const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 200);
  camera.position.copy(CAMERA_POSITION);
  camera.lookAt(CAMERA_TARGET);
  camera.updateMatrixWorld();

  scene.add(new THREE.HemisphereLight("#9DB8FF", "#0A1120", 1.1));
  scene.add(new THREE.AmbientLight("#334155", 0.6));
  const key = new THREE.DirectionalLight("#FFE6C4", 2.1);
  key.position.set(12, 20, 8);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 4;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 0.02;
  const shadowCam = key.shadow.camera;
  shadowCam.left = -16;
  shadowCam.right = 16;
  shadowCam.top = 16;
  shadowCam.bottom = -16;
  shadowCam.near = 1;
  shadowCam.far = 60;
  scene.add(key);
  const rim = new THREE.DirectionalLight("#60A5FA", 0.9);
  rim.position.set(-14, 9, -12);
  scene.add(rim);

  // --- Recursos compartidos ------------------------------------------
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const cylinder = new THREE.CylinderGeometry(0.5, 0.5, 1, 10);
  const ballGeometry = new THREE.IcosahedronGeometry(0.5, 1);
  const leafGeometry = new THREE.IcosahedronGeometry(0.5, 0);
  const ringGeometry = new THREE.RingGeometry(0.26, 0.36, 24);
  const edgesGeometry = new THREE.EdgesGeometry(unitBox);

  const standardCache = new Map<string, THREE.MeshStandardMaterial>();
  const basicCache = new Map<string, THREE.MeshBasicMaterial>();
  /** Materiales compartidos entre edificios: una reconstrucción no los libera. */
  const sharedMaterials = new Set<THREE.Material>();
  const std = (color: string, roughness = 0.85, metalness = 0.05): THREE.MeshStandardMaterial => {
    const k = `${color}:${roughness}:${metalness}`;
    let m = standardCache.get(k);
    if (!m) {
      m = new THREE.MeshStandardMaterial({ color, roughness, metalness });
      standardCache.set(k, m);
      sharedMaterials.add(m);
    }
    return m;
  };
  const basic = (color: string): THREE.MeshBasicMaterial => {
    let m = basicCache.get(color);
    if (!m) {
      m = new THREE.MeshBasicMaterial({ color });
      basicCache.set(color, m);
      sharedMaterials.add(m);
    }
    return m;
  };

  /** Caja escalada a partir de la geometría unitaria compartida. */
  const box = (
    parent: THREE.Object3D,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    material: THREE.Material,
    shadows = true,
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(unitBox, material);
    mesh.scale.set(w, h, d);
    mesh.position.set(x, y, z);
    mesh.castShadow = shadows;
    mesh.receiveShadow = shadows;
    parent.add(mesh);
    return mesh;
  };

  const pickables: THREE.Object3D[] = [];
  const pickTargets = new WeakMap<THREE.Object3D, PickTarget>();
  const pickable = (object: THREE.Object3D, target: PickTarget): void => {
    pickables.push(object);
    pickTargets.set(object, target);
  };

  const floorRecords = new Map<string, FloorRecord>();
  const agentRecords = new Map<string, AgentRecord>();
  const buildingRecords = new Map<string, BuildingRecord>();
  const animated: Animated[] = [];
  /** Puntos que deben caber en el encuadre (mundo) + rótulos (centro y tamaño). */
  const boundsPoints: THREE.Vector3[] = [];
  const boundsLabels: { center: THREE.Vector3; w: number; h: number }[] = [];

  // --- Suelo ----------------------------------------------------------
  const groundSize = 160;
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(groundSize, groundSize),
    new THREE.MeshStandardMaterial({ map: createGroundTexture(groundSize / 2), roughness: 1, metalness: 0 }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // --- Edificios ------------------------------------------------------
  // Todo lo que depende del mundo cuelga de `city`: reconstruir = sustituir este grupo.
  let city = new THREE.Group();
  scene.add(city);
  let structureKey = worldStructureKey(currentWorld);
  currentWorld.buildings.forEach((building, bIndex) => buildBuilding(building, bIndex));

  function buildBuilding(building: Building, bIndex: number): void {
    const group = new THREE.Group();
    group.position.set(building.position.x, 0, building.position.z);
    city.add(group);

    const facade = building.skin.facadeColor;
    const accent = building.skin.accentColor;
    const darkFacade = mixHex(facade, "#000000", 0.35);
    const floors = [...building.floors].sort((a, b) => a.position - b.position);
    const roofBase = floors.length * FLOOR_H;
    const roofTop = roofBase + ROOF_T;

    // Zócalo bajo el edificio.
    box(group, FLOOR_W + 0.7, 0.06, FLOOR_D + 0.7, 0, 0.03, 0, std("#16213A", 1), false).receiveShadow = true;

    floors.forEach((floor, index) => buildFloor(group, building, floor, index, bIndex));

    // Pilar frontal derecho (estructura) y cornisa.
    box(group, 0.14, roofBase, 0.14, FLOOR_W / 2 - 0.07, roofBase / 2, FLOOR_D / 2 - 0.07, std(darkFacade));

    // Azotea: clic → edificio.
    const roof = box(group, FLOOR_W + 0.14, ROOF_T, FLOOR_D + 0.14, 0, roofBase + ROOF_T / 2, 0, std(darkFacade, 0.9));
    pickable(roof, { level: "building", buildingId: building.id });
    const parapetMat = std(mixHex(facade, "#FFFFFF", 0.08));
    box(group, FLOOR_W + 0.14, 0.16, 0.08, 0, roofTop + 0.08, -FLOOR_D / 2 - 0.03, parapetMat);
    box(group, 0.08, 0.16, FLOOR_D + 0.14, -FLOOR_W / 2 - 0.03, roofTop + 0.08, 0, parapetMat);
    box(group, FLOOR_W + 0.14, 0.04, 0.06, 0, roofTop + 0.02, FLOOR_D / 2 + 0.04, basic(accent), false);

    // Baliza de estado (RF-05): color por estado + halo pulsante.
    const stateColor = SERVER_STATE_INFO[building.state].color;
    const bx = FLOOR_W / 2 - 0.55;
    const bz = -FLOOR_D / 2 + 0.55;
    box(group, 0.08, 0.5, 0.08, bx, roofTop + 0.25, bz, std("#475569", 0.6, 0.4));
    const lamp = new THREE.MeshBasicMaterial({ color: stateColor, toneMapped: false });
    const bulb = new THREE.Mesh(ballGeometry, lamp);
    bulb.scale.setScalar(0.26);
    bulb.position.set(bx, roofTop + 0.6, bz);
    group.add(bulb);
    pickable(bulb, { level: "building", buildingId: building.id });
    const glowMaterial = new THREE.SpriteMaterial({
      map: createGlowTexture(),
      color: stateColor,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });
    const glow = new THREE.Sprite(glowMaterial);
    glow.position.copy(bulb.position);
    glow.scale.setScalar(1.1);
    group.add(glow);

    // Rótulo: nombre + host + estado en texto (el estado nunca solo por color).
    const label = buildingLabelTexture(building);
    const labelMaterial = new THREE.SpriteMaterial({
      map: label.texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const labelSprite = new THREE.Sprite(labelMaterial);
    const lw = label.width / LABEL_PX_PER_UNIT;
    const lh = label.height / LABEL_PX_PER_UNIT;
    labelSprite.center.set(0.5, 0);
    labelSprite.scale.set(lw, lh, 1);
    labelSprite.position.set(0, roofTop + 1.05, 0);
    labelSprite.renderOrder = 10;
    group.add(labelSprite);
    pickable(labelSprite, { level: "building", buildingId: building.id });

    // Puntos para el encuadre: caja del edificio + rótulo.
    const hx = FLOOR_W / 2 + 0.35;
    const hz = FLOOR_D / 2 + 0.35;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        for (const y of [0, roofTop + 0.8]) {
          boundsPoints.push(new THREE.Vector3(building.position.x + sx * hx, y, building.position.z + sz * hz));
        }
      }
    }
    const labelBounds = {
      center: new THREE.Vector3(building.position.x, roofTop + 1.05, building.position.z),
      w: lw,
      h: lh,
    };
    boundsLabels.push(labelBounds);

    buildingRecords.set(building.id, {
      building,
      roofTop,
      glow,
      glowMaterial,
      lamp,
      phase: bIndex * 1.7,
      label: labelSprite,
      labelMaterial,
      labelKey: buildingLabelKey(building),
      labelBounds,
    });
  }

  function buildingLabelKey(building: Building): string {
    return `${building.name}\u0000${building.host}\u0000${building.state}`;
  }

  /** Textura del rótulo (cacheada en sprites.ts por contenido: no se libera al cambiarla). */
  function buildingLabelTexture(building: Building): ReturnType<typeof createLabelTexture> {
    return createLabelTexture(
      [
        { text: building.name, color: "#F1F5F9", size: 20, bold: true },
        { text: building.host, color: "#A3B3CC", size: 14 },
        {
          text: `● ${SERVER_STATE_INFO[building.state].label.toUpperCase()}`,
          color: SERVER_STATE_INFO[building.state].color,
          size: 13,
          bold: true,
        },
      ],
      building.skin.accentColor,
    );
  }

  function buildFloor(parent: THREE.Group, building: Building, floor: Floor, index: number, bIndex: number): void {
    const group = new THREE.Group();
    const baseY = index * FLOOR_H;
    group.position.y = baseY;
    parent.add(group);

    const dept = DEPARTMENTS[floor.kind];
    const facade = building.skin.facadeColor;
    const wallH = FLOOR_H - SLAB_T;
    const target: PickTarget = { level: "floor", buildingId: building.id, floorId: floor.id };

    // Losa.
    const slab = box(group, FLOOR_W, SLAB_T, FLOOR_D, 0, SLAB_T / 2, 0, std(mixHex(facade, "#0B1220", 0.25), 0.9));
    pickable(slab, target);
    // Pavimento interior ligeramente teñido con el color del departamento.
    box(group, FLOOR_W - 0.2, 0.01, FLOOR_D - 0.2, 0, SLAB_T + 0.005, 0, std(mixHex("#1E293B", dept.color, 0.12), 1), false)
      .receiveShadow = true;

    // Pared trasera con ventanas encendidas.
    const windows = createWindowTexture({
      facadeColor: facade,
      accentColor: building.skin.accentColor,
      timeOfDay: building.skin.timeOfDay,
      seed: bIndex * 11 + index,
    });
    const wallMat = new THREE.MeshStandardMaterial({
      map: windows,
      emissiveMap: windows,
      emissive: "#FFFFFF",
      emissiveIntensity: building.skin.timeOfDay === "night" ? 0.32 : 0.14,
      roughness: 0.9,
    });
    const back = box(group, FLOOR_W, wallH, WALL_T, 0, SLAB_T + wallH / 2, -FLOOR_D / 2 + WALL_T / 2, wallMat);
    pickable(back, target);
    // Pared lateral solo en el fondo (lado izquierdo, el que no mira a la cámara).
    const sideMat = new THREE.MeshStandardMaterial({
      map: createWindowTexture({
        facadeColor: mixHex(facade, "#000000", 0.12),
        accentColor: building.skin.accentColor,
        timeOfDay: building.skin.timeOfDay,
        seed: bIndex * 11 + index + 101,
      }),
      roughness: 0.9,
    });
    const side = box(group, WALL_T, wallH, FLOOR_D, -FLOOR_W / 2 + WALL_T / 2, SLAB_T + wallH / 2, 0, sideMat);
    pickable(side, target);

    // Franja frontal del departamento (y retorno en el lateral derecho).
    const stripMat = new THREE.MeshBasicMaterial({ color: dept.color, toneMapped: false });
    const strip = box(group, FLOOR_W + 0.02, 0.1, 0.06, 0, SLAB_T - 0.05, FLOOR_D / 2 + 0.02, stripMat, false);
    pickable(strip, target);
    box(group, 0.06, 0.1, FLOOR_D * 0.35, FLOOR_W / 2 + 0.02, SLAB_T - 0.05, FLOOR_D / 2 - FLOOR_D * 0.175, stripMat, false);

    addFurniture(group, floor.kind, dept.color);

    // Agentes al borde frontal, repartidos en x sin solaparse.
    const n = floor.agents.length;
    const spacing = n > 0 ? Math.min(0.95, (FLOOR_W - 0.9) / n) : 0;
    floor.agents.forEach((agent, i) => {
      const x = -spacing * (n - 1) / 2 + i * spacing;
      addAgent(group, building, floor, agent, x, i);
    });

    const wx = building.position.x;
    const wz = building.position.z;
    const anchorY = baseY + FLOOR_H * 0.55;
    floorRecords.set(floor.id, {
      floor,
      building,
      baseY,
      color: dept.color,
      // El extremo derecho en pantalla es la esquina (+x, −z); el izquierdo, (−x, +z).
      anchorRight: new THREE.Vector3(wx + FLOOR_W / 2 + 0.2, anchorY, wz - FLOOR_D / 2),
      anchorLeft: new THREE.Vector3(wx - FLOOR_W / 2 - 0.2, anchorY, wz + FLOOR_D / 2),
    });
  }

  function addAgent(parent: THREE.Group, building: Building, floor: Floor, agent: Agent, x: number, i: number): void {
    const texture = agentTexture(agent);
    const anim = ANIMATIONS[agent.state];
    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      alphaTest: 0.5,
      toneMapped: false,
    });
    const sprite = new THREE.Sprite(material);
    sprite.center.set(0.5, 0); // anclaje en los pies
    sprite.scale.set(AGENT_W, AGENT_H, 1);
    sprite.position.set(x, SLAB_T, AGENT_Z);
    sprite.renderOrder = 3;
    parent.add(sprite);
    pickable(sprite, { level: "agent", buildingId: building.id, floorId: floor.id, agentId: agent.id });
    const record: AgentRecord = {
      agent,
      sprite,
      material,
      texture,
      state: agent.state,
      frames: anim.frames,
      fps: anim.fps,
      baseY: SLAB_T,
      phase: i * 0.37 + agent.id.length * 0.11,
      frame: 0,
    };
    agentRecords.set(agent.id, record);
    applyAgentRest(record);
  }

  /** Clon por agente: comparte la imagen en GPU pero tiene su propio offset de frame. */
  function agentTexture(agent: Agent): THREE.Texture {
    const texture = createAgentTexture(agent.sprite.palette, agent.state).clone();
    texture.repeat.set(1 / ANIMATIONS[agent.state].frames, 1);
    texture.offset.set(0, 0);
    return texture;
  }

  /* ---------------- Mobiliario por tipo de piso ---------------- */

  function addFurniture(group: THREE.Group, kind: FloorKind, deptColor: string): void {
    const y0 = SLAB_T;
    switch (kind) {
      case "infra": {
        const rackMat = std("#0F172A", 0.6, 0.3);
        const ledColors = ["#34D399", "#38BDF8", "#34D399", "#FBBF24", "#34D399", "#38BDF8"];
        for (let r = 0; r < 4; r++) {
          const x = -1.45 + r * 0.82;
          box(group, 0.6, 1.0, 0.55, x, y0 + 0.5, -1.0, rackMat);
          for (let l = 0; l < 6; l++) {
            const color = ledColors[(l + r) % ledColors.length] ?? "#34D399";
            box(group, 0.06, 0.04, 0.02, x - 0.18 + (l % 2) * 0.1, y0 + 0.2 + Math.floor(l / 2) * 0.28, -0.72, basic(color), false);
          }
          box(group, 0.44, 0.02, 0.02, x + 0.05, y0 + 0.86, -0.72, basic(deptColor), false);
        }
        // Bandeja de cables.
        box(group, 3.3, 0.05, 0.2, -0.2, y0 + 1.12, -1.05, std("#334155", 0.7, 0.4), false);
        break;
      }
      case "workspace":
      case "marketing":
      case "management": {
        const deskMat = std(kind === "management" ? "#7C4A2D" : "#CBD5E1", 0.75);
        const legMat = std("#334155", 0.6, 0.3);
        const screen = basic(mixHex(deptColor, "#E0F2FE", 0.45));
        const desks = kind === "management" ? [0] : [-1.05, 1.05];
        const width = kind === "management" ? 1.8 : 1.15;
        for (const x of desks) {
          box(group, width, 0.06, 0.6, x, y0 + 0.55, -0.55, deskMat);
          box(group, 0.05, 0.52, 0.5, x - width / 2 + 0.06, y0 + 0.26, -0.55, legMat);
          box(group, 0.05, 0.52, 0.5, x + width / 2 - 0.06, y0 + 0.26, -0.55, legMat);
          // Monitor.
          box(group, 0.06, 0.16, 0.06, x, y0 + 0.66, -0.7, legMat);
          box(group, 0.56, 0.34, 0.05, x, y0 + 0.9, -0.72, std("#0F172A", 0.5));
          box(group, 0.5, 0.28, 0.01, x, y0 + 0.9, -0.69, screen, false);
          // Silla.
          box(group, 0.4, 0.06, 0.4, x, y0 + 0.36, 0.0, std("#1E293B"));
          box(group, 0.4, 0.4, 0.06, x, y0 + 0.6, 0.18, std("#1E293B"));
        }
        if (kind === "marketing") {
          // Panel de campaña en la pared del fondo.
          box(group, 0.9, 0.5, 0.02, 0, y0 + 0.95, -FLOOR_D / 2 + WALL_T + 0.02, basic(mixHex(deptColor, "#FFFFFF", 0.2)), false);
        }
        if (kind === "management") addPlant(group, 1.6, -1.05, 1);
        break;
      }
      case "bar": {
        // Barra + estantería con botellas + taburetes.
        box(group, 3.0, 0.62, 0.5, 0, y0 + 0.31, -0.3, std("#7C4A2D", 0.7));
        box(group, 3.1, 0.06, 0.58, 0, y0 + 0.65, -0.3, std("#A16207", 0.4, 0.1));
        box(group, 3.2, 0.06, 0.3, 0, y0 + 0.75, -1.25, std("#4B5563"));
        const bottleColors = ["#22C55E", "#F59E0B", "#38BDF8", "#EF4444", "#A78BFA", "#FDE68A"];
        for (let i = 0; i < 9; i++) {
          const bottle = new THREE.Mesh(cylinder, std(bottleColors[i % bottleColors.length] ?? "#22C55E", 0.3, 0.1));
          bottle.scale.set(0.1, 0.3, 0.1);
          bottle.position.set(-1.4 + i * 0.35, y0 + 0.93, -1.25);
          bottle.castShadow = true;
          group.add(bottle);
        }
        for (const x of [-1.0, 0, 1.0]) {
          const stool = new THREE.Mesh(cylinder, std("#334155", 0.6, 0.3));
          stool.scale.set(0.3, 0.06, 0.3);
          stool.position.set(x, y0 + 0.45, 0.25);
          group.add(stool);
          box(group, 0.05, 0.42, 0.05, x, y0 + 0.21, 0.25, std("#1F2937"));
        }
        break;
      }
      case "disco": {
        // Pista de baile: 4 materiales que rotan sus colores.
        const palette = ["#E879F9", "#38BDF8", "#FDE047", "#A78BFA"];
        const tileMats = palette.map((c) => new THREE.MeshBasicMaterial({ color: c, toneMapped: false }));
        for (let ix = 0; ix < 5; ix++) {
          for (let iz = 0; iz < 3; iz++) {
            const m = tileMats[(ix + iz) % tileMats.length];
            if (m) box(group, 0.6, 0.02, 0.6, -1.32 + ix * 0.66, y0 + 0.012, -1.0 + iz * 0.66, m, false);
          }
        }
        // Bola de espejos colgada del techo.
        const ball = new THREE.Mesh(
          ballGeometry,
          new THREE.MeshStandardMaterial({ color: "#E5E7EB", metalness: 0.6, roughness: 0.25, flatShading: true, emissive: "#64748B", emissiveIntensity: 0.4 }),
        );
        ball.scale.setScalar(0.42);
        ball.position.set(0, FLOOR_H - 0.42, -0.4);
        ball.castShadow = true;
        group.add(ball);
        box(group, 0.02, 0.2, 0.02, 0, FLOOR_H - 0.1, -0.4, std("#94A3B8"), false);
        // Altavoces.
        box(group, 0.45, 0.8, 0.4, -1.75, y0 + 0.4, -1.1, std("#111827", 0.5));
        box(group, 0.45, 0.8, 0.4, 1.75, y0 + 0.4, -1.1, std("#111827", 0.5));
        let step = -1;
        animated.push({
          update: (t) => {
            ball.rotation.y = t * 0.8;
            const s = Math.floor(t * 2);
            if (s !== step) {
              step = s;
              tileMats.forEach((m, i) => m.color.set(palette[(i + s) % palette.length] ?? "#E879F9"));
            }
          },
          rest: () => {
            ball.rotation.y = 0;
            step = -1;
            tileMats.forEach((m, i) => m.color.set(palette[i] ?? "#E879F9"));
          },
        });
        break;
      }
      case "recreation": {
        box(group, 2.6, 0.02, 1.4, 0, y0 + 0.012, -0.6, std("#166534", 1), false);
        addPlant(group, -1.6, -1.0, 1.1);
        addPlant(group, 1.6, -1.0, 0.9);
        addPlant(group, -0.2, -1.15, 0.75);
        // Banco.
        box(group, 1.4, 0.07, 0.4, 0.6, y0 + 0.4, -0.45, std("#92400E", 0.7));
        box(group, 1.4, 0.3, 0.06, 0.6, y0 + 0.6, -0.65, std("#92400E", 0.7));
        box(group, 0.06, 0.38, 0.36, 0.0, y0 + 0.19, -0.45, std("#1F2937"));
        box(group, 0.06, 0.38, 0.36, 1.2, y0 + 0.19, -0.45, std("#1F2937"));
        break;
      }
    }
  }

  function addPlant(group: THREE.Group, x: number, z: number, size: number): void {
    const pot = new THREE.Mesh(cylinder, std("#9A3412", 0.8));
    pot.scale.set(0.3 * size, 0.3 * size, 0.3 * size);
    pot.position.set(x, SLAB_T + 0.15 * size, z);
    pot.castShadow = true;
    group.add(pot);
    const leaves = new THREE.Mesh(leafGeometry, new THREE.MeshStandardMaterial({ color: "#22C55E", flatShading: true, roughness: 0.8 }));
    leaves.scale.set(0.55 * size, 0.7 * size, 0.55 * size);
    leaves.position.set(x, SLAB_T + 0.55 * size, z);
    leaves.castShadow = true;
    group.add(leaves);
  }

  /* ---------------- Selección: volumen translúcido + chip ---------------- */

  const highlight = new THREE.Group();
  highlight.visible = false;
  const highlightFill = new THREE.MeshBasicMaterial({ color: "#38BDF8", transparent: true, opacity: 0.14, depthWrite: false, toneMapped: false });
  const highlightEdges = new THREE.LineBasicMaterial({ color: "#38BDF8", transparent: true, opacity: 0.95, toneMapped: false });
  const highlightVolume = new THREE.Mesh(unitBox, highlightFill);
  highlightVolume.renderOrder = 1; // antes que los sprites: no los tiñe
  highlight.add(highlightVolume);
  highlight.add(new THREE.LineSegments(edgesGeometry, highlightEdges));
  scene.add(highlight);
  let highlightBaseOpacity = 0.14;

  const agentRingMaterial = new THREE.MeshBasicMaterial({ color: "#FFFFFF", transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false });
  const agentRing = new THREE.Mesh(ringGeometry, agentRingMaterial);
  agentRing.rotation.x = -Math.PI / 2;
  agentRing.visible = false;
  agentRing.renderOrder = 2;
  scene.add(agentRing);

  const chip = document.createElement("div");
  chip.setAttribute("data-testid", "floor-chip");
  chip.style.cssText = [
    "position:absolute",
    "left:0",
    "top:0",
    "display:none",
    "pointer-events:none",
    "z-index:5",
    "padding:5px 9px",
    "background:#0F1A2E",
    "color:#E2E8F0",
    "border:1px solid #38BDF8",
    `font:600 11px/1.3 ${LABEL_FONT}`,
    "text-transform:uppercase",
    "letter-spacing:0.12em",
    "white-space:nowrap",
    "box-shadow:0 4px 14px rgba(0,0,0,0.45)",
    "will-change:transform",
  ].join(";");
  container.appendChild(chip);
  let chipFloor: FloorRecord | null = null;
  let chipWidth = 0;
  let chipX = Number.NaN;
  let chipY = Number.NaN;

  function setSelection(selection: Selection): void {
    currentSelection = selection;
    highlight.visible = false;
    agentRing.visible = false;
    chipFloor = null;
    chip.style.display = "none";

    if (selection.level === "building") {
      const rec = buildingRecords.get(selection.buildingId);
      if (rec) {
        const b = rec.building;
        highlight.position.set(b.position.x, rec.roofTop / 2, b.position.z);
        highlight.scale.set(FLOOR_W + 0.34, rec.roofTop + 0.12, FLOOR_D + 0.34);
        setHighlightColor(b.skin.accentColor, 0.07);
        highlight.visible = true;
      }
    } else if (selection.level === "floor" || selection.level === "agent") {
      const rec = floorRecords.get(selection.floorId);
      if (rec) {
        const b = rec.building;
        highlight.position.set(b.position.x, rec.baseY + FLOOR_H / 2 + 0.02, b.position.z);
        highlight.scale.set(FLOOR_W + 0.22, FLOOR_H + 0.04, FLOOR_D + 0.22);
        setHighlightColor(rec.color, 0.16);
        highlight.visible = true;

        const dept = DEPARTMENTS[rec.floor.kind];
        chip.textContent = `${rec.floor.name} · ${dept.label}`;
        chip.style.borderColor = rec.color;
        chip.style.display = "block";
        chipWidth = chip.offsetWidth;
        chipX = Number.NaN;
        chipY = Number.NaN;
        chipFloor = rec;
      }
      if (selection.level === "agent") {
        const a = agentRecords.get(selection.agentId);
        if (a) {
          a.sprite.getWorldPosition(agentRing.position);
          agentRing.position.y += 0.015;
          agentRingMaterial.color.set(AGENT_STATE_INFO[a.state].color);
          agentRing.visible = true;
        }
      }
    }
    dirty = true;
  }

  function setHighlightColor(color: string, opacity: number): void {
    highlightFill.color.set(color);
    highlightEdges.color.set(color);
    highlightBaseOpacity = opacity;
    highlightFill.opacity = opacity;
  }

  const projected = new THREE.Vector3();
  function updateChip(): void {
    if (!chipFloor) return;
    const w = viewW;
    const h = viewH;
    // Primero a la derecha del edificio; si no cabe, a la izquierda.
    projected.copy(chipFloor.anchorRight).project(camera);
    let x = (projected.x * 0.5 + 0.5) * w + 8;
    let y = (-projected.y * 0.5 + 0.5) * h;
    if (x + chipWidth > w - 8) {
      projected.copy(chipFloor.anchorLeft).project(camera);
      x = (projected.x * 0.5 + 0.5) * w - chipWidth - 8;
      y = (-projected.y * 0.5 + 0.5) * h;
    }
    x = Math.round(Math.max(8, Math.min(w - chipWidth - 8, x)));
    y = Math.round(Math.max(8, Math.min(h - viewportInset - 24, y)));
    if (x !== chipX || y !== chipY) {
      chipX = x;
      chipY = y;
      chip.style.transform = `translate(${x}px, ${y}px) translateY(-50%)`;
    }
  }

  /* ---------------- Encuadre: frustum, zoom, pan, inset ---------------- */

  let viewW = 1;
  let viewH = 1;
  let viewportInset = 0;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let unitsPerPx = 0.02;
  // Caja de la ciudad en espacio de cámara (con margen).
  let boundsMinX = -10;
  let boundsMaxX = 10;
  let boundsMinY = -6;
  let boundsMaxY = 8;

  function computeBounds(): void {
    camera.updateMatrixWorld();
    const inv = camera.matrixWorldInverse;
    const v = new THREE.Vector3();
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of boundsPoints) {
      v.copy(p).applyMatrix4(inv);
      minX = Math.min(minX, v.x);
      maxX = Math.max(maxX, v.x);
      minY = Math.min(minY, v.y);
      maxY = Math.max(maxY, v.y);
    }
    for (const l of boundsLabels) {
      v.copy(l.center).applyMatrix4(inv);
      minX = Math.min(minX, v.x - l.w / 2);
      maxX = Math.max(maxX, v.x + l.w / 2);
      maxY = Math.max(maxY, v.y + l.h);
    }
    if (!Number.isFinite(minX)) {
      minX = -8;
      maxX = 8;
      minY = -5;
      maxY = 7;
    }
    const margin = 0.8;
    boundsMinX = minX - margin;
    boundsMaxX = maxX + margin;
    boundsMinY = minY - margin;
    boundsMaxY = maxY + margin;
  }

  /**
   * Ajusta el frustum para que la ciudad quepa en la zona visible (alto − inset).
   * El zoom se aplica alrededor del centro de la zona visible, no del canvas completo.
   */
  function updateFrustum(): void {
    // Zona útil en píxeles: descuenta el HUD superpuesto (arriba/abajo) y la hoja inferior.
    const compact = viewW <= 860;
    const padX = compact ? 12 : 24;
    const padTop = compact ? HUD_PAD_TOP_COMPACT : HUD_PAD_TOP;
    const padBottom = compact ? HUD_PAD_BOTTOM_COMPACT : HUD_PAD_BOTTOM;
    let rectTop = padTop;
    let rectBottom = viewH - viewportInset - padBottom;
    if (rectBottom - rectTop < viewH * 0.25) {
      // Pantalla muy baja: se renuncia al margen del HUD antes que encoger la ciudad a nada.
      rectTop = 0;
      rectBottom = viewH - viewportInset;
    }
    const availW = Math.max(1, viewW - padX * 2);
    const availH = Math.max(1, rectBottom - rectTop);
    const spanX = boundsMaxX - boundsMinX;
    const spanY = boundsMaxY - boundsMinY;
    unitsPerPx = Math.max(spanX / availW, spanY / availH);
    const u = unitsPerPx;
    const cx = (boundsMinX + boundsMaxX) / 2 + panX;
    const cy = (boundsMinY + boundsMaxY) / 2 + panY;
    // Centro de la zona útil (px desde arriba-izquierda). El frustum se desplaza para que
    // (cx, cy) caiga ahí con cualquier zoom (Three.js aplica el zoom sobre el centro del frustum).
    const rcx = viewW / 2;
    const rcy = (rectTop + rectBottom) / 2;
    const fx = cx - ((rcx - viewW / 2) * u) / zoom;
    const fy = cy + ((rcy - viewH / 2) * u) / zoom;
    const halfW = (viewW * u) / 2;
    const halfH = (viewH * u) / 2;
    camera.left = fx - halfW;
    camera.right = fx + halfW;
    camera.top = fy + halfH;
    camera.bottom = fy - halfH;
    camera.zoom = zoom;
    camera.updateProjectionMatrix();
    chipX = Number.NaN;
    dirty = true;
  }

  function clampPan(): void {
    const limX = (boundsMaxX - boundsMinX) / 2;
    const limY = (boundsMaxY - boundsMinY) / 2;
    panX = Math.max(-limX, Math.min(limX, panX));
    panY = Math.max(-limY, Math.min(limY, panY));
  }

  function resize(): void {
    const rect = container.getBoundingClientRect();
    viewW = Math.max(1, Math.round(rect.width));
    viewH = Math.max(1, Math.round(rect.height));
    renderer.setSize(viewW, viewH);
    if (chipFloor) chipWidth = chip.offsetWidth;
    updateFrustum();
  }

  computeBounds();
  resize();
  let resizePending = false;
  const observer = new ResizeObserver(() => {
    resizePending = true;
  });
  observer.observe(container);

  /* ---------------- Interacción: picking, zoom, pan, cursor ---------------- */

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let cursor = "grab";
  const setCursor = (value: string): void => {
    if (value !== cursor) {
      cursor = value;
      canvas.style.cursor = value;
    }
  };

  function pickAt(clientX: number, clientY: number): PickTarget | null {
    const rect = canvas.getBoundingClientRect();
    ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(pickables, false);
    for (const hit of hits) {
      const target = pickTargets.get(hit.object);
      if (target) return target;
    }
    return null;
  }

  let pointerId: number | null = null;
  let downX = 0;
  let downY = 0;
  let lastX = 0;
  let lastY = 0;
  let dragging = false;
  let hoverPending = false;
  let hoverX = 0;
  let hoverY = 0;

  // Pellizco táctil (dos dedos) = zoom con el mismo clamp que la rueda.
  const touches = new Map<number, { x: number; y: number }>();
  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  const touchDistance = (): number => {
    const [a, b] = [...touches.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType === "touch") {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) {
        // Empieza el pellizco: se cancela el arrastre/click del primer dedo.
        pointerId = null;
        dragging = false;
        pinchStartDist = Math.max(1, touchDistance());
        pinchStartZoom = zoom;
        return;
      }
    }
    if (pointerId !== null || touches.size > 1 || (e.pointerType === "mouse" && e.button !== 0)) return;
    pointerId = e.pointerId;
    downX = lastX = e.clientX;
    downY = lastY = e.clientY;
    dragging = false;
    canvas.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: PointerEvent): void => {
    const touch = touches.get(e.pointerId);
    if (touch) {
      touch.x = e.clientX;
      touch.y = e.clientY;
      if (touches.size === 2) {
        const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, (pinchStartZoom * touchDistance()) / pinchStartDist));
        if (next !== zoom) {
          zoom = next;
          updateFrustum();
        }
        return;
      }
    }
    if (pointerId === e.pointerId) {
      if (!dragging && Math.hypot(e.clientX - downX, e.clientY - downY) > DRAG_THRESHOLD_PX) {
        dragging = true;
        setCursor("grabbing");
      }
      if (dragging) {
        // Arrastrar = desplazar el encuadre (RF-06), en unidades de cámara.
        const k = unitsPerPx / zoom;
        panX -= (e.clientX - lastX) * k;
        panY += (e.clientY - lastY) * k;
        clampPan();
        updateFrustum();
      }
      lastX = e.clientX;
      lastY = e.clientY;
      return;
    }
    if (e.pointerType === "mouse") {
      hoverPending = true;
      hoverX = e.clientX;
      hoverY = e.clientY;
    }
  };

  const onPointerUp = (e: PointerEvent): void => {
    touches.delete(e.pointerId);
    if (pointerId !== e.pointerId) return;
    pointerId = null;
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    const wasDrag = dragging || Math.hypot(e.clientX - downX, e.clientY - downY) > DRAG_THRESHOLD_PX;
    dragging = false;
    setCursor("grab");
    if (wasDrag) return;
    const target = pickAt(e.clientX, e.clientY);
    // Click en el suelo vacío: no cambia la selección.
    if (target) {
      setCursor("pointer");
      options.onSelect(target);
    }
  };

  const onPointerCancel = (e: PointerEvent): void => {
    touches.delete(e.pointerId);
    if (pointerId !== e.pointerId) return;
    pointerId = null;
    dragging = false;
    setCursor("grab");
  };

  const onPointerLeave = (): void => {
    hoverPending = false;
    if (pointerId === null) setCursor("grab");
  };

  const onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zoom * Math.exp(-delta * 0.0015)));
    if (next !== zoom) {
      zoom = next;
      updateFrustum();
    }
  };

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("wheel", onWheel, { passive: false });

  /* ---------------- Animación ---------------- */

  function setAgentFrame(rec: AgentRecord, frame: number): void {
    if (frame === rec.frame) return;
    rec.frame = frame;
    rec.texture.offset.x = frame / rec.frames;
  }

  /** Pose estática (frame 0): el estado se sigue leyendo por dibujo y tinte. */
  function applyAgentRest(rec: AgentRecord): void {
    rec.frame = -1;
    setAgentFrame(rec, 0);
    rec.sprite.position.y = rec.baseY;
    rec.material.opacity = 1;
    if (rec.state === "error") rec.material.color.copy(ERROR_REST_TINT);
    else if (rec.state === "offline") {
      rec.material.color.copy(OFFLINE_TINT);
      rec.material.opacity = 0.85;
    } else rec.material.color.copy(WHITE);
  }

  function animateAgent(rec: AgentRecord, t: number): void {
    const frame = Math.floor(t * rec.fps + rec.phase * rec.frames) % rec.frames;
    setAgentFrame(rec, frame);
    switch (rec.state) {
      case "working":
        rec.sprite.position.y = rec.baseY + Math.abs(Math.sin(t * 9 + rec.phase)) * 0.03;
        break;
      case "thinking":
        rec.sprite.position.y = rec.baseY + Math.sin(t * 2 + rec.phase) * 0.015 + 0.015;
        break;
      case "error":
        rec.material.color.copy(Math.floor(t * 3 + rec.phase) % 2 === 0 ? ERROR_TINT : WHITE);
        break;
      default:
        break;
    }
  }

  function applyRestAll(): void {
    for (const rec of agentRecords.values()) applyAgentRest(rec);
    for (const b of buildingRecords.values()) {
      b.glow.scale.setScalar(1.1);
      b.glowMaterial.opacity = 0.85;
    }
    for (const a of animated) a.rest();
    highlightFill.opacity = highlightBaseOpacity;
    dirty = true;
  }

  // THREE.Clock está obsoleto en r187: basta con performance.now().
  const startTime = performance.now();

  function tick(): void {
    if (disposed) return;
    raf = requestAnimationFrame(tick);
    if (resizePending) {
      resizePending = false;
      resize();
    }
    if (hoverPending && pointerId === null) {
      hoverPending = false;
      setCursor(pickAt(hoverX, hoverY) ? "pointer" : "grab");
    }
    const t = (performance.now() - startTime) / 1000;
    if (!reducedMotion) {
      for (const rec of agentRecords.values()) animateAgent(rec, t);
      for (const b of buildingRecords.values()) {
        const pulse = 0.5 + 0.5 * Math.sin(t * 3 + b.phase);
        b.glow.scale.setScalar(0.9 + pulse * 0.6);
        b.glowMaterial.opacity = 0.45 + pulse * 0.5;
      }
      for (const a of animated) a.update(t);
      if (highlight.visible) highlightFill.opacity = highlightBaseOpacity * (0.75 + 0.25 * Math.sin(t * 3));
      dirty = true;
    }
    if (!dirty) return;
    dirty = false;
    renderer.render(scene, camera);
    updateChip();
    if (firstFrame) {
      firstFrame = false;
      container.dataset["ready"] = "true";
    }
  }

  if (reducedMotion) applyRestAll();
  raf = requestAnimationFrame(tick);

  /* ---------------- Mundo en vivo (Fase 2) ---------------- */

  /**
   * Aplica un mundo nuevo. Si la estructura (edificios, pisos y agentes por id/orden, skins,
   * posiciones) no cambió, actualiza en sitio; si cambió, reconstruye `city` conservando cámara,
   * zoom, desplazamiento y selección (si el elemento seleccionado sigue existiendo).
   */
  function setWorld(next: World): void {
    if (disposed || next === currentWorld) return;
    currentWorld = next;
    const key = worldStructureKey(next);
    if (key === structureKey) {
      updateInPlace(next);
    } else {
      structureKey = key;
      rebuildCity(next);
    }
    // Reaplica la selección con los registros actuales: si el id ya no existe, se quitan chip y resaltado.
    setSelection(currentSelection);
  }

  function updateInPlace(next: World): void {
    let labelResized = false;
    for (const building of next.buildings) {
      const rec = buildingRecords.get(building.id);
      if (!rec) continue;
      if (rec.building.state !== building.state) {
        const color = SERVER_STATE_INFO[building.state].color;
        rec.lamp.color.set(color);
        rec.glowMaterial.color.set(color);
      }
      rec.building = building;
      const labelKey = buildingLabelKey(building);
      if (labelKey !== rec.labelKey) {
        rec.labelKey = labelKey;
        const label = buildingLabelTexture(building);
        rec.labelMaterial.map = label.texture;
        const lw = label.width / LABEL_PX_PER_UNIT;
        const lh = label.height / LABEL_PX_PER_UNIT;
        rec.label.scale.set(lw, lh, 1);
        if (lw !== rec.labelBounds.w || lh !== rec.labelBounds.h) {
          rec.labelBounds.w = lw;
          rec.labelBounds.h = lh;
          labelResized = true;
        }
      }
      for (const floor of building.floors) {
        const fr = floorRecords.get(floor.id);
        if (fr) {
          fr.floor = floor;
          fr.building = building;
        }
        for (const agent of floor.agents) {
          const ar = agentRecords.get(agent.id);
          if (!ar) continue;
          const prev = ar.agent;
          ar.agent = agent;
          if (prev.state === agent.state && prev.sprite.palette === agent.sprite.palette) continue;
          // Nueva hoja de sprites (estado/paleta): el clon anterior se libera; la imagen base sigue en caché.
          const texture = agentTexture(agent);
          ar.texture.dispose();
          ar.material.map = texture;
          ar.texture = texture;
          const anim = ANIMATIONS[agent.state];
          ar.state = agent.state;
          ar.frames = anim.frames;
          ar.fps = anim.fps;
          // Restablece frame, altura y tinte (p. ej. al salir de error); el bucle retoma la animación.
          applyAgentRest(ar);
        }
      }
    }
    if (labelResized) {
      computeBounds();
      clampPan();
      updateFrustum();
    }
    dirty = true;
  }

  function rebuildCity(next: World): void {
    scene.remove(city);
    disposeCity(city);
    city = new THREE.Group();
    scene.add(city);
    pickables.length = 0;
    floorRecords.clear();
    agentRecords.clear();
    buildingRecords.clear();
    animated.length = 0;
    boundsPoints.length = 0;
    boundsLabels.length = 0;
    next.buildings.forEach((building, bIndex) => buildBuilding(building, bIndex));
    if (reducedMotion) applyRestAll();
    // Cámara, zoom y pan se conservan; solo se recalcula la caja de la ciudad.
    computeBounds();
    clampPan();
    updateFrustum();
  }

  /**
   * Libera lo propio de la ciudad anterior: materiales no compartidos y clones de textura de
   * los agentes. Geometrías y texturas cacheadas (ventanas, halo, rótulos) son compartidas.
   */
  function disposeCity(group: THREE.Group): void {
    for (const rec of agentRecords.values()) rec.texture.dispose();
    const materials = new Set<THREE.Material>();
    group.traverse((object) => {
      if (object instanceof THREE.Mesh || object instanceof THREE.LineSegments || object instanceof THREE.Sprite) {
        const mat: THREE.Material | THREE.Material[] = object.material;
        for (const m of Array.isArray(mat) ? mat : [mat]) {
          if (!sharedMaterials.has(m)) materials.add(m);
        }
      }
    });
    for (const m of materials) m.dispose();
  }

  /* ---------------- API pública ---------------- */

  return {
    setWorld,
    setSelection,
    setViewportInset(bottomPx: number) {
      const next = Math.max(0, Math.min(viewH * 0.8, Number.isFinite(bottomPx) ? bottomPx : 0));
      if (next === viewportInset) return;
      viewportInset = next;
      updateFrustum();
    },
    setReducedMotion(reduced: boolean) {
      if (reduced === reducedMotion) return;
      reducedMotion = reduced;
      if (reduced) applyRestAll();
      dirty = true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(raf);
      observer.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("wheel", onWheel);

      const geometries = new Set<THREE.BufferGeometry>([unitBox, cylinder, ballGeometry, leafGeometry, ringGeometry, edgesGeometry]);
      const materials = new Set<THREE.Material>();
      const textures = new Set<THREE.Texture>();
      scene.traverse((object) => {
        if (object instanceof THREE.Mesh || object instanceof THREE.LineSegments || object instanceof THREE.Sprite) {
          geometries.add(object.geometry);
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
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
      for (const tx of textures) tx.dispose();
      clearTextureCache();
      key.shadow.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      chip.remove();
      delete container.dataset["ready"];
    },
  };
}
