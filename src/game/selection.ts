// Señales de selección: volumen translúcido (edificio/piso), anillo bajo el agente, fantasma de
// los pisos ocultos por el foco y chip HTML con el nombre del piso (data-testid="floor-chip").
import * as THREE from "three";
import type { Floor } from "../lib/types";
import { AGENT_STATE_INFO, DEPARTMENTS } from "../lib/types";
import type { AgentActor } from "./actors";
import type { ViewRect } from "./camera";
import type { SharedGeometries } from "./engine/resources";
import { FLOOR_D, FLOOR_W, SHAFT_GAP, SHAFT_W, type BuildingLayout, type FloorLayout } from "./layout";
import { LABEL_FONT } from "./sprites";

const CHIP_GAP = 10;

export class SelectionVisuals {
  private readonly highlight = new THREE.Group();
  private readonly highlightFill: THREE.MeshBasicMaterial;
  private readonly highlightEdges: THREE.LineBasicMaterial;
  private highlightBase = 0.14;

  private readonly ring: THREE.Mesh;
  private readonly ringMaterial: THREE.MeshBasicMaterial;
  private ringActor: AgentActor | null = null;

  private readonly ghost = new THREE.Group();
  private readonly ghostFill: THREE.MeshBasicMaterial;
  private readonly ghostEdges: THREE.LineBasicMaterial;

  private readonly chip: HTMLDivElement;
  private chipBox: { min: THREE.Vector3; max: THREE.Vector3 } | null = null;
  private chipW = 0;
  private chipH = 0;
  private chipX = Number.NaN;
  private chipY = Number.NaN;
  private readonly corner = new THREE.Vector3();

