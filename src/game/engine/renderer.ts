// Motor base: renderer WebGL (con respaldo sin WebGL), luces y suelo por defecto, y bucle rAF.
import * as THREE from "three";
import type { Rect2 } from "../layout";
import { LABEL_FONT, createGroundTexture } from "../sprites";

export const BACKGROUND = "#0A1120";
/** Desplazamiento del sol respecto a su objetivo (centro de la ciudad): luz de la Fase 1. */
export const SUN_OFFSET = new THREE.Vector3(12, 20, 8);

export interface RendererBundle {
  renderer: THREE.WebGLRenderer;
  canvas: HTMLCanvasElement;
}

/** Crea el renderer y monta el canvas; devuelve null si no hay WebGL. */
export function createRenderer(container: HTMLElement): RendererBundle | null {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  } catch {
    return null;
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
  return { renderer, canvas };
}

/** Mensaje en lugar del canvas cuando no hay WebGL: el inspector sigue siendo la vía completa. */
export function mountNoWebglFallback(container: HTMLElement): HTMLElement {
  const fallback = document.createElement("p");
  fallback.textContent = "WebGL no está disponible: usa el inspector para recorrer la ciudad.";
  fallback.style.cssText = "margin:0;padding:24px;font-family:" + LABEL_FONT + ";color:#E2E8F0;";
  container.appendChild(fallback);
  container.dataset["ready"] = "no-webgl";
  return fallback;
}

/* ------------------------------------------------------------------ */
/* Luces y suelo por defecto (aspecto nocturno de la Fase 1)            */
/* ------------------------------------------------------------------ */

export interface SceneLights {
  /** Luz principal con sombras. Su objetivo (`sun.target`) sigue el centro de la ciudad. */
  sun: THREE.DirectionalLight;
  ambient: THREE.AmbientLight;
  hemisphere: THREE.HemisphereLight;
  /** Contraluz azulado. */
  rim: THREE.DirectionalLight;
}

export function createLights(scene: THREE.Scene): SceneLights {
  const hemisphere = new THREE.HemisphereLight("#9DB8FF", "#0A1120", 1.1);
  const ambient = new THREE.AmbientLight("#334155", 0.6);
  const sun = new THREE.DirectionalLight("#FFE6C4", 2.1);
  sun.position.copy(SUN_OFFSET);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.radius = 4;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.02;
  const shadowCam = sun.shadow.camera;
  shadowCam.left = -16;
  shadowCam.right = 16;
  shadowCam.top = 16;
  shadowCam.bottom = -16;
  shadowCam.near = 1;
  shadowCam.far = 60;
  const rim = new THREE.DirectionalLight("#60A5FA", 0.9);
  rim.position.set(-14, 9, -12);
  scene.add(hemisphere, ambient, sun, sun.target, rim);
  return { sun, ambient, hemisphere, rim };
}

/**
 * Centra el sol en la ciudad y ajusta la cámara de sombras a su tamaño
 * (con 10 edificios la caja fija de ±16 de la Fase 1 cortaba sombras).
 */
export function fitSunToCity(sun: THREE.DirectionalLight, bounds: Rect2, maxHeight: number): void {
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  sun.target.position.set(cx, 0, cz);
  sun.position.set(cx + SUN_OFFSET.x, SUN_OFFSET.y, cz + SUN_OFFSET.z);
  sun.target.updateMatrixWorld();
  const radius = Math.hypot(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ) / 2 + maxHeight * 0.6 + 3;
  const half = Math.max(16, radius);
  const cam = sun.shadow.camera;
  cam.left = -half;
  cam.right = half;
  cam.top = half;
  cam.bottom = -half;
  cam.far = Math.max(60, SUN_OFFSET.length() + half * 2);
  cam.updateProjectionMatrix();
}

/** Suelo nocturno con rejilla (160×160). Los módulos pueden ocultarlo o sustituirlo. */
export function createDefaultGround(): THREE.Mesh {
  const size = 160;
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(size, size),
    new THREE.MeshStandardMaterial({ map: createGroundTexture(size / 2), roughness: 1, metalness: 0 }),
  );
  ground.name = "default-ground";
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  return ground;
}

/* ------------------------------------------------------------------ */
/* Bucle                                                                */
/* ------------------------------------------------------------------ */

/**
 * Bucle rAF con delta acotado a 0,5 s (una pestaña en segundo plano no produce saltos enormes;
 * con frames lentos —GPU por software— las transiciones siguen el reloj real).
 */
export class FrameLoop {
  private raf = 0;
  private last = 0;
  private running = false;
  // THREE.Clock está obsoleto en r187: basta con performance.now().
  private readonly start = performance.now();

  constructor(private readonly tick: (dt: number, elapsed: number) => void) {}

  run(): void {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  private readonly frame = (now: number): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.frame);
    const dt = Math.min(0.5, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    this.tick(dt, (now - this.start) / 1000);
  };
}
