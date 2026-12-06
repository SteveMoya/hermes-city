// Paso "Instalar": token de un solo uso (10 min), comandos exactos, copiar, cuenta atrás,
// regenerar y estado en vivo del connector (se actualiza con los mensajes connector.status).
import { useEffect, useRef, useState } from "react";
import { requestConnectorToken } from "../../lib/api-client";
import type { ConnectorTokenResponse } from "../../lib/protocol";
import type { ConnectorInfo } from "../../lib/types";
import { CONNECTOR_STATUS_INFO, formatCountdown, primaryButton, secondaryButton, useTicker } from "../ConnectorPanel";
import { ErrorLine, useAction } from "./parts";
import { installCommands } from "./model";

export interface InstallStepProps {
  buildingId: string;
  /** Connector actual del edificio en el mundo (null/undefined = aún sin connector). */
  connector: ConnectorInfo | null | undefined;
  /** Si el edificio ya apareció en el mundo (el alta REST llega antes que el WebSocket). */
  buildingVisible: boolean;
  /** Genera el token al abrirse (asistente) en vez de esperar al botón. */
  autoGenerate?: boolean;
  disabled?: boolean;
}

export default function InstallStep({ buildingId, connector, buildingVisible, autoGenerate = false, disabled = false }: InstallStepProps) {
  const action = useAction();
  const [token, setToken] = useState<ConnectorTokenResponse | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [allowPty, setAllowPty] = useState(false);
  const [allowActions, setAllowActions] = useState(false);
  const [filesMode, setFilesMode] = useState<"none" | "list" | "all">("none");
  const [filesDirs, setFilesDirs] = useState("");
  const [filesWrite, setFilesWrite] = useState(false);
  const now = useTicker(token !== null, 1000);
  const remaining = token ? Date.parse(token.expiresAt) - now : 0;
  const expired = token !== null && remaining <= 0;
  const oneLinerRef = useRef<HTMLElement>(null);
  const started = useRef(false);

  const generate = () =>
    void action.run(async () => {
      const next = await requestConnectorToken(buildingId);
      setToken(next);
      setCopied(null);
    });

  useEffect(() => {
    if (autoGenerate && !started.current) {
      started.current = true;
      generate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- solo al montar
  }, []);

  const commands = token
    ? installCommands(window.location.origin, token.token, {
        allowPty,
        allowActions,
        allowFilesAll: filesMode === "all",
        allowFiles: filesMode === "list" ? filesDirs.split(",") : [],
        allowFilesWrite: filesWrite,
      })
    : null;
  const copy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(`${label} copiado`);
    } catch {
      // Sin portapapeles (HTTP o permisos): se selecciona el texto para copiar a mano.
      const node = oneLinerRef.current;
      if (node) window.getSelection()?.selectAllChildren(node);
      setCopied("Selecciona el texto y cópialo con Ctrl+C");
    }
  };

  const status = connector ? CONNECTOR_STATUS_INFO[connector.status] : null;
  const connected = connector?.status === "online";

  return (
    <div className="space-y-3" data-testid="install-step">
      <p className="text-xs leading-relaxed text-ink">
        Pega esta línea en el servidor que quieres vigilar: instala el connector como servicio, con su propio usuario sin privilegios. El
        token es de un solo uso y caduca en 10 minutos; si caduca, genera otro.
      </p>

      {commands && token && (
        <div className="space-y-2">
          <div className="space-y-1">
            <label className="flex items-center gap-2 text-[11px] text-ink">
              <input type="checkbox" data-testid="install-allow-pty" checked={allowPty} onChange={(e) => setAllowPty(e.target.checked)} />
              Terminal completa (<code>--allow-pty</code>)
            </label>
            <label className="flex items-center gap-2 text-[11px] text-ink">
              <input type="checkbox" data-testid="install-allow-actions" checked={allowActions} onChange={(e) => setAllowActions(e.target.checked)} />
              Acciones de administración (<code>--allow-actions</code>: actualizar, antivirus, reiniciar, procesos)
            </label>
          </div>
          <div className="space-y-1 border-t border-line pt-2">
            <label className="flex flex-wrap items-center gap-2 text-[11px] text-ink">
              Ficheros del servidor
              <select
                data-testid="install-files-mode"
                value={filesMode}
                onChange={(e) => setFilesMode(e.target.value === "all" ? "all" : e.target.value === "list" ? "list" : "none")}
                className="border border-line bg-night px-2 py-1 text-[11px] text-ink"
              >
                <option value="none">sin ficheros</option>
                <option value="list">carpetas concretas</option>
                <option value="all">todo el sistema</option>
              </select>
            </label>
            {filesMode === "list" && (
              <input
                type="text"
                data-testid="install-files-dirs"
                value={filesDirs}
                onChange={(e) => setFilesDirs(e.target.value)}
                placeholder="/var/www,/srv/app"
                className="w-full border border-line bg-night px-2 py-1 text-[11px] text-ink"
              />
            )}
            {filesMode !== "none" && (
              <label className="flex items-center gap-2 text-[11px] text-ink">
                <input type="checkbox" data-testid="install-files-write" checked={filesWrite} onChange={(e) => setFilesWrite(e.target.checked)} />
                Permitir escribir (<code>--allow-files-write</code>)
              </label>
            )}
            {filesMode !== "none" && (
              <p className="text-[10px] leading-relaxed text-ink-dim">
                Ver y descargar funciona en todo lo declarado; escribir sigue limitado por el usuario del servicio, así que sin root no se
                escribe en <code>/etc</code> ni en <code>/usr</code>. Con ficheros activos, el instalador añade <code>--allow-actions</code>.
              </p>
            )}
          </div>
          <div>
            <p className="text-[11px] uppercase tracking-[0.14em] text-ink-dim">Instalar con una línea</p>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all border border-line bg-night p-2 text-[11px] leading-relaxed text-ink">
              <code ref={oneLinerRef} data-testid="install-oneliner">
                {commands.oneLiner}
              </code>
            </pre>
            <p className="mt-1 text-[10px] leading-relaxed text-alert" data-testid="install-warning">
              Revisa el script antes de ejecutarlo:{" "}
              <a className="underline" href="/install.sh" target="_blank" rel="noreferrer" data-testid="install-script-link">
                /install.sh
              </a>
              . Se ejecuta como root y verifica el checksum de lo que descarga.
            </p>
          </div>
          <details className="border border-line p-2">
            <summary className="cursor-pointer text-[11px] uppercase tracking-[0.14em] text-ink-dim">Alternativa manual (binario ya instalado)</summary>
            <div className="mt-2 space-y-2">
              <div>
                <p className="text-[11px] text-ink-dim">1. Registrar el connector</p>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all border border-line bg-night p-2 text-[11px] leading-relaxed text-ink">
                  <code data-testid="install-register">{commands.register}</code>
                </pre>
              </div>
              <div>
                <p className="text-[11px] text-ink-dim">2. Arrancarlo</p>
                <pre className="mt-1 overflow-x-auto border border-line bg-night p-2 text-[11px] text-ink">
                  <code data-testid="install-run">{commands.run}</code>
                </pre>
              </div>
            </div>
          </details>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" data-testid="install-copy" className={primaryButton} onClick={() => void copy("Comando", commands.oneLiner)} disabled={expired}>
              Copiar comando
            </button>
            <span data-testid="install-countdown" className={`text-[11px] tabular-nums ${expired ? "text-alert" : "text-ink-dim"}`}>
              {expired ? "Token caducado" : `Caduca en ${formatCountdown(remaining)}`}
            </span>
            <span role="status" aria-live="polite" className="text-[11px] text-accent">
              {copied}
            </span>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" data-testid="install-generate" className={token ? secondaryButton : primaryButton} onClick={generate} disabled={action.pending || disabled || !buildingVisible}>
          {action.pending ? "Generando…" : token ? "Generar un token nuevo" : "Generar token de instalación"}
        </button>
        {!buildingVisible && <span className="text-[11px] text-ink-dim">Esperando a que el servidor aparezca en la ciudad…</span>}
      </div>
      <ErrorLine message={action.error} />

      <div
        role="status"
        aria-live="polite"
        data-testid="install-status"
        data-connected={connected ? "true" : "false"}
        className="flex items-center gap-2 border px-2 py-1.5 text-xs"
        style={{ borderColor: connected ? "#34D399" : "#2a3b5c", color: connected ? "#34D399" : "#a3b3cc" }}
      >
        <span aria-hidden="true" className="inline-block size-2" style={{ backgroundColor: status?.color ?? "#94A3B8" }} />
        {connected ? "Conectado ✓" : status ? `Connector: ${status.label}` : "Esperando al connector…"}
      </div>
    </div>
  );
}
