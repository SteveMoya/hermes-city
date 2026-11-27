// Fuente del parque: vaso de piedra con escalón y albardilla, fuente central de tres tazas,
// agua estable hecha de geometría (anillos concéntricos de dos tonos con colores de vértice, sin
// texturas: nada que rote ni parpadee al hacer zoom o paneo), láminas de agua que caen de cada
// taza, chorros de gotas de vóxel en arco, nenúfares y dos patos. El agua refleja un poco el
// cielo según el factor de noche y brilla de noche (focos sumergidos).
// La causa del "molinillo" anterior: la cara superior del agua y la del vaso eran coplanarias
// (z-fighting entre dos abanicos de triángulos); aquí ninguna superficie comparte plano.
import * as THREE from "three";
import { EnvKit, setInstance, setInstanceColor } from "../kit";
import type { CityPlan } from "../streets";
import { MergeBuilder } from "./merge";

/** Piedra clara del vaso y piedra algo más cálida de la albardilla y las tazas. */
const STONE = "#C9C1B2";
const STONE_LIGHT = "#DDD6C8";
const STONE_DARK = "#A39A8B";
/** Agua: centro profundo → borde somero (dos tonos y un anillo de espuma). */
const WATER_DEEP = "#2F7DBE";
const WATER_MID = "#3F92D0";
const WATER_EDGE = "#5BAADF";
const FOAM = "#BFE3F7";
/** Reflejo del cielo en el agua: de día cielo claro; de noche azul profundo (focos). */
const REFLECT_DAY = new THREE.Color("#9BD0F2");
const REFLECT_NIGHT = new THREE.Color("#2A5DA6");

/** Altura de la lámina de agua del vaso (por debajo de la albardilla, por encima del fondo). */
const WATER_Y = 0.2;
const RIM_Y = 0.275;
const STEP_Y = 0.05;

export interface FountainHandle {
  setNight(night: number): void;
  /** Animación de chorros, láminas, brillo y patos (solo con movimiento). */
  update(elapsed: number): void;
  /** Pose fija (movimiento reducido): chorros congelados en arco, patos quietos. */
  rest(): void;
}

interface Jet {
  /** Origen, dirección horizontal unitaria, velocidad horizontal y vertical, duración del vuelo. */
  x: number;
  y: number;
  z: number;
  dx: number;
  dz: number;
  vh: number;
  vy: number;
  flight: number;
  phase: number;
  size: number;
}

const GRAVITY = 2.6;

/** Pared circular vertical; `inward` = mira al centro (pared interior del vaso). */
function ringWall(b: MergeBuilder, cx: number, cz: number, r: number, y0: number, y1: number, segments: number, color: string, inward: boolean): void {
  for (let k = 0; k < segments; k++) {
    const t0 = (k / segments) * Math.PI * 2;
    const t1 = ((k + 1) / segments) * Math.PI * 2;
    // Recorrido con ángulo creciente → normal hacia dentro (ver MergeBuilder.wall).
    const [a, c] = inward ? [t0, t1] : [t1, t0];
    b.wall(cx + Math.cos(a) * r, cz + Math.sin(a) * r, cx + Math.cos(c) * r, cz + Math.sin(c) * r, y0, y1, color);
  }
}

/**
 * Construye la fuente. La piedra va al constructor estático compartido (`stone`, un solo draw
 * call para todo el mobiliario); el agua, las láminas, las gotas y los patos tienen material propio.
 */
