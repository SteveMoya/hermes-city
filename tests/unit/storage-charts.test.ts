// Geometría pura de los gráficos de «Almacenamiento»: fracción acotada, anillo usado/libre por
// stroke-dasharray y barras de los directorios más grandes (el mayor = 100 %).
import { describe, expect, it } from "vitest";
import { barWidths, clampFraction, donutDash, fractionPercent, shareOf, usageSummary } from "../../src/components/admin/views/storage-charts";

const GIB = 1024 ** 3;

describe("clampFraction", () => {
  it("acota a 0..1 y trata NaN e infinitos como 0", () => {
    expect(clampFraction(0.42)).toBe(0.42);
    expect(clampFraction(-0.5)).toBe(0);
    expect(clampFraction(1.7)).toBe(1);
    expect(clampFraction(Number.NaN)).toBe(0);
    expect(clampFraction(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("shareOf", () => {
  it("devuelve la parte sobre el total, acotada", () => {
    expect(shareOf(25, 100)).toBe(0.25);
    expect(shareOf(150, 100)).toBe(1);
    expect(shareOf(-3, 100)).toBe(0);
  });

  it("sin total positivo no hay fracción", () => {
    expect(shareOf(10, 0)).toBeNull();
    expect(shareOf(10, -1)).toBeNull();
  });
});

describe("fractionPercent", () => {
  it("redondea a entero y respeta los límites", () => {
    expect(fractionPercent(0.785)).toBe(79);
    expect(fractionPercent(2)).toBe(100);
    expect(fractionPercent(-1)).toBe(0);
  });
});

describe("donutDash", () => {
  it("el trazo lleno es la fracción de la circunferencia y el hueco el resto", () => {
    const dash = donutDash(0.25, 10);
    const circumference = 2 * Math.PI * 10;
    expect(dash.circumference).toBeCloseTo(circumference);
    expect(dash.filled).toBeCloseTo(circumference / 4);
    expect(dash.gap).toBeCloseTo((circumference * 3) / 4);
    expect(dash.dashArray).toBe(`${dash.filled.toFixed(3)} ${dash.gap.toFixed(3)}`);
  });

  it("acota la fracción antes de dibujar", () => {
    expect(donutDash(1.4, 10).gap).toBe(0);
    expect(donutDash(-1, 10).filled).toBe(0);
  });
});

describe("barWidths", () => {
  it("el mayor ocupa el 100 % y el resto en proporción", () => {
    expect(barWidths([200, 100, 50])).toEqual([100, 50, 25]);
  });

  it("sin tamaños positivos todas las barras miden 0", () => {
    expect(barWidths([0, 0])).toEqual([0, 0]);
    expect(barWidths([])).toEqual([]);
  });

  it("un tamaño negativo o no finito cuenta como 0", () => {
    expect(barWidths([100, -20, Number.NaN])).toEqual([100, 0, 0]);
  });
});

describe("usageSummary", () => {
  it("resume usado y libre con cifras en texto para el aria-label", () => {
    const total = 40 * GIB;
    const used = Math.round(31.4 * GIB);
    expect(usageSummary({ mount: "/", totalBytes: total, usedBytes: used, freeBytes: total - used })).toBe(
      "Uso de /: 79 % usado, 31.4 GiB de 40.0 GiB; 8.6 GiB libres",
    );
  });

  it("sin total positivo no hay resumen", () => {
    expect(usageSummary({ mount: "/", totalBytes: 0, usedBytes: 0, freeBytes: 0 })).toBeNull();
  });
});
