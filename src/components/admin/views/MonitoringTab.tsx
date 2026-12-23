// Pestaña «Monitoreo»: indicadores tipo bisel (SVG hecho a mano) de CPU, GPU (si la hay), RAM,
// Almacenamiento y Red con la última medición del latido, que llega en vivo por el WebSocket. Cada
// indicador es un botón: al pulsarlo aparece debajo una lista corta de los mayores consumidores.
import { useId, useState } from "react";
import { requestStorage } from "../../../lib/admin-api";
import type { ServerAdminBundle, StorageAudit } from "../../../lib/admin-protocol";
import type { MonitoredMetrics } from "../../../lib/types";
import { labelClass } from "../../ConnectorPanel";
import { ErrorLine, useAction } from "../parts";
import { formatBytes, type Availability } from "./model";
import { DETAIL_ROWS, formatRate, gaugeArc, monitoringGauges, topDirs, topProcesses, type GaugeId, type GaugeLevel, type GaugeModel } from "./monitoring-model";
import { ActionButton, MeasuredAt } from "./parts";
import type { TabActions } from "./types";

const RADIUS = 38;
const TICKS = 11; // una marca cada 10 % del barrido

const LEVEL_STROKE: Record<GaugeLevel, string> = { normal: "stroke-accent", alto: "stroke-amber-400", crítico: "stroke-alert" };

/** Indicador circular: bisel exterior con marcas, arco de fondo, arco de valor y cifra en el centro. */
function Gauge({ gauge }: { gauge: GaugeModel }) {
  const arc = gaugeArc(gauge.fraction, RADIUS);
  const isNet = gauge.id === "net" && gauge.available;
  const ticks = Array.from({ length: TICKS }, (_, i) => {
    const deg = arc.rotation + (i * 270) / (TICKS - 1);
    const rad = (deg * Math.PI) / 180;
    const inner = 45;
    const outer = 48;
    return { x1: 50 + inner * Math.cos(rad), y1: 50 + inner * Math.sin(rad), x2: 50 + outer * Math.cos(rad), y2: 50 + outer * Math.sin(rad) };
  });
  const [down, up] = isNet ? gauge.value.split(" ↑ ") : [gauge.value, ""];
  return (
    <svg viewBox="0 0 100 100" role="img" aria-label={gauge.ariaLabel} className="block h-auto w-full max-w-[8.5rem]">
      {/* Bisel: aro exterior y marcas de escala. */}
      <circle cx="50" cy="50" r="49" className="fill-panel-2 stroke-line" strokeWidth="1" />
      {ticks.map((t, i) => (
        <line key={i} x1={t.x1} y1={t.y1} x2={t.x2} y2={t.y2} className="stroke-ink-dim/60" strokeWidth="1" />
      ))}
      <circle cx="50" cy="50" r="43.5" fill="none" className="stroke-night" strokeWidth="1.5" />
      <circle
        cx="50"
        cy="50"
        r={RADIUS}
        fill="none"
        strokeWidth="7"
        strokeLinecap="butt"
        transform={`rotate(${arc.rotation} 50 50)`}
        style={{ strokeDasharray: arc.trackDash }}
        className="stroke-line"
      />
      {gauge.available && (
        <circle
          cx="50"
          cy="50"
          r={RADIUS}
          fill="none"
          strokeWidth="7"
          strokeLinecap="butt"
          transform={`rotate(${arc.rotation} 50 50)`}
          style={{ strokeDasharray: arc.valueDash }}
          className={`${LEVEL_STROKE[gauge.level]} motion-safe:transition-[stroke-dasharray] motion-safe:duration-500`}
        />
      )}
      {isNet ? (
        <>
          <text x="50" y="44" textAnchor="middle" dominantBaseline="middle" className="fill-ink text-[9.5px] font-semibold tabular-nums">
            {down}
          </text>
          <text x="50" y="58" textAnchor="middle" dominantBaseline="middle" className="fill-ink text-[9.5px] font-semibold tabular-nums">
            ↑ {up}
          </text>
        </>
      ) : (
        <text x="50" y="50" textAnchor="middle" dominantBaseline="middle" className={`tabular-nums ${gauge.available ? "fill-ink text-[17px] font-semibold" : "fill-ink-dim text-[10px]"}`}>
          {gauge.value}
        </text>
      )}
      <text x="50" y="82" textAnchor="middle" dominantBaseline="middle" className="fill-ink-dim text-[7px] uppercase tracking-[0.14em]">
        {gauge.available ? gauge.level : "—"}
      </text>
    </svg>
  );
}

