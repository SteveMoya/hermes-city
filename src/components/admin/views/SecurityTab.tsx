// Pestaña «Seguridad»: escaneo ClamAV, instalación cuando falta y último resultado medido; debajo, CrowdSec.
import { useEffect, useState } from "react";
import type { ServerAdminBundle } from "../../../lib/admin-protocol";
import { labelClass } from "../../ConnectorPanel";
import { ConfirmNameChip } from "../parts";
import CrowdSecSection from "./CrowdSecSection";
import type { Availability } from "./model";
import { ActionButton, MeasuredAt, TypedConfirm, exactTime, tableWrap } from "./parts";
import { PackageIcon, ShieldIcon } from "./icons";
import type { TabActions } from "./types";

/** Fase local de la instalación: la acción tarda minutos y se sigue aquí además del historial. */
type InstallPhase = "idle" | "running" | "done";

export default function SecurityTab({
  bundle,
  availability,
  busy,
  serverName,
  request,
  trigger,
}: TabActions & { bundle: ServerAdminBundle; availability: Availability }) {
  const { security, capabilities, updates } = bundle;
  // `available:false` lo reporta el connector; sin estado aún, vale lo declarado en el hello.
  const unavailable = security ? !security.available : !capabilities.clamav;
  const canRun = availability.enabled && !busy && !unavailable;
  const reason = availability.reason ?? (unavailable ? "ClamAV no está instalado en este servidor." : busy ? "Hay otra acción en curso en este servidor." : null);
  const scan = security?.lastScan ?? null;
  const [confirming, setConfirming] = useState(false);
  const [installPhase, setInstallPhase] = useState<InstallPhase>("idle");

  // El seguimiento de la acción vive en la vista; aquí solo se traduce a «Instalando…» y, al
  // terminar, se mira si el connector ya anuncia ClamAV (si no, se dice en vez de suponerlo).
  useEffect(() => {
    if (installPhase === "running" && !busy) setInstallPhase("done");
  }, [installPhase, busy]);
  useEffect(() => {
    if (!unavailable) setInstallPhase("idle");
  }, [unavailable]);

  const installing = installPhase === "running";
  const canInstall = availability.enabled && !busy && unavailable;
  const installReason =
    availability.reason ??
    (busy ? "Hay otra acción en curso en este servidor." : !unavailable ? "ClamAV ya está instalado en este servidor." : null);
  const manager = updates?.manager ?? "el gestor de paquetes del servidor";

  return (
    <div className="space-y-4">
      {unavailable && (
        <p role="note" data-testid="av-unavailable" className="border border-[#FBBF24] px-3 py-2 text-xs text-[#FBBF24]">
          ClamAV no instalado en este servidor. No se puede escanear: usa «Instalar ClamAV» para instalarlo con el gestor del
          servidor (o instálalo a mano) y el escaneo se habilita cuando el connector vuelve a anunciar la capacidad.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton testId="btn-av-scan" enabled={canRun} reason={reason} variant="primary" onClick={() => trigger({ action: "av.scan" })}>
          <ShieldIcon />
          Escanear en busca de virus
        </ActionButton>
        {unavailable && (
          <ActionButton testId="btn-install-clamav" enabled={canInstall} reason={installReason} onClick={() => setConfirming(true)}>
            <PackageIcon />
            {installing ? "Instalando…" : "Instalar ClamAV"}
          </ActionButton>
        )}
      </div>

      {unavailable && (
        <p className="text-[11px] text-ink-dim">
          Instalar ClamAV ejecuta la instalación del paquete con {manager}, sin comandos a mano; la acción queda registrada en
          la auditoría del servidor. Si el connector no está en línea o las acciones están desactivadas en «Permisos», el botón
          queda deshabilitado y se explica el motivo.
        </p>
      )}
      {unavailable && !availability.enabled && availability.reason && (
        <p data-testid="clamav-install-reason" className="text-[11px] text-ink-dim">
          {availability.reason}
        </p>
      )}
      {installing && (
        <p role="status" data-testid="clamav-installing" className="border border-accent px-3 py-1.5 text-xs text-accent">
          Instalando ClamAV… Puede tardar varios minutos; el panel se actualiza solo cuando el connector vuelve a anunciar sus
          capacidades.
        </p>
      )}
      {installPhase === "done" && unavailable && (
        <p role="note" data-testid="clamav-still-missing" className="border border-[#FBBF24] px-3 py-2 text-xs text-[#FBBF24]">
          La acción terminó, pero este servidor sigue sin anunciar ClamAV: el escaneo continúa deshabilitado. Revisa la auditoría
          y el estado del connector antes de reintentar.
        </p>
      )}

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

      <CrowdSecSection bundle={bundle} availability={availability} busy={busy} serverName={serverName} request={request} trigger={trigger} />

      {confirming && (
        <TypedConfirm
          title="Instalar ClamAV"
          serverName={serverName}
          confirmLabel="Instalar ClamAV"
          onCancel={() => setConfirming(false)}
          onConfirm={async (typed) => {
            await request({ action: "clamav.install", confirm: typed });
            setConfirming(false);
            setInstallPhase("running");
          }}
        >
          <p>
            Se instalará el paquete ClamAV en <ConfirmNameChip name={serverName} /> con {manager}. Puede tardar varios minutos y
            queda registrado en la auditoría del servidor.
          </p>
        </TypedConfirm>
      )}
    </div>
  );
}
