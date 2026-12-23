// Modelo puro de la pestaña «Monitoreo»: indicadores tipo bisel (CPU, GPU, RAM, Almacenamiento y Red)
// a partir de `building.metrics`, que ya llega en vivo por el WebSocket. Sin DOM ni React para poder
// probarlo aparte. Nada se inventa: sin dato, el indicador dice «Sin datos» y por qué.
import { versionAtLeast } from "../../../lib/permissions";
import type { ProcessInfo, StorageDirSize } from "../../../lib/admin-protocol";
import type { GpuUsage, MonitoredMetrics, NetInterfaceUsage } from "../../../lib/types";

/** Primera versión del connector que envía `gpu` y `net` en el latido. */
export const MONITORING_MIN_VERSION = "v0.11.0";

/**
 * Referencia fija del indicador de red: 125 MB/s = 1 Gbit/s, el enlace típico de un VPS. La escala es
 * logarítmica (log10(1 + v) / log10(1 + ref)) para que 1 kB/s ya se vea y 1 Gbit/s llene el arco; una
 * escala lineal dejaría casi todo el tráfico real pegado a cero. Por encima de la referencia, lleno.
 */
export const NET_REFERENCE_BYTES_PER_SEC = 125_000_000;

/** Barrido del arco: 270° con el hueco abajo, como un bisel de instrumento. */
export const GAUGE_SWEEP_DEG = 270;

/** Filas de la lista corta bajo el indicador. */
export const DETAIL_ROWS = 5;

export type GaugeId = "cpu" | "gpu" | "ram" | "disk" | "net";
export type GaugeLevel = "normal" | "alto" | "crítico";

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export interface GaugeArc {
  circumference: number;
  /** Longitud del arco de fondo (el barrido completo). */
  track: number;
  /** Longitud del arco de valor. */
  value: number;
  /** `stroke-dasharray` del fondo y del valor. */
  trackDash: string;
  valueDash: string;
  /** Giro del círculo (grados) para que el hueco quede centrado abajo. */
  rotation: number;
}

/** Geometría del arco de un círculo de radio `radius` con la fracción dada (acotada a 0..1). */
export function gaugeArc(fraction: number, radius: number, sweepDeg = GAUGE_SWEEP_DEG): GaugeArc {
  const circumference = 2 * Math.PI * radius;
  const track = (circumference * sweepDeg) / 360;
  const value = track * clamp01(fraction);
  const dash = (length: number): string => `${length.toFixed(2)} ${circumference.toFixed(2)}`;
  // SVG empieza a dibujar a las 3; se gira 90° + la mitad del hueco para centrarlo abajo.
  return { circumference, track, value, trackDash: dash(track), valueDash: dash(value), rotation: 90 + (360 - sweepDeg) / 2 };
}

/** Fracción 0..1 de un caudal en escala logarítmica respecto a la referencia. */
export function logScaleFraction(bytesPerSec: number, reference = NET_REFERENCE_BYTES_PER_SEC): number {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0 || reference <= 0) return 0;
  return clamp01(Math.log10(1 + bytesPerSec) / Math.log10(1 + reference));
}

const RATE_UNITS = ["B/s", "kB/s", "MB/s", "GB/s", "TB/s"] as const;

