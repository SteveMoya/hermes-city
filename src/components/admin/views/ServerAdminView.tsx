// Vista de administración de un servidor: pestañas accesibles (Actualizaciones, Monitoreo, Seguridad,
// Procesos, Almacenamiento, Energía, Permisos), acciones con sondeo hasta estado final e historial. Sin allowActions es
// solo lectura. La pestaña de almacenamiento vive aquí: su canal síncrono no pasa por D1.
import { useCallback, useEffect, useId, useReducer, useRef, useState, type KeyboardEvent } from "react";
import { getServerAdmin, pollAction, requestAction, type ActionRequest } from "../../../lib/admin-api";
import type { ActionRecord, ServerAdminBundle } from "../../../lib/admin-protocol";
import { ApiError } from "../../../lib/api-client";
import type { Building } from "../../../lib/types";
import { errorText } from "../../ConnectorPanel";
import { ErrorLine } from "../parts";
import MonitoringTab from "./MonitoringTab";
import PermissionsTab from "./PermissionsTab";
import PowerTab from "./PowerTab";
import ProcessesTab from "./ProcessesTab";
import SecurityTab from "./SecurityTab";
import StorageTab from "./StorageTab";
import UpdatesTab from "./UpdatesTab";
import { ACTION_LABELS, VIEW_TABS, actionAvailability, advanceReboot, isFinalStatus, tabAfterKey, type RebootEvent, type RebootState, type ViewTabId } from "./model";
import { ActionHistory } from "./parts";

