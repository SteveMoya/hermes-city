// Vista principal: canvas de la ciudad (Three.js) + HUD + inspector.
// La selección vive aquí (useState); la escena y el inspector solo la leen y la proponen.
// El mundo llega de la capa worldSource (demo | api): el mismo componente sirve a ambas.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { allAgents, allFloors } from "../data/demo-world";
import { createCityScene } from "../game/scene";
import type { ConnectionStatus, WorldSnapshot } from "../lib/protocol";
import { DEPARTMENTS, FLOOR_KINDS, type CitySceneHandle, type Selection, type World } from "../lib/types";
import { getWorldSource, openAlerts } from "../lib/world-source";
import Inspector, { resolveSelection } from "./Inspector";

/** Mismo corte que el diseño: ≤860 px el inspector pasa a hoja inferior. */
const MOBILE_QUERY = "(max-width: 860px)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** Suscripción a una media query con valor inicial síncrono (client:only, sin SSR). */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** Si un id de la selección desapareció del mundo, baja al nivel válido más profundo. */
function normalizeSelection(world: World, selection: Selection): Selection {
  const { building, floor, agent } = resolveSelection(world, selection);
  if (agent && floor && building) return selection;
  if (floor && building) {
    return selection.level === "floor" ? selection : { level: "floor", buildingId: building.id, floorId: floor.id };
  }
  if (building) return selection.level === "building" ? selection : { level: "building", buildingId: building.id };
  return selection.level === "world" ? selection : { level: "world" };
}

const hudLabel = "text-[10px] uppercase tracking-[0.18em] text-ink-dim";

function Counter({ label, value, testId, alert = false }: { label: string; value: number; testId: string; alert?: boolean }) {
  return (
    <div className="flex flex-col items-end border border-line bg-panel/85 px-2.5 py-1.5">
      <span className={hudLabel}>{label}</span>
      <span
        data-testid={testId}
        className={`text-base font-semibold leading-tight tabular-nums ${alert ? "text-alert" : "text-ink"}`}
      >
        {value}
      </span>
    </div>
  );
}

/** Estado de la conexión: siempre texto + color, nunca solo color. */
const CONNECTION_INFO: Record<ConnectionStatus, { label: string; color: string; description: string }> = {
  demo: { label: "DEMO", color: "#94A3B8", description: "Datos de demostración, sin backend" },
  connecting: { label: "CONECTANDO", color: "#60A5FA", description: "Conectando con el servidor" },
  live: { label: "EN VIVO", color: "#34D399", description: "Recibiendo datos en vivo" },
  reconnecting: { label: "RECONECTANDO", color: "#FBBF24", description: "Conexión perdida, reintentando" },
  error: { label: "SIN CONEXIÓN", color: "#F87171", description: "Sin conexión con el servidor, reintentando" },
};

function ConnectionChip({ status }: { status: ConnectionStatus }) {
  const info = CONNECTION_INFO[status];
  return (
    <span
      data-testid="connection-status"
      data-status={status}
      title={info.description}
      aria-live="polite"
      className="inline-flex shrink-0 items-center gap-1.5 border px-1.5 py-0.5 text-[10px] font-semibold uppercase leading-none tracking-[0.14em]"
      style={{ borderColor: info.color, color: info.color }}
    >
      <span aria-hidden="true" className="inline-block size-1.5" style={{ backgroundColor: info.color }} />
      <span className="sr-only">Conexión: </span>
      {info.label}
    </span>
  );
}