/** Caudal en unidades decimales (las de red): «300 kB/s», «1,2 MB/s». Una cifra decimal por debajo de 10. */
export function formatRate(bytesPerSec: number): string {
  let value = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;
  let unit = 0;
  while (value >= 1000 && unit < RATE_UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  const text = unit === 0 || value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(".", ",");
  return `${text} ${RATE_UNITS[unit]}`;
}

export function netTotals(net: readonly NetInterfaceUsage[]): { rx: number; tx: number } {
  let rx = 0;
  let tx = 0;
  for (const n of net) {
    if (Number.isFinite(n.rxBytesPerSec)) rx += n.rxBytesPerSec;
    if (Number.isFinite(n.txBytesPerSec)) tx += n.txBytesPerSec;
  }
  return { rx, tx };
}

/**
 * Con varias GPU el indicador muestra la MÁS cargada (la que satura antes un trabajo) y lo dice;
 * la media escondería una GPU al 100 % detrás de otra ociosa.
 */
export function gpuAggregate(gpus: readonly GpuUsage[]): { util: number; label: string } | null {
  if (gpus.length === 0) return null;
  const first = gpus[0];
  if (gpus.length === 1 && first) return { util: first.util, label: first.name };
  return { util: Math.max(...gpus.map((g) => g.util)), label: `Máximo de ${gpus.length} GPU` };
}

/** Los `n` procesos que más CPU (sin medida, al final) o memoria usan. No muta la lista. */
export function topProcesses(processes: readonly ProcessInfo[], by: "cpu" | "mem", n = DETAIL_ROWS): ProcessInfo[] {
  const key = (p: ProcessInfo): number => (by === "cpu" ? (p.cpuPercent ?? -1) : p.memBytes);
  return [...processes].sort((a, b) => key(b) - key(a) || a.pid - b.pid).slice(0, n);
}

export function topDirs(dirs: readonly StorageDirSize[], n = DETAIL_ROWS): StorageDirSize[] {
  return [...dirs].sort((a, b) => b.bytes - a.bytes).slice(0, n);
}

/** Nivel en palabras (el color nunca es la única señal): alto desde 75 %, crítico desde 90 %. */
export function gaugeLevel(fraction: number): GaugeLevel {
  const f = clamp01(fraction);
  if (f >= 0.9) return "crítico";
  if (f >= 0.75) return "alto";
  return "normal";
}

export interface GaugeModel {
  id: GaugeId;
  label: string;
  available: boolean;
  /** 0..1 para el arco; 0 sin datos. */
  fraction: number;
  /** Texto del centro: «42 %», «↓ 1,2 MB/s ↑ 300 kB/s» o «Sin datos». */
  value: string;
  /** Línea secundaria (carga, nombre de la GPU, interfaces…). */
  caption: string | null;
  /** Motivo de «Sin datos». */
  reason: string | null;
  level: GaugeLevel;
  ariaLabel: string;
}

const LABELS: Record<GaugeId, string> = { cpu: "CPU", gpu: "GPU", ram: "RAM", disk: "Almacenamiento", net: "Red" };

function percentGauge(id: GaugeId, percent: number, caption: string | null): GaugeModel {
  const fraction = clamp01(percent / 100);
  const level = gaugeLevel(fraction);
  const value = `${Math.round(clamp01(percent / 100) * 100)} %`;
  const label = LABELS[id];
  return { id, label, available: true, fraction, value, caption, reason: null, level, ariaLabel: `${label}: ${value} de uso, ${level}${id === "gpu" && caption ? ` (${caption})` : ""}` };
}

function missing(id: GaugeId, reason: string): GaugeModel {
  const label = LABELS[id];
  return { id, label, available: false, fraction: 0, value: "Sin datos", caption: null, reason, level: "normal", ariaLabel: `${label}: sin datos. ${reason}` };
}

function netGauge(net: readonly NetInterfaceUsage[]): GaugeModel {
  const { rx, tx } = netTotals(net);
  const down = formatRate(rx);
  const up = formatRate(tx);
  const fraction = logScaleFraction(rx + tx);
  return {
    id: "net",
    label: LABELS.net,
    available: true,
    fraction,
    value: `↓ ${down} ↑ ${up}`,
    caption: net.length === 1 ? "1 interfaz" : `${net.length} interfaces`,
    reason: null,
    level: "normal",
    ariaLabel: `Red: bajada ${down}, subida ${up}`,
  };
}

/**
 * Indicadores en el orden de la petición: CPU, GPU (si la hay), RAM, Almacenamiento y Red.
 * GPU: con un connector ≥ v0.11.0 sin `gpu`, el servidor no tiene GPU legible y el indicador no
 * aparece; con uno anterior no se sabe, así que aparece «Sin datos» con el motivo.
 */
export function monitoringGauges(metrics: MonitoredMetrics | null, connectorVersion: string | null): GaugeModel[] {
  if (!metrics) {
    const reason = "El connector no ha enviado métricas";
    return (["cpu", "ram", "disk", "net"] as const).map((id) => missing(id, reason));
  }
  const modern = versionAtLeast(connectorVersion, MONITORING_MIN_VERSION);
  const upgrade = `Necesita connector ${MONITORING_MIN_VERSION}`;
  const gauges: GaugeModel[] = [percentGauge("cpu", metrics.cpu, `Carga 1 min: ${metrics.load.toFixed(2).replace(".", ",")}`)];
  const gpus = Array.isArray(metrics.gpu) ? metrics.gpu : [];
  const gpu = gpuAggregate(gpus);
  if (gpu) gauges.push(percentGauge("gpu", gpu.util, gpu.label));
  else if (!modern) gauges.push(missing("gpu", upgrade));
  gauges.push(percentGauge("ram", metrics.ram, null));
  gauges.push(percentGauge("disk", metrics.disk, "Disco raíz (/)"));
  const net = Array.isArray(metrics.net) ? metrics.net : [];
  if (net.length > 0) gauges.push(netGauge(net));
  else gauges.push(missing("net", modern ? "Esperando la segunda medición del connector" : upgrade));
  return gauges;
}