type AdminTabId = ViewTabId;

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export default function ServerAdminView({ building, initialTab = "updates" }: { building: Building; initialTab?: ViewTabId }) {
  const [bundle, setBundle] = useState<ServerAdminBundle | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<ActionRecord | null>(null);
  const [tab, setTab] = useState<AdminTabId>(initialTab);
  const [reboot, dispatchReboot] = useReducer((state: RebootState, event: RebootEvent) => advanceReboot(state, event), { phase: "idle", startedAt: 0 });
  const baseId = useId();
  const alive = useRef(true);
  const controller = useRef(new AbortController());
  const following = useRef<string | null>(null);

  useEffect(() => {
    alive.current = true;
    const ctl = new AbortController();
    controller.current = ctl;
    return () => {
      alive.current = false;
      ctl.abort();
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await getServerAdmin(building.id, { signal: controller.current.signal });
      if (!alive.current) return;
      setBundle(next);
      setLoadError(null);
    } catch (caught) {
      if (isAbort(caught) || !alive.current) return;
      setLoadError(errorText(caught));
    }
  }, [building.id]);

  /** Sondea la acción hasta su estado final y recarga el estado medido. */
  const follow = useCallback(
    async (record: ActionRecord) => {
      if (following.current === record.id) return;
      following.current = record.id;
      try {
        const final = await pollAction(building.id, record.id, {
          signal: controller.current.signal,
          onUpdate: (r) => {
            if (alive.current) setActive(r);
          },
        });
        if (final.action === "reboot" && final.status !== "ok" && alive.current) dispatchReboot({ type: "failed", now: Date.now() });
      } catch (caught) {
        if (!isAbort(caught) && alive.current) setError(errorText(caught));
      } finally {
        if (following.current === record.id) following.current = null;
        if (alive.current) await load();
      }
    },
    [building.id, load],
  );

  // Carga inicial; si ya había una acción en curso (otra pestaña, otro administrador), se retoma.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const first = await getServerAdmin(building.id, { signal: controller.current.signal });
        if (cancelled || !alive.current) return;
        setBundle(first);
        const running = first.actions.find((a) => !isFinalStatus(a.status));
        if (running) {
          setActive(running);
          void follow(running);
        }
      } catch (caught) {
        if (!isAbort(caught) && !cancelled && alive.current) setLoadError(errorText(caught));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [building.id, follow]);

  const connectorStatus = building.connector?.status ?? null;
  const connectorOnline = connectorStatus === "online";
  useEffect(() => {
    dispatchReboot({ type: "connector", online: connectorOnline, now: Date.now() });
  }, [connectorOnline]);
  useEffect(() => {
    if (reboot.phase === "idle") return;
    const id = window.setInterval(() => dispatchReboot({ type: "tick", now: Date.now() }), 5000);
    return () => window.clearInterval(id);
  }, [reboot.phase]);
  // Al volver a estado normal tras reiniciar, se recarga lo medido.
  const wasRebooting = useRef(false);
  useEffect(() => {
    if (reboot.phase !== "idle") wasRebooting.current = true;
    else if (wasRebooting.current) {
      wasRebooting.current = false;
      void load();
    }
  }, [reboot.phase, load]);

  const availability = actionAvailability(bundle?.capabilities ?? null, connectorStatus);
  const busy = (active !== null && !isFinalStatus(active.status)) || (bundle?.actions.some((a) => !isFinalStatus(a.status)) ?? false);

  const request = useCallback(
    async (req: ActionRequest) => {
      const record = await requestAction(building.id, req, { signal: controller.current.signal });
      if (!alive.current) return;
      setError(null);
      setActive(record);
      if (req.action === "reboot") dispatchReboot({ type: "requested", now: Date.now() });
      void follow(record);
    },
    [building.id, follow],
  );
  /** Igual que `request`, pero espera a que la acción termine: el refresco de procesos necesita saber cuándo acaba. */
  const requestAndWait = useCallback(
    async (req: ActionRequest) => {
      const record = await requestAction(building.id, req, { signal: controller.current.signal });
      if (!alive.current) return;
      setError(null);
      setActive(record);
      await follow(record);
    },
    [building.id, follow],
  );

  const trigger = useCallback(
    (req: ActionRequest) => {
      request(req).catch((caught: unknown) => {
        if (!isAbort(caught) && alive.current) setError(caught instanceof ApiError ? caught.message : errorText(caught));
      });
    },
    [request],
  );

  const refreshProcesses = useCallback(() => {
    if (following.current) return;
    if (availability.enabled && reboot.phase === "idle") {
      // 429 (otra acción en curso) en el refresco automático no es un error que mostrar.
      return requestAndWait({ action: "proc.list" }).catch(async (caught: unknown) => {
        if (isAbort(caught) || !alive.current) return;
        if (caught instanceof ApiError && caught.status === 429) {
          await load();
          return;
        }
        setError(errorText(caught));
      });
    }
    return load();
  }, [availability.enabled, reboot.phase, requestAndWait, load]);

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const next = tabAfterKey(tab, event.key);
    if (!next) return;
    event.preventDefault();
    setTab(next);
    document.getElementById(`${baseId}-tab-${next}`)?.focus();
  };

  const common = { serverName: building.name, busy: busy || reboot.phase !== "idle", request, trigger };
  const running = active && !isFinalStatus(active.status) ? active : null;

  // En pantallas anchas (xl, donde el diálogo pasa a max-w-6xl y la tabla de procesos conserva sus 640 px) las acciones recientes pasan a una
  // columna lateral con scroll propio; en móvil siguen debajo del panel.
  return (
    <div className={bundle ? "xl:grid xl:grid-cols-[minmax(0,1fr)_15rem] xl:items-start xl:gap-4" : ""} data-testid="admin-view">
      <div className="min-w-0 space-y-3" data-testid="admin-main">
        {!availability.enabled && bundle && (
          <div role="note" data-testid="readonly-notice" className="border border-line px-3 py-2 text-xs text-ink-dim">
            <p className="font-semibold uppercase tracking-[0.12em] text-ink">Solo lectura</p>
            <p className="mt-1">{availability.reason}</p>
            <p className="mt-1">Verás la última medición disponible, pero los botones de acción permanecen deshabilitados.</p>
          </div>
        )}
        <ErrorLine message={loadError} />
        <ErrorLine message={error} />
        {running && (
          <p role="status" data-testid="action-running" className="border border-accent px-3 py-1.5 text-xs text-accent">
            {ACTION_LABELS[running.action]}: {running.status === "pending" ? "en cola" : "en curso"}…
          </p>
        )}

        <div role="tablist" aria-label="Administración del servidor" className="flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line">
          {VIEW_TABS.map((t) => (
            <button
              key={t.id}
              id={`${baseId}-tab-${t.id}`}
              type="button"
              role="tab"
              data-testid={`tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`${baseId}-panel-${t.id}`}
              tabIndex={tab === t.id ? 0 : -1}
              onClick={() => setTab(t.id)}
              onKeyDown={onTabKey}
              className={`relative shrink-0 px-3 py-1.5 text-[11px] uppercase tracking-[0.1em] after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 ${tab === t.id ? "text-accent after:bg-accent" : "text-ink-dim after:bg-transparent hover:text-ink"}`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {!bundle && !loadError && (
          <p role="status" className="text-xs text-ink-dim">
            Cargando…
          </p>
        )}
        {bundle &&
          VIEW_TABS.map((t) => (
            <div key={t.id} id={`${baseId}-panel-${t.id}`} role="tabpanel" aria-labelledby={`${baseId}-tab-${t.id}`} hidden={tab !== t.id} tabIndex={0} data-testid={`panel-${t.id}`} className="pt-1">
              {tab === t.id && t.id === "updates" && (
                <UpdatesTab
                  {...common}
                  bundle={bundle}
                  availability={availability}
                  connectorVersion={building.connector?.version ?? null}
                  onSettings={(settings) => setBundle({ ...bundle, settings })}
                />
              )}
              {tab === t.id && t.id === "monitoring" && (
                <MonitoringTab
                  buildingId={building.id}
                  metrics={building.metrics}
                  connectorVersion={building.connector?.version ?? null}
                  bundle={bundle}
                  availability={availability}
                  busy={common.busy}
                  refresh={refreshProcesses}
                />
              )}
              {tab === t.id && t.id === "security" && <SecurityTab {...common} bundle={bundle} availability={availability} />}
              {tab === t.id && t.id === "processes" && <ProcessesTab {...common} bundle={bundle} availability={availability} refresh={refreshProcesses} />}
              {tab === t.id && t.id === "storage" && <StorageTab {...common} buildingId={building.id} availability={availability} />}
              {tab === t.id && t.id === "power" && <PowerTab {...common} bundle={bundle} availability={availability} rebootPhase={reboot.phase} connectorVersion={building.connector?.version ?? null} />}
              {tab === t.id && t.id === "permissions" && (
                <PermissionsTab
                  building={building}
                  capabilities={bundle.capabilities}
                  onSaved={(capabilities) => setBundle((prev) => (prev ? { ...prev, capabilities } : prev))}
                />
              )}
            </div>
          ))}
      </div>

      {bundle && (
        <aside
          aria-label="Acciones recientes"
          data-testid="actions-aside"
          className="mt-5 min-w-0 xl:sticky xl:top-0 xl:mt-0 xl:max-h-[calc(92dvh-7rem)] xl:overflow-y-auto xl:overscroll-contain xl:border-l xl:border-line xl:pl-4"
        >
          <ActionHistory actions={bundle.actions} />
        </aside>
      )}
    </div>
  );
}