  constructor(
    scene: THREE.Scene,
    container: HTMLElement,
    geometries: SharedGeometries,
  ) {
    this.highlight.visible = false;
    this.highlightFill = new THREE.MeshBasicMaterial({ color: "#38BDF8", transparent: true, opacity: 0.14, depthWrite: false, toneMapped: false });
    this.highlightEdges = new THREE.LineBasicMaterial({ color: "#38BDF8", transparent: true, opacity: 0.95, toneMapped: false });
    const volume = new THREE.Mesh(geometries.unitBox, this.highlightFill);
    volume.renderOrder = 1; // antes que los sprites: no los tiñe
    this.highlight.add(volume, new THREE.LineSegments(geometries.edges, this.highlightEdges));
    scene.add(this.highlight);

    this.ringMaterial = new THREE.MeshBasicMaterial({ color: "#FFFFFF", transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false });
    this.ring = new THREE.Mesh(geometries.ring, this.ringMaterial);
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.visible = false;
    this.ring.renderOrder = 2;
    scene.add(this.ring);

    // Fantasma de los pisos superiores ocultos por el foco: ≤ 15 % de opacidad, no seleccionable.
    this.ghostFill = new THREE.MeshBasicMaterial({ color: "#94A3B8", transparent: true, opacity: 0.05, depthWrite: false, toneMapped: false });
    this.ghostEdges = new THREE.LineBasicMaterial({ color: "#CBD5E1", transparent: true, opacity: 0.14, toneMapped: false });
    const ghostVolume = new THREE.Mesh(geometries.unitBox, this.ghostFill);
    ghostVolume.renderOrder = 1;
    this.ghost.add(ghostVolume, new THREE.LineSegments(geometries.edges, this.ghostEdges));
    this.ghost.visible = false;
    scene.add(this.ghost);

    this.chip = document.createElement("div");
    this.chip.setAttribute("data-testid", "floor-chip");
    this.chip.style.cssText = [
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
    container.appendChild(this.chip);
  }

  get highlightVisible(): boolean {
    return this.highlight.visible;
  }

  clear(): void {
    this.highlight.visible = false;
    this.ring.visible = false;
    this.ringActor = null;
    this.ghost.visible = false;
    this.chipBox = null;
    this.chip.style.display = "none";
  }

  /** Volumen alrededor del edificio entero (incluido el hueco del ascensor). */
  showBuilding(layout: BuildingLayout, accent: string): void {
    const minX = layout.origin.x - FLOOR_W / 2;
    const maxX = layout.origin.x + FLOOR_W / 2 + SHAFT_GAP + SHAFT_W;
    const top = layout.roofTopY;
    this.highlight.position.set((minX + maxX) / 2, top / 2, layout.origin.z);
    this.highlight.scale.set(maxX - minX + 0.34, top + 0.12, FLOOR_D + 0.34);
    this.setHighlightColor(accent, 0.07);
    this.highlight.visible = true;
  }

  /** Volumen del piso + chip con su nombre. `focused` = cámara encuadrando el piso (relleno más tenue). */
  showFloor(layout: BuildingLayout, fl: FloorLayout, floor: Floor, focused: boolean): void {
    const dept = DEPARTMENTS[floor.kind];
    this.highlight.position.set(layout.origin.x, fl.baseY + fl.height / 2 + 0.02, layout.origin.z);
    this.highlight.scale.set(FLOOR_W + 0.22, fl.height + 0.04, FLOOR_D + 0.22);
    this.setHighlightColor(dept.color, focused ? 0.06 : 0.16);
    this.highlight.visible = true;

    this.chip.textContent = `${floor.name} · ${dept.label}`;
    this.chip.style.borderColor = dept.color;
    this.chip.style.display = "block";
    this.chipW = this.chip.offsetWidth;
    this.chipH = this.chip.offsetHeight;
    this.chipX = Number.NaN;
    this.chipY = Number.NaN;
    // Caja del piso para colocar el chip: incluye el hueco del ascensor (está a su lado).
    this.chipBox = {
      min: new THREE.Vector3(layout.origin.x - FLOOR_W / 2, fl.baseY, layout.origin.z - FLOOR_D / 2),
      max: new THREE.Vector3(layout.origin.x + FLOOR_W / 2 + SHAFT_GAP + SHAFT_W, fl.baseY + fl.height, layout.origin.z + FLOOR_D / 2),
    };
  }

  /** Fantasma de los niveles ocultos (de `fromY` a la azotea). */
  showGhost(layout: BuildingLayout, fromY: number): void {
    const top = layout.roofTopY + 0.16;
    if (top <= fromY + 0.01) {
      this.ghost.visible = false;
      return;
    }
    this.ghost.position.set(layout.origin.x, (fromY + top) / 2, layout.origin.z);
    this.ghost.scale.set(FLOOR_W + 0.14, top - fromY, FLOOR_D + 0.14);
    this.ghost.visible = true;
  }

  showAgent(actor: AgentActor): void {
    this.ringActor = actor;
    this.ringMaterial.color.set(AGENT_STATE_INFO[actor.agent.state].color);
    this.placeRing();
    this.ring.visible = true;
  }

  /** Recalcula el tamaño del chip (cambió el ancho del contenedor o la fuente). */
  remeasureChip(): void {
    if (!this.chipBox) return;
    this.chipW = this.chip.offsetWidth;
    this.chipH = this.chip.offsetHeight;
    this.chipX = Number.NaN;
  }

  /** Pulso del volumen y anillo pegado al actor (que puede moverse). Sin reservas. */
  update(t: number, animate: boolean): void {
    if (this.ring.visible) this.placeRing();
    if (this.highlight.visible) {
      this.highlightFill.opacity = animate ? this.highlightBase * (0.75 + 0.25 * Math.sin(t * 3)) : this.highlightBase;
    }
  }

  private placeRing(): void {
    const actor = this.ringActor;
    if (!actor) return;
    this.ring.position.copy(actor.position);
    this.ring.position.y += 0.015;
    this.ring.visible = actor.object.visible;
  }

  private setHighlightColor(color: string, opacity: number): void {
    this.highlightFill.color.set(color);
    this.highlightEdges.color.set(color);
    this.highlightBase = opacity;
    this.highlightFill.opacity = opacity;
  }

  /**
   * Coloca el chip junto al piso proyectado: a la derecha; si no cabe, a la izquierda; si
   * tampoco (piso enfocado que llena la vista), encima. Siempre dentro del canvas.
   */
  updateChip(camera: THREE.Camera, viewW: number, viewH: number, rect: ViewRect, inset: number): void {
    const box = this.chipBox;
    if (!box) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < 8; i++) {
      this.corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(camera);
      const sx = (this.corner.x * 0.5 + 0.5) * viewW;
      const sy = (-this.corner.y * 0.5 + 0.5) * viewH;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    const w = this.chipW;
    const h = this.chipH;
    let x = maxX + CHIP_GAP;
    let y = (minY + maxY) / 2;
    if (x + w > rect.right) {
      x = minX - CHIP_GAP - w;
      if (x < rect.left) {
        x = (minX + maxX) / 2 - w / 2;
        y = minY - CHIP_GAP - h / 2;
      }
    }
    x = Math.round(Math.max(8, Math.min(viewW - w - 8, x)));
    y = Math.round(Math.max(8 + h / 2, Math.min(viewH - inset - 24, y)));
    if (x !== this.chipX || y !== this.chipY) {
      this.chipX = x;
      this.chipY = y;
      this.chip.style.transform = `translate(${x}px, ${y}px) translateY(-50%)`;
    }
  }

  dispose(): void {
    this.highlightFill.dispose();
    this.highlightEdges.dispose();
    this.ringMaterial.dispose();
    this.ghostFill.dispose();
    this.ghostEdges.dispose();
    this.chip.remove();
  }
}
