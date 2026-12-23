// Pestaña «Energía»: reiniciar y apagar, ambos con confirmación por nombre. Reiniciar muestra «Reiniciando…»
// hasta que el connector vuelve; apagar muestra «Apagando…» y avisa de que el servidor no vuelve solo.
import { useState } from "react";
import type { ServerAdminBundle } from "../../../lib/admin-protocol";
import { shutdownBlock, type Availability, type RebootPhase } from "./model";
import { ConfirmNameChip } from "../parts";
import { ActionButton, TypedConfirm } from "./parts";
import { PowerIcon, RestartIcon } from "./icons";
import type { TabActions } from "./types";

type Confirming = "reboot" | "shutdown" | null;

const FAILED = new Set(["failed", "timeout", "rejected"]);

export default function PowerTab({
  bundle,
  availability,
  busy,
  serverName,
  request,
  rebootPhase,
  connectorVersion,
}: TabActions & { bundle: ServerAdminBundle; availability: Availability; rebootPhase: RebootPhase; connectorVersion: string | null }) {
  const [confirming, setConfirming] = useState<Confirming>(null);
  // Id de la última acción `shutdown` conocida al pedir el apagado (undefined = no se pidió): así un apagado
  // fallido ANTERIOR no anula el estado del que se acaba de pedir.
  const [shutdownAfter, setShutdownAfter] = useState<string | null | undefined>(undefined);
  const rebooting = rebootPhase !== "idle";
  // Tras pedir el apagado, el estado «Apagando…» se mantiene salvo que la acción termine mal (el helper falló
  // o el connector la rechazó): entonces se vuelve al estado normal y el fallo queda en «Acciones recientes».
  const lastShutdown = bundle.actions.find((a) => a.action === "shutdown");
  const shuttingDown = shutdownAfter !== undefined && !(lastShutdown !== undefined && lastShutdown.id !== shutdownAfter && FAILED.has(lastShutdown.status));
  const halted = rebooting || shuttingDown;
  const canRun = availability.enabled && !busy && !halted;
  const reason =
    availability.reason ??
    (rebooting ? "El servidor se está reiniciando." : shuttingDown ? "El servidor se está apagando." : busy ? "Hay otra acción en curso en este servidor." : null);
  const versionBlock = shutdownBlock(connectorVersion);
  const needed = bundle.updates?.rebootRequired === true;

  return (
    <div className="space-y-4">
      {rebooting && (
        <p role="status" data-testid="rebooting" className="border border-[#FBBF24] px-3 py-2 text-sm text-[#FBBF24]">
          Reiniciando…{" "}
          <span className="text-xs text-ink-dim">
            {rebootPhase === "requested" ? "Esperando a que el servidor se desconecte." : "Esperando a que el connector vuelva a conectarse."}
          </span>
        </p>
      )}
      {shuttingDown && (
        <p role="status" data-testid="shutting-down" className="border border-[#F87171] px-3 py-2 text-sm text-[#F87171]">
          Apagando…{" "}
          <span className="text-xs text-ink-dim">
            El servidor aparecerá fuera de línea. No volverá a encenderse solo: hay que encenderlo físicamente o desde el panel del proveedor.
          </span>
        </p>
      )}
      {needed && !halted && (
        <p role="note" className="border border-line px-3 py-2 text-xs text-ink-dim" data-testid="reboot-needed">
          Las últimas actualizaciones medidas indican que se requiere un reinicio.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton testId="btn-reboot" variant="danger" enabled={canRun} reason={reason} onClick={() => setConfirming("reboot")}>
          <RestartIcon />
          Reiniciar
        </ActionButton>
        <ActionButton testId="btn-shutdown" variant="danger" enabled={canRun && versionBlock === null} reason={reason ?? versionBlock} onClick={() => setConfirming("shutdown")}>
          <PowerIcon />
          Apagar
        </ActionButton>
      </div>
      <p className="text-[11px] text-ink-dim">Reiniciar corta todas las conexiones y servicios del servidor hasta que arranque de nuevo.</p>
      <p className="text-[11px] text-ink-dim">Apagar detiene el servidor por completo: no vuelve a encenderse solo.</p>
      {versionBlock !== null && (
        <p role="note" className="text-[11px] text-ink-dim" data-testid="shutdown-version-note">
          {versionBlock}.
        </p>
      )}

      {confirming === "reboot" && (
        <TypedConfirm
          title="Reiniciar servidor"
          serverName={serverName}
          confirmLabel="Reiniciar"
          onCancel={() => setConfirming(null)}
          onConfirm={async (typed) => {
            await request({ action: "reboot", confirm: typed });
            setConfirming(null);
          }}
        >
          <p>
            Vas a reiniciar <ConfirmNameChip name={serverName} />. Estará fuera de línea unos minutos y se perderán las sesiones abiertas.
          </p>
        </TypedConfirm>
      )}
      {confirming === "shutdown" && (
        <TypedConfirm
          title="Apagar servidor"
          serverName={serverName}
          confirmLabel="Apagar"
          onCancel={() => setConfirming(null)}
          onConfirm={async (typed) => {
            const previous = lastShutdown?.id ?? null;
            await request({ action: "shutdown", confirm: typed });
            setShutdownAfter(previous);
            setConfirming(null);
          }}
        >
          <p>
            Vas a apagar <ConfirmNameChip name={serverName} />. Se cortarán todos sus servicios y las sesiones abiertas, y quedará fuera de línea.
          </p>
          <p className="mt-2 font-semibold">
            El servidor NO volverá a encenderse solo: alguien tendrá que encenderlo físicamente o desde el panel del proveedor.
          </p>
        </TypedConfirm>
      )}
    </div>
  );
}
