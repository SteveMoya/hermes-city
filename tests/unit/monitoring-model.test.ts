// Modelo puro de la pestaña «Monitoreo»: geometría del indicador, escala logarítmica de la red,
// formato de tasas, selección de los mayores consumidores y agregado de GPU.
import { describe, expect, it } from "vitest";
import type { ProcessInfo } from "../../src/lib/admin-protocol";
import type { MonitoredMetrics } from "../../src/lib/types";
import {
  GAUGE_SWEEP_DEG,
  MONITORING_MIN_VERSION,
  NET_REFERENCE_BYTES_PER_SEC,
  formatRate,
  gaugeArc,
  gaugeLevel,
  gpuAggregate,
  logScaleFraction,
  monitoringGauges,
  netTotals,
  topDirs,
  topProcesses,
} from "../../src/components/admin/views/monitoring-model";

const AT = "2026-12-23T12:00:00.000Z";
const BASE: MonitoredMetrics = { cpu: 42.4, ram: 63, disk: 81, load: 1.25, uptimeDays: 3, measuredAt: AT };

describe("gaugeArc", () => {
  it("un arco de 270° con el hueco abajo: vacío, mitad y lleno", () => {
    const r = 40;
    const circumference = 2 * Math.PI * r;
    const empty = gaugeArc(0, r);
    expect(GAUGE_SWEEP_DEG).toBe(270);
    expect(empty.track).toBeCloseTo(circumference * 0.75);
    expect(empty.value).toBe(0);
    expect(empty.rotation).toBe(135);
    expect(empty.trackDash).toBe(`${empty.track.toFixed(2)} ${circumference.toFixed(2)}`);
    expect(gaugeArc(0.5, r).value).toBeCloseTo(circumference * 0.375);
    expect(gaugeArc(1, r).value).toBeCloseTo(empty.track);
  });

  it("acota la fracción: ni negativa, ni mayor que 1, ni NaN", () => {
    expect(gaugeArc(-1, 40).value).toBe(0);
    expect(gaugeArc(Number.NaN, 40).value).toBe(0);
    expect(gaugeArc(7, 40).value).toBeCloseTo(gaugeArc(1, 40).value);
  });
});

