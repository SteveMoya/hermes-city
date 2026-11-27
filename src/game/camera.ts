// Cámara ortográfica orbital: gira alrededor del eje Y del centro de la vista manteniendo la
// elevación de ~19° (lección de la Fase 1: más alta, el forjado superior tapa a los agentes).
// Encuadre según el HUD, paneo, zoom, foco en un piso y transiciones amortiguadas.
import * as THREE from "three";

/** Elevación de la Fase 1: cámara en (17, 11.5, 17) mirando a (0, 3.2, 0). No subir. */
export const CAMERA_ELEVATION = Math.atan2(11.5 - 3.2, Math.hypot(17, 17));
/** Acimut inicial: la cámara mira desde +x/+z (fachadas abiertas de los pisos). */
export const DEFAULT_AZIMUTH = Math.PI / 4;
const BASE_DISTANCE = Math.hypot(17, 11.5 - 3.2, 17);
/**
 * Holgura extra de la cámara a lo largo de su eje. La proyección es ortográfica, así que alejarla
 * no cambia lo que se ve: solo evita que el plano cercano corte el entorno (manzanas, parque…)
 * que se extiende por detrás de la posición de la cámara al alejar el zoom o desplazar la vista.
 */
const NEAR_PLANE_CLEARANCE = 140;
export const ZOOM_MIN = 0.72;
const ZOOM_MAX_BASE = 1.9;
/** El piso enfocado ocupa ~60 % de la zona útil. */
const FOCUS_FILL = 0.6;
/** Velocidad de la amortiguación (1/s). */
const DAMPING = 8;
const EPS_ANGLE = 1e-4;
const EPS_POS = 1e-4;
const EPS_ZOOM = 1e-4;

// Márgenes (px CSS) que ocupa el HUD superpuesto: marca/contadores arriba, leyenda/hint abajo.
const HUD_PAD_TOP = 96;
const HUD_PAD_BOTTOM = 64;
const HUD_PAD_TOP_COMPACT = 136;
const HUD_PAD_BOTTOM_COMPACT = 84;
const COMPACT_MAX_WIDTH = 860;
const BOUNDS_MARGIN = 0.8;

export interface LabelBounds {
  center: THREE.Vector3;
  /** Ancho y alto en unidades de mundo (el rótulo es un sprite alineado con la pantalla). */
  w: number;
  h: number;
}

/** Caja (mundo) de un piso enfocado. */
export interface FocusBox {
  center: THREE.Vector3;
  min: THREE.Vector3;
  max: THREE.Vector3;
}

export interface ViewRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Normaliza un ángulo a (−π, π]. */
export function wrapAngle(a: number): number {
  const t = (a + Math.PI) % (Math.PI * 2);
  return (t < 0 ? t + Math.PI * 2 : t) - Math.PI;
}

/** Ejes de la cámara para un acimut: derecha, arriba y atrás (hacia la cámara). */
function basisFor(azimuth: number, right: THREE.Vector3, up: THREE.Vector3, back: THREE.Vector3): void {
  const s = Math.sin(azimuth);
  const c = Math.cos(azimuth);
  const se = Math.sin(CAMERA_ELEVATION);
  const ce = Math.cos(CAMERA_ELEVATION);
  back.set(ce * s, se, ce * c);
  right.set(c, 0, -s);
  up.set(-se * s, ce, -se * c);
}

const tmpCorner = new THREE.Vector3();

