// Flujo guiado de desinstalación del connector, en tres pasos: cortar el acceso en la aplicación,
// borrar los ficheros en la máquina y comprobar que no queda ninguno. Lo que corre en el servidor lo
// hace el usuario: aquí solo se le da el comando exacto para el caso en que instaló.
import { useId, useRef, useState } from "react";
import { revokeConnector } from "../../lib/api-client";
import { SITE_URL } from "../../lib/site";
import type { Building, ConnectorInfo } from "../../lib/types";
import { dangerButton, errorText, labelClass, primaryButton, secondaryButton, useModalDialog } from "../ConnectorPanel";
import { ConfirmNameChip } from "./parts";

type Step = 1 | 2 | 3;
type InstallMode = "service" | "manual";

const STEP_TITLE: Record<Step, string> = {
  1: "Cortar el acceso",
  2: "Borrar de la máquina",
  3: "Comprobar",
};

/**
 * Comandos del paso 2. Con el instalador hay servicio systemd, binario y regla de sudoers que quitar;
 * a mano solo hay un proceso y una carpeta de configuración en el usuario que lo ejecutó.
 * `--purge` borra también la configuración: sin él, `/var/lib/agents-city` se conserva.
 */
export function uninstallCommands(origin: string, mode: InstallMode): string[] {
  if (mode === "service") return [`curl -fsSL ${origin}/install.sh | sudo sh -s -- --uninstall --purge`];
  return ["pkill -f agents-city-connector", "rm -rf ~/.config/agents-city"];
}

/** Cómo se comprueba en la máquina que no quedó nada, según el caso: comando y respuesta esperada. */
function verifyHint(mode: InstallMode): { command: string; expected: string } {
  return mode === "service"
    ? { command: "systemctl status agents-city-connector --no-pager", expected: "Respuesta esperada: «could not be found»." }
    : { command: "pgrep -f agents-city-connector", expected: "Respuesta esperada: sin salida (ningún proceso)." };
}

export interface UninstallFlowProps {
  building: Building;
  connector: ConnectorInfo;
  onRevoked: (connector: ConnectorInfo) => void;
  onClose: () => void;
}

