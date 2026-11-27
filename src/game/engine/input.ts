// Entrada del canvas: click/arrastre (paneo), botón derecho o Shift+arrastre (giro), rueda
// (zoom), pellizco + giro con dos dedos, y teclas Q/E (giro) cuando no se está escribiendo.
// No conoce Three.js: traduce gestos a llamadas del controlador.

const DRAG_THRESHOLD_PX = 5;
/** Radianes por píxel al girar arrastrando (≈ 360° en ~785 px). */
const ROTATE_PER_PX = 0.008;
/** Paso de las teclas Q/E. */
export const KEY_ROTATE_STEP = Math.PI / 2;
/** Zona muerta del giro con dos dedos (evita girar al pellizcar). */
const TWIST_DEADZONE = 0.12;

export interface InputController {
  pan(dxPx: number, dyPx: number): void;
  /** Giro incremental (radianes, positivo = antihorario visto desde arriba). */
  rotate(radians: number): void;
  zoomBy(factor: number): void;
  setZoom(value: number): void;
  getZoom(): number;
  click(clientX: number, clientY: number): boolean;
  /** true si hay algo seleccionable bajo el puntero. */
  hoverTest(clientX: number, clientY: number): boolean;
}

interface TouchPoint {
  x: number;
  y: number;
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export class CanvasInput {
  private pointerId: number | null = null;
  private mode: "pan" | "rotate" = "pan";
  private rightButton = false;
  private downX = 0;
  private downY = 0;
  private lastX = 0;
  private lastY = 0;
  private dragging = false;
  private hoverPending = false;
  private hoverX = 0;
  private hoverY = 0;
  private cursor = "grab";

  private readonly touches = new Map<number, TouchPoint>();
  private pinchStartDist = 0;
  private pinchStartZoom = 1;
  private twistLast = 0;
  private twistAccum = 0;
  private twisting = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly controller: InputController,
    /** false = solo cámara: sin hover ni click de selección (vista pública). */
    private readonly interactive = true,
  ) {
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerCancel);
    canvas.addEventListener("pointerleave", this.onPointerLeave);
    canvas.addEventListener("wheel", this.onWheel, { passive: false });
    canvas.addEventListener("contextmenu", this.onContextMenu);
    window.addEventListener("keydown", this.onKeyDown);
  }

  /** Procesa el hover pendiente (una vez por frame como mucho). */
  flushHover(): void {
    if (!this.interactive || !this.hoverPending || this.pointerId !== null) return;
    this.hoverPending = false;
    this.setCursor(this.controller.hoverTest(this.hoverX, this.hoverY) ? "pointer" : "grab");
  }

  dispose(): void {
    const c = this.canvas;
    c.removeEventListener("pointerdown", this.onPointerDown);
    c.removeEventListener("pointermove", this.onPointerMove);
    c.removeEventListener("pointerup", this.onPointerUp);
    c.removeEventListener("pointercancel", this.onPointerCancel);
    c.removeEventListener("pointerleave", this.onPointerLeave);
    c.removeEventListener("wheel", this.onWheel);
    c.removeEventListener("contextmenu", this.onContextMenu);
    window.removeEventListener("keydown", this.onKeyDown);
  }

  private setCursor(value: string): void {
    if (value === this.cursor) return;
    this.cursor = value;
    this.canvas.style.cursor = value;
  }

  /** Distancia y ángulo entre los dos primeros dedos. */
  private twoFingers(): { dist: number; angle: number } | null {
    let a: TouchPoint | null = null;
    let b: TouchPoint | null = null;
    for (const t of this.touches.values()) {
      if (!a) a = t;
      else if (!b) b = t;
    }
    if (!a || !b) return null;
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), angle: Math.atan2(b.y - a.y, b.x - a.x) };
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType === "touch") {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.touches.size === 2) {
        // Empieza el gesto de dos dedos: se cancela el arrastre/click del primero.
        this.pointerId = null;
        this.dragging = false;
        const f = this.twoFingers();
        this.pinchStartDist = Math.max(1, f ? f.dist : 1);
        this.pinchStartZoom = this.controller.getZoom();
        this.twistLast = f ? f.angle : 0;
        this.twistAccum = 0;
        this.twisting = false;
        return;
      }
    }
    if (this.pointerId !== null || this.touches.size > 1) return;
    const rotateButton = e.pointerType === "mouse" && (e.button === 2 || (e.button === 0 && e.shiftKey));
    if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 2) return;
    this.mode = rotateButton ? "rotate" : "pan";
    this.rightButton = e.pointerType === "mouse" && e.button === 2;
    this.pointerId = e.pointerId;
    this.downX = this.lastX = e.clientX;
    this.downY = this.lastY = e.clientY;
    this.dragging = false;
    this.canvas.setPointerCapture(e.pointerId);
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    const touch = this.touches.get(e.pointerId);
    if (touch) {
      touch.x = e.clientX;
      touch.y = e.clientY;
      if (this.touches.size === 2) {
        const f = this.twoFingers();
        if (!f) return;
        this.controller.setZoom((this.pinchStartZoom * f.dist) / this.pinchStartDist);
        // Giro con dos dedos: la escena sigue a los dedos (horario en pantalla = acimut positivo).
        let delta = f.angle - this.twistLast;
        if (delta > Math.PI) delta -= Math.PI * 2;
        if (delta < -Math.PI) delta += Math.PI * 2;
        this.twistLast = f.angle;
        if (!this.twisting) {
          this.twistAccum += delta;
          if (Math.abs(this.twistAccum) > TWIST_DEADZONE) this.twisting = true;
        } else {
          this.controller.rotate(delta);
        }
        return;
      }
    }
    if (this.pointerId === e.pointerId) {
      if (!this.dragging && Math.hypot(e.clientX - this.downX, e.clientY - this.downY) > DRAG_THRESHOLD_PX) {
        this.dragging = true;
        this.setCursor(this.mode === "rotate" ? "ew-resize" : "grabbing");
      }
      if (this.dragging) {
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        // Arrastrar = desplazar el encuadre (RF-06); con botón derecho o Shift = girar.
        if (this.mode === "rotate") this.controller.rotate(-dx * ROTATE_PER_PX);
        else this.controller.pan(dx, dy);
      }
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      return;
    }
    if (this.interactive && e.pointerType === "mouse") {
      this.hoverPending = true;
      this.hoverX = e.clientX;
      this.hoverY = e.clientY;
    }
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    this.touches.delete(e.pointerId);
    if (this.pointerId !== e.pointerId) return;
    this.pointerId = null;
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    const wasDrag = this.dragging || Math.hypot(e.clientX - this.downX, e.clientY - this.downY) > DRAG_THRESHOLD_PX;
    this.dragging = false;
    this.setCursor("grab");
    // El botón derecho nunca selecciona; Shift+click sin arrastre sí.
    if (wasDrag || this.rightButton || !this.interactive) return;
    // Click en el suelo vacío: no cambia la selección.
    if (this.controller.click(e.clientX, e.clientY)) this.setCursor("pointer");
  };

  private readonly onPointerCancel = (e: PointerEvent): void => {
    this.touches.delete(e.pointerId);
    if (this.pointerId !== e.pointerId) return;
    this.pointerId = null;
    this.dragging = false;
    this.setCursor("grab");
  };

  private readonly onPointerLeave = (): void => {
    this.hoverPending = false;
    if (this.pointerId === null) this.setCursor("grab");
  };

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.controller.zoomBy(Math.exp(-delta * 0.0015));
  };

  private readonly onContextMenu = (e: MouseEvent): void => {
    // El botón derecho gira la cámara: sin menú contextual sobre el canvas.
    e.preventDefault();
  };

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isEditable(e.target)) return;
    if (!this.canvas.isConnected) return;
    const key = e.key.toLowerCase();
    if (key === "q") this.controller.rotate(KEY_ROTATE_STEP);
    else if (key === "e") this.controller.rotate(-KEY_ROTATE_STEP);
  };
}
