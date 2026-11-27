// Ciclo día/noche aplicado a la escena (S9): hora según el modo (auto = reloj local, cycle =
// un día en 120 s, day/night fijos), transiciones suaves entre modos (instantáneas con
// movimiento reducido), luces del núcleo (sol con arco, temperatura de color, hemisférica,
// ambiente, contraluz), cielo y niebla, y brillo de las ventanas de los edificios servidores.
// El sol solo se mueve cuando su dirección cambia más de 1°: el núcleo rehace el mapa de sombras
// cuando el sol se mueve, así que nunca se recalcula en cada frame.
import * as THREE from "three";
import type { DayNightMode } from "../../lib/types";
import { SUN_OFFSET } from "../engine/renderer";
import type { SceneContext, SkyColors } from "../modules";
import {
  angleBetween,
  createSunState,
  easeInOut,
  forwardHours,
  localHoursFromEpoch,
  sunStateInto,
  targetHours,
  wrapHours,
  type ModeClock,
  type SunState,
  type Vec3Like,
} from "./daynight";

/** Umbral de giro del sol para moverlo (y rehacer las sombras). */
const SUN_STEP_RAD = (1 * Math.PI) / 180;
/** Brillo de las ventanas de los servidores de día respecto a la noche (el original). */
const DAY_WINDOW_FACTOR = 0.35;
/** Se vuelve a leer la zona horaria cada minuto (cambios de horario de verano). */
const TZ_REFRESH_S = 60;
/** Con movimiento reducido, el modo auto solo se actualiza una vez por minuto (a saltos). */
const REDUCED_AUTO_STEP_S = 60;

interface EmissiveTarget {
  material: THREE.MeshStandardMaterial | THREE.MeshLambertMaterial | THREE.MeshPhongMaterial;
  base: THREE.Color;
}

function hasEmissive(m: THREE.Material): m is THREE.MeshStandardMaterial | THREE.MeshLambertMaterial | THREE.MeshPhongMaterial {
  return m instanceof THREE.MeshStandardMaterial || m instanceof THREE.MeshLambertMaterial || m instanceof THREE.MeshPhongMaterial;
}

export class DayNightController {
  readonly state: SunState = createSunState();
  private mode: DayNightMode = "auto";
  private hours = Number.NaN;
  private transition: { from: number; startedAt: number; duration: number } | null = null;
  private readonly clock: ModeClock = { localHours: 0, cycleStartHour: 0, cycleSeconds: 0, reducedMotion: false };
  private cycleStartedAt = 0;
  private tzOffset = new Date().getTimezoneOffset();
  private tzCheckedAt = 0;
  private lastAutoStep = Number.NEGATIVE_INFINITY;
  private readonly appliedKey: Vec3Like = { x: Number.NaN, y: 0, z: 0 };
  private lastSky = -1;
  private lastWindow = -1;
  private readonly sky: SkyColors = { background: 0, fog: 0 };
  private readonly windows: EmissiveTarget[] = [];
  private scanPending = true;
  private sunDistance = SUN_OFFSET.length();
  private readonly tmp = new THREE.Vector3();
  private elapsed = 0;

  constructor(private readonly ctx: SceneContext) {}

  get nightFactor(): number {
    return this.state.nightFactor;
  }

  get currentMode(): DayNightMode {
    return this.mode;
  }

  /** Cambio de modo: transición hacia delante en el tiempo (día → noche pasa por el atardecer). */
  setMode(mode: DayNightMode): void {
    if (mode === this.mode && !Number.isNaN(this.hours)) return;
    const previous = this.hours;
    this.mode = mode;
    if (mode === "cycle") {
      // El ciclo arranca en la hora que se ve: sin saltos.
      this.clock.cycleStartHour = Number.isNaN(previous) ? 9 : previous;
      this.cycleStartedAt = this.elapsed;
    }
    if (!Number.isNaN(previous) && !this.ctx.reducedMotion()) {
      // Reloj real (no el paso de simulación acotado): dura lo mismo aunque haya pocos fps.
      const span = forwardHours(previous, this.target());
      this.transition = span > 0.02 ? { from: previous, startedAt: this.elapsed, duration: Math.min(3, 1.2 + (span / 24) * 2.4) } : null;
    } else {
      this.transition = null;
    }
  }

  /** Tras una reconstrucción del núcleo: el sol volvió a su sitio y hay materiales nuevos. */
  onRebuild(): void {
    this.scanPending = true;
    this.appliedKey.x = Number.NaN;
    this.lastWindow = -1;
    const cam = this.ctx.lights.sun.shadow.camera;
    // fitSunToCity ajusta la caja de sombras al tamaño de la ciudad; el sol se aleja lo bastante
    // para que todo quede delante del plano cercano desde cualquier dirección del arco.
    const half = Math.max(16, cam.right);
    this.sunDistance = Math.max(SUN_OFFSET.length(), half + 6);
    cam.near = 0.5;
    cam.far = this.sunDistance + half + this.ctx.layout.maxHeight + 12;
    cam.updateProjectionMatrix();
  }

  private target(): number {
    return targetHours(this.mode, this.clock);
  }

