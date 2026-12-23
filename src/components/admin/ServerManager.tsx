// Panel de gestión de servidores (Fase 4): lista, "Nuevo servidor", editar, instalar, auditoría,
// conectores, claves de agente y eliminar con confirmación por nombre. Es un diálogo modal sobre la ciudad.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { deleteBuilding, fetchAuditLog } from "../../lib/api-client";
import type { AuditEntry, TerminalMode, WorldSourceKind } from "../../lib/protocol";
import { filterByQuery } from "../../lib/text-search";
import { DEPARTMENTS, SERVER_STATE_INFO, type Building, type ConnectorInfo, type World } from "../../lib/types";
import { CONNECTOR_STATUS_INFO, ConfirmDialog, StatusChip, errorText, labelClass, primaryButton, secondaryButton, useModalDialog } from "../ConnectorPanel";
import AgentsView from "./AgentsView";
import { AUDIT_MODE_LABELS, auditKindLabel, filterAuditEntries, formatAuditTime, initialAuditBuilding } from "./audit-model";
import ConnectorsView from "./ConnectorsView";
import EditServer from "./EditServer";
import InstallStep from "./InstallStep";
import KeysView from "./KeysView";
import SearchBox from "./SearchBox";
import Wizard from "./Wizard";
import ServerAdminView from "./views/ServerAdminView";
import type { ViewTabId } from "./views/model";
import { ConfirmNameChip, ErrorLine, inputClass, useAction } from "./parts";
import { deleteConfirmMatches } from "./model";

export type ManagerView =
  | { kind: "list" }
  | { kind: "connectors" }
  | { kind: "keys" }
  | { kind: "agents" }
  | { kind: "wizard" } | { kind: "edit"; buildingId: string } | { kind: "install"; buildingId: string } | { kind: "audit"; buildingId?: string } | { kind: "admin"; buildingId: string; tab?: ViewTabId };

export interface ServerManagerProps {
  world: World;
  sourceKind: WorldSourceKind;
  initialView?: ManagerView;
  onClose: () => void;
  onMutated: () => void;
  /** `launch`: comando de arranque de la terminal completa (abrir un agente desde «Agentes»). */
  onOpenTerminal?: (buildingId: string, mode: TerminalMode, trigger: HTMLElement | null, launch?: string) => void;
  onConnectorChange?: (buildingId: string, connector: ConnectorInfo | null) => void;
}

/**
 * Vistas de primer nivel: las que la barra abre directamente y a las que «volver» y Escape
 * regresan. Cualquier otra vista (asistente, editar, instalar, auditoría…) vuelve a «Servidores».
 */
const HOME_TITLES = { list: "Servidores", connectors: "Conectores", keys: "Claves", agents: "Agentes" } as const;
type HomeKind = keyof typeof HOME_TITLES;

function isHomeKind(kind: ManagerView["kind"]): kind is HomeKind {
  return kind in HOME_TITLES;
}

/** Vista de primer nivel de origen: la que abrió el panel o, si no lo era, «Servidores». */
export function homeViewOf(initial: ManagerView): { kind: HomeKind } {
  return { kind: isHomeKind(initial.kind) ? initial.kind : "list" };
}

const smallButton =
  "inline-flex min-h-7 items-center justify-center border border-line px-2 py-0.5 text-[11px] text-ink hover:border-accent disabled:cursor-not-allowed disabled:opacity-45";

function countAgents(building: Building): number {
  return building.floors.reduce((sum, floor) => sum + floor.agents.length, 0);
}

/** Lo que se busca en «Servidores»: nombre, host, proveedor, región y los estados que se ven en la fila. */
function serverSearchFields(building: Building): string[] {
  const connector = building.connector ?? null;
  return [
    building.name,
    building.host,
    building.provider,
    building.region,
    SERVER_STATE_INFO[building.state].label,
    connector ? CONNECTOR_STATUS_INFO[connector.status].label : "Sin connector",
  ];
}

const AUDIT_LIMIT = 50;