describe("logScaleFraction", () => {
  it("0 → 0, la referencia (1 Gbit/s) → 1 y crece de forma logarítmica", () => {
    expect(NET_REFERENCE_BYTES_PER_SEC).toBe(125_000_000);
    expect(logScaleFraction(0)).toBe(0);
    expect(logScaleFraction(NET_REFERENCE_BYTES_PER_SEC)).toBeCloseTo(1);
    expect(logScaleFraction(NET_REFERENCE_BYTES_PER_SEC * 10)).toBe(1);
    const kb = logScaleFraction(1_000);
    const mb = logScaleFraction(1_000_000);
    // 1 kB/s ya se ve (≈ 0,37) y 1 MB/s queda hacia el 74 %: la escala lineal los dejaría en 0.
    expect(kb).toBeGreaterThan(0.3);
    expect(kb).toBeLessThan(0.45);
    expect(mb).toBeGreaterThan(0.7);
    expect(mb).toBeLessThan(0.8);
  });

  it("valores rotos cuentan como 0", () => {
    expect(logScaleFraction(-5)).toBe(0);
    expect(logScaleFraction(Number.NaN)).toBe(0);
    expect(logScaleFraction(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("formatRate", () => {
  it.each([
    [0, "0 B/s"],
    [512, "512 B/s"],
    [300_000, "300 kB/s"],
    [1_200_000, "1,2 MB/s"],
    [12_500_000, "13 MB/s"],
    [2_400_000_000, "2,4 GB/s"],
    [-3, "0 B/s"],
  ])("%d → %s", (value, text) => {
    expect(formatRate(value)).toBe(text);
  });
});

describe("netTotals y gpuAggregate", () => {
  it("suma la bajada y la subida de todas las interfaces", () => {
    expect(
      netTotals([
        { iface: "eth0", rxBytesPerSec: 1_000_000, txBytesPerSec: 200_000 },
        { iface: "wg0", rxBytesPerSec: 200_000, txBytesPerSec: 100_000 },
      ]),
    ).toEqual({ rx: 1_200_000, tx: 300_000 });
    expect(netTotals([])).toEqual({ rx: 0, tx: 0 });
  });

  it("con una GPU da su uso y su nombre; con varias, el máximo y lo dice", () => {
    expect(gpuAggregate([{ name: "Tesla T4", util: 40 }])).toEqual({ util: 40, label: "Tesla T4" });
    expect(
      gpuAggregate([
        { name: "Tesla T4", util: 40 },
        { name: "Tesla T4", util: 87 },
      ]),
    ).toEqual({ util: 87, label: "Máximo de 2 GPU" });
    expect(gpuAggregate([])).toBeNull();
  });
});

describe("topProcesses y topDirs", () => {
  const proc = (pid: number, cpuPercent: number | null, memBytes: number): ProcessInfo => ({ pid, name: `p${pid}`, user: "u", cpuPercent, memBytes, cmd: "" });
  const list = [proc(1, 5, 100), proc(2, null, 900), proc(3, 50, 10), proc(4, 1, 500), proc(5, 7, 1), proc(6, 30, 50), proc(7, 0, 700)];

  it("los 5 que más CPU usan (sin medida, al final) y los 5 que más memoria", () => {
    expect(topProcesses(list, "cpu").map((p) => p.pid)).toEqual([3, 6, 5, 1, 4]);
    expect(topProcesses(list, "mem").map((p) => p.pid)).toEqual([2, 7, 4, 1, 6]);
    expect(topProcesses(list, "cpu", 2)).toHaveLength(2);
    // No muta la lista original.
    expect(list.map((p) => p.pid)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("los 5 directorios más grandes", () => {
    const dirs = [10, 50, 20, 70, 30, 90].map((bytes, i) => ({ path: `/d${i}`, bytes }));
    expect(topDirs(dirs).map((d) => d.bytes)).toEqual([90, 70, 50, 30, 20]);
  });
});

describe("gaugeLevel", () => {
  it("normal, alto (≥ 75 %) y crítico (≥ 90 %)", () => {
    expect(gaugeLevel(0.2)).toBe("normal");
    expect(gaugeLevel(0.75)).toBe("alto");
    expect(gaugeLevel(0.95)).toBe("crítico");
  });
});

describe("monitoringGauges", () => {
  const ids = (list: ReturnType<typeof monitoringGauges>) => list.map((g) => g.id);

  it("connector v0.11.0 sin GPU: sin indicador de GPU y la red con sus cifras", () => {
    const gauges = monitoringGauges({ ...BASE, net: [{ iface: "eth0", rxBytesPerSec: 1_200_000, txBytesPerSec: 300_000 }] }, "v0.11.0");
    expect(ids(gauges)).toEqual(["cpu", "ram", "disk", "net"]);
    const [cpu, ram, disk, net] = gauges;
    expect(cpu).toMatchObject({ available: true, value: "42 %", ariaLabel: "CPU: 42 % de uso, normal" });
    expect(cpu?.fraction).toBeCloseTo(0.424);
    expect(ram).toMatchObject({ value: "63 %", ariaLabel: "RAM: 63 % de uso, normal" });
    expect(disk).toMatchObject({ value: "81 %", level: "alto", ariaLabel: "Almacenamiento: 81 % de uso, alto" });
    expect(net).toMatchObject({ available: true, value: "↓ 1,2 MB/s ↑ 300 kB/s", ariaLabel: "Red: bajada 1,2 MB/s, subida 300 kB/s" });
    expect(net?.fraction).toBeCloseTo(logScaleFraction(1_500_000));
  });

  it("con GPU, el indicador va tras la CPU con el máximo y quién es", () => {
    const gauges = monitoringGauges({ ...BASE, gpu: [{ name: "A", util: 10 }, { name: "B", util: 91 }] }, "0.11.0");
    expect(ids(gauges)).toEqual(["cpu", "gpu", "ram", "disk", "net"]);
    expect(gauges[1]).toMatchObject({ available: true, value: "91 %", caption: "Máximo de 2 GPU", level: "crítico", ariaLabel: "GPU: 91 % de uso, crítico (Máximo de 2 GPU)" });
  });

  it("connector antiguo: GPU y red «Sin datos» con el motivo, el resto con sus cifras", () => {
    const gauges = monitoringGauges(BASE, "0.4.0");
    expect(ids(gauges)).toEqual(["cpu", "gpu", "ram", "disk", "net"]);
    const reason = `Necesita connector ${MONITORING_MIN_VERSION}`;
    for (const id of ["gpu", "net"]) {
      expect(gauges.find((g) => g.id === id)).toMatchObject({ available: false, value: "Sin datos", reason, fraction: 0 });
    }
    expect(gauges.find((g) => g.id === "gpu")?.ariaLabel).toBe(`GPU: sin datos. ${reason}`);
    expect(gauges.find((g) => g.id === "cpu")?.available).toBe(true);
  });

  it("connector nuevo en su primer latido: la red espera la segunda medición", () => {
    const net = monitoringGauges(BASE, "v0.11.0").find((g) => g.id === "net");
    expect(net).toMatchObject({ available: false, value: "Sin datos", reason: "Esperando la segunda medición del connector" });
  });

  it("sin métricas: todo «Sin datos» y nada inventado", () => {
    const gauges = monitoringGauges(null, "v0.11.0");
    expect(ids(gauges)).toEqual(["cpu", "ram", "disk", "net"]);
    for (const g of gauges) expect(g).toMatchObject({ available: false, value: "Sin datos", fraction: 0, reason: "El connector no ha enviado métricas" });
  });
});
