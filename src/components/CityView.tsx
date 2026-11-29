// Vista principal: canvas de la ciudad (Three.js) + HUD + inspector.
// La selección vive aquí (useState); la escena y el inspector solo la leen y la proponen.
// El mundo llega de la capa worldSource (demo | api): el mismo componente sirve a ambas.
// Fase 3: controles de cámara y día/noche en el HUD, y la terminal (carga diferida) sobre la ciudad.
// Fase 4: dos roles. "public" = ciudad 3D de solo lectura (nada seleccionable, sin datos);
// "admin" = interfaz completa + barra de administración y gestión de servidores.
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { allAgents, allFloors } from "../data/demo-world";
import { createCityScene } from "../game/scene";
import { loadSpriteRegistry } from "../game/sprite-packs";
import type { AuthState, ConnectionStatus, Role, TerminalMode, WorldSnapshot } from "../lib/protocol";
import { REPO_URL } from "../lib/site";
import {
  DAY_NIGHT_MODES,
  DEPARTMENTS,
  FLOOR_KINDS,
  type CitySceneHandle,
  type ConnectorInfo,
  type DayNightMode,
  type Selection,
  type World,
} from "../lib/types";
import { applyServerMessage, openAlerts, type WorldSource } from "../lib/world-source";
import AdminBar from "./admin/AdminBar";
import ServerManager, { type ManagerView } from "./admin/ServerManager";
import { baseButton } from "./ConnectorPanel";
import Inspector, { resolveSelection } from "./Inspector";
import type { TerminalProps } from "./Terminal";

/** Si el chunk de la terminal no carga (red), se muestra un aviso cerrable en vez de romper la app. */
function TerminalLoadError({ onClose }: TerminalProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => closeRef.current?.focus(), []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-night/80 p-4">
      <div role="alertdialog" aria-modal="true" aria-label="Error de la terminal" className="border border-alert bg-panel p-4 text-xs">
        <p className="text-alert">No se pudo cargar la terminal. Revisa la conexión y vuelve a intentarlo.</p>
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          className="mt-3 border border-line px-2.5 py-1 text-[11px] uppercase tracking-[0.12em] text-ink hover:border-accent"
        >
          Cerrar
        </button>
      </div>
    </div>
  );
}

// xterm y el diálogo viajan en su propio chunk: el paquete de la ciudad no crece.
const LazyTerminal = lazy(() => import("./Terminal").catch(() => ({ default: TerminalLoadError })));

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

const DAY_NIGHT_INFO: Record<DayNightMode, { label: string; description: string }> = {
  auto: { label: "Auto", description: "Según la hora local" },
  cycle: { label: "Ciclo", description: "Ciclo día/noche acelerado" },
  day: { label: "Día", description: "Siempre de día" },
  night: { label: "Noche", description: "Siempre de noche" },
};

const toolButton =
  "pointer-events-auto flex w-full items-center justify-center border border-line bg-panel text-ink hover:border-accent hover:text-accent motion-safe:transition-colors";

function ToolButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className={`${toolButton} size-8 text-lg leading-none min-[861px]:size-9`}>
      <span aria-hidden="true">{children}</span>
    </button>
  );
}

