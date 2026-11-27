// Peatones (S3): sprites pixel art (createCharacterTexture + randomPedestrianLook) que caminan
// por las aceras, se paran a hablar, saludar, tomar café o señalar, y algunos entran y salen de
// los vestíbulos de los servidores por su puerta. No son seleccionables. La orientación se decide
// con el ángulo de la cámara: el sprite camina hacia la derecha o la izquierda de la pantalla
// según su rumbo real, a cualquier giro. Animación barata: reloj común + desfase por peatón.
import * as THREE from "three";
import { AGENT_H, AGENT_W } from "../actors";
import { createCharacterTexture, randomPedestrianLook, seededRandom, type CharacterAction, type CharacterLook } from "../sprites";
import { EnvKit } from "./kit";
import { LinePath, LoopPath, createPathPoint, type PathPoint } from "./paths";
import type { CityPlan } from "./streets";

/** Gestos al pararse (vista frontal). */
const GESTURES: readonly CharacterAction[] = ["talk", "wave", "coffee", "point", "talk", "idle"];
/** Looks distintos (se reparten entre los peatones: menos texturas). */
const LOOK_COUNT = 24;
/** Margen para cambiar de orientación (evita parpadeos al caminar hacia la cámara). */
const FACING_DEADZONE = 0.12;

type Mode = "walk" | "pause" | "toDoor" | "inside" | "fromDoor";

interface Sheet {
  texture: THREE.Texture;
  frames: number;
  fps: number;
  loop: boolean;
}

interface Walker {
  sprite: THREE.Sprite;
  material: THREE.SpriteMaterial;
  walkRight: Sheet;
  walkLeft: Sheet;
  gesture: Sheet;
  /** Hoja activa y último frame aplicado. */
  sheet: Sheet;
  frame: number;
  loop: LoopPath | null;
  line: LinePath | null;
  s: number;
  dir: number;
  speed: number;
  mode: Mode;
  timer: number;
  nextPause: number;
  facingRight: boolean;
  phase: number;
  y: number;
  visit: { path: LinePath; anchor: number; cooldown: number } | null;
  /** Distancia recorrida en el desvío a la puerta, o segundos desde que empezó la pausa. */
  ds: number;
}

export interface PedestrianSystem {
  update(dt: number, elapsed: number, cameraAngle: number): void;
  /** Movimiento reducido: todos quietos, de frente (sin animación). */
  rest(): void;
}

function sheetFor(kit: EnvKit, look: CharacterLook, action: CharacterAction, flip: boolean): Sheet {
  const entry = createCharacterTexture(look, action, { flip });
  // Clon por peatón: comparte la imagen en GPU (misma Source) con su propio desplazamiento.
  const texture = kit.texture(entry.texture.clone());
  texture.repeat.set(1 / entry.frames, 1);
  texture.offset.set(0, 0);
  return { texture, frames: entry.frames, fps: entry.fps, loop: entry.loop };
}