export function UninstallFlow({ building, connector, onRevoked, onClose }: UninstallFlowProps) {
  const revoked = connector.status === "revoked";
  const [step, setStep] = useState<Step>(revoked ? 2 : 1);
  const [mode, setMode] = useState<InstallMode>("service");
  const [revokeText, setRevokeText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const inputId = useId();

  const onKeyDown = useModalDialog(dialogRef, {
    onEscape: () => {
      if (!pending) onClose();
    },
    initialFocus: step === 1 ? inputRef : cancelRef,
  });

  const origin = typeof window === "undefined" ? SITE_URL : window.location.origin;
  const commands = uninstallCommands(origin, mode);

  const confirmRevoke = async () => {
    if (revokeText !== building.name) return;
    setPending(true);
    setError(null);
    try {
      const result = await revokeConnector(connector.id);
      onRevoked(result ?? { ...connector, status: "revoked", terminalEnabled: false });
      setStep(2);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setPending(false);
    }
  };

  const copyCommands = async () => {
    try {
      await navigator.clipboard.writeText(commands.join("\n"));
      setCopyNote("Copiado al portapapeles");
    } catch {
      const node = codeRef.current;
      const selection = window.getSelection();
      if (node && selection) {
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setCopyNote("No se pudo copiar: los comandos quedaron seleccionados, cópialos con Ctrl+C");
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-night/75 p-3 min-[861px]:items-center">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        data-testid="uninstall-flow"
        onKeyDown={onKeyDown}
        className="w-full max-w-lg border border-line bg-panel p-4 text-ink shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
      >
        <h2 id={titleId} className="text-sm font-semibold uppercase tracking-[0.14em] text-[#F87171]">
          Desinstalar el connector de {building.name}
        </h2>
        <p className="mt-1 text-[11px] uppercase tracking-[0.12em] text-ink-dim" data-testid="uninstall-step">
          Paso {step} de 3 · {STEP_TITLE[step]}
        </p>

        <div id={bodyId} className="mt-3 space-y-3 text-xs leading-relaxed">
          {step === 1 && (
            <>
              <p>
                Primero se corta el acceso desde aquí: la conexión de <ConfirmNameChip name={building.name} /> se cierra en el
                acto y el connector no podrá volver a entrar. Después te doy el comando para borrar sus ficheros en el
                servidor.
              </p>
              <p className="text-ink-dim">
                El edificio, sus pisos y sus agentes se quedan como están. Si además quieres borrarlos, elimina el
                servidor desde la lista.
              </p>
              <label htmlFor={inputId} className={labelClass}>
                Escribe <strong className="select-all">{building.name}</strong> para confirmar
              </label>
              <input
                ref={inputRef}
                id={inputId}
                data-testid="uninstall-confirm-input"
                value={revokeText}
                onChange={(event) => setRevokeText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && revokeText === building.name && !pending) void confirmRevoke();
                }}
                autoComplete="off"
                spellCheck={false}
                className="w-full border border-line bg-night px-2 py-1.5 text-xs text-ink"
              />
            </>
          )}

          {step === 2 && (
            <>
              <p>
                {revoked
                  ? "El acceso ya está cortado. Falta borrar el connector en la máquina."
                  : "Corta primero el acceso en el paso 1."}{" "}
                Elige cómo lo instalaste: los comandos cambian.
              </p>
              <fieldset className="space-y-1.5">
                <legend className={labelClass}>Cómo está instalado</legend>
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="uninstall-mode"
                    value="service"
                    data-testid="uninstall-mode-service"
                    checked={mode === "service"}
                    onChange={() => {
                      setMode("service");
                      setCopyNote(null);
                    }}
                    className="mt-0.5"
                  />
                  <span>
                    <strong>Con el instalador</strong>
                    <span className="block text-ink-dim">
                      Servicio systemd, binario en /usr/local/bin y, si hubo acciones, el helper y su regla de sudoers.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="uninstall-mode"
                    value="manual"
                    data-testid="uninstall-mode-manual"
                    checked={mode === "manual"}
                    onChange={() => {
                      setMode("manual");
                      setCopyNote(null);
                    }}
                    className="mt-0.5"
                  />
                  <span>
                    <strong>A mano, como tu usuario</strong>
                    <span className="block text-ink-dim">
                      Descargaste el binario y lo ejecutaste tú: no hay servicio ni nada fuera de tu carpeta.
                    </span>
                  </span>
                </label>
              </fieldset>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all border border-line bg-night p-2 text-[11px] text-ink" tabIndex={0}>
                <code ref={codeRef} data-testid="uninstall-command">
                  {commands.join("\n")}
                </code>
              </pre>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-ink-dim">
                  {mode === "service"
                    ? "--purge borra también la configuración. Si quieres conservarla, quita --purge."
                    : "Si lo instalaste en otro usuario, ejecuta los comandos como ese usuario."}
                </span>
                <span className="flex gap-2">
                  <button type="button" className={primaryButton} data-testid="copy-uninstall" onClick={() => void copyCommands()}>
                    Copiar
                  </button>
                </span>
              </div>
              <p aria-live="polite" className="min-h-4 text-[11px] text-ink-dim">
                {copyNote}
              </p>
            </>
          )}

          {step === 3 && (
            <>
              <p data-testid="uninstall-check">
                {revoked ? (
                  <>
                    La aplicación ya no ve ningún connector activo en <strong>{building.name}</strong>: el edificio queda{" "}
                    <strong>sin conector</strong>.
                  </>
                ) : (
                  <>
                    Ojo: el connector todavía figura como <strong>{connector.status}</strong>. Vuelve al paso 1 para
                    cortar el acceso.
                  </>
                )}
              </p>
              <p className="text-ink-dim">En la máquina, comprueba que no quedó nada:</p>
              <pre className="overflow-auto whitespace-pre-wrap break-all border border-line bg-night p-2 text-[11px] text-ink">
                <code data-testid="uninstall-verify">{verifyHint(mode).command}</code>
              </pre>
              <p className="text-ink-dim">{verifyHint(mode).expected}</p>
              <p className="text-ink-dim">
                La comprobación es manual: la aplicación no ejecuta nada en tu máquina. Para volver a instalarlo hará
                falta un token nuevo, porque el anterior quedó inutilizado al revocarlo.
              </p>
            </>
          )}

          {error && (
            <p role="alert" className="border border-alert px-2 py-1.5 text-alert">
              {error}
            </p>
          )}
        </div>

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          {step === 3 ? (
            <button type="button" className={secondaryButton} onClick={() => setStep(2)}>
              Atrás
            </button>
          ) : (
            <button ref={cancelRef} type="button" className={secondaryButton} onClick={onClose} disabled={pending}>
              Cancelar
            </button>
          )}
          {step === 1 && (
            <button
              type="button"
              data-testid="uninstall-confirm"
              className={dangerButton}
              disabled={pending || revokeText !== building.name}
              onClick={() => void confirmRevoke()}
            >
              {pending ? "Revocando…" : "Revocar y continuar"}
            </button>
          )}
          {step === 2 && (
            <button type="button" data-testid="uninstall-next" className={primaryButton} onClick={() => setStep(3)}>
              Siguiente
            </button>
          )}
          {step === 3 && (
            <button type="button" data-testid="uninstall-done" className={primaryButton} onClick={onClose}>
              Terminar
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
