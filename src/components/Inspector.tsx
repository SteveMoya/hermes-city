// Inspector: recorrido mundo → servidor → piso → agente sin depender del canvas (RF-10..RF-14).
// Fase 3: la ficha del servidor incluye el panel del connector y la terminal; los agentes
// reales de Hermes llevan la insignia HERMES y su tarea en vivo.
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AGENT_STATE_INFO,
  DEPARTMENTS,
  SERVER_STATE_INFO,
  type Agent,
  type Building,
  type BuildingMetrics,
  type ConnectorInfo,
  type Floor,
  type Selection,
  type StateInfo,
  type World,
} from "../lib/types";
import type { Alert, AlertSeverity, TerminalMode, WorldSourceKind } from "../lib/protocol";
import ConnectorPanel from "./ConnectorPanel";

export interface InspectorProps {
  world: World;
  /** Alertas abiertas del mundo (Fase 2); se listan en la ficha del servidor afectado. */
  alerts?: readonly Alert[];
  selection: Selection;
  onSelect: (selection: Selection) => void;
  /** demo | api: las acciones del connector solo se habilitan con datos reales. */
  sourceKind?: WorldSourceKind;
  /** Abre la terminal sobre la ciudad; `trigger` recibe el foco al cerrarla. */
  onOpenTerminal?: (buildingId: string, mode: TerminalMode, trigger: HTMLElement | null) => void;
  /** Resultado de revocar o conmutar la terminal completa (actualización inmediata del mundo). */
  onConnectorChange?: (buildingId: string, connector: ConnectorInfo | null) => void;
  /** Abre la administración de ese servidor sin pasar por la lista de Servidores. */
  onOpenServerAdmin?: (buildingId: string) => void;
  /** Abre la vista «Auditoría» del panel de gestión filtrada a ese servidor. */
  onOpenAudit?: (buildingId: string) => void;
}

/** Acciones de Fase 3 que el inspector pasa a la ficha del servidor. */
type ConnectorActions = Pick<InspectorProps, "onOpenTerminal" | "onConnectorChange" | "onOpenServerAdmin" | "onOpenAudit"> & {
  sourceKind: WorldSourceKind;
};

// --- Utilidades de formato ---