export function buildPedestrians(kit: EnvKit, plan: CityPlan): PedestrianSystem {
  const random = seededRandom(0x9ed5);
  const walkers: Walker[] = [];
  const looks: CharacterLook[] = [];
  for (let i = 0; i < LOOK_COUNT; i++) looks.push(randomPedestrianLook(i * 13 + 5));

  const makeWalker = (index: number, loop: LoopPath | null, line: LinePath | null, y: number): Walker => {
    const look = looks[index % LOOK_COUNT] ?? randomPedestrianLook(index);
    const gestureAction = GESTURES[Math.floor(random() * GESTURES.length)] ?? "talk";
    const walkRight = sheetFor(kit, look, "walk", false);
    const walkLeft = sheetFor(kit, look, "walk", true);
    const gesture = sheetFor(kit, look, gestureAction, false);
    // Sprites sin gradación nocturna (como los agentes): solo se atenúan con el foco.
    const material = kit.material(new THREE.SpriteMaterial({ map: walkRight.texture, transparent: true, alphaTest: 0.5, toneMapped: false }), "focus");
    const sprite = new THREE.Sprite(material);
    sprite.center.set(0.5, 0);
    sprite.scale.set(AGENT_W, AGENT_H, 1);
    sprite.renderOrder = 2;
    sprite.name = `pedestrian:${index}`;
    kit.group.add(sprite);
    const length = loop ? loop.length : line ? line.length : 1;
    return {
      sprite,
      material,
      walkRight,
      walkLeft,
      gesture,
      sheet: walkRight,
      frame: -1,
      loop,
      line,
      s: random() * length,
      dir: random() < 0.5 ? 1 : -1,
      speed: 0.42 + random() * 0.22,
      mode: "walk",
      timer: 0,
      nextPause: 4 + random() * 18,
      facingRight: true,
      phase: random() * 10,
      y,
      visit: null,
      ds: 0,
    };
  };

  let index = 0;
  plan.walkLoops.forEach((wl) => {
    const loop = new LoopPath(wl.rect, wl.radius);
    for (let k = 0; k < wl.walkers; k++) walkers.push(makeWalker(index++, loop, null, 0.005));
  });
  if (plan.park && plan.parkWalkers > 0) {
    const line = new LinePath(plan.park.walkLine);
    for (let k = 0; k < plan.parkWalkers; k++) walkers.push(makeWalker(index++, null, line, 0.026));
  }
  // Visitantes: los primeros peatones de la acera de los servidores entran y salen de un vestíbulo.
  plan.entrances.forEach((access, i) => {
    const w = walkers[i];
    if (!w || !w.loop) return;
    w.visit = { path: new LinePath(access.points), anchor: access.anchor, cooldown: 3 + i * 5 + random() * 6 };
  });

  const p: PathPoint = createPathPoint();
  let cosA = 1;
  let sinA = 0;

  const setSheet = (w: Walker, sheet: Sheet): void => {
    if (w.sheet === sheet) return;
    w.sheet = sheet;
    w.frame = -1;
    w.material.map = sheet.texture;
  };

  const face = (w: Walker, dx: number, dz: number): void => {
    // Componente del rumbo sobre el eje derecho de la pantalla (right = (cos a, 0, −sin a)).
    const sx = dx * cosA - dz * sinA;
    if (sx > FACING_DEADZONE) w.facingRight = true;
    else if (sx < -FACING_DEADZONE) w.facingRight = false;
    setSheet(w, w.facingRight ? w.walkRight : w.walkLeft);
  };

  const animate = (w: Walker, t: number): void => {
    const sh = w.sheet;
    const tick = Math.floor(t * sh.fps);
    const frame = sh.loop ? tick % sh.frames : Math.min(tick, sh.frames - 1);
    if (frame === w.frame) return;
    w.frame = frame;
    sh.texture.offset.x = frame / sh.frames;
  };

  const placeOnPath = (w: Walker): void => {
    if (w.loop) w.loop.pointAt(w.s, p);
    else if (w.line) w.line.pointAt(w.s, p);
    w.sprite.position.set(p.x, w.y, p.z);
  };

  /** ¿Cruzó el anclaje al avanzar de `from` (distancia `step`) en el sentido `dir`? */
  const crossed = (loop: LoopPath, from: number, step: number, dir: number, anchor: number): boolean => {
    const L = loop.length;
    const d = dir > 0 ? (((anchor - from) % L) + L) % L : (((from - anchor) % L) + L) % L;
    return d <= step;
  };

  for (const w of walkers) placeOnPath(w);

  return {
    update(dt: number, elapsed: number, cameraAngle: number) {
      cosA = Math.cos(cameraAngle);
      sinA = Math.sin(cameraAngle);
      for (let i = 0; i < walkers.length; i++) {
        const w = walkers[i];
        if (!w) continue;
        switch (w.mode) {
          case "walk": {
            const step = w.speed * dt;
            const from = w.s;
            if (w.loop) {
              w.s += step * w.dir;
              if (w.visit) {
                w.visit.cooldown -= dt;
                if (w.visit.cooldown <= 0 && crossed(w.loop, from, step, w.dir, w.visit.anchor)) {
                  w.s = w.visit.anchor;
                  w.mode = "toDoor";
                  w.ds = 0;
                  break;
                }
              }
              w.loop.pointAt(w.s, p);
            } else if (w.line) {
              // Paseo de ida y vuelta.
              w.s += step * w.dir;
              if (w.s >= w.line.length) {
                w.s = w.line.length;
                w.dir = -1;
              } else if (w.s <= 0) {
                w.s = 0;
                w.dir = 1;
              }
              w.line.pointAt(w.s, p);
            }
            w.sprite.position.set(p.x, w.y, p.z);
            face(w, p.dx * w.dir, p.dz * w.dir);
            animate(w, elapsed + w.phase);
            w.nextPause -= dt;
            if (w.nextPause <= 0) {
              w.mode = "pause";
              w.timer = 2.5 + ((i * 7 + Math.floor(elapsed)) % 5) * 0.6;
              w.ds = 0;
              setSheet(w, w.gesture);
            }
            break;
          }
          case "pause":
            // El gesto empieza en su primer frame (los que no se repiten se quedan en el último).
            w.timer -= dt;
            w.ds += dt;
            animate(w, w.ds);
            if (w.timer <= 0) {
              w.mode = "walk";
              w.nextPause = 8 + ((i * 13 + Math.floor(elapsed * 3)) % 17);
              if ((i + Math.floor(elapsed)) % 3 === 0) w.dir = -w.dir;
            }
            break;
          case "toDoor":
          case "fromDoor": {
            const visit = w.visit;
            if (!visit) {
              w.mode = "walk";
              break;
            }
            w.ds += w.speed * dt;
            const along = w.mode === "toDoor" ? w.ds : visit.path.length - w.ds;
            visit.path.pointAt(along, p);
            w.sprite.position.set(p.x, w.y, p.z);
            const sign = w.mode === "toDoor" ? 1 : -1;
            face(w, p.dx * sign, p.dz * sign);
            animate(w, elapsed + w.phase);
            if (w.ds >= visit.path.length) {
              if (w.mode === "toDoor") {
                // Dentro del vestíbulo un rato (el núcleo y el módulo del edificio llevan el interior).
                w.mode = "inside";
                w.timer = 5 + ((i * 11) % 7);
                w.sprite.visible = false;
              } else {
                w.mode = "walk";
                w.s = visit.anchor;
                w.dir = (i + Math.floor(elapsed)) % 2 === 0 ? 1 : -1;
                visit.cooldown = 25 + ((i * 17) % 30);
              }
            }
            break;
          }
          case "inside":
            w.timer -= dt;
            if (w.timer <= 0) {
              w.mode = "fromDoor";
              w.ds = 0;
              w.sprite.visible = true;
            }
            break;
        }
      }
    },
    rest() {
      // Quietos y de frente, en el primer frame del gesto: gente parada en la acera.
      for (let i = 0; i < walkers.length; i++) {
        const w = walkers[i];
        if (!w) continue;
        if (w.mode === "inside") continue;
        setSheet(w, w.gesture);
        w.frame = 0;
        w.gesture.texture.offset.x = 0;
      }
    },
  };
}