export function buildFountain(kit: EnvKit, plan: CityPlan, stone: MergeBuilder): FountainHandle | null {
  const park = plan.park;
  if (!park) return null;
  const { x: fx, z: fz, radius: R } = park.fountain;
  const seg = 40;
  const inner = R - 0.15;

  // --- Vaso: escalón, pared exterior, albardilla y pared interior ---------------------------
  ringWall(stone, fx, fz, R + 0.17, 0, STEP_Y, seg, STONE_DARK, false);
  stone.annulus(fx, STEP_Y, fz, R, R + 0.17, seg, STONE);
  ringWall(stone, fx, fz, R, STEP_Y, RIM_Y - 0.035, seg, STONE, false);
  // Albardilla algo volada sobre la pared.
  ringWall(stone, fx, fz, R + 0.035, RIM_Y - 0.035, RIM_Y, seg, STONE_LIGHT, false);
  stone.annulus(fx, RIM_Y, fz, inner, R + 0.035, seg, STONE_LIGHT);
  ringWall(stone, fx, fz, inner, WATER_Y - 0.08, RIM_Y, seg, STONE_DARK, true);

  // --- Fuente central: fuste octogonal y tres tazas -----------------------------------------
  const s = Math.max(0.55, Math.min(1, R / 1.25));
  const bowls = [
    { top: 0.62, h: 0.1, r: 0.48 * s, base: 0.16 * s },
    { top: 0.93, h: 0.085, r: 0.31 * s, base: 0.11 * s },
    { top: 1.17, h: 0.07, r: 0.17 * s, base: 0.07 * s },
  ];
  stone.cylinder(fx, WATER_Y - 0.05, fz, 0.17 * s, 0.22 * s, 0.12, 8, STONE_DARK);
  let y = WATER_Y + 0.07;
  for (const bowl of bowls) {
    const y0 = bowl.top - bowl.h;
    // Fuste hasta la taza (más fino arriba).
    stone.cylinder(fx, y, fz, bowl.base * 0.55, bowl.base * 0.7, y0 - y, 8, STONE);
    stone.cylinder(fx, y0, fz, bowl.r, bowl.base, bowl.h, 20, STONE_LIGHT);
    y = bowl.top;
  }
  // Remate: pomo de piedra y surtidor.
  stone.cylinder(fx, y, fz, 0.035 * s + 0.01, 0.05 * s + 0.01, 0.07, 8, STONE);
  stone.blob(fx, y + 0.1, fz, 0.045, 0.05, 0.045, STONE_LIGHT, 1);

  // Nenúfares y una flor de loto sobre el agua del vaso.
  const pads = [
    [0.62, 0.7, 0.1],
    [0.7, 2.6, 0.085],
    [0.58, 4.4, 0.11],
  ] as const;
  for (const [fr, ang, pr] of pads) {
    const px = fx + Math.cos(ang) * inner * fr;
    const pz = fz + Math.sin(ang) * inner * fr;
    stone.disc(px, WATER_Y + 0.004, pz, pr, 10, "#4E9A4F");
  }
  stone.boxOn(fx + Math.cos(0.7) * inner * 0.62, WATER_Y + 0.004, fz + Math.sin(0.7) * inner * 0.62, 0.04, 0.035, 0.04, "#F29BC1");

  // --- Agua: anillos concéntricos (sin texturas) --------------------------------------------
  const water = new MergeBuilder();
  const r1 = inner * 0.34;
  const r2 = inner * 0.5;
  const r3 = inner * 0.76;
  water.disc(fx, WATER_Y, fz, r1, seg, WATER_DEEP);
  water.annulus(fx, WATER_Y, fz, r1, r2, seg, FOAM);
  water.annulus(fx, WATER_Y, fz, r2, r3, seg, WATER_MID);
  water.annulus(fx, WATER_Y, fz, r3, inner + 0.01, seg, WATER_EDGE);
  // Agua de cada taza, apenas por encima de su tapa (nunca coplanaria).
  for (const bowl of bowls) water.disc(fx, bowl.top + 0.007, fz, bowl.r - 0.035, 20, WATER_MID);
  const waterMat = kit.lambert("#FFFFFF", { vertexColors: true, emissive: REFLECT_DAY.clone(), emissiveIntensity: 0.22 });
  kit.mesh(kit.geometry(water.build()), waterMat, { name: "fountain-water" });

  // --- Láminas de agua que rebosan de cada taza (translúcidas) --------------------------------
  const sheets = new MergeBuilder();
  for (let i = 0; i < bowls.length; i++) {
    const bowl = bowls[i];
    if (!bowl) continue;
    const below = i === 0 ? WATER_Y : (bowls[i - 1]?.top ?? WATER_Y) + 0.008;
    sheets.cylinder(fx, below, fz, bowl.r + 0.006, bowl.r + 0.045 + 0.02 * (2 - i), bowl.top - below, 24, "#D9F0FF", true);
  }
  // Surtidor central.
  sheets.cylinder(fx, y + 0.12, fz, 0.012, 0.022, 0.2, 6, "#E8F6FF", true);
  const sheetMat = kit.material(
    new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.38, depthWrite: false, side: THREE.DoubleSide }),
    "focus",
  );
  const sheetMesh = kit.mesh(kit.geometry(sheets.build()), sheetMat, { receiveShadow: false, name: "fountain-sheets" });
  sheetMesh.renderOrder = 3;

  // --- Gotas de vóxel en arco: surtidor alto y ocho chorros desde la albardilla ---------------
  const jets: Jet[] = [];
  const topY = y + 0.32;
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2 + 0.3;
    for (let j = 0; j < 3; j++) {
      // Caen en la taza grande: vuelo calculado para recorrer ~r de la taza inferior.
      const flight = 0.62;
      jets.push({ x: fx, y: topY, z: fz, dx: Math.cos(a), dz: Math.sin(a), vh: (bowls[0]?.r ?? 0.4) * 0.75 / flight, vy: 0.55, flight, phase: j / 3 + k * 0.13, size: 0.03 });
    }
  }
  const nRim = R > 0.8 ? 8 : 6;
  for (let k = 0; k < nRim; k++) {
    const a = (k / nRim) * Math.PI * 2 + Math.PI / nRim;
    const ox = fx + Math.cos(a) * (inner - 0.02);
    const oz = fz + Math.sin(a) * (inner - 0.02);
    const flight = 0.8;
    // Hacia el centro, hasta caer a ~45 % del radio interior.
    const reach = inner * 0.5;
    for (let j = 0; j < 4; j++) {
      jets.push({ x: ox, y: RIM_Y + 0.02, z: oz, dx: -Math.cos(a), dz: -Math.sin(a), vh: reach / flight, vy: 0.95, flight, phase: j / 4 + k * 0.07, size: 0.034 });
    }
  }
  const dropMat = kit.material(new THREE.MeshBasicMaterial({ color: "#E6F5FF", transparent: true, opacity: 0.85, depthWrite: false }), "focus");
  const drops = kit.instanced(kit.geometry(new THREE.BoxGeometry(1, 1, 1)), dropMat, jets.length, { receiveShadow: false, name: "fountain-drops" });
  drops.renderOrder = 3;
  drops.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  drops.frustumCulled = false;

  const placeDrops = (time: number): void => {
    for (let i = 0; i < jets.length; i++) {
      const jt = jets[i];
      if (!jt) continue;
      const u = (((time / jt.flight + jt.phase) % 1) + 1) % 1;
      const t = u * jt.flight;
      const px = jt.x + jt.dx * jt.vh * t;
      const pz = jt.z + jt.dz * jt.vh * t;
      const py = jt.y + jt.vy * t - 0.5 * GRAVITY * t * t;
      setInstance(drops, i, px, Math.max(WATER_Y + 0.01, py), pz, 0, jt.size, jt.size * 1.25, jt.size);
    }
    drops.instanceMatrix.needsUpdate = true;
  };

  // --- Patos: cuerpo, cabeza y pico por pato ------------------------------------------------
  const duckCount = R > 0.8 ? 2 : 1;
  const duckMat = kit.lambert("#FFFFFF");
  const ducks = kit.instanced(kit.geometry(new THREE.BoxGeometry(1, 1, 1)), duckMat, duckCount * 4, { name: "fountain-ducks" });
  ducks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  ducks.frustumCulled = false;
  for (let d = 0; d < duckCount; d++) {
    setInstanceColor(ducks, d * 4, d === 0 ? "#F4F1E8" : "#8A6A4A");
    setInstanceColor(ducks, d * 4 + 1, d === 0 ? "#F4F1E8" : "#2F6B45");
    setInstanceColor(ducks, d * 4 + 2, "#F2A33A");
    setInstanceColor(ducks, d * 4 + 3, d === 0 ? "#E8E2D4" : "#7A5C40");
  }
  if (ducks.instanceColor) ducks.instanceColor.needsUpdate = true;
  const duckR = (r3 + inner) / 2;
  const placeDucks = (time: number): void => {
    for (let d = 0; d < duckCount; d++) {
      // Nadan en círculo, despacio; el pato mira en la tangente (frente = +x local).
      const ang = time * 0.12 + d * Math.PI;
      const cx = fx + Math.cos(ang) * duckR;
      const cz = fz + Math.sin(ang) * duckR;
      const hx = -Math.sin(ang);
      const hz = Math.cos(ang);
      const rot = Math.atan2(-hz, hx);
      const yb = WATER_Y + 0.035;
      setInstance(ducks, d * 4, cx, yb, cz, rot, 0.15, 0.07, 0.09);
      setInstance(ducks, d * 4 + 1, cx + hx * 0.06, yb + 0.06, cz + hz * 0.06, rot, 0.055, 0.06, 0.05);
      setInstance(ducks, d * 4 + 2, cx + hx * 0.1, yb + 0.055, cz + hz * 0.1, rot, 0.04, 0.016, 0.03);
      // Cola levantada.
      setInstance(ducks, d * 4 + 3, cx - hx * 0.08, yb + 0.03, cz - hz * 0.08, rot, 0.04, 0.04, 0.06);
    }
    ducks.instanceMatrix.needsUpdate = true;
  };

  placeDrops(0.37);
  placeDucks(1.3);
  const finish = (mesh: THREE.InstancedMesh): void => {
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
  };
  finish(drops);
  finish(ducks);

  let night = 0;
  return {
    setNight(n: number) {
      night = n;
      waterMat.emissive.copy(REFLECT_DAY).lerp(REFLECT_NIGHT, n);
      waterMat.emissiveIntensity = 0.22 + 0.4 * n;
      // De noche las láminas y gotas parecen iluminadas por los focos sumergidos.
      sheetMat.opacity = 0.38 + 0.12 * n;
    },
    update(elapsed: number) {
      placeDrops(elapsed);
      placeDucks(elapsed);
      // Brillo sereno del agua (sin texturas: solo la intensidad emisiva oscila despacio).
      waterMat.emissiveIntensity = 0.22 + 0.4 * night + 0.05 * Math.sin(elapsed * 1.6);
      sheetMat.opacity = 0.36 + 0.12 * night + 0.05 * Math.sin(elapsed * 4.2);
    },
    rest() {
      placeDrops(0.37);
      placeDucks(1.3);
      waterMat.emissiveIntensity = 0.22 + 0.4 * night;
      sheetMat.opacity = 0.38 + 0.12 * night;
    },
  };
}