  private refreshClock(elapsed: number, reduced: boolean): void {
    this.elapsed = elapsed;
    if (elapsed - this.tzCheckedAt > TZ_REFRESH_S) {
      this.tzCheckedAt = elapsed;
      this.tzOffset = new Date().getTimezoneOffset();
    }
    // Con movimiento reducido la hora local avanza a saltos de un minuto.
    if (!reduced || elapsed - this.lastAutoStep >= REDUCED_AUTO_STEP_S || Number.isNaN(this.hours)) {
      this.lastAutoStep = elapsed;
      this.clock.localHours = localHoursFromEpoch(Date.now(), this.tzOffset);
    }
    this.clock.cycleSeconds = elapsed - this.cycleStartedAt;
    this.clock.reducedMotion = reduced;
  }

  /**
   * Avanza la hora y aplica la iluminación. Devuelve true si cambió algo visible (con movimiento
   * reducido hay que pedir un render).
   */
  update(elapsed: number): boolean {
    const reduced = this.ctx.reducedMotion();
    this.refreshClock(elapsed, reduced);
    let next = this.target();
    if (this.transition) {
      if (reduced) {
        this.transition = null;
      } else {
        const tr = this.transition;
        const t = elapsed - tr.startedAt;
        const k = easeInOut(t / tr.duration);
        next = wrapHours(tr.from + forwardHours(tr.from, next) * k);
        if (t >= tr.duration) this.transition = null;
      }
    }
    const changed = Number.isNaN(this.hours) || Math.abs(next - this.hours) > 1e-5 || this.scanPending;
    if (!changed) return false;
    this.hours = next;
    this.apply();
    return true;
  }

  private apply(): void {
    const ctx = this.ctx;
    const st = sunStateInto(this.hours, this.state);
    const { sun, hemisphere, ambient, rim } = ctx.lights;
    sun.color.setHex(st.keyColor);
    sun.intensity = st.keyIntensity;
    hemisphere.color.setHex(st.hemiSky);
    hemisphere.groundColor.setHex(st.hemiGround);
    hemisphere.intensity = st.hemiIntensity;
    ambient.color.setHex(st.ambientColor);
    ambient.intensity = st.ambientIntensity;
    rim.color.setHex(st.rimColor);
    rim.intensity = st.rimIntensity;

    // Sol: solo si giró más de 1° (el núcleo rehace las sombras al moverlo).
    if (Number.isNaN(this.appliedKey.x) || angleBetween(this.appliedKey, st.keyDir) > SUN_STEP_RAD) {
      this.appliedKey.x = st.keyDir.x;
      this.appliedKey.y = st.keyDir.y;
      this.appliedKey.z = st.keyDir.z;
      this.tmp.set(st.keyDir.x, st.keyDir.y, st.keyDir.z).multiplyScalar(this.sunDistance);
      sun.position.copy(sun.target.position).add(this.tmp);
      sun.updateMatrixWorld();
      ctx.requestShadowUpdate();
    }

    if (st.skyColor !== this.lastSky) {
      this.lastSky = st.skyColor;
      this.sky.background = st.skyColor;
      this.sky.fog = st.skyColor;
      ctx.setSkyColors(this.sky);
    }

    if (this.scanPending) this.scanWindows();
    const k = DAY_WINDOW_FACTOR + (1 - DAY_WINDOW_FACTOR) * st.nightFactor;
    if (Math.abs(k - this.lastWindow) > 0.002) {
      this.lastWindow = k;
      for (let i = 0; i < this.windows.length; i++) {
        const w = this.windows[i];
        if (w) w.material.emissive.copy(w.base).multiplyScalar(k);
      }
    }
  }

  /**
   * Ventanas y luces de los edificios servidores: materiales con mapa emisivo o color emisivo.
   * Se escala el color emisivo (no la intensidad, que la usa la atenuación del foco del núcleo).
   * Un material con `userData.cityKeepEmissive = true` queda fuera (p. ej. si otro módulo lo anima).
   */
  private scanWindows(): void {
    this.scanPending = false;
    this.windows.length = 0;
    const seen = new Set<THREE.Material>();
    this.ctx.groups.buildings.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const mat: THREE.Material | THREE.Material[] = object.material;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        if (seen.has(m) || !hasEmissive(m)) continue;
        seen.add(m);
        if (m.userData["cityKeepEmissive"] === true) continue;
        const stored: unknown = m.userData["cityEmissiveBase"];
        if (typeof stored !== "number") {
          if (m.emissiveMap === null && m.emissive.getHex() === 0) continue;
          m.userData["cityEmissiveBase"] = m.emissive.getHex();
        }
        const baseHex = m.userData["cityEmissiveBase"];
        this.windows.push({ material: m, base: new THREE.Color(typeof baseHex === "number" ? baseHex : 0xffffff) });
      }
    });
  }

  /** Deja ventanas, sol y cielo como estaban (al desmontar el módulo). */
  restore(defaults: { sky: number; sunColor: THREE.Color; sunIntensity: number }): void {
    for (const w of this.windows) w.material.emissive.copy(w.base);
    this.windows.length = 0;
    const { sun } = this.ctx.lights;
    sun.color.copy(defaults.sunColor);
    sun.intensity = defaults.sunIntensity;
    this.sky.background = defaults.sky;
    this.sky.fog = defaults.sky;
    this.ctx.setSkyColors(this.sky);
  }
}