export default function CityView() {
  // Una fuente por montaje; la elección (demo | api) se hace una vez al cargar.
  const source = useMemo(() => getWorldSource(), []);
  const [world, setWorld] = useState<WorldSnapshot | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>(source.kind === "demo" ? "demo" : "connecting");
  const [selection, setSelection] = useState<Selection>({ level: "world" });
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const reducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);
  const [sheetHeight, setSheetHeight] = useState(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<CitySceneHandle | null>(null);
  // Valores vivos para inicializar la escena sin recrearla en cada cambio.
  const initialRef = useRef({ selection, reducedMotion, world });
  initialRef.current = { selection, reducedMotion, world };

  // Suscripción a la fuente de datos; al desmontar se cierra (WebSocket, timers).
  useEffect(
    () =>
      source.subscribe(
        (next, nextStatus) => {
          setWorld(next);
          setStatus(nextStatus);
        },
        (nextStatus) => setStatus(nextStatus),
      ),
    [source],
  );

  const ready = world !== null;

  const counts = useMemo(
    () =>
      world
        ? {
            servers: world.buildings.length,
            agents: allAgents(world).length,
            floors: allFloors(world).length,
            alerts: openAlerts(world).length,
          }
        : null,
    [world],
  );

  const select = useCallback((next: Selection) => setSelection(next), []);

  // Crea la escena una sola vez, con el primer mundo recibido, y la libera al desmontar.
  useEffect(() => {
    const container = containerRef.current;
    const first = initialRef.current.world;
    if (!ready || !container || !first) return;
    const handle = createCityScene({
      container,
      world: first,
      onSelect: select,
      reducedMotion: initialRef.current.reducedMotion,
    });
    handle.setSelection(initialRef.current.selection);
    handleRef.current = handle;
    return () => {
      handleRef.current = null;
      handle.dispose();
    };
  }, [ready, select]);

  // Mundo nuevo → escena en sitio (o reconstrucción) y selección saneada si algo desapareció.
  useEffect(() => {
    if (!world) return;
    handleRef.current?.setWorld(world);
    setSelection((prev) => normalizeSelection(world, prev));
  }, [world]);

  // Inspector → escena.
  useEffect(() => {
    handleRef.current?.setSelection(selection);
  }, [selection]);

  useEffect(() => {
    handleRef.current?.setReducedMotion(reducedMotion);
  }, [reducedMotion]);

  // Altura real de la hoja inferior (cambia con el contenido de cada nivel).
  useEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    const observer = new ResizeObserver(() => setSheetHeight(Math.round(sheet.getBoundingClientRect().height)));
    observer.observe(sheet);
    return () => observer.disconnect();
  }, [ready]);

  // En escritorio el canvas ya está a la izquierda del panel: sin desplazamiento.
  const bottomInset = isMobile ? sheetHeight : 0;
  useEffect(() => {
    handleRef.current?.setViewportInset(bottomInset);
  }, [bottomInset, ready]);

  if (!world || !counts) {
    // Carga mínima (modo api): sin escena hasta tener el primer mundo.
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-night p-4 font-mono text-ink">
        <div className="border border-line bg-panel/85 px-4 py-3" role="status" aria-live="polite">
          <div className="flex items-center gap-2">
            <h1 className="text-sm font-bold uppercase tracking-[0.28em] text-ink">Hermes City</h1>
            <ConnectionChip status={status} />
          </div>
          <p className="mt-1.5 text-[11px] tracking-[0.08em] text-ink-dim">
            {status === "error" ? "Sin conexión con el servidor. Reintentando…" : "Cargando la ciudad…"}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 overflow-hidden bg-night font-mono text-ink">
      {/* Contenedor del canvas: la escena inserta aquí su <canvas> y el chip del piso. */}
      <div
        ref={containerRef}
        className="absolute inset-0 min-[861px]:right-[352px]"
        aria-label="Ciudad isométrica: haz click en un edificio, piso o agente"
        role="region"
      />

      {/* HUD superpuesto: no intercepta clicks para que lleguen al canvas. */}
      <div className="pointer-events-none absolute inset-0 z-10 min-[861px]:right-[352px]">
        <header className="flex flex-wrap items-start justify-between gap-2 p-3 min-[861px]:p-4">
          <div className="border border-line bg-panel/85 px-3 py-2">
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-bold uppercase tracking-[0.28em] text-ink min-[861px]:text-base">
                Hermes City
              </h1>
              <ConnectionChip status={status} />
            </div>
            <p className="mt-0.5 text-[11px] tracking-[0.08em] text-ink-dim">
              agents.city · {source.kind === "demo" ? "datos demo" : "datos en vivo"}
            </p>
          </div>
          <div className="flex gap-1.5" role="status" aria-label="Resumen de la ciudad">
            <Counter label="Servidores" value={counts.servers} testId="hud-servers" />
            <Counter label="Agentes" value={counts.agents} testId="hud-agents" />
            <Counter label="Pisos" value={counts.floors} testId="hud-floors" />
            <Counter label="Alertas" value={counts.alerts} testId="hud-alerts" alert={counts.alerts > 0} />
          </div>
        </header>

        {/* Pie: leyenda + controles. En móvil se apoya justo encima de la hoja inferior. */}
        <footer
          className="absolute inset-x-0 flex flex-wrap items-end justify-between gap-2 px-3 min-[861px]:px-4"
          style={{ bottom: bottomInset + (isMobile ? 8 : 16) }}
        >
          <section aria-label="Leyenda de departamentos" className="border border-line bg-panel/85 px-2.5 py-2">
            <h2 className={`${hudLabel} mb-1.5 hidden min-[861px]:block`}>Departamentos</h2>
            <ul className="flex flex-wrap gap-x-3 gap-y-1 min-[861px]:grid min-[861px]:grid-cols-1">
              {FLOOR_KINDS.map((kind) => {
                const dept = DEPARTMENTS[kind];
                return (
                  <li key={kind} className="flex items-center gap-1.5 text-[10px] text-ink min-[861px]:text-xs">
                    <span aria-hidden="true" className="inline-block size-2.5 shrink-0" style={{ backgroundColor: dept.color }} />
                    {dept.label}
                  </li>
                );
              })}
            </ul>
            {/* En móvil el hint va dentro de la leyenda para no robar alto a la ciudad. */}
            <p className="mt-1.5 text-[10px] uppercase tracking-[0.12em] text-ink-dim min-[861px]:hidden">
              Toca: seleccionar · Pellizca: zoom · Arrastra: mover
            </p>
          </section>
          <p className="hidden border border-line bg-panel/85 px-2.5 py-1.5 text-[11px] uppercase tracking-[0.14em] text-ink-dim min-[861px]:block">
            Click: seleccionar · Rueda: zoom · Arrastrar: mover
          </p>
        </footer>
      </div>

      {/* Inspector: columna derecha de 352 px o hoja inferior (máx. 46 % del alto). */}
      <div
        ref={sheetRef}
        className="absolute inset-x-0 bottom-0 z-20 flex max-h-[46dvh] flex-col border-t border-line shadow-[0_-8px_24px_rgba(0,0,0,0.45)] min-[861px]:inset-x-auto min-[861px]:top-0 min-[861px]:right-0 min-[861px]:max-h-none min-[861px]:w-[352px] min-[861px]:border-t-0 min-[861px]:border-l min-[861px]:shadow-none"
      >
        <div aria-hidden="true" className="flex shrink-0 justify-center bg-panel pt-2 min-[861px]:hidden">
          <span className="h-1 w-10 bg-line" />
        </div>
        <Inspector world={world} alerts={world.alerts} selection={selection} onSelect={select} />
      </div>
    </div>
  );
}