/** Barra vertical de cámara (S8) y luz (S9). En móvil, el selector de luz es un <select> compacto. */
function ViewToolbar({
  dayNight,
  onRotate,
  onReset,
  onDayNight,
}: {
  dayNight: DayNightMode;
  onRotate: (radians: number) => void;
  onReset: () => void;
  onDayNight: (mode: DayNightMode) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Controles de cámara e iluminación"
      data-testid="view-toolbar"
      className="pointer-events-auto flex w-10 flex-col items-stretch gap-1 border border-line bg-panel/85 p-1 min-[861px]:w-14"
    >
      <ToolButton label="Girar la cámara a la izquierda" onClick={() => onRotate(Math.PI / 8)}>
        ↺
      </ToolButton>
      <ToolButton label="Girar la cámara a la derecha" onClick={() => onRotate(-Math.PI / 8)}>
        ↻
      </ToolButton>
      <ToolButton label="Restablecer la vista" onClick={onReset}>
        ⌂
      </ToolButton>
      <span aria-hidden="true" className="my-0.5 h-px bg-line" />
      <div role="group" aria-label="Ciclo día/noche" className="hidden flex-col gap-1 min-[861px]:flex">
        {DAY_NIGHT_MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={dayNight === mode}
            title={DAY_NIGHT_INFO[mode].description}
            data-testid={`daynight-${mode}`}
            onClick={() => onDayNight(mode)}
            className={`${toolButton} h-7 text-[10px] uppercase tracking-[0.08em] aria-pressed:border-accent aria-pressed:bg-accent/15 aria-pressed:text-accent`}
          >
            {DAY_NIGHT_INFO[mode].label}
          </button>
        ))}
      </div>
      <label className="min-[861px]:hidden">
        <span className="sr-only">Ciclo día/noche</span>
        <select
          value={dayNight}
          data-testid="daynight-select"
          onChange={(event) => {
            const next = DAY_NIGHT_MODES.find((m) => m === event.target.value);
            if (next) onDayNight(next);
          }}
          className="h-8 w-full appearance-none border border-line bg-panel px-0.5 text-center text-[9px] uppercase text-ink"
        >
          {DAY_NIGHT_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {DAY_NIGHT_INFO[mode].label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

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

/** Vista pública: solo un punto discreto, sin información técnica. */
const PUBLIC_STATUS: Record<ConnectionStatus, { label: string; color: string }> = {
  demo: { label: "Demo", color: "#94A3B8" },
  connecting: { label: "Conectando", color: "#60A5FA" },
  live: { label: "En vivo", color: "#34D399" },
  reconnecting: { label: "Reconectando", color: "#FBBF24" },
  error: { label: "Sin conexión", color: "#F87171" },
};

function PublicStatusDot({ status }: { status: ConnectionStatus }) {
  const info = PUBLIC_STATUS[status];
  return (
    <span data-testid="public-status" data-status={status} role="status" className="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-[0.16em] text-ink-dim">
      <span aria-hidden="true" className="inline-block size-1.5 rounded-full" style={{ backgroundColor: info.color }} />
      {info.label}
    </span>
  );
}

/** Marca de GitHub (octicon oficial de 16×16) para el enlace al repositorio. */
function GitHubMark({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" className={className} fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/** Alto de la barra de administración (px): el resto de la interfaz se desplaza debajo. */
const ADMIN_BAR_HEIGHT = 44;

/**
 * Acciones del pie público: la misma forma de botón que el resto del producto
 * (`baseButton`), con el tinte de panel que necesita una pieza que flota sobre el canvas.
 * La primaria es la baliza; la secundaria solo enciende el borde al pasar.
 */
const publicCta = `${baseButton} border-accent bg-panel/90 text-accent hover:bg-accent/10`;
const publicSecondary = `${baseButton} gap-1.5 border-line bg-panel/70 text-ink hover:border-accent`;

export interface CityViewProps {
  source: WorldSource;
  role: Role;
  /** Sesión de administrador (solo role admin). */
  auth?: AuthState | null;
  /** Modo demo (astro dev sin Worker): admin falso sin sesión ni cierre de sesión. */
  demo?: boolean;
  /** Vista pública: abre el diálogo de acceso (recibe el botón para devolverle el foco). */
  onRequestLogin?: (trigger: HTMLElement | null) => void;
  onLogout?: () => void;
}

export default function CityView({ source, role, auth = null, demo = false, onRequestLogin, onLogout }: CityViewProps) {
  const isPublic = role === "public";
  const [manager, setManager] = useState<ManagerView | null>(null);
  const [world, setWorld] = useState<WorldSnapshot | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>(source.kind === "demo" ? "demo" : "connecting");
  const [selection, setSelection] = useState<Selection>({ level: "world" });
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const reducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);
  const [sheetHeight, setSheetHeight] = useState(0);
  // La escena arranca en "auto"; solo se le habla cuando el usuario cambia el modo.
  const [dayNight, setDayNight] = useState<DayNightMode>("auto");
  const [terminal, setTerminal] = useState<{
    buildingId: string;
    mode: TerminalMode;
    trigger: HTMLElement | null;
  } | null>(null);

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

  // Los packs de sprites se descargan antes de crear la escena (si falla, quedan los de serie).
  const [packsReady, setPacksReady] = useState(false);
  useEffect(() => {
    let alive = true;
    void loadSpriteRegistry().then(() => { if (alive) setPacksReady(true); });
    return () => { alive = false; };
  }, []);
  const ready = world !== null && packsReady;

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

  const rotate = useCallback((radians: number) => handleRef.current?.rotateBy(radians), []);
  const resetView = useCallback(() => handleRef.current?.resetView(), []);
  const changeDayNight = useCallback((mode: DayNightMode) => {
    setDayNight(mode);
    handleRef.current?.setDayNightMode(mode);
  }, []);

  const openTerminal = useCallback((buildingId: string, mode: TerminalMode, trigger: HTMLElement | null) => {
    setTerminal({ buildingId, mode, trigger });
  }, []);
  const closeTerminal = useCallback(() => setTerminal(null), []);

  // Resultado de una acción REST (revocar, terminal completa): se aplica con el mismo reductor
  // que los mensajes del WebSocket; el siguiente connector.status del servidor manda.
  const changeConnector = useCallback((buildingId: string, connector: ConnectorInfo | null) => {
    setWorld((prev) =>
      prev ? applyServerMessage(prev, { type: "connector.status", buildingId, connector, at: new Date().toISOString() }) : prev,
    );
  }, []);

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
      // Vista pública: sin picking, hover ni enfoque por click; la cámara sí funciona.
      interactive: !isPublic,
    });
    handle.setSelection(initialRef.current.selection);
    handleRef.current = handle;
    return () => {
      handleRef.current = null;
      handle.dispose();
    };
  }, [ready, select, isPublic]);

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

  // Si el edificio de la terminal desaparece del mundo, la terminal se cierra.
  const terminalBuilding = terminal && world ? (world.buildings.find((b) => b.id === terminal.buildingId) ?? null) : null;
  useEffect(() => {
    if (terminal && world && !terminalBuilding) setTerminal(null);
  }, [terminal, world, terminalBuilding]);

  if (!world || !counts) {
    // Carga mínima (modo api): sin escena hasta tener el primer mundo.
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-night p-4 font-mono text-ink">
        <div className="border border-line bg-panel/85 px-4 py-3" role="status" aria-live="polite">
          <div className="flex items-center gap-2">
            <h1 className="text-sm font-bold uppercase tracking-[0.28em] text-ink">Hermes City</h1>
            {isPublic ? <PublicStatusDot status={status} /> : <ConnectionChip status={status} />}
          </div>
          <p className="mt-1.5 text-[11px] tracking-[0.08em] text-ink-dim">
            {status === "error" ? "Sin conexión con el servidor. Reintentando…" : "Cargando la ciudad…"}
          </p>
          {isPublic && onRequestLogin && (
            <button
              type="button"
              data-testid="access-button"
              onClick={(event) => onRequestLogin(event.currentTarget)}
              className="mt-3 border border-line px-2.5 py-1 text-[10px] uppercase tracking-[0.16em] text-ink-dim hover:border-accent hover:text-accent"
            >
              Acceso
            </button>
          )}
        </div>
      </div>
    );
  }

  const noBuildings = world.buildings.length === 0;
  const mainRight = isPublic ? "" : "min-[861px]:right-[352px]";
  const topStyle = isPublic ? undefined : { top: ADMIN_BAR_HEIGHT };
  const toolbar = (
    <div className="absolute right-3 top-0 flex items-center min-[861px]:right-4" style={{ bottom: bottomInset }}>
      <ViewToolbar dayNight={dayNight} onRotate={rotate} onReset={resetView} onDayNight={changeDayNight} />
    </div>
  );

  if (isPublic) {
    const online = world.buildings.filter((building) => building.state !== "offline").length;
    const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
    // Resumen público: solo conteos que ya vienen en el snapshot público (sin hosts, nombres,
    // métricas ni alertas). Vive en texto accesible; no ocupa un píxel sobre la ciudad.
    const summary =
      counts.servers === 0
        ? "La ciudad todavía no tiene servidores."
        : `Ahora mismo: ${plural(counts.servers, "servidor", "servidores")}, ${plural(counts.floors, "departamento", "departamentos")} y ${plural(counts.agents, "agente", "agentes")} · ${plural(online, "servidor en línea", "servidores en línea")}.`;

    return (
      <div className="fixed inset-0 overflow-hidden bg-night font-mono text-ink" data-role="public">
        <div ref={containerRef} className="absolute inset-0" aria-label="Ciudad isométrica de servidores" role="img" />
        <div className="pointer-events-none absolute inset-0 z-10">
          <header className="flex items-start justify-between gap-2 p-3 min-[861px]:p-4">
            <div className="border border-line bg-panel/70 px-3 py-1.5">
              <h1 className="text-sm font-bold uppercase tracking-[0.28em] text-ink">Hermes City</h1>
              <PublicStatusDot status={status} />
            </div>
          </header>

          {/*
           * Capa semántica: la explicación del producto y el resumen agregado viven aquí, solo
           * para lectores de pantalla. El visitante vidente entiende el producto por lo que puede
           * hacer —mirar la ciudad y montar la suya—, así que no se añade nada visible encima.
           */}
          <section className="sr-only" aria-labelledby="public-explain-title">
            <h2 id="public-explain-title">Qué muestra la ciudad</h2>
            <p>
              Hermes City es un panel de operaciones con forma de city builder. Cada edificio es un servidor, cada
              piso un departamento y cada sprite un agente de Hermes con su estado real. La ciudad se actualiza con
              lo que mide el connector instalado en cada servidor; si un dato no se mide, no se muestra.
            </p>
            <p data-testid="public-summary">
              {summary}
            </p>
          </section>

          {noBuildings && (
            <div className="absolute inset-0 flex items-center justify-center p-6">
              <div data-testid="empty-city" className="pointer-events-auto max-w-xs border border-line bg-panel/90 px-4 py-4">
                <h2 className="text-sm font-semibold uppercase tracking-[0.14em] text-ink">Aquí aparecerá la ciudad</h2>
                <p className="mt-2 text-[11px] leading-relaxed text-ink-dim">
                  Cada edificio es un servidor, cada piso un departamento y cada sprite un agente.
                </p>
                <p className="mt-2 text-[11px] leading-relaxed text-ink-dim">
                  Sirve para ver de un vistazo qué servidor está sano y quién trabaja en qué, sin abrir una tabla.
                </p>
                <a
                  href={REPO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-3 inline-flex text-[11px] tracking-[0.08em] text-accent underline underline-offset-4 hover:text-ink motion-safe:transition-colors"
                >
                  Abre el repositorio
                </a>
              </div>
            </div>
          )}
          <footer className="absolute inset-x-0 bottom-0 flex flex-wrap items-end justify-between gap-2 p-3 min-[861px]:p-4">
            <p className="hidden border border-line bg-panel/70 px-2.5 py-1.5 text-[11px] uppercase tracking-[0.14em] text-ink-dim min-[861px]:block">
              Rueda: zoom · Arrastrar: mover
            </p>
            <div className="pointer-events-auto ml-auto flex flex-wrap items-center justify-end gap-2">
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="install-cta"
                title="Monta tu propia instancia desde el repositorio"
                className={publicCta}
              >
                Monta tu ciudad →
              </a>
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="github-link"
                aria-label="Ver el código de Hermes City en GitHub"
                title="Repositorio en GitHub"
                className={publicSecondary}
              >
                <GitHubMark className="size-4 shrink-0" />
                GitHub
              </a>
              <button
                type="button"
                data-testid="access-button"
                onClick={(event) => onRequestLogin?.(event.currentTarget)}
                title="Acceso de administración"
                className="inline-flex min-h-8 items-center bg-panel/90 px-2 text-[10px] uppercase tracking-[0.16em] text-ink-dim underline underline-offset-4 hover:text-ink motion-safe:transition-colors"
              >
                Acceso
              </button>
            </div>
          </footer>
          {toolbar}
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 overflow-hidden bg-night font-mono text-ink" data-role="admin">
      <AdminBar
        username={auth?.username ?? "admin"}
        expiresAt={auth?.expiresAt ?? null}
        demo={demo}
        onOpenServers={() => setManager({ kind: "list" })}
        onOpenConnectors={() => setManager({ kind: "list" })}
        onOpenAudit={() => setManager({ kind: "audit" })}
        onLogout={() => onLogout?.()}
      />
      {/* Contenedor del canvas: la escena inserta aquí su <canvas> y el chip del piso. */}
      <div
        ref={containerRef}
        style={topStyle}
        className={`absolute inset-x-0 bottom-0 ${mainRight}`}
        aria-label="Ciudad isométrica: haz click en un edificio, piso o agente"
        role="region"
      />

      {/* HUD superpuesto: no intercepta clicks para que lleguen al canvas. */}
      <div style={topStyle} className={`pointer-events-none absolute inset-x-0 bottom-0 z-10 ${mainRight}`}>
        {noBuildings && (
          <div className="absolute inset-0 flex items-center justify-center p-6">
            <div data-testid="empty-city" className="pointer-events-auto max-w-xs border border-line bg-panel/90 px-4 py-4 text-center">
              <p className="text-sm font-semibold text-ink">Tu ciudad está vacía</p>
              <p className="mt-1 text-[11px] leading-relaxed text-ink-dim">Añade un servidor y verás su edificio aparecer aquí.</p>
              <button
                type="button"
                data-testid="empty-new-server"
                onClick={() => setManager({ kind: "wizard" })}
                className="mt-3 border border-accent px-3 py-1.5 text-[11px] uppercase tracking-[0.12em] text-accent hover:bg-accent/10"
              >
                + Nuevo servidor
              </button>
            </div>
          </div>
        )}
        <header className="flex flex-wrap items-start justify-between gap-2 p-3 min-[861px]:p-4">
          <div className="border border-line bg-panel/85 px-3 py-2">
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-bold uppercase tracking-[0.28em] text-ink min-[861px]:text-base">
                Hermes City
              </h1>
              <ConnectionChip status={status} />
            </div>
            <p className="mt-0.5 text-[11px] tracking-[0.08em] text-ink-dim">
              agents.city · {demo ? "datos demo" : "datos en vivo"}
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

        {/* Barra de cámara/luz: borde derecho, centrada en el alto visible (entre cabecera y leyenda). */}
        {toolbar}
      </div>

      {/* Inspector: columna derecha de 352 px o hoja inferior (máx. 46 % del alto). */}
      <div
        ref={sheetRef}
        className="absolute inset-x-0 bottom-0 z-20 flex max-h-[46dvh] flex-col border-t border-line shadow-[0_-8px_24px_rgba(0,0,0,0.45)] min-[861px]:inset-x-auto min-[861px]:top-11 min-[861px]:right-0 min-[861px]:max-h-none min-[861px]:w-[352px] min-[861px]:border-t-0 min-[861px]:border-l min-[861px]:shadow-none"
      >
        <div aria-hidden="true" className="flex shrink-0 justify-center bg-panel pt-2 min-[861px]:hidden">
          <span className="h-1 w-10 bg-line" />
        </div>
        <Inspector
          world={world}
          alerts={world.alerts}
          selection={selection}
          onSelect={select}
          sourceKind={source.kind}
          onOpenTerminal={openTerminal}
          onConnectorChange={changeConnector}
        />
      </div>

      {manager && (
        <ServerManager
          world={world}
          sourceKind={source.kind}
          initialView={manager}
          onClose={() => setManager(null)}
          onMutated={() => source.refresh?.()}
          onOpenTerminal={openTerminal}
          onConnectorChange={changeConnector}
        />
      )}

      {terminal && terminalBuilding && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-night/80" role="status">
              <p className="border border-line bg-panel px-4 py-3 text-xs text-ink">Cargando terminal…</p>
            </div>
          }
        >
          <LazyTerminal
            key={`${terminal.buildingId}:${terminal.mode}`}
            building={terminalBuilding}
            mode={terminal.mode}
            onClose={closeTerminal}
            returnFocusTo={terminal.trigger}
          />
        </Suspense>
      )}
    </div>
  );
}
