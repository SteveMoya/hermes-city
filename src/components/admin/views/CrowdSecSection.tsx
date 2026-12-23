// Sección «CrowdSec» de la pestaña «Seguridad»: instalar el motor y el bouncer de cortafuegos desde el
// repositorio oficial firmado, ver alertas y decisiones (bots y comportamiento malicioso) del servidor o de
// todos, y, opcionalmente, inscribir la instancia en la CrowdSec Console. Solo administración.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { getServerAdmin, listAdminServers } from "../../../lib/admin-api";
import type { CrowdSecAlert, CrowdSecDecision, ServerAdminBundle } from "../../../lib/admin-protocol";
import { filterByQuery } from "../../../lib/text-search";
import { errorText, labelClass } from "../../ConnectorPanel";
import { ConfirmNameChip, ErrorLine, inputClass } from "../parts";
import SearchBox from "../SearchBox";
import {
  aggregateCrowdSec,
  alertSearchFields,
  decisionCounts,
  decisionSearchFields,
  enrollKeyProblem,
  mapWithLimit,
  sortAlertsNewestFirst,
  type CrowdSecOverview,
  type ServerCrowdSec,
} from "./crowdsec-model";
import { PackageIcon, RestartIcon, ShieldIcon } from "./icons";
import { crowdsecBlock, type Availability } from "./model";
import { ActionButton, MeasuredAt, TypedConfirm, exactTime, tableWrap } from "./parts";
import type { TabActions } from "./types";

/** Lecturas a la vez en «Todos los servidores»: poca carga para el Worker y para D1. */
const ALL_SERVERS_CONCURRENCY = 2;

type Scope = "server" | "all";
type Dialog = null | "install" | "enroll";
type AllState = { phase: "idle" } | { phase: "loading" } | { phase: "ready"; overview: CrowdSecOverview };

const th = "px-2 py-1 font-normal";
const td = "px-2 py-1";

