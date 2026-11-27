// Ciclo día/noche (S9): funciones puras, sin WebGL.
import { describe, expect, it } from "vitest";
import {
  CYCLE_SECONDS,
  FIXED_DAY_HOUR,
  FIXED_NIGHT_HOUR,
  SUNRISE_HOUR,
  SUNSET_HOUR,
  angleBetween,
  createSunState,
  cycleHours,
  easeInOut,
  forwardHours,
  localHoursFromEpoch,
  luminance,
  mixColor,
  sunState,
  sunStateInto,
  targetHours,
  type ModeClock,
} from "../../src/game/city/daynight";

const clock: ModeClock = { localHours: 21.25, cycleStartHour: 9, cycleSeconds: 0, reducedMotion: false };

describe("sol", () => {
  it("sale a las 6:30, culmina a mediodía solar y se pone a las 18:30", () => {
    expect(sunState(SUNRISE_HOUR).sinElevation).toBeCloseTo(0, 9);
    expect(sunState(SUNSET_HOUR).sinElevation).toBeCloseTo(0, 9);
    expect(sunState(12.5).sinElevation).toBeCloseTo(0.9, 9);
    expect(sunState(0.5).sinElevation).toBeLessThan(-0.8);
    // Mañana por +x (este), mediodía por +z, tarde por −x.
    expect(sunState(8).sunDir.x).toBeGreaterThan(0.5);
    expect(sunState(12.5).sunDir.z).toBeGreaterThan(0.4);
    expect(sunState(17).sunDir.x).toBeLessThan(-0.5);
  });

  it("las direcciones son unitarias y la luz principal nunca alumbra desde abajo", () => {
    for (let h = 0; h < 24; h += 0.25) {
      const s = sunState(h);
      expect(Math.hypot(s.sunDir.x, s.sunDir.y, s.sunDir.z)).toBeCloseTo(1, 9);
      expect(Math.hypot(s.keyDir.x, s.keyDir.y, s.keyDir.z)).toBeCloseTo(1, 9);
      expect(s.keyDir.y).toBeGreaterThan(0.1);
    }
  });

  it("noche = cielo #0A1120 y luz de la Fase 1; día = cielo azul claro", () => {
    const night = sunState(FIXED_NIGHT_HOUR);
    expect(night.skyColor).toBe(0x0a1120);
    expect(night.nightFactor).toBe(1);
    expect(night.keyDir.x).toBeCloseTo(12 / Math.hypot(12, 20, 8), 6);
    expect(night.keyIntensity).toBeGreaterThan(1.5);
    const day = sunState(FIXED_DAY_HOUR);
    expect(day.nightFactor).toBe(0);
    expect(luminance(day.skyColor)).toBeGreaterThan(0.6);
    const b = day.skyColor & 255;
    const r = (day.skyColor >> 16) & 255;
    expect(b).toBeGreaterThan(r);
    expect(day.keyIntensity).toBeGreaterThan(night.keyIntensity);
  });

  it("el crepúsculo es cálido y las farolas se encienden al atardecer", () => {
    const dusk = sunState(SUNSET_HOUR - 0.05);
    const r = (dusk.skyColor >> 16) & 255;
    const b = dusk.skyColor & 255;
    expect(r).toBeGreaterThan(b);
    expect(dusk.nightFactor).toBeGreaterThan(0.2);
    expect(dusk.nightFactor).toBeLessThan(0.8);
    expect(sunState(SUNSET_HOUR + 0.9).nightFactor).toBeGreaterThan(0.95);
    expect(sunState(SUNRISE_HOUR + 1).nightFactor).toBe(0);
  });

  it("es continuo: un minuto nunca produce saltos visibles", () => {
    const a = createSunState();
    const b = createSunState();
    for (let m = 0; m < 24 * 60; m++) {
      sunStateInto(m / 60, a);
      sunStateInto((m + 1) / 60, b);
      expect(Math.abs(a.nightFactor - b.nightFactor)).toBeLessThan(0.05);
      expect(Math.abs(a.keyIntensity - b.keyIntensity)).toBeLessThan(0.05);
      expect(Math.abs(luminance(a.skyColor) - luminance(b.skyColor))).toBeLessThan(0.04);
      expect(angleBetween(a.keyDir, b.keyDir)).toBeLessThan((2 * Math.PI) / 180);
    }
  });

  it("el factor de noche es monótono entre mediodía y medianoche", () => {
    let prev = -1;
    for (let h = 12.5; h <= 24.5; h += 0.1) {
      const f = sunState(h).nightFactor;
      expect(f).toBeGreaterThanOrEqual(prev - 1e-12);
      prev = f;
    }
  });
});

describe("hora según el modo", () => {
  it("auto sigue la hora local; day y night son fijos", () => {
    expect(targetHours("auto", clock)).toBe(21.25);
    expect(targetHours("day", clock)).toBe(FIXED_DAY_HOUR);
    expect(targetHours("night", clock)).toBe(FIXED_NIGHT_HOUR);
  });

  it("cycle recorre un día completo en CYCLE_SECONDS", () => {
    expect(cycleHours(9, 0, false)).toBe(9);
    expect(cycleHours(9, CYCLE_SECONDS / 2, false)).toBeCloseTo(21, 9);
    expect(cycleHours(9, CYCLE_SECONDS, false)).toBeCloseTo(9, 9);
    expect(targetHours("cycle", { ...clock, cycleSeconds: CYCLE_SECONDS / 4 })).toBeCloseTo(15, 9);
  });

  it("con movimiento reducido, cycle avanza a saltos (sin animación continua)", () => {
    expect(cycleHours(9, 14.9, true)).toBe(9);
    expect(cycleHours(9, 15, true)).toBe(12);
    expect(cycleHours(9, 29, true)).toBe(12);
    expect(cycleHours(9, 45, true)).toBe(18);
  });

  it("hora local desde epoch y desfase de zona horaria", () => {
    const utcNoon = Date.UTC(2026, 10, 26, 12, 0, 0);
    expect(localHoursFromEpoch(utcNoon, 240)).toBeCloseTo(8, 9); // UTC−4 (AST)
    expect(localHoursFromEpoch(utcNoon, -60)).toBeCloseTo(13, 9); // UTC+1
    expect(localHoursFromEpoch(Date.UTC(2026, 0, 1, 2, 30), 240)).toBeCloseTo(22.5, 9);
  });

  it("las transiciones siempre avanzan (día → noche pasa por el atardecer)", () => {
    expect(forwardHours(FIXED_DAY_HOUR, FIXED_NIGHT_HOUR)).toBeCloseTo(14, 9);
    expect(forwardHours(FIXED_NIGHT_HOUR, FIXED_DAY_HOUR)).toBeCloseTo(10, 9);
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(1)).toBe(1);
    expect(easeInOut(0.5)).toBeCloseTo(0.5, 9);
  });

  it("mixColor interpola canal a canal", () => {
    expect(mixColor(0x000000, 0xffffff, 0.5)).toBe(0x808080);
    expect(mixColor(0x0a1120, 0x8ccbf2, 0)).toBe(0x0a1120);
    expect(mixColor(0x0a1120, 0x8ccbf2, 1)).toBe(0x8ccbf2);
  });
});