const rowClass = "flex items-baseline justify-between gap-3 border-b border-line/60 py-1 text-[11px] last:border-b-0";

function ProcessDetail({ bundle, by, refresh }: { bundle: ServerAdminBundle; by: "cpu" | "mem"; refresh: () => void | Promise<void> }) {
  const [loading, setLoading] = useState(false);
  const reload = () => {
    const pending = refresh();
    if (!pending) return;
    setLoading(true);
    void Promise.resolve(pending).finally(() => setLoading(false));
  };
  const state = bundle.processes;
  const rows = state ? topProcesses(state.processes, by) : [];
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {state ? <MeasuredAt iso={state.measuredAt} label="Procesos medidos" /> : <p className="text-[11px] text-ink-dim">Aún no hay lista de procesos de este servidor.</p>}
        <ActionButton testId="btn-monitoring-procs" enabled={!loading} reason={loading ? "Listando procesos…" : null} compact onClick={reload}>
          {loading ? "Listando…" : state ? "Actualizar procesos" : "Listar procesos"}
        </ActionButton>
      </div>
      {state && rows.length === 0 && <p className="text-[11px] text-ink-dim">El connector no devolvió procesos.</p>}
      {rows.length > 0 && (
        <ol className="min-w-0" data-testid="monitoring-proc-list">
          {rows.map((p) => (
            <li key={p.pid} className={rowClass} data-testid="monitoring-proc-row">
              <span className="min-w-0 truncate">
                <span className="font-mono text-ink">{p.name}</span> <span className="text-ink-dim">· PID {p.pid} · {p.user}</span>
              </span>
              <span className="shrink-0 tabular-nums text-ink">
                {by === "cpu" ? (p.cpuPercent === null ? "sin medida" : `${p.cpuPercent.toFixed(1).replace(".", ",")} %`) : formatBytes(p.memBytes)}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function DiskDetail({ buildingId, enabled, reason, percent }: { buildingId: string; enabled: boolean; reason: string | null; percent: string }) {
  const [audit, setAudit] = useState<StorageAudit | null>(null);
  const measure = useAction();
  const run = () =>
    void measure.run(async () => {
      setAudit(await requestStorage(buildingId, { op: "audit" }));
    });
  const dirs = audit ? topDirs(audit.topDirs) : [];
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {audit ? (
          <MeasuredAt iso={audit.measuredAt} label={`Usado ${formatBytes(audit.usage.usedBytes)} de ${formatBytes(audit.usage.totalBytes)} · medido`} />
        ) : (
          <p className="text-[11px] text-ink-dim">Disco raíz al {percent}. Mide para ver los {DETAIL_ROWS} directorios más grandes.</p>
        )}
        <ActionButton testId="btn-monitoring-disk-audit" enabled={enabled && !measure.pending} reason={reason} compact onClick={run}>
          {measure.pending ? "Midiendo…" : audit ? "Volver a medir" : "Medir"}
        </ActionButton>
      </div>
      <ErrorLine message={measure.error} />
      {audit && dirs.length === 0 && <p className="text-[11px] text-ink-dim">La auditoría no encontró directorios que listar.</p>}
      {dirs.length > 0 && (
        <ol className="min-w-0" data-testid="monitoring-dir-list">
          {dirs.map((d) => (
            <li key={d.path} className={rowClass} data-testid="monitoring-dir-row">
              <span className="min-w-0 break-all font-mono text-ink">{d.path}</span>
              <span className="shrink-0 tabular-nums text-ink">{formatBytes(d.bytes)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function GpuDetail({ metrics }: { metrics: MonitoredMetrics }) {
  return (
    <ol className="min-w-0" data-testid="monitoring-gpu-list">
      {(metrics.gpu ?? []).slice(0, 8).map((g, i) => (
        <li key={`${g.name}-${i}`} className={rowClass} data-testid="monitoring-gpu-row">
          <span className="min-w-0 truncate text-ink">{g.name}</span>
          <span className="shrink-0 tabular-nums text-ink">
            {Math.round(g.util)} %
            <span className="text-ink-dim">
              {" · "}
              {g.memUsedBytes !== undefined && g.memTotalBytes !== undefined ? `${formatBytes(g.memUsedBytes)} / ${formatBytes(g.memTotalBytes)}` : "memoria no disponible"}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function NetDetail({ metrics }: { metrics: MonitoredMetrics }) {
  return (
    <ol className="min-w-0" data-testid="monitoring-net-list">
      {(metrics.net ?? []).map((n) => (
        <li key={n.iface} className={rowClass} data-testid="monitoring-net-row">
          <span className="min-w-0 truncate font-mono text-ink">{n.iface}</span>
          <span className="shrink-0 tabular-nums text-ink" aria-label={`bajada ${formatRate(n.rxBytesPerSec)}, subida ${formatRate(n.txBytesPerSec)}`}>
            ↓ {formatRate(n.rxBytesPerSec)} ↑ {formatRate(n.txBytesPerSec)}
          </span>
        </li>
      ))}
    </ol>
  );
}

const DETAIL_TITLE: Record<GaugeId, string> = {
  cpu: `Procesos que más CPU usan (${DETAIL_ROWS})`,
  gpu: "GPU del servidor",
  ram: `Procesos que más memoria usan (${DETAIL_ROWS})`,
  disk: `Directorios más grandes (${DETAIL_ROWS})`,
  net: "Interfaces de red",
};

export default function MonitoringTab({
  buildingId,
  metrics,
  connectorVersion,
  bundle,
  availability,
  busy,
  refresh,
}: Pick<TabActions, "busy"> & {
  buildingId: string;
  metrics: MonitoredMetrics | null;
  connectorVersion: string | null;
  bundle: ServerAdminBundle;
  availability: Availability;
  refresh: () => void | Promise<void>;
}) {
  const [selected, setSelected] = useState<GaugeId | null>(null);
  const detailId = useId();
  const gauges = monitoringGauges(metrics, connectorVersion);
  const current = gauges.find((g) => g.id === selected) ?? null;
  const gated = availability.enabled && !busy;
  const gatedReason = availability.reason ?? (busy ? "Hay otra acción en curso en este servidor." : null);
  const disk = gauges.find((g) => g.id === "disk");

  return (
    <div className="space-y-3" data-testid="monitoring-tab">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className={labelClass}>Uso en vivo</h3>
        {metrics ? <MeasuredAt iso={metrics.measuredAt} /> : <p className="text-[11px] text-ink-dim">Sin medición todavía.</p>}
      </div>

      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5" aria-label="Indicadores de uso">
        {gauges.map((g) => {
          const pressed = selected === g.id;
          return (
            <li key={g.id} className="min-w-0">
              <button
                type="button"
                data-testid={`gauge-${g.id}`}
                aria-pressed={pressed}
                aria-controls={pressed ? detailId : undefined}
                onClick={() => setSelected(pressed ? null : g.id)}
                className={`flex w-full min-w-0 flex-col items-center gap-1 border px-2 pb-2 pt-3 text-center motion-safe:transition-colors ${pressed ? "border-accent bg-panel-2" : "border-line hover:border-accent/70"}`}
              >
                <Gauge gauge={g} />
                <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink">{g.label}</span>
                <span className="min-h-[1.25rem] max-w-full text-[10px] leading-tight text-ink-dim">{g.available ? g.caption : g.reason}</span>
              </button>
            </li>
          );
        })}
      </ul>

      {current && (
        <section id={detailId} aria-label={DETAIL_TITLE[current.id]} data-testid="monitoring-detail" className="space-y-2 border border-line px-3 py-2">
          <h4 className={labelClass}>{DETAIL_TITLE[current.id]}</h4>
          {!current.available || !metrics ? (
            <p className="text-[11px] text-ink-dim" data-testid="monitoring-detail-missing">
              Sin datos: {current.reason}.
            </p>
          ) : current.id === "cpu" || current.id === "ram" ? (
            <ProcessDetail bundle={bundle} by={current.id === "cpu" ? "cpu" : "mem"} refresh={refresh} />
          ) : current.id === "disk" ? (
            <DiskDetail buildingId={buildingId} enabled={gated} reason={gatedReason} percent={disk?.value ?? "—"} />
          ) : current.id === "gpu" ? (
            <GpuDetail metrics={metrics} />
          ) : (
            <NetDetail metrics={metrics} />
          )}
        </section>
      )}
    </div>
  );
}
