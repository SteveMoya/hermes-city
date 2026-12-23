// Connector v0.11.0: `gpu` y `net` opcionales en metrics. Validación estricta por campo: lo inválido
// se descarta sin rechazar el latido, y un latido antiguo (sin los campos) sigue valiendo igual.
import { describe, expect, it } from "vitest";
import { metricsExtras, parseConnectorMessage, type ConnectorMetrics } from "../../worker/src/connector-protocol";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const AT = "2026-12-23T11:59:30.000Z";
const BASE = { cpu: 12, ram: 40, disk: 50, load: 0.5, uptimeSec: 3600, measuredAt: AT };

function metricsOf(extra: Record<string, unknown>): ConnectorMetrics | null {
  const parsed = parseConnectorMessage(JSON.stringify({ type: "heartbeat", metrics: { ...BASE, ...extra } }), NOW);
  if (!parsed || parsed.type !== "heartbeat") throw new Error("el latido debe aceptarse");
  return parsed.metrics;
}

describe("heartbeat: gpu y net opcionales", () => {
  it("un latido antiguo sin gpu ni net se acepta igual y no gana claves", () => {
    const m = metricsOf({});
    expect(m).toEqual(BASE);
    expect(m && "gpu" in m).toBe(false);
    expect(m && "net" in m).toBe(false);
    expect(metricsExtras(BASE)).toEqual({});
  });

  it("acepta GPU y red válidas tal cual", () => {
    const gpu = [
      { name: "NVIDIA GeForce RTX 3080", util: 35, memUsedBytes: 1_073_741_824, memTotalBytes: 10_737_418_240 },
      { name: "Intel GPU (card1)", util: 7 },
    ];
    const net = [{ iface: "eth0", rxBytesPerSec: 1_200_000, txBytesPerSec: 300_000 }];
    const m = metricsOf({ gpu, net });
    expect(m?.gpu).toEqual(gpu);
    expect(m?.net).toEqual(net);
    expect(metricsExtras(m as ConnectorMetrics)).toEqual({ gpu, net });
  });

  it("descarta las entradas inválidas y conserva las buenas (sin rechazar el latido)", () => {
    const m = metricsOf({
      gpu: [
        { name: "ok", util: 10 },
        { name: "fuera de rango", util: 101 },
        { name: "negativa", util: -1 },
        { name: "infinita", util: "Infinity" },
        { name: "con\u0007control", util: 5 },
        { name: "x".repeat(65), util: 5 },
        { name: "", util: 5 },
        { util: 5 },
        "no es objeto",
      ],
      net: [
        { iface: "eth0", rxBytesPerSec: 10, txBytesPerSec: 20 },
        { iface: "eth0", rxBytesPerSec: 99, txBytesPerSec: 99 },
        { iface: "mal nombre", rxBytesPerSec: 1, txBytesPerSec: 1 },
        { iface: "wlan\n0", rxBytesPerSec: 1, txBytesPerSec: 1 },
        { iface: "eth1", rxBytesPerSec: -5, txBytesPerSec: 1 },
        { iface: "eth2", rxBytesPerSec: 1e13, txBytesPerSec: 1 },
      ],
    });
    expect(m?.cpu).toBe(12);
    expect(m?.gpu).toEqual([{ name: "ok", util: 10 }]);
    expect(m?.net).toEqual([{ iface: "eth0", rxBytesPerSec: 10, txBytesPerSec: 20 }]);
  });

  it("una memoria de GPU incoherente se quita sin perder la GPU", () => {
    const m = metricsOf({
      gpu: [
        { name: "a", util: 1, memUsedBytes: 10, memTotalBytes: 5 },
        { name: "b", util: 2, memUsedBytes: -1, memTotalBytes: 5 },
        { name: "c", util: 3, memUsedBytes: 1 },
      ],
    });
    expect(m?.gpu).toEqual([
      { name: "a", util: 1 },
      { name: "b", util: 2 },
      { name: "c", util: 3 },
    ]);
  });

  it("un campo con forma inválida se descarta entero; la lista vacía no se publica", () => {
    for (const bad of [{ gpu: "mucha", net: 7 }, { gpu: {}, net: null }, { gpu: [], net: [] }, { gpu: [{ name: 1 }], net: [{}] }]) {
      const m = metricsOf(bad);
      expect(m?.cpu).toBe(12);
      expect(m && "gpu" in m).toBe(false);
      expect(m && "net" in m).toBe(false);
    }
  });

  it("acota las listas: 8 GPU y 16 interfaces", () => {
    const gpu = Array.from({ length: 20 }, (_, i) => ({ name: `gpu${i}`, util: i }));
    const net = Array.from({ length: 40 }, (_, i) => ({ iface: `veth${i}`, rxBytesPerSec: i, txBytesPerSec: i }));
    const m = metricsOf({ gpu, net });
    expect(m?.gpu).toHaveLength(8);
    expect(m?.net).toHaveLength(16);
  });

  it("si las métricas base son inválidas, el latido sigue llegando sin métricas", () => {
    const parsed = parseConnectorMessage(JSON.stringify({ type: "heartbeat", metrics: { ...BASE, cpu: 200, gpu: [{ name: "a", util: 1 }] } }), NOW);
    expect(parsed).toMatchObject({ type: "heartbeat", metrics: null });
  });
});
