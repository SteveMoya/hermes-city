// Pestaña «Energía»: reiniciar con confirmación por nombre y estado «Reiniciando…» hasta que el connector vuelva.
import { useState } from "react";
import type { ServerAdminBundle } from "../../../lib/admin-protocol";
import type { Availability, RebootPhase } from "./model";
import { ConfirmNameChip } from "../parts";
import { ActionButton, TypedConfirm } from "./parts";
import { RestartIcon } from "./icons";
import type { TabActions } from "./types";

export default function PowerTab({
  bundle,
  availability,
  busy,
  serverName,
  request,
  rebootPhase,
}: TabActions & { bundle: ServerAdminBundle; availability: Availability; rebootPhase: RebootPhase }) {
  const [confirming, setConfirming] = useState(false);
  const rebooting = rebootPhase !== "idle";
  const canRun = availability.enabled && !busy && !rebooting;
  const reason = availability.reason ?? (rebooting ? "El servidor se está reiniciando." : busy ? "Hay otra acción en curso en este servidor." : null);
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
      {needed && !rebooting && (
        <p role="note" className="border border-line px-3 py-2 text-xs text-ink-dim" data-testid="reboot-needed">
          Las últimas actualizaciones medidas indican que se requiere un reinicio.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton testId="btn-reboot" variant="danger" enabled={canRun} reason={reason} onClick={() => setConfirming(true)}>
          <RestartIcon />
          Reiniciar
        </ActionButton>
      </div>
      <p className="text-[11px] text-ink-dim">Reiniciar corta todas las conexiones y servicios del servidor hasta que arranque de nuevo.</p>

      {confirming && (
        <TypedConfirm
          title="Reiniciar servidor"
          serverName={serverName}
          confirmLabel="Reiniciar"
          onCancel={() => setConfirming(false)}
          onConfirm={async (typed) => {
            await request({ action: "reboot", confirm: typed });
            setConfirming(false);
          }}
        >
          <p>
            Vas a reiniciar <ConfirmNameChip name={serverName} />. Estará fuera de línea unos minutos y se perderán las sesiones abiertas.
          </p>
        </TypedConfirm>
      )}
    </div>
  );
}