/** Auditoría por servidor; `initialBuildingId` la abre en ese servidor (p. ej. desde el panel lateral). */
function AuditView({ world, initialBuildingId }: { world: World; initialBuildingId?: string | undefined }) {
  const [buildingId, setBuildingId] = useState(() => initialAuditBuilding(world.buildings, initialBuildingId));
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const selectId = useId();
  const shown = useMemo(() => (entries ? filterAuditEntries(entries, query) : []), [entries, query]);
  useEffect(() => {
    if (!buildingId) return;
    const controller = new AbortController();
    setEntries(null);
    setError(null);
    fetchAuditLog(buildingId, AUDIT_LIMIT, { signal: controller.signal })
      // Más reciente primero, aunque el Worker ya las ordene.
      .then((list) => setEntries([...list].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))))
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setError(errorText(caught));
      });
    return () => controller.abort();
  }, [buildingId]);
  if (world.buildings.length === 0) return <p className="text-xs text-ink-dim">No hay servidores que auditar.</p>;
  return (
    <div className="space-y-3" data-testid="audit-view">
      <label htmlFor={selectId} className={labelClass}>Servidor</label>
      <select id={selectId} data-testid="audit-building" value={buildingId} onChange={(event) => setBuildingId(event.target.value)} className={inputClass}>
        {world.buildings.map((b) => (
          <option key={b.id} value={b.id}>{b.name}</option>
        ))}
      </select>
      <ErrorLine message={error} />
      {!error && entries === null && <p role="status" className="text-xs text-ink-dim">Cargando…</p>}
      {entries && entries.length === 0 && <p className="text-xs text-ink-dim">Sin entradas de auditoría para este servidor.</p>}
      {entries && entries.length > 0 && (
        <>
          <SearchBox
            value={query}
            onChange={setQuery}
            label="Buscar en la auditoría"
            placeholder="Actor, tipo, modo, detalle, sesión o fecha"
            testId="audit-search"
            shown={shown.length}
            total={entries.length}
          />
          <ul className="space-y-1 text-[11px]" data-testid="audit-entries" aria-label={`Auditoría (últimas ${AUDIT_LIMIT})`}>
            {shown.map((entry) => (
              <li key={entry.id} data-testid="audit-row" data-kind={entry.kind} className="border border-line px-2 py-1">
                <time dateTime={entry.createdAt} className="tabular-nums text-ink-dim">{formatAuditTime(entry.createdAt)}</time> ·{" "}
                <span className="text-ink" title={entry.kind} data-testid="audit-row-kind">{auditKindLabel(entry.kind)}</span> · {entry.actor}
                {entry.mode && <> · {AUDIT_MODE_LABELS[entry.mode]}</>}
                {entry.sessionId && <span className="text-ink-dim"> · sesión {entry.sessionId}</span>}
                {entry.detail && <span className="block break-all text-ink-dim">{entry.detail}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function DeleteServerDialog({ building, onCancel, onDeleted }: { building: Building; onCancel: () => void; onDeleted: () => void }) {
  const action = useAction();
  const [typed, setTyped] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const connector = building.connector;
  return (
    <ConfirmDialog
      title="Eliminar servidor"
      testId="delete-dialog"
      confirmLabel="Eliminar servidor"
      danger
      busy={action.pending}
      error={action.error}
      confirmDisabled={!deleteConfirmMatches(typed, building.name)}
      initialFocus={inputRef}
      onCancel={onCancel}
      onConfirm={() =>
        void action.run(async () => {
          await deleteBuilding(building.id);
          onDeleted();
        })
      }
    >
      <p>
        Vas a eliminar <ConfirmNameChip name={building.name} />. Esto
        {connector && connector.status !== "revoked" ? " revoca su connector (se cortan sus sockets al instante)," : ""} borra sus
        pisos, agentes y métricas. El registro de auditoría se conserva.
      </p>
      <label htmlFor={inputId} className={labelClass}>
        Escribe el nombre exacto para confirmar
      </label>
      <input
        ref={inputRef}
        id={inputId}
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        disabled={action.pending}
        autoComplete="off"
        spellCheck={false}
        data-testid="delete-confirm-input"
        placeholder={building.name}
        className={inputClass}
      />
    </ConfirmDialog>
  );
}

export default function ServerManager({ world, sourceKind, initialView = { kind: "list" }, onClose, onMutated, onOpenTerminal, onConnectorChange }: ServerManagerProps) {
  const [view, setView] = useState<ManagerView>(initialView);
  const [toDelete, setToDelete] = useState<Building | null>(null);
  const [serverQuery, setServerQuery] = useState("");
  const visibleServers = useMemo(() => filterByQuery(world.buildings, serverQuery, serverSearchFields), [world.buildings, serverQuery]);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const isApi = sourceKind === "api";
  // Vista de primer nivel a la que se vuelve: la que abrió el panel («Servidores», «Conectores», «Claves» o «Agentes»).
  const home = homeViewOf(initialView);
  const atHome = view.kind === home.kind;

  // Escape: con el diálogo de borrar abierto lo gestiona él; si no, vuelve a la vista de primer nivel o cierra.
  const onKeyDown = useModalDialog(dialogRef, {
    onEscape: () => {
      if (toDelete) return;
      if (atHome) onClose();
      else setView(home);
    },
  });

  const find = (id: string): Building | undefined => world.buildings.find((b) => b.id === id);
  // Si el servidor abierto desaparece (p. ej. se borró), se vuelve a la lista.
  useEffect(() => {
    if ((view.kind === "edit" || view.kind === "install" || view.kind === "admin") && !find(view.buildingId) && world.buildings.length >= 0) {
      // En "install" el edificio recién creado puede tardar en llegar por WebSocket: no se sale.
      if (view.kind === "edit" || view.kind === "admin") setView({ kind: "list" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- depende solo del mundo y la vista
  }, [world, view]);

  const title =
    view.kind === "wizard" ? "Nuevo servidor" : view.kind === "edit" ? "Editar servidor" : view.kind === "install" ? "Instalar connector" : view.kind === "audit" ? "Auditoría" : view.kind === "admin" ? "Administrar" : HOME_TITLES[view.kind];
  const editing = view.kind === "edit" || view.kind === "install" || view.kind === "admin" ? find(view.buildingId) : undefined;

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-night/70 p-0 min-[861px]:items-center min-[861px]:p-4" data-testid="server-manager-backdrop">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="server-manager"
        onKeyDown={onKeyDown}
        className={`flex max-h-[92dvh] w-full ${view.kind === "admin" ? "max-w-4xl xl:max-w-6xl" : "max-w-3xl"} flex-col border border-line bg-panel text-ink shadow-[0_12px_40px_rgba(0,0,0,0.55)]`}
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            {!atHome && (
              <button type="button" data-testid="manager-back" className="mb-1 text-[11px] uppercase tracking-[0.12em] text-accent hover:underline" onClick={() => setView(home)}>
                ← {HOME_TITLES[home.kind]}
              </button>
            )}
            <h2 id={titleId} className="truncate text-sm font-semibold uppercase tracking-[0.16em] text-ink">
              {title}
              {editing ? ` · ${editing.name}` : ""}
            </h2>
          </div>
          <button type="button" data-testid="manager-close" className={secondaryButton} onClick={onClose}>
            Cerrar
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
          {!isApi && (
            <p className="mb-3 border border-line px-2 py-1.5 text-[11px] text-ink-dim" data-testid="demo-note">
              Modo demo: la gestión de servidores solo funciona con datos reales (modo API).
            </p>
          )}

          {view.kind === "list" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-ink-dim">{world.buildings.length} {world.buildings.length === 1 ? "servidor" : "servidores"}</p>
                <button type="button" data-testid="new-server" className={primaryButton} onClick={() => setView({ kind: "wizard" })} disabled={!isApi}>
                  + Nuevo servidor
                </button>
              </div>
              {world.buildings.length === 0 ? (
                <p className="border border-line p-4 text-center text-xs text-ink-dim" data-testid="manager-empty">
                  Aún no hay servidores. Añade el primero y verás su edificio aparecer en la ciudad.
                </p>
              ) : (
                <>
                  <SearchBox
                    value={serverQuery}
                    onChange={setServerQuery}
                    label="Buscar servidores"
                    placeholder="Nombre, host, proveedor, región o estado"
                    testId="servers-search"
                    shown={visibleServers.length}
                    total={world.buildings.length}
                  />
                  <ul className="space-y-2" data-testid="server-list">
                    {visibleServers.map((building) => {
                      const connector = building.connector ?? null;
                      return (
                        <li key={building.id} data-testid="server-row" className="border border-line p-3">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="truncate text-sm font-semibold text-ink" data-testid="server-row-name">{building.name}</p>
                              <p className="truncate text-[11px] text-ink-dim">{building.host || "sin host"}{building.provider ? ` · ${building.provider}` : ""}</p>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              <StatusChip info={SERVER_STATE_INFO[building.state]} />
                              {connector ? <StatusChip info={CONNECTOR_STATUS_INFO[connector.status]} /> : <span className="border border-line px-1.5 py-0.5 text-[11px] uppercase tracking-[0.12em] text-ink-dim">Sin connector</span>}
                            </div>
                          </div>
                          <p className="mt-1 text-[11px] text-ink-dim">
                            {building.floors.length} pisos · {countAgents(building)} agentes
                            {building.floors.length > 0 && (
                              <span aria-hidden="true" className="ml-2 inline-flex gap-0.5 align-middle">
                                {building.floors.map((f) => (
                                  <span key={f.id} className="inline-block size-1.5" style={{ backgroundColor: DEPARTMENTS[f.kind].color }} />
                                ))}
                              </span>
                            )}
                          </p>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            <button type="button" data-testid="server-admin" className={smallButton} onClick={() => setView({ kind: "admin", buildingId: building.id })} disabled={!isApi}>
                              Administrar
                            </button>
                            <button type="button" data-testid="server-edit" className={smallButton} onClick={() => setView({ kind: "edit", buildingId: building.id })} disabled={!isApi}>
                              Editar
                            </button>
                            <button type="button" data-testid="server-install" className={smallButton} onClick={() => setView({ kind: "install", buildingId: building.id })} disabled={!isApi}>
                              Instalar
                            </button>
                            <button type="button" data-testid="server-delete" className={`${smallButton} border-alert text-alert`} onClick={() => setToDelete(building)} disabled={!isApi}>
                              Eliminar
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </div>
          )}

          {view.kind === "connectors" && (
            <ConnectorsView
              world={world}
              isApi={isApi}
              onInstall={(buildingId) => setView({ kind: "install", buildingId })}
              {...(onConnectorChange ? { onConnectorChange } : {})}
            />
          )}

          {view.kind === "keys" && <KeysView world={world} isApi={isApi} />}

          {view.kind === "agents" && <AgentsView world={world} isApi={isApi} onOpenTab={(buildingId, tab) => setView({ kind: "admin", buildingId, tab })} {...(onOpenTerminal ? { onOpenTerminal } : {})} />}

          {view.kind === "wizard" && (
            <Wizard
              connectorOf={(id) => find(id)?.connector}
              isVisible={(id) => find(id) !== undefined}
              onMutated={onMutated}
              onCancel={() => setView({ kind: "list" })}
              onFinish={() => setView({ kind: "list" })}
            />
          )}

          {view.kind === "edit" && editing && (
            <EditServer
              building={editing}
              sourceKind={sourceKind}
              onMutated={onMutated}
              {...(onOpenTerminal ? { onOpenTerminal } : {})}
              {...(onConnectorChange ? { onConnectorChange } : {})}
              onOpenAudit={(buildingId) => setView({ kind: "audit", buildingId })}
            />
          )}

          {view.kind === "install" && (
            <InstallStep buildingId={view.buildingId} connector={editing?.connector} buildingVisible={editing !== undefined} disabled={!isApi} />
          )}

          {view.kind === "audit" && <AuditView world={world} initialBuildingId={view.buildingId} />}

          {view.kind === "admin" && editing && <ServerAdminView key={editing.id} building={editing} {...(view.tab ? { initialTab: view.tab } : {})} />}
        </div>
      </div>

      {toDelete && (
        <DeleteServerDialog
          building={toDelete}
          onCancel={() => setToDelete(null)}
          onDeleted={() => {
            setToDelete(null);
            onMutated();
          }}
        />
      )}
    </div>
  );
}
