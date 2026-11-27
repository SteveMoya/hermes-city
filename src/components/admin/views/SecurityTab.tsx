// Pestaña «Seguridad»: escaneo ClamAV y último resultado (o el aviso de que no está instalado).
import type { ServerAdminBundle } from "../../../lib/admin-protocol";
import { labelClass } from "../../ConnectorPanel";
import type { Availability } from "./model";
import { ActionButton, MeasuredAt, exactTime, tableWrap } from "./parts";
import type { TabActions } from "./types";

export default function SecurityTab({
  bundle,
  availability,
  busy,
  trigger,
}: TabActions & { bundle: ServerAdminBundle; availability: Availability }) {
  const { security, capabilities } = bundle;
  // `available:false` lo reporta el connector; sin estado aún, vale lo declarado en el hello.
  const unavailable = security ? !security.available : !capabilities.clamav;
  const canRun = availability.enabled && !busy && !unavailable;
  const reason = availability.reason ?? (unavailable ? "ClamAV no está instalado en este servidor." : busy ? "Hay otra acción en curso en este servidor." : null);
  const scan = security?.lastScan ?? null;

  return (
    <div className="space-y-4">
      {unavailable && (
        <p role="note" data-testid="av-unavailable" className="border border-[#FBBF24] px-3 py-2 text-xs text-[#FBBF24]">
          ClamAV no instalado en este servidor. No se puede escanear: instálalo (p. ej. el paquete <code>clamav</code>) y vuelve a registrar el
          connector.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton testId="btn-av-scan" enabled={canRun} reason={reason} variant="primary" onClick={() => trigger({ action: "av.scan" })}>
          Escanear en busca de virus
        </ActionButton>
      </div>

      {security && !unavailable && (
        <div className="space-y-2" data-testid="av-last-scan">
          <h3 className={labelClass}>Último escaneo</h3>
          {scan ? (
            <>
              <dl className="grid grid-cols-1 gap-2 text-xs min-[600px]:grid-cols-3">
                <div className="border border-line p-2">
                  <dt className={labelClass}>Terminó</dt>
                  <dd className="text-ink">
                    <time dateTime={scan.finishedAt}>{exactTime(scan.finishedAt)}</time>
                  </dd>
                </div>
                <div className="border border-line p-2">
                  <dt className={labelClass}>Archivos</dt>
                  <dd className="text-base font-semibold text-ink" data-testid="av-files">{scan.scannedFiles.toLocaleString("es-DO")}</dd>
                </div>
                <div className="border border-line p-2">
                  <dt className={labelClass}>Hallazgos</dt>
                  <dd className={`text-base font-semibold ${scan.infected.length > 0 ? "text-alert" : "text-[#34D399]"}`} data-testid="av-infected-count">
                    {scan.infected.length}
                  </dd>
                </div>
              </dl>
              {scan.paths.length > 0 && <p className="break-all text-[11px] text-ink-dim">Rutas: {scan.paths.join(", ")}</p>}
              {scan.infected.length > 0 ? (
                <div className={tableWrap} data-testid="av-findings">
                  <table className="w-full min-w-[320px] text-left text-[11px]">
                    <caption className="sr-only">Archivos infectados</caption>
                    <thead className="text-ink-dim">
                      <tr>
                        <th scope="col" className="px-2 py-1 font-normal">Ruta</th>
                        <th scope="col" className="px-2 py-1 font-normal">Firma</th>
                      </tr>
                    </thead>
                    <tbody>
                      {scan.infected.map((f) => (
                        <tr key={`${f.path}:${f.signature}`} className="border-t border-line">
                          <td className="break-all px-2 py-1 text-ink">{f.path}</td>
                          <td className="px-2 py-1 text-alert">{f.signature}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-xs text-ink-dim">Sin hallazgos en el último escaneo.</p>
              )}
            </>
          ) : (
            <p className="text-xs text-ink-dim">Todavía no se ha escaneado este servidor.</p>
          )}
          <MeasuredAt iso={security.measuredAt} />
        </div>
      )}
    </div>
  );
}
