// Pestaña «Actualizaciones»: estado medido, paquetes pendientes, buscar/aplicar y actualización automática.
import { useId, useState } from "react";
import { saveSettings } from "../../../lib/admin-api";
import type { ServerAdminBundle, ServerSettings } from "../../../lib/admin-protocol";
import { labelClass } from "../../ConnectorPanel";
import { ConfirmNameChip, ErrorLine, inputClass, useAction } from "../parts";
import { CACHE_CLEAN_INFO, autoUpdateHourLabel, type Availability } from "./model";
import { ActionButton, MeasuredAt, TypedConfirm, tableWrap } from "./parts";
import { DownloadIcon, SearchIcon, SweepIcon } from "./icons";
import type { TabActions } from "./types";

export default function UpdatesTab({
  bundle,
  availability,
  busy,
  serverName,
  request,
  trigger,
  onSettings,
  connectorVersion,
}: TabActions & {
  bundle: ServerAdminBundle;
  availability: Availability;
  onSettings: (settings: ServerSettings) => void;
  /** Versión del connector que está corriendo en ese servidor (null si no la declara). */
  connectorVersion: string | null;
}) {
  const { updates, settings } = bundle;
  const [confirming, setConfirming] = useState(false);
  const [confirmingConnector, setConfirmingConnector] = useState(false);
  const [confirmingCache, setConfirmingCache] = useState(false);
  const save = useAction();
  const [saved, setSaved] = useState(false);
  const hourId = useId();
  const canRun = availability.enabled && !busy;
  const reason = availability.reason ?? (busy ? "Hay otra acción en curso en este servidor." : null);
  const pending = updates?.count ?? 0;
  const manager = bundle.capabilities.packageManager;
  const cacheInfo = manager ? CACHE_CLEAN_INFO[manager] : null;

  const update = (next: ServerSettings) => {
    setSaved(false);
    void save
      .run(async () => {
        onSettings(await saveSettings(bundle.buildingId, next));
        setSaved(true);
      });
  };

  return (
    <div className="space-y-4">
      {updates ? (
        <div className="space-y-2" data-testid="updates-status">
          <dl className="grid grid-cols-2 gap-2 text-xs min-[600px]:grid-cols-4">
            <div className="border border-line p-2">
              <dt className={labelClass}>Pendientes</dt>
              <dd className="text-base font-semibold text-ink" data-testid="updates-count">{updates.count}</dd>
            </div>
            <div className="border border-line p-2">
              <dt className={labelClass}>De seguridad</dt>
              <dd className="text-base font-semibold text-ink" data-testid="updates-security">
                {updates.securityCount === null ? <span className="text-xs font-normal text-ink-dim">no distingue</span> : updates.securityCount}
              </dd>
            </div>
            <div className="border border-line p-2">
              <dt className={labelClass}>Reinicio</dt>
              <dd className="text-sm text-ink" data-testid="updates-reboot">
                {updates.rebootRequired ? <span className="text-[#FBBF24]">Requerido</span> : "No requerido"}
              </dd>
            </div>
            <div className="border border-line p-2">
              <dt className={labelClass}>Gestor</dt>
              <dd className="text-sm text-ink">{updates.manager}</dd>
            </div>
          </dl>
          <MeasuredAt iso={updates.measuredAt} />
          {updates.pending.length > 0 ? (
            <div className={`${tableWrap} max-h-56 overflow-y-auto`} data-testid="updates-packages">
              <table className="w-full min-w-[320px] text-left text-[11px]">
                <caption className="sr-only">Paquetes con actualización pendiente</caption>
                <thead className="sticky top-0 bg-panel text-ink-dim">
                  <tr>
                    <th scope="col" className="px-2 py-1 font-normal">Paquete</th>
                    <th scope="col" className="px-2 py-1 font-normal">Versión</th>
                  </tr>
                </thead>
                <tbody>
                  {updates.pending.map((p) => (
                    <tr key={p.name} className="border-t border-line">
                      <td className="px-2 py-1 text-ink">{p.name}</td>
                      <td className="px-2 py-1 text-ink-dim">
                        {p.from ?? "nuevo"} → {p.to}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-ink-dim">El servidor está al día.</p>
          )}
        </div>
      ) : (
        <p className="border border-line p-3 text-xs text-ink-dim" data-testid="updates-empty">
          Aún no hay datos medidos de actualizaciones. Pulsa «Buscar actualizaciones» para pedirlos al connector.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton testId="btn-check-updates" enabled={canRun} reason={reason} onClick={() => trigger({ action: "updates.check" })}>
          <SearchIcon />
          Buscar actualizaciones
        </ActionButton>
        <ActionButton
          testId="btn-apply-updates"
          variant="danger"
          enabled={canRun && pending > 0}
          reason={reason ?? (pending === 0 ? "No hay actualizaciones pendientes que aplicar." : null)}
          onClick={() => setConfirming(true)}
        >
          <DownloadIcon />
          Aplicar actualizaciones
        </ActionButton>
      </div>

      <fieldset className="space-y-2 border border-line p-3" data-testid="cache-clean">
        <legend className={`px-1 ${labelClass}`}>Caché de paquetes</legend>
        {cacheInfo ? (
          <p className="text-xs text-ink-dim">
            Ejecuta <code className="text-ink">{cacheInfo.command}</code> sobre <code className="text-ink">{cacheInfo.dir}</code>. {cacheInfo.note} El
            espacio liberado se mide antes y después, y queda en el historial.
          </p>
        ) : (
          <p className="text-xs text-ink-dim">El connector no detectó un gestor de paquetes compatible (apt, dnf o pacman).</p>
        )}
        <ActionButton
          testId="btn-clean-cache"
          enabled={canRun && cacheInfo !== null}
          reason={reason ?? (cacheInfo === null ? "No hay un gestor de paquetes compatible en este servidor." : null)}
          onClick={() => setConfirmingCache(true)}
        >
          <SweepIcon />
          Liberar caché
        </ActionButton>
      </fieldset>

      <fieldset className="space-y-2 border border-line p-3" data-testid="connector-update">
        <legend className={`px-1 ${labelClass}`}>Connector</legend>
        <p className="text-xs text-ink-dim">
          {connectorVersion ? (
            <>
              Versión instalada <span className="text-ink" data-testid="connector-version">{connectorVersion}</span>.{" "}
            </>
          ) : (
            "Este servidor no declara qué versión del connector tiene. "
          )}
          Actualizar descarga la última Release firmada del repositorio, reemplaza el binario y el helper privilegiado, y
          reinicia el servicio. El panel pierde la conexión unos segundos.
        </p>
        <ActionButton
          testId="btn-connector-update"
          enabled={canRun}
          reason={reason}
          onClick={() => setConfirmingConnector(true)}
        >
          <DownloadIcon />
          Actualizar el connector
        </ActionButton>
      </fieldset>

      <fieldset className="space-y-2 border border-line p-3" data-testid="auto-update">
        <legend className={`px-1 ${labelClass}`}>Actualización automática</legend>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={settings.autoUpdate}
            aria-disabled={availability.enabled ? undefined : "true"}
            data-testid="auto-update-switch"
            onClick={() => {
              if (availability.enabled && !save.pending) update({ ...settings, autoUpdate: !settings.autoUpdate });
            }}
            className={`inline-flex h-7 items-center gap-2 border px-2 text-[11px] uppercase tracking-[0.1em] ${settings.autoUpdate ? "border-accent text-accent" : "border-line text-ink-dim"} ${availability.enabled ? "" : "cursor-not-allowed opacity-45"}`}
          >
            <span aria-hidden="true" className={`inline-block size-2.5 border ${settings.autoUpdate ? "border-accent bg-accent" : "border-ink-dim"}`} />
            {settings.autoUpdate ? "Activada" : "Desactivada"}
          </button>
          <label htmlFor={hourId} className="text-[11px] text-ink-dim">
            Hora local del servidor
          </label>
          <select
            id={hourId}
            data-testid="auto-update-hour"
            value={settings.autoUpdateHour}
            aria-disabled={availability.enabled ? undefined : "true"}
            disabled={save.pending || !availability.enabled}
            onChange={(event) => update({ ...settings, autoUpdateHour: Number(event.target.value) })}
            className={`${inputClass} !mt-0 !w-auto`}
          >
            {Array.from({ length: 24 }, (_, hour) => (
              <option key={hour} value={hour}>
                {autoUpdateHourLabel(hour)}
              </option>
            ))}
          </select>
          {saved && !save.error && (
            <span role="status" className="text-[11px] text-[#34D399]">
              Guardado
            </span>
          )}
        </div>
        {!availability.enabled && availability.reason && <p className="text-[11px] text-ink-dim">{availability.reason}</p>}
        <ErrorLine message={save.error} />
      </fieldset>

      {confirmingConnector && (
        <TypedConfirm
          title="Actualizar el connector"
          serverName={serverName}
          confirmLabel="Actualizar el connector"
          onCancel={() => setConfirmingConnector(false)}
          onConfirm={async (typed) => {
            await request({ action: "connector.update", confirm: typed });
            setConfirmingConnector(false);
          }}
        >
          <p>
            Se instalará la última Release firmada en <ConfirmNameChip name={serverName} /> y el servicio se reiniciará en unos
            segundos. Si la Release no tiene firma válida, no se toca nada.
          </p>
        </TypedConfirm>
      )}

      {confirmingCache && cacheInfo && (
        <TypedConfirm
          title="Liberar caché de paquetes"
          serverName={serverName}
          confirmLabel="Liberar caché"
          onCancel={() => setConfirmingCache(false)}
          onConfirm={async (typed) => {
            await request({ action: "cache.clean", confirm: typed });
            setConfirmingCache(false);
          }}
        >
          <p>
            Se ejecutará <code>{cacheInfo.command}</code> en <ConfirmNameChip name={serverName} />. {cacheInfo.note}
          </p>
        </TypedConfirm>
      )}

      {confirming && (
        <TypedConfirm
          title="Aplicar actualizaciones"
          serverName={serverName}
          confirmLabel="Aplicar actualizaciones"
          onCancel={() => setConfirming(false)}
          onConfirm={async (typed) => {
            await request({ action: "updates.apply", confirm: typed });
            setConfirming(false);
          }}
        >
          <p>
            Se instalarán {pending} {pending === 1 ? "actualización" : "actualizaciones"} en <ConfirmNameChip name={serverName} />. Puede tardar varios
            minutos y algunos servicios podrían reiniciarse.
          </p>
        </TypedConfirm>
      )}
    </div>
  );
}