/** Tiempo relativo en español: "ahora", "hace 3 min", "hace 2 h", "hace 4 d". */
export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "fecha desconocida";
  const seconds = Math.floor((now - then) / 1000);
  // Las fechas futuras (relojes desfasados) se tratan como "ahora".
  if (seconds < 45) return "ahora";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `hace ${Math.max(1, minutes)} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  return `hace ${Math.round(hours / 24)} d`;
}

const numberFormat = new Intl.NumberFormat("es-DO");

/** Reloj compartido para que los "hace X" se actualicen solos. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

// --- Resolución de la selección ---

interface Resolved {
  building: Building | null;
  floor: Floor | null;
  agent: Agent | null;
}

/** Convierte la selección (ids) en entidades; si un id no existe, se corta en el nivel válido. */
export function resolveSelection(world: World, selection: Selection): Resolved {
  const empty: Resolved = { building: null, floor: null, agent: null };
  if (selection.level === "world") return empty;
  const building = world.buildings.find((b) => b.id === selection.buildingId) ?? null;
  if (!building) return empty;
  if (selection.level === "building") return { building, floor: null, agent: null };
  const floor = building.floors.find((f) => f.id === selection.floorId) ?? null;
  if (!floor) return { building, floor: null, agent: null };
  if (selection.level === "floor") return { building, floor, agent: null };
  const agent = floor.agents.find((a) => a.id === selection.agentId) ?? null;
  return { building, floor, agent };
}

/** Selección del nivel inmediatamente superior (Escape / botón volver). */
export function parentSelection(selection: Selection): Selection {
  switch (selection.level) {
    case "world":
      return selection;
    case "building":
      return { level: "world" };
    case "floor":
      return { level: "building", buildingId: selection.buildingId };
    case "agent":
      return { level: "floor", buildingId: selection.buildingId, floorId: selection.floorId };
  }
}

// --- Piezas visuales ---

const labelClass = "text-[11px] uppercase tracking-[0.14em] text-ink-dim";

/** Chip de estado: siempre texto + color, nunca solo color. */
function StateChip({ info, prefix }: { info: StateInfo; prefix: string }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 border px-1.5 py-0.5 text-[11px] uppercase tracking-[0.12em]"
      style={{ borderColor: info.color, color: info.color }}
    >
      <span aria-hidden="true" className="inline-block size-2" style={{ backgroundColor: info.color }} />
      <span className="sr-only">{prefix}: </span>
      {info.label}
    </span>
  );
}

/** Agente real leído por el connector desde Hermes (texto, no solo color). */
function HermesBadge() {
  return (
    <span
      data-testid="hermes-badge"
      title="Agente real de Hermes, en vivo desde el connector"
      className="inline-flex shrink-0 items-center border border-[#C084FC] px-1 py-px text-[10px] font-semibold leading-none tracking-[0.14em] text-[#C084FC]"
    >
      HERMES
    </span>
  );
}

function BackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex max-w-full items-center gap-1 truncate text-[11px] uppercase tracking-[0.14em] text-ink-dim hover:text-ink"
    >
      <span aria-hidden="true">←</span> {label}
    </button>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-5">
      <h3 className={`${labelClass} mb-2 border-b border-line pb-1`}>{title}</h3>
      {children}
    </section>
  );
}

function MetricBar({ label, value }: { label: string; value: number }) {
  const pct = Math.min(100, Math.max(0, value));
  // Umbrales visuales; el valor numérico siempre acompaña a la barra.
  const color = pct >= 85 ? "#F87171" : pct >= 70 ? "#FBBF24" : "#38BDF8";
  return (
    <div className="grid grid-cols-[3.5rem_1fr_3rem] items-center gap-2 text-xs">
      <span className={labelClass}>{label}</span>
      <span
        className="h-2 border border-line bg-night"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <span className="block h-full" style={{ width: `${pct}%`, backgroundColor: color }} />
      </span>
      <span className="text-right tabular-nums text-ink">{pct} %</span>
    </div>
  );
}

function Metrics({ metrics, now }: { metrics: BuildingMetrics | null; now: number }) {
  if (metrics === null) {
    // Regla de oro: sin telemetría no se inventan números.
    return (
      <p className="border border-dashed border-line px-3 py-2 text-xs uppercase tracking-[0.14em] text-ink-dim">
        Sin telemetría
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <MetricBar label="CPU" value={metrics.cpu} />
      <MetricBar label="RAM" value={metrics.ram} />
      <MetricBar label="Disco" value={metrics.disk} />
      <dl className="grid grid-cols-2 gap-2 pt-1 text-xs">
        <div>
          <dt className={labelClass}>Load 1m</dt>
          <dd className="tabular-nums text-ink">{metrics.load.toFixed(2)}</dd>
        </div>
        <div>
          <dt className={labelClass}>Uptime</dt>
          <dd className="tabular-nums text-ink">{numberFormat.format(metrics.uptimeDays)} d</dd>
        </div>
      </dl>
      <p className="text-[11px] text-ink-dim">
        Actualizado <time dateTime={metrics.measuredAt}>{formatRelativeTime(metrics.measuredAt, now)}</time>
      </p>
    </div>
  );
}

const SEVERITY_INFO: Record<AlertSeverity, StateInfo> = {
  info: { label: "Info", color: "#60A5FA" },
  warning: { label: "Aviso", color: "#FBBF24" },
  critical: { label: "Crítica", color: "#F87171" },
};

function AlertList({ alerts, now }: { alerts: readonly Alert[]; now: number }) {
  return (
    <ul className="space-y-2" data-testid="building-alerts">
      {alerts.map((alert) => (
        <li key={alert.id} className="border border-line bg-panel-2/40 px-3 py-2 text-xs">
          <span className="flex items-center justify-between gap-2">
            <StateChip info={SEVERITY_INFO[alert.severity]} prefix="Severidad" />
            <time dateTime={alert.createdAt} className="shrink-0 text-[11px] text-ink-dim">
              {formatRelativeTime(alert.createdAt, now)}
            </time>
          </span>
          <span className="mt-1 block break-words text-ink">{alert.message}</span>
        </li>
      ))}
    </ul>
  );
}

const itemClass =
  "w-full border border-line bg-panel-2/40 px-3 py-2 text-left hover:border-accent hover:bg-panel-2 motion-safe:transition-colors";

function agentCount(building: Building): number {
  return building.floors.reduce((sum, f) => sum + f.agents.length, 0);
}

// --- Niveles ---

function WorldLevel({ world, onSelect }: { world: World; onSelect: InspectorProps["onSelect"] }) {
  return (
    <Section title={`Servidores (${world.buildings.length})`}>
      <ul className="space-y-2">
        {world.buildings.map((b) => (
          <li key={b.id}>
            <button
              type="button"
              data-testid="building-card"
              className={itemClass}
              onClick={() => onSelect({ level: "building", buildingId: b.id })}
            >
              <span className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-semibold text-ink">{b.name}</span>
                <StateChip info={SERVER_STATE_INFO[b.state]} prefix="Estado" />
              </span>
              <span className="mt-1 block truncate text-xs text-ink-dim">
                {b.host} · {b.provider}
              </span>
              <span className="mt-1 block text-[11px] uppercase tracking-[0.12em] text-ink-dim">
                {b.floors.length} pisos · {agentCount(b)} agentes
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function BuildingLevel({
  building,
  alerts,
  now,
  onSelect,
  actions,
}: {
  building: Building;
  alerts: readonly Alert[];
  now: number;
  onSelect: InspectorProps["onSelect"];
  actions: ConnectorActions;
}) {
  const floors = [...building.floors].sort((a, b) => b.position - a.position);
  const open = alerts.filter((a) => a.buildingId === building.id && a.resolvedAt === null);
  return (
    <>
      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
        {(
          [
            ["Host", building.host],
            ["Proveedor", building.provider],
            ["Región", building.region],
            ["SO", building.os],
          ] as const
        ).map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className={labelClass}>{k}</dt>
            <dd className="truncate text-ink">{v}</dd>
          </div>
        ))}
      </dl>
      <Section title="Métricas">
        <Metrics metrics={building.metrics} now={now} />
      </Section>
      {open.length > 0 && (
        <Section title={`Alertas abiertas (${open.length})`}>
          <AlertList alerts={open} now={now} />
        </Section>
      )}
      <Section title={`Pisos (${building.floors.length})`}>
        <ul className="space-y-2">
          {floors.map((f) => {
            const dept = DEPARTMENTS[f.kind];
            return (
              <li key={f.id}>
                <button
                  type="button"
                  data-testid="floor-item"
                  className={itemClass}
                  onClick={() => onSelect({ level: "floor", buildingId: building.id, floorId: f.id })}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm text-ink">{f.name}</span>
                    <span className="shrink-0 text-xs tabular-nums text-ink-dim">
                      {f.agents.length}/{f.capacity}
                    </span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-[11px] uppercase tracking-[0.12em] text-ink-dim">
                    <span
                      aria-hidden="true"
                      className="inline-block size-2 shrink-0"
                      style={{ backgroundColor: dept.color }}
                    />
                    Piso {f.position} · {dept.label}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </Section>
      {/* Acciones al final (PRD §13: métricas → pisos → acciones). */}
      <Section title="Connector y terminal">
        <ConnectorPanel
          building={building}
          sourceKind={actions.sourceKind}
          relativeTime={(iso) => formatRelativeTime(iso, now)}
          {...(actions.onOpenTerminal ? { onOpenTerminal: actions.onOpenTerminal } : {})}
          {...(actions.onConnectorChange ? { onConnectorChange: actions.onConnectorChange } : {})}
          {...(actions.onOpenServerAdmin ? { onOpenAdmin: actions.onOpenServerAdmin } : {})}
          {...(actions.onOpenAudit ? { onOpenAudit: actions.onOpenAudit } : {})}
        />
      </Section>
    </>
  );
}

function FloorLevel({
  building,
  floor,
  onSelect,
}: {
  building: Building;
  floor: Floor;
  onSelect: InspectorProps["onSelect"];
}) {
  const dept = DEPARTMENTS[floor.kind];
  return (
    <>
      <p className="mt-3 flex items-center gap-2 text-[11px] uppercase tracking-[0.14em]" style={{ color: dept.color }}>
        <span aria-hidden="true" className="inline-block size-2.5" style={{ backgroundColor: dept.color }} />
        {dept.label}
      </p>
      <p className="mt-2 text-xs leading-relaxed text-ink-dim">{dept.description}</p>
      <p className="mt-2 text-xs text-ink">
        <span className={labelClass}>Capacidad </span>
        <span className="tabular-nums">
          {floor.agents.length}/{floor.capacity}
        </span>
      </p>
      <Section title={`Agentes (${floor.agents.length})`}>
        {floor.agents.length === 0 ? (
          <p className="text-xs text-ink-dim">Piso vacío.</p>
        ) : (
          <ul className="space-y-2">
            {floor.agents.map((a) => (
              <li key={a.id}>
                <button
                  type="button"
                  data-testid="agent-item"
                  className={itemClass}
                  onClick={() =>
                    onSelect({ level: "agent", buildingId: building.id, floorId: floor.id, agentId: a.id })
                  }
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm text-ink">{a.name}</span>
                      {a.source === "hermes" && <HermesBadge />}
                    </span>
                    <StateChip info={AGENT_STATE_INFO[a.state]} prefix="Estado" />
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-ink-dim">{a.role}</span>
                  {a.source === "hermes" && a.task && (
                    <span className="mt-0.5 block truncate text-[11px] text-ink" data-testid="agent-live-task">
                      <span className="sr-only">Tarea en vivo: </span>
                      <span aria-hidden="true" className="text-[#C084FC]">
                        ▸{" "}
                      </span>
                      {a.task}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function AgentLevel({ agent, now }: { agent: Agent; now: number }) {
  const live = agent.source === "hermes";
  const rows: [string, ReactNode][] = [
    ["Rol", agent.role],
    ["Modelo", agent.model],
    [live ? "Tarea en vivo" : "Tarea", agent.task ?? <span className="text-ink-dim">Sin tarea</span>],
    ["Tokens hoy", <span className="tabular-nums">{numberFormat.format(agent.tokensToday)}</span>],
    ["Última actividad", <time dateTime={agent.lastSeenAt}>{formatRelativeTime(agent.lastSeenAt, now)}</time>],
    ["Sprite", `${agent.sprite.pack} / ${agent.sprite.palette}`],
  ];
  return (
    <div data-testid="agent-detail">
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <StateChip info={AGENT_STATE_INFO[agent.state]} prefix="Estado" />
        {live && <HermesBadge />}
      </div>
      {live && (
        <p className="mt-2 text-[11px] leading-relaxed text-ink-dim">
          Agente real de Hermes: estado y tarea llegan en vivo desde el connector del servidor.
        </p>
      )}
      <dl className="mt-4 space-y-3 text-xs">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt className={labelClass}>{k}</dt>
            {/* La tarea de un agente en vivo se anuncia al cambiar (lector de pantalla). */}
            <dd className="mt-0.5 break-words text-ink" aria-live={live && k === "Tarea en vivo" ? "polite" : undefined}>
              {v}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// --- Componente principal ---

const NO_ALERTS: readonly Alert[] = [];

export default function Inspector({
  world,
  alerts = NO_ALERTS,
  selection,
  onSelect,
  sourceKind = "demo",
  onOpenTerminal,
  onConnectorChange,
  onOpenServerAdmin,
  onOpenAudit,
}: InspectorProps) {
  const now = useNow(30_000);
  const { building, floor, agent } = resolveSelection(world, selection);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Nivel efectivo (si un id no existe se muestra el nivel válido más profundo).
  const level: Selection["level"] = agent ? "agent" : floor ? "floor" : building ? "building" : "world";
  const levelKey = `${level}:${building?.id ?? ""}:${floor?.id ?? ""}:${agent?.id ?? ""}`;
  const firstRender = useRef(true);

  // Al cambiar de nivel: scroll arriba y foco al título (no en la carga inicial).
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    titleRef.current?.focus({ preventScroll: true });
  }, [levelKey]);

  // Escape sube un nivel, tenga el foco el inspector o el canvas.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || selection.level === "world") return;
      event.preventDefault();
      onSelect(parentSelection(selection));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selection, onSelect]);

  let title: string = world.name;
  let kicker = "Ciudad";
  let back: ReactNode = null;
  let body: ReactNode = <WorldLevel world={world} onSelect={onSelect} />;
  let chip: ReactNode = null;

  if (building && floor && agent) {
    title = agent.name;
    kicker = "Agente";
    back = (
      <BackButton
        label={floor.name}
        onClick={() => onSelect({ level: "floor", buildingId: building.id, floorId: floor.id })}
      />
    );
    body = <AgentLevel agent={agent} now={now} />;
  } else if (building && floor) {
    title = floor.name;
    kicker = "Piso";
    back = <BackButton label={building.name} onClick={() => onSelect({ level: "building", buildingId: building.id })} />;
    body = <FloorLevel building={building} floor={floor} onSelect={onSelect} />;
  } else if (building) {
    title = building.name;
    kicker = "Servidor";
    back = <BackButton label="Ciudad" onClick={() => onSelect({ level: "world" })} />;
    chip = <StateChip info={SERVER_STATE_INFO[building.state]} prefix="Estado" />;
    const actions: ConnectorActions = {
      sourceKind,
      ...(onOpenTerminal ? { onOpenTerminal } : {}),
      ...(onConnectorChange ? { onConnectorChange } : {}),
      ...(onOpenServerAdmin ? { onOpenServerAdmin } : {}),
      ...(onOpenAudit ? { onOpenAudit } : {}),
    };
    body = <BuildingLevel building={building} alerts={alerts} now={now} onSelect={onSelect} actions={actions} />;
  }

  // Migas de pan solo informativas; la navegación es con el botón volver o Escape.
  const crumbs = [world.name, building?.name, floor?.name].filter((c): c is string => Boolean(c));

  return (
    <aside
      aria-label="Inspector"
      data-testid="inspector"
      className="flex min-h-0 flex-1 flex-col bg-panel text-ink"
    >
      <header className="shrink-0 border-b border-line px-4 pb-3 pt-3">
        <div className="flex min-h-5 items-center justify-between gap-2">
          {back ?? <span className={labelClass}>Inspector</span>}
          {level !== "world" && (
            <span className="hidden text-[10px] uppercase tracking-[0.14em] text-ink-dim min-[861px]:inline">
              Esc: subir
            </span>
          )}
        </div>
        {level !== "world" && (
          <p className="mt-1 truncate text-[11px] text-ink-dim" aria-label="Ruta">
            {crumbs.join(" / ")}
          </p>
        )}
        <p className={`${labelClass} mt-2`}>{kicker}</p>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <h2
            ref={titleRef}
            tabIndex={-1}
            data-testid="inspector-title"
            className="min-w-0 truncate text-lg font-semibold tracking-wide text-ink"
          >
            {title}
          </h2>
          {chip}
        </div>
      </header>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-5">
        {body}
      </div>
    </aside>
  );
}