function AlertsTable({ alerts, withServer, testId }: { alerts: ReadonlyArray<CrowdSecAlert & { key?: string; serverName?: string }>; withServer: boolean; testId: string }) {
  return (
    <div className={tableWrap} data-testid={testId}>
      <table className="w-full min-w-[420px] text-left text-[11px]">
        <caption className="sr-only">Alertas de CrowdSec</caption>
        <thead className="text-ink-dim">
          <tr>
            {withServer && <th scope="col" className={th}>Servidor</th>}
            <th scope="col" className={th}>Escenario</th>
            <th scope="col" className={th}>IP</th>
            <th scope="col" className={th}>País</th>
            <th scope="col" className={th}>Cuándo</th>
          </tr>
        </thead>
        <tbody>
          {alerts.map((a) => (
            <tr key={a.key ?? String(a.id)} className="border-t border-line" data-testid="crowdsec-alert-row">
              {withServer && <td className={`${td} text-ink`}>{a.serverName}</td>}
              <td className={`${td} break-all text-alert`}>
                {a.scenario}
                {a.eventsCount !== null && <span className="ml-1 text-ink-dim">({a.eventsCount} eventos)</span>}
              </td>
              <td className={`${td} break-all text-ink`}>{a.sourceIp}</td>
              <td className={`${td} text-ink-dim`}>{a.sourceCountry ?? "—"}</td>
              <td className={`${td} text-ink-dim`}>
                <time dateTime={a.createdAt}>{exactTime(a.createdAt)}</time>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DecisionsTable({ decisions }: { decisions: readonly CrowdSecDecision[] }) {
  return (
    <div className={tableWrap} data-testid="crowdsec-decisions">
      <table className="w-full min-w-[420px] text-left text-[11px]">
        <caption className="sr-only">Decisiones activas de CrowdSec</caption>
        <thead className="text-ink-dim">
          <tr>
            <th scope="col" className={th}>IP o rango</th>
            <th scope="col" className={th}>Tipo</th>
            <th scope="col" className={th}>Duración</th>
            <th scope="col" className={th}>Origen</th>
          </tr>
        </thead>
        <tbody>
          {decisions.map((d) => (
            <tr key={d.id} className="border-t border-line" data-testid="crowdsec-decision-row">
              <td className={`${td} break-all text-ink`}>
                {d.value}
                <span className="ml-1 text-ink-dim">({d.scope})</span>
              </td>
              <td className={`${td} text-alert`}>{d.type}</td>
              <td className={`${td} text-ink-dim`}>{d.duration}</td>
              <td className={`${td} text-ink-dim`}>
                {d.origin}
                {d.scenario && <span className="block break-all">{d.scenario}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function CrowdSecSection({ bundle, availability, busy, serverName, request, trigger }: TabActions & { bundle: ServerAdminBundle; availability: Availability }) {
  const headingId = useId();
  const keyId = useId();
  const state = bundle.crowdsec ?? null;
  const installed = bundle.capabilities.crowdsec === true || state?.installed === true;
  const [scope, setScope] = useState<Scope>("server");
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<Dialog>(null);
  const [enrollKey, setEnrollKey] = useState("");
  const [enrollTouched, setEnrollTouched] = useState(false);
  const [enrolled, setEnrolled] = useState(false);
  const [servers, setServers] = useState<Array<{ id: string; name: string; connectorVersion: string | null }> | null>(null);
  const [serversError, setServersError] = useState<string | null>(null);
  const [all, setAll] = useState<AllState>({ phase: "idle" });
  const alive = useRef(true);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    alive.current = true;
    const ctl = new AbortController();
    controller.current = ctl;
    listAdminServers({ signal: ctl.signal })
      .then((list) => {
        if (alive.current) setServers(list);
      })
      .catch((caught: unknown) => {
        if (!alive.current || (caught instanceof DOMException && caught.name === "AbortError")) return;
        setServersError(errorText(caught));
      });
    return () => {
      alive.current = false;
      ctl.abort();
    };
  }, []);

  // Sin la lista no se sabe la versión: se espera; si no se pudo leer, decide el connector.
  const own = servers?.find((s) => s.id === bundle.buildingId) ?? null;
  const versionReason = servers === null && serversError === null ? "Comprobando la versión del connector…" : crowdsecBlock(own?.connectorVersion ?? null);
  const blocked = versionReason ?? availability.reason ?? (busy ? "Hay otra acción en curso en este servidor." : null);
  const canAct = blocked === null && availability.enabled && !busy;

  const loadAll = useCallback(async () => {
    if (!servers) return;
    setAll({ phase: "loading" });
    const signal = controller.current?.signal;
    const entries = await mapWithLimit(servers, ALL_SERVERS_CONCURRENCY, async (s): Promise<ServerCrowdSec> => {
      try {
        const b = await getServerAdmin(s.id, signal ? { signal } : {});
        return { buildingId: s.id, name: s.name, state: b.crowdsec ?? null, error: null };
      } catch (caught) {
        return { buildingId: s.id, name: s.name, state: null, error: errorText(caught) };
      }
    });
    if (alive.current) setAll({ phase: "ready", overview: aggregateCrowdSec(entries) });
  }, [servers]);

  useEffect(() => {
    if (scope === "all" && all.phase === "idle" && servers) void loadAll();
  }, [scope, all.phase, servers, loadAll]);

  const alerts = useMemo(() => filterByQuery(sortAlertsNewestFirst(state?.alerts ?? []), query, alertSearchFields), [state, query]);
  const decisions = useMemo(() => filterByQuery(state?.decisions ?? [], query, decisionSearchFields), [state, query]);
  const counts = decisionCounts(state?.decisions ?? []);
  const allAlerts = all.phase === "ready" ? filterByQuery(all.overview.alerts, query, alertSearchFields) : [];
  const keyProblem = enrollKeyProblem(enrollKey);

  const scopeButton = (value: Scope, label: string, testId: string) => (
    <button
      type="button"
      aria-pressed={scope === value}
      data-testid={testId}
      onClick={() => setScope(value)}
      className={`border px-2 py-1 text-[11px] uppercase tracking-[0.1em] ${scope === value ? "border-accent text-accent" : "border-line text-ink-dim hover:text-ink"}`}
    >
      {label}
    </button>
  );

  return (
    <section aria-labelledby={headingId} data-testid="crowdsec-section" className="space-y-3 border-t border-line pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className={labelClass}>
          CrowdSec
        </h3>
        <div role="group" aria-label="Alcance" className="flex gap-1">
          {scopeButton("server", "Este servidor", "crowdsec-scope-server")}
          {scopeButton("all", "Todos los servidores", "crowdsec-all")}
        </div>
      </div>
      <p className="text-[11px] text-ink-dim">
        CrowdSec analiza los registros del servidor, detecta bots y comportamiento malicioso (fuerza bruta, escaneos, abuso
        de la web) y su bouncer de cortafuegos bloquea esas IP. Aquí ves sus alertas y las decisiones activas.
      </p>
      {versionReason && (
        <p role="note" data-testid="crowdsec-version-block" className="border border-[#FBBF24] px-3 py-2 text-xs text-[#FBBF24]">
          {versionReason}
        </p>
      )}

      {scope === "all" ? (
        <div className="space-y-2" data-testid="crowdsec-all-view">
          <div className="flex flex-wrap items-center gap-2">
            <ActionButton testId="crowdsec-all-reload" enabled={servers !== null && all.phase !== "loading"} reason={servers === null ? "Cargando la lista de servidores…" : "Leyendo…"} onClick={() => void loadAll()}>
              <RestartIcon />
              Volver a leer
            </ActionButton>
            <p className="text-[11px] text-ink-dim">Muestra lo último que informó cada servidor; para datos al momento usa «Actualizar» en cada uno.</p>
          </div>
          <ErrorLine message={serversError} />
          {all.phase === "loading" && (
            <p role="status" className="text-xs text-ink-dim">
              Leyendo los servidores…
            </p>
          )}
          {all.phase === "ready" && (
            <>
              <p className="text-xs text-ink" data-testid="crowdsec-all-totals">
                {all.overview.totals.alerts} alertas · {all.overview.totals.decisions} decisiones activas en {all.overview.servers.length} servidores
              </p>
              <div className={tableWrap} data-testid="crowdsec-all-servers">
                <table className="w-full min-w-[420px] text-left text-[11px]">
                  <caption className="sr-only">CrowdSec por servidor</caption>
                  <thead className="text-ink-dim">
                    <tr>
                      <th scope="col" className={th}>Servidor</th>
                      <th scope="col" className={th}>Estado</th>
                      <th scope="col" className={th}>Alertas</th>
                      <th scope="col" className={th}>Decisiones</th>
                    </tr>
                  </thead>
                  <tbody>
                    {all.overview.servers.map((s) => (
                      <tr key={s.buildingId} className="border-t border-line" data-testid="crowdsec-all-server-row">
                        <td className={`${td} text-ink`}>{s.name}</td>
                        <td className={`${td} text-ink-dim`}>{s.error ?? (s.installed === null ? "Sin datos" : s.installed ? "Instalado" : "No instalado")}</td>
                        <td className={`${td} ${s.alerts > 0 ? "text-alert" : "text-ink"}`}>{s.alerts}</td>
                        <td className={`${td} text-ink`}>{s.decisions}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <SearchBox value={query} onChange={setQuery} label="Buscar alertas" placeholder="Escenario, IP o país" testId="crowdsec-search" shown={allAlerts.length} total={all.overview.alerts.length} />
              {all.overview.alerts.length === 0 ? (
                <p className="text-xs text-ink-dim">Ningún servidor ha informado alertas.</p>
              ) : (
                <AlertsTable alerts={allAlerts} withServer testId="crowdsec-alerts" />
              )}
            </>
          )}
        </div>
      ) : !installed ? (
        <div className="space-y-2">
          <p role="note" data-testid="crowdsec-unavailable" className="border border-line px-3 py-2 text-xs text-ink-dim">
            CrowdSec no está instalado en este servidor.
          </p>
          <ActionButton testId="crowdsec-install" enabled={canAct} reason={blocked} variant="primary" onClick={() => setDialog("install")}>
            <PackageIcon />
            Instalar CrowdSec
          </ActionButton>
          <p className="text-[11px] text-ink-dim">
            Instala el motor de CrowdSec y su bouncer de cortafuegos desde el repositorio oficial firmado de CrowdSec (se
            comprueba la huella de su clave; nada de scripts remotos). El bouncer bloquea en el cortafuegos las IP que CrowdSec
            marca como maliciosas. Funciona con apt y dnf; la acción queda registrada en la auditoría.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs text-ink" data-testid="crowdsec-version">
              Versión: {state?.version ?? "desconocida"}
            </p>
            <ActionButton testId="crowdsec-refresh" enabled={canAct} reason={blocked} onClick={() => trigger({ action: "crowdsec.refresh" })}>
              <RestartIcon />
              Actualizar
            </ActionButton>
          </div>
          {state === null ? (
            <p className="text-xs text-ink-dim">Todavía no hay alertas leídas: pulsa «Actualizar».</p>
          ) : (
            <>
              <p className="text-xs text-ink" data-testid="crowdsec-counts">
                {state.alerts.length} alertas · {counts.total} decisiones activas
                {counts.byType.length > 0 && <span className="text-ink-dim"> ({counts.byType.map((c) => `${c.type}: ${c.count}`).join(", ")})</span>}
              </p>
              <SearchBox
                value={query}
                onChange={setQuery}
                label="Buscar en alertas y decisiones"
                placeholder="Escenario, IP, país, tipo u origen"
                testId="crowdsec-search"
                shown={alerts.length + decisions.length}
                total={state.alerts.length + state.decisions.length}
              />
              <h4 className={labelClass}>Alertas</h4>
              {state.alerts.length === 0 ? <p className="text-xs text-ink-dim">Sin alertas.</p> : <AlertsTable alerts={alerts} withServer={false} testId="crowdsec-alerts" />}
              <h4 className={labelClass}>Decisiones activas</h4>
              {state.decisions.length === 0 ? <p className="text-xs text-ink-dim">Ninguna IP bloqueada ahora mismo.</p> : <DecisionsTable decisions={decisions} />}
              <MeasuredAt iso={state.measuredAt} />
            </>
          )}

          <div className="space-y-2 border border-line p-3" data-testid="crowdsec-enroll">
            <h4 className={labelClass}>Inscribir en CrowdSec Console (opcional)</h4>
            <p className="text-[11px] text-ink-dim">
              La Console oficial (app.crowdsec.net) muestra las alertas de tus servidores en la web de CrowdSec. Al inscribirte,
              este servidor envía a CrowdSec sus alertas y metadatos; después tienes que aceptar la instancia en la Console. La clave
              se envía una sola vez al servidor y no se guarda: en el historial solo quedan sus 4 últimos caracteres.
            </p>
            <label htmlFor={keyId} className={labelClass}>
              Clave de inscripción
            </label>
            <input
              id={keyId}
              type="password"
              value={enrollKey}
              onChange={(event) => {
                setEnrollKey(event.target.value);
                setEnrolled(false);
              }}
              onBlur={() => setEnrollTouched(true)}
              autoComplete="off"
              spellCheck={false}
              data-testid="crowdsec-enroll-key"
              aria-invalid={enrollTouched && keyProblem !== null ? "true" : undefined}
              className={inputClass}
            />
            {enrollTouched && enrollKey !== "" && keyProblem && (
              <p role="alert" data-testid="crowdsec-enroll-error" className="text-[11px] text-alert">
                {keyProblem}
              </p>
            )}
            {enrolled && (
              <p role="status" data-testid="crowdsec-enroll-sent" className="text-[11px] text-accent">
                Inscripción pedida. Acepta la instancia en la CrowdSec Console cuando termine la acción.
              </p>
            )}
            <ActionButton
              testId="crowdsec-enroll-submit"
              enabled={canAct && keyProblem === null}
              reason={blocked ?? keyProblem}
              onClick={() => setDialog("enroll")}
            >
              <ShieldIcon />
              Inscribir…
            </ActionButton>
          </div>
        </div>
      )}

      {dialog === "install" && (
        <TypedConfirm
          title="Instalar CrowdSec"
          serverName={serverName}
          confirmLabel="Instalar CrowdSec"
          onCancel={() => setDialog(null)}
          onConfirm={async (typed) => {
            await request({ action: "crowdsec.install", confirm: typed });
            setDialog(null);
          }}
        >
          <p>
            Se añadirá el repositorio oficial firmado de CrowdSec en <ConfirmNameChip name={serverName} /> y se instalarán el
            motor y el bouncer de cortafuegos. Puede tardar varios minutos y queda registrado en la auditoría del servidor.
          </p>
        </TypedConfirm>
      )}
      {dialog === "enroll" && (
        <TypedConfirm
          title="Inscribir en CrowdSec Console"
          serverName={serverName}
          confirmLabel="Inscribir"
          danger={false}
          onCancel={() => setDialog(null)}
          onConfirm={async (typed) => {
            await request({ action: "crowdsec.enroll", args: { key: enrollKey.trim() }, confirm: typed });
            // La clave no se queda en la página.
            setEnrollKey("");
            setEnrollTouched(false);
            setEnrolled(true);
            setDialog(null);
          }}
        >
          <p>
            <ConfirmNameChip name={serverName} /> se inscribirá en la CrowdSec Console y empezará a compartir sus alertas con
            CrowdSec. Después tendrás que aceptar la instancia en app.crowdsec.net.
          </p>
        </TypedConfirm>
      )}
    </section>
  );
}
