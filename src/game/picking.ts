// Picking: registro de objetos seleccionables y raycast desde la cámara.
// Ignora lo que no se ve (objeto o algún ancestro con visible = false: pisos ocultos por el foco,
// paredes que miran a la cámara) y lo deshabilitado (paredes semitransparentes): el click atraviesa.
import * as THREE from "three";
import type { Selection } from "../lib/types";

/** Quién registró el objeto: el núcleo lo limpia al reconstruir; lo de los módulos, no. */
export type PickOwner = "core" | "module";

export class Picking {
  private readonly objects: THREE.Object3D[] = [];
  private readonly targets = new WeakMap<THREE.Object3D, Selection>();
  private readonly owners = new WeakMap<THREE.Object3D, PickOwner>();
  private readonly disabled = new WeakSet<THREE.Object3D>();
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private readonly hits: THREE.Intersection[] = [];

  register(object: THREE.Object3D, target: Selection, owner: PickOwner = "core"): void {
    if (!this.targets.has(object)) this.objects.push(object);
    this.targets.set(object, target);
    this.owners.set(object, owner);
  }

  unregister(object: THREE.Object3D): void {
    const i = this.objects.indexOf(object);
    if (i >= 0) this.objects.splice(i, 1);
    this.targets.delete(object);
    this.owners.delete(object);
    this.disabled.delete(object);
  }

  /** Quita todo lo registrado por un dueño (el núcleo al reconstruir la ciudad). */
  clear(owner: PickOwner): void {
    let w = 0;
    for (const object of this.objects) {
      if (this.owners.get(object) === owner) {
        this.targets.delete(object);
        this.owners.delete(object);
        this.disabled.delete(object);
      } else {
        this.objects[w++] = object;
      }
    }
    this.objects.length = w;
  }

  setEnabled(object: THREE.Object3D, enabled: boolean): void {
    if (enabled) this.disabled.delete(object);
    else this.disabled.add(object);
  }

  /** Objetivo bajo el punto (px de cliente) o null si solo hay suelo vacío. */
  pick(clientX: number, clientY: number, canvas: HTMLCanvasElement, camera: THREE.Camera): Selection | null {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    this.ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, camera);
    this.hits.length = 0;
    this.raycaster.intersectObjects(this.objects, false, this.hits);
    for (const hit of this.hits) {
      const object = hit.object;
      if (this.disabled.has(object) || !isShown(object)) continue;
      const target = this.targets.get(object);
      if (target) return target;
    }
    return null;
  }
}

/** Visible él y toda su cadena de padres (el raycaster de Three.js no lo comprueba). */
function isShown(object: THREE.Object3D): boolean {
  let o: THREE.Object3D | null = object;
  while (o) {
    if (!o.visible) return false;
    o = o.parent;
  }
  return true;
}