export class CameraRig {
  readonly camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 200);
  /** Movimiento reducido: las transiciones son instantáneas. */
  reducedMotion = false;

  private azimuth = DEFAULT_AZIMUTH;
  private azimuthGoal = DEFAULT_AZIMUTH;
  private readonly center = new THREE.Vector3();
  private readonly centerGoal = new THREE.Vector3();
  private zoom = 1;
  private zoomGoal = 1;
  private zoomMax = ZOOM_MAX_BASE;
  private distance = BASE_DISTANCE;

  private viewW = 1;
  private viewH = 1;
  private inset = 0;
  private readonly rect: ViewRect = { left: 0, top: 0, right: 1, bottom: 1 };
  /** Unidades de mundo por píxel a zoom 1 (la ciudad cabe en el ángulo inicial). */
  private unitsPerPx = 0.02;
  /** Centro del encuadre de referencia (vista inicial). */
  private readonly home = new THREE.Vector3();
  private readonly prevHome = new THREE.Vector3();
  private initialized = false;

  private points: readonly THREE.Vector3[] = [];
  private labels: readonly LabelBounds[] = [];
  /** Caja de la ciudad en espacio de cámara para `boundsAzimuth` (pan acotado). */
  private boundsAzimuth = Number.NaN;
  private bMinX = -10;
  private bMaxX = 10;
  private bMinY = -6;
  private bMaxY = 8;

  private readonly right = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly back = new THREE.Vector3();
  private readonly tRight = new THREE.Vector3();
  private readonly tUp = new THREE.Vector3();
  private readonly tBack = new THREE.Vector3();

  private saved: { center: THREE.Vector3; zoom: number } | null = null;
  private focusBox: FocusBox | null = null;
  private poseDirty = true;
  private projectionDirty = true;

  constructor() {
    basisFor(this.azimuth, this.right, this.up, this.back);
  }

  /* ---------------- Consulta ---------------- */

  /** Acimut actual normalizado a [0, 2π). */
  get angle(): number {
    const a = this.azimuth % (Math.PI * 2);
    return a < 0 ? a + Math.PI * 2 : a;
  }

  /** Acimut actual sin normalizar (para el cálculo de caras visibles). */
  get rawAzimuth(): number {
    return this.azimuth;
  }

  get currentZoom(): number {
    return this.zoom;
  }

  get cameraDistance(): number {
    return this.distance;
  }

  get isFocused(): boolean {
    return this.focusBox !== null;
  }

  /** Zona útil del canvas (descontados HUD y hoja inferior), en px CSS. Objeto compartido: no mutar. */
  visibleRect(): Readonly<ViewRect> {
    return this.rect;
  }

  private updateRect(): void {
    const compact = this.viewW <= COMPACT_MAX_WIDTH;
    const padX = compact ? 12 : 24;
    let top = compact ? HUD_PAD_TOP_COMPACT : HUD_PAD_TOP;
    let bottom = this.viewH - this.inset - (compact ? HUD_PAD_BOTTOM_COMPACT : HUD_PAD_BOTTOM);
    if (bottom - top < this.viewH * 0.25) {
      // Pantalla muy baja: se renuncia al margen del HUD antes que encoger la ciudad a nada.
      top = 0;
      bottom = this.viewH - this.inset;
    }
    this.rect.left = padX;
    this.rect.top = top;
    this.rect.right = this.viewW - padX;
    this.rect.bottom = Math.max(top + 1, bottom);
  }

  get width(): number {
    return this.viewW;
  }

  get height(): number {
    return this.viewH;
  }

  get bottomInset(): number {
    return this.inset;
  }

  /* ---------------- Configuración ---------------- */

  setViewport(width: number, height: number): void {
    this.viewW = Math.max(1, width);
    this.viewH = Math.max(1, height);
    this.refit();
  }

  setInset(bottomPx: number): void {
    const next = Math.max(0, Math.min(this.viewH * 0.8, Number.isFinite(bottomPx) ? bottomPx : 0));
    if (next === this.inset) return;
    this.inset = next;
    this.refit();
  }

  /**
   * Puntos y rótulos que deben caber en el encuadre (mundo). `cityRadius` ajusta la distancia
   * de la cámara para que una ciudad grande no quede recortada por el plano cercano.
   */
  setBounds(points: readonly THREE.Vector3[], labels: readonly LabelBounds[], cityRadius: number): void {
    this.points = points;
    this.labels = labels;
    this.distance = Math.max(BASE_DISTANCE, cityRadius + 8) + NEAR_PLANE_CLEARANCE;
    // El plano lejano cubre la ciudad y el entorno al otro lado del centro (con margen).
    this.camera.near = 1;
    this.camera.far = this.distance + cityRadius + NEAR_PLANE_CLEARANCE + 60;
    this.refit();
  }

  /** Recalcula el encuadre de referencia (zoom 1) tras cambios de tamaño, inset o ciudad. */
  private refit(): void {
    this.updateRect();
    const rect = this.rect;
    const availW = Math.max(1, rect.right - rect.left);
    const availH = Math.max(1, rect.bottom - rect.top);
    // Encuadre de referencia siempre en el acimut inicial: girar no cambia la escala.
    basisFor(DEFAULT_AZIMUTH, this.tRight, this.tUp, this.tBack);
    const b = this.measure(this.tRight, this.tUp);
    this.unitsPerPx = Math.max((b.maxX - b.minX) / availW, (b.maxY - b.minY) / availH, 1e-4);
    // Pivote a media altura de la ciudad: se gira alrededor de lo que se ve en el centro.
    let maxY = 0;
    for (const p of this.points) maxY = Math.max(maxY, p.y);
    this.prevHome.copy(this.home);
    this.cameraToWorld((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, maxY * 0.45, this.tRight, this.tUp, this.tBack, this.home);

    if (!this.initialized) {
      this.initialized = true;
      this.center.copy(this.home);
      this.centerGoal.copy(this.home);
    } else if (!this.focusBox && !this.saved && this.centerGoal.distanceToSquared(this.prevHome) < 1e-6) {
      // Sin paneo del usuario: la vista sigue al encuadre de referencia (p. ej. tras reconstruir).
      const atRest = this.center.distanceToSquared(this.prevHome) < 1e-6;
      this.centerGoal.copy(this.home);
      if (atRest) this.center.copy(this.home);
    } else if (this.saved && this.saved.center.distanceToSquared(this.prevHome) < 1e-6) {
      this.saved.center.copy(this.home);
    }
    if (this.focusBox) this.zoomGoal = this.focusZoom(this.focusBox);
    this.boundsAzimuth = Number.NaN;
    this.clampGoal();
    this.poseDirty = true;
    this.projectionDirty = true;
  }

  /** Caja de puntos + rótulos en el espacio de cámara de la base dada (con margen). */
  private measure(right: THREE.Vector3, up: THREE.Vector3): { minX: number; maxX: number; minY: number; maxY: number } {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of this.points) {
      const x = p.dot(right);
      const y = p.dot(up);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    for (const l of this.labels) {
      const x = l.center.dot(right);
      const y = l.center.dot(up);
      minX = Math.min(minX, x - l.w / 2);
      maxX = Math.max(maxX, x + l.w / 2);
      maxY = Math.max(maxY, y + l.h);
    }
    if (!Number.isFinite(minX)) return { minX: -8, maxX: 8, minY: -5, maxY: 7 };
    return { minX: minX - BOUNDS_MARGIN, maxX: maxX + BOUNDS_MARGIN, minY: minY - BOUNDS_MARGIN, maxY: maxY + BOUNDS_MARGIN };
  }

  /** Punto del mundo a la altura `y` cuyo espacio de cámara es (cx, cy). */
  private cameraToWorld(
    cx: number,
    cy: number,
    y: number,
    right: THREE.Vector3,
    up: THREE.Vector3,
    back: THREE.Vector3,
    out: THREE.Vector3,
  ): THREE.Vector3 {
    const se = Math.sin(CAMERA_ELEVATION);
    const ce = Math.cos(CAMERA_ELEVATION);
    const s = (y - cy * ce) / se;
    return out.set(0, 0, 0).addScaledVector(right, cx).addScaledVector(up, cy).addScaledVector(back, s);
  }

  /* ---------------- Gestos ---------------- */

  /** Desplaza la vista en píxeles de pantalla (arrastrar). Instantáneo. */
  pan(dxPx: number, dyPx: number): void {
    const k = this.unitsPerPx / this.zoom;
    const dX = -dxPx * k;
    const dY = dyPx * k;
    // Se mueve en el plano horizontal del centro: la altura del pivote no cambia.
    const s = Math.sin(this.azimuth);
    const c = Math.cos(this.azimuth);
    const se = Math.sin(CAMERA_ELEVATION);
    this.centerGoal.addScaledVector(this.right, dX);
    this.centerGoal.x -= (s * dY) / se;
    this.centerGoal.z -= (c * dY) / se;
    this.clampGoal();
    this.center.copy(this.centerGoal);
    this.poseDirty = true;
  }

  /** Gira (radianes, positivo = antihorario visto desde arriba), con amortiguación. */
  rotateBy(radians: number): void {
    if (!Number.isFinite(radians) || radians === 0) return;
    this.azimuthGoal += radians;
    this.poseDirty = true;
  }

  /** Zoom multiplicativo alrededor del centro de la zona útil. Instantáneo. */
  zoomBy(factor: number): void {
    this.setZoom(this.zoomGoal * factor);
  }

  setZoom(value: number): void {
    const next = Math.max(ZOOM_MIN, Math.min(this.zoomMax, value));
    if (next === this.zoom && next === this.zoomGoal) return;
    this.zoom = next;
    this.zoomGoal = next;
    this.projectionDirty = true;
  }

  /** Encuadra un piso: centro en el piso y zoom para que ocupe ~60 % de la vista. */
  focus(box: FocusBox): void {
    if (!this.saved) this.saved = { center: this.centerGoal.clone(), zoom: this.zoomGoal };
    this.focusBox = box;
    this.centerGoal.copy(box.center);
    this.zoomGoal = this.focusZoom(box);
    this.poseDirty = true;
  }

  /** Sale del foco y vuelve al encuadre anterior (si lo hay). */
  unfocus(): void {
    this.focusBox = null;
    if (!this.saved) return;
    this.centerGoal.copy(this.saved.center);
    this.zoomGoal = this.saved.zoom;
    this.saved = null;
    this.clampGoal();
    this.poseDirty = true;
  }

  /** Vista inicial: ángulo, zoom y encuadre de referencia. Olvida el encuadre guardado del foco. */
  resetView(): void {
    this.saved = null;
    this.focusBox = null;
    this.azimuthGoal = this.azimuth + wrapAngle(DEFAULT_AZIMUTH - this.azimuth);
    this.centerGoal.copy(this.home);
    this.zoomGoal = 1;
    this.poseDirty = true;
  }

  private focusZoom(box: FocusBox): number {
    const rect = this.visibleRect();
    const availW = Math.max(1, rect.right - rect.left);
    const availH = Math.max(1, rect.bottom - rect.top);
    basisFor(this.azimuthGoal, this.tRight, this.tUp, this.tBack);
    let halfX = 0;
    let halfY = 0;
    for (let i = 0; i < 8; i++) {
      tmpCorner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      tmpCorner.sub(box.center);
      halfX = Math.max(halfX, Math.abs(tmpCorner.dot(this.tRight)));
      halfY = Math.max(halfY, Math.abs(tmpCorner.dot(this.tUp)));
    }
    const needed = Math.max((2 * halfX) / (availW * FOCUS_FILL), (2 * halfY) / (availH * FOCUS_FILL), 1e-4);
    const zoom = Math.max(1, this.unitsPerPx / needed);
    // El zoom manual puede llegar algo más allá del foco.
    this.zoomMax = Math.max(ZOOM_MAX_BASE, zoom * 1.4);
    return zoom;
  }

  /** Acota el centro objetivo a la caja de la ciudad en el ángulo actual (como el pan de la Fase 1). */
  private clampGoal(): void {
    if (this.focusBox) return;
    if (this.boundsAzimuth !== this.azimuth) {
      const b = this.measure(this.right, this.up);
      this.bMinX = b.minX;
      this.bMaxX = b.maxX;
      this.bMinY = b.minY;
      this.bMaxY = b.maxY;
      this.boundsAzimuth = this.azimuth;
    }
    const tx = this.centerGoal.dot(this.right);
    const ty = this.centerGoal.dot(this.up);
    const cx = Math.max(this.bMinX, Math.min(this.bMaxX, tx));
    const cy = Math.max(this.bMinY, Math.min(this.bMaxY, ty));
    if (cx === tx && cy === ty) return;
    this.cameraToWorld(cx, cy, this.centerGoal.y, this.right, this.up, this.back, this.centerGoal);
  }

  /* ---------------- Frame ---------------- */

  /** Avanza las transiciones; devuelve true si la cámara cambió (hay que renderizar). */
  update(dt: number): boolean {
    const snap = this.reducedMotion;
    const a = snap ? 1 : 1 - Math.exp(-dt * DAMPING);
    let changed = false;

    const dAz = this.azimuthGoal - this.azimuth;
    if (dAz !== 0) {
      this.azimuth = snap || Math.abs(dAz) < EPS_ANGLE ? this.azimuthGoal : this.azimuth + dAz * a;
      basisFor(this.azimuth, this.right, this.up, this.back);
      this.poseDirty = true;
    }
    const d2 = this.center.distanceToSquared(this.centerGoal);
    if (d2 > 0) {
      if (snap || d2 < EPS_POS * EPS_POS) this.center.copy(this.centerGoal);
      else this.center.lerp(this.centerGoal, a);
      this.poseDirty = true;
    }
    const dZ = this.zoomGoal - this.zoom;
    if (dZ !== 0) {
      this.zoom = snap || Math.abs(dZ) < EPS_ZOOM ? this.zoomGoal : this.zoom + dZ * a;
      this.projectionDirty = true;
    }
    if (this.poseDirty) {
      this.poseDirty = false;
      this.camera.position.copy(this.center).addScaledVector(this.back, this.distance);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(this.center);
      this.camera.updateMatrixWorld();
      changed = true;
    }
    if (this.projectionDirty) {
      this.projectionDirty = false;
      this.applyProjection();
      changed = true;
    }
    return changed;
  }

  /** True mientras queda alguna transición en curso. */
  get animating(): boolean {
    return this.azimuth !== this.azimuthGoal || this.zoom !== this.zoomGoal || !this.center.equals(this.centerGoal);
  }

  /**
   * Frustum: la ciudad cabe en la zona útil (alto − HUD − inset) y el centro de la vista cae en el
   * centro de esa zona con cualquier zoom (Three.js aplica el zoom sobre el centro del frustum).
   */
  private applyProjection(): void {
    const rect = this.visibleRect();
    const u = this.unitsPerPx;
    const rcx = (rect.left + rect.right) / 2;
    const rcy = (rect.top + rect.bottom) / 2;
    const fx = -((rcx - this.viewW / 2) * u) / this.zoom;
    const fy = ((rcy - this.viewH / 2) * u) / this.zoom;
    const halfW = (this.viewW * u) / 2;
    const halfH = (this.viewH * u) / 2;
    const cam = this.camera;
    cam.left = fx - halfW;
    cam.right = fx + halfW;
    cam.top = fy + halfH;
    cam.bottom = fy - halfH;
    cam.zoom = this.zoom;
    cam.updateProjectionMatrix();
  }
}
