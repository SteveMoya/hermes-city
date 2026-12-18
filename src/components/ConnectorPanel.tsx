// Panel del connector (Fase 3, S1) dentro de la ficha del servidor en el inspector:
// estado del connector, token de instalación, terminal, terminal completa, revocación y auditoría.
// Las acciones solo funcionan con datos reales (modo api); en el demo se ven deshabilitadas.
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ApiError,
  fetchAuditLog,
  requestConnectorToken,
  revokeConnector,
  setTerminalEnabled,
} from "../lib/api-client";
import type { AuditEntry, ConnectorTokenResponse, TerminalMode, WorldSourceKind } from "../lib/protocol";
import type { Building, ConnectorInfo, ConnectorStatus, StateInfo } from "../lib/types";
import { UninstallFlow } from "./admin/UninstallFlow";

/* ------------------------------------------------------------------ */
/* Diálogo modal accesible (lo comparten las confirmaciones y la terminal) */
/* ------------------------------------------------------------------ */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
}

export interface ModalDialogOptions {
  onEscape: () => void;
  /** Elemento que recibe el foco al abrir (por defecto, el primero enfocable). */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Dónde devolver el foco al cerrar (por defecto, lo que tenía el foco al abrir). */
  returnFocusTo?: HTMLElement | null;
}

/**
 * Comportamiento de diálogo modal: foco inicial, trampa de Tab, Escape cierra, el foco no se
 * escapa (focusin) y vuelve al disparador al desmontar. Devuelve el onKeyDown del diálogo.
 * Ninguna tecla pulsada dentro llega a los atajos globales (Esc del inspector, cámara).
 */
/** Diálogos abiertos, el último es el activo: con uno encima, la trampa de foco de los de abajo se desactiva. */
const openDialogs: HTMLElement[] = [];

export function useModalDialog(
  dialogRef: RefObject<HTMLElement | null>,
  options: ModalDialogOptions,
): (event: ReactKeyboardEvent<HTMLElement>) => void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog) openDialogs.push(dialog);
    const { initialFocus, returnFocusTo } = optionsRef.current;
    const previous = returnFocusTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const first = initialFocus?.current ?? (dialog ? focusableIn(dialog)[0] : undefined) ?? dialog;
    first?.focus({ preventScroll: true });

    const onFocusIn = (event: FocusEvent) => {
      if (!dialog || openDialogs[openDialogs.length - 1] !== dialog) return;
      if (!(event.target instanceof Node) || dialog.contains(event.target)) return;
      (focusableIn(dialog)[0] ?? dialog).focus({ preventScroll: true });
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      const at = dialog ? openDialogs.lastIndexOf(dialog) : -1;
      if (at >= 0) openDialogs.splice(at, 1);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [dialogRef]);

  return useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        optionsRef.current.onEscape();
        return;
      }
      const dialog = dialogRef.current;
      if (event.key !== "Tab" || !dialog) return;
      const items = focusableIn(dialog);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    },
    [dialogRef],
  );
}

interface ConfirmDialogProps {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  confirmDisabled?: boolean;
  busy: boolean;
  error: string | null;
  testId: string;
  initialFocus?: RefObject<HTMLElement | null>;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  danger = false,
  confirmDisabled = false,
  busy,
  error,
  testId,
  initialFocus,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const onKeyDown = useModalDialog(dialogRef, {
    onEscape: () => {
      if (!busy) onCancel();
    },
    initialFocus: initialFocus ?? cancelRef,
  });
  const accent = danger ? "#F87171" : "#FBBF24";
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-night/75 p-3 min-[861px]:items-center">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        data-testid={testId}
        onKeyDown={onKeyDown}
        className="w-full max-w-md border bg-panel p-4 text-ink shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
        style={{ borderColor: accent }}
      >
        <h2 id={titleId} className="text-sm font-semibold uppercase tracking-[0.14em]" style={{ color: accent }}>
          {title}
        </h2>
        <div id={bodyId} className="mt-3 space-y-2 text-xs leading-relaxed text-ink">
          {children}
        </div>
        {error && (
          <p role="alert" className="mt-3 border border-alert px-2 py-1.5 text-xs text-alert">
            {error}
          </p>
        )}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button ref={cancelRef} type="button" className={secondaryButton} onClick={onCancel} disabled={busy}>
            Cancelar
          </button>
          <button
            type="button"
            data-testid={`${testId}-confirm`}
            className={danger ? dangerButton : primaryButton}
            onClick={onConfirm}
            disabled={busy || confirmDisabled}
          >
            {busy ? "Procesando…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Presentación                                                          */
/* ------------------------------------------------------------------ */

/** Estado del connector: siempre texto + color, nunca solo color. */
export const CONNECTOR_STATUS_INFO: Record<ConnectorStatus, StateInfo> = {
  pending: { label: "Pendiente", color: "#60A5FA" },
  online: { label: "En línea", color: "#34D399" },
  offline: { label: "Sin conexión", color: "#FBBF24" },
  revoked: { label: "Revocado", color: "#F87171" },
};

const AUDIT_KIND_LABELS: Record<AuditEntry["kind"], string> = {
  "terminal.open": "Terminal abierta",
  "terminal.close": "Terminal cerrada",
  command: "Comando",
  "connector.register": "Connector registrado",
  "connector.revoke": "Connector revocado",
  "terminal.toggle": "Terminal completa",
  "auth.login": "Inicio de sesión",
  "auth.fail": "Intento fallido",
  "auth.logout": "Cierre de sesión",
  "auth.lockout": "IP bloqueada",
  "building.delete": "Servidor eliminado",
  "action.request": "Acción solicitada",
  "action.result": "Resultado de acción",
  "settings.update": "Ajustes actualizados",
  "permission.update": "Permisos cambiados",
  "key.create": "Clave creada",
  "key.revoke": "Clave revocada",
  "key.pty.grant": "Terminal completa permitida a una clave",
  "key.pty.revoke": "Terminal completa retirada a una clave",
  "key.reject": "Clave rechazada",
  "task.create": "Tarea enviada a un agente",
  "task.cancel": "Tarea cancelada",
  "task.result": "Tarea terminada",
};

const MODE_LABELS: Record<TerminalMode, string> = { readonly: "Solo lectura", pty: "Completa" };

const auditTimeFormat = new Intl.DateTimeFormat("es-DO", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatAuditTime(iso: string): string {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? "fecha desconocida" : auditTimeFormat.format(time);
}

/** Cuenta atrás "m:ss" hasta la caducidad del token. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export const labelClass = "text-[11px] uppercase tracking-[0.14em] text-ink-dim";
export const baseButton =
  "inline-flex min-h-8 items-center justify-center border px-2.5 py-1 text-[11px] uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-colors";
export const primaryButton = `${baseButton} border-accent text-accent hover:bg-accent/10`;
export const secondaryButton = `${baseButton} border-line text-ink hover:border-accent`;
export const dangerButton = `${baseButton} border-alert text-alert hover:bg-alert/10`;

export function StatusChip({ info }: { info: StateInfo }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 border px-1.5 py-0.5 text-[11px] uppercase tracking-[0.12em]"
      style={{ borderColor: info.color, color: info.color }}
    >
      <span aria-hidden="true" className="inline-block size-2" style={{ backgroundColor: info.color }} />
      <span className="sr-only">Connector: </span>
      {info.label}
    </span>
  );
}

/** Reloj local que solo late mientras `active` (cuenta atrás del token). */
export function useTicker(active: boolean, intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [active, intervalMs]);
  return now;
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return "Error inesperado: inténtalo de nuevo";
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/* ------------------------------------------------------------------ */
/* Panel                                                                 */
/* ------------------------------------------------------------------ */

export interface ConnectorPanelProps {
  building: Building;
  sourceKind: WorldSourceKind;
  /** "hace X" con el reloj compartido del inspector. */
  relativeTime: (iso: string) => string;
  onOpenTerminal?: (buildingId: string, mode: TerminalMode, trigger: HTMLElement | null) => void;
  /** Resultado de revocar/conmutar: el mundo se actualiza sin esperar al WebSocket. */
  onConnectorChange?: (buildingId: string, connector: ConnectorInfo | null) => void;
  /** Abre la administración del servidor (Actualizaciones, Seguridad, Procesos, Energía). */
  onOpenAdmin?: (buildingId: string) => void;
}

type Pending = "token" | "toggle" | "revoke" | "audit" | null;
type Dialog = "toggle" | "revoke" | null;

const AUDIT_LIMIT = 20;
const DEMO_NOTE = "Disponible con datos reales (modo API)";

export default function ConnectorPanel({
  building,
  sourceKind,
  relativeTime,
  onOpenTerminal,
  onConnectorChange,
  onOpenAdmin,
}: ConnectorPanelProps) {
  const connector = building.connector ?? null;
  const isApi = sourceKind === "api";
  const [pending, setPending] = useState<Pending>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [revokeText, setRevokeText] = useState("");
  const [uninstallOpen, setUninstallOpen] = useState(false);
  const [token, setToken] = useState<ConnectorTokenResponse | null>(null);
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [audit, setAudit] = useState<AuditEntry[] | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const codeRef = useRef<HTMLElement>(null);
  const revokeInputRef = useRef<HTMLInputElement>(null);
  const noteId = useId();
  const auditId = useId();
  const revokeInputId = useId();

  const now = useTicker(token !== null, 1000);
  const remaining = token ? Date.parse(token.expiresAt) - now : 0;
  const expired = token !== null && remaining <= 0;

  // Cualquier petición en curso se cancela al desmontar (cambio de nivel o de edificio).
  useEffect(() => () => abortRef.current?.abort(), []);

  // Cambio de edificio: el token y la auditoría eran del anterior; no se arrastran.
  useEffect(() => {
    setToken(null);
    setAudit(null);
    setAuditOpen(false);
    setError(null);
    setNotice(null);
    setDialog(null);
    setUninstallOpen(false);
  }, [building.id]);

  // El token se muestra una sola vez: al registrarse un connector nuevo se retira.
  const connectorId = connector?.id ?? null;
  const previousConnectorId = useRef(connectorId);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  useEffect(() => {
    if (previousConnectorId.current === connectorId) return;
    previousConnectorId.current = connectorId;
    if (connectorId !== null && tokenRef.current) {
      setToken(null);
      setNotice("Connector registrado: el token ya se usó y se retiró de la pantalla.");
    }
  }, [connectorId]);

  // Token caducado: se borra el comando de la pantalla (ya no sirve).
  useEffect(() => {
    if (!expired) return;
    setToken(null);
    setNotice("El token caducó sin usarse. Genera otro si lo necesitas.");
  }, [expired]);

  const run = useCallback(
    async <T,>(kind: Exclude<Pending, null>, task: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setPending(kind);
      setError(null);
      try {
        return await task(controller.signal);
      } catch (caught) {
        if (isAbort(caught)) return undefined;
        throw caught;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setPending(null);
        }
      }
    },
    [],
  );

  const generateToken = async () => {
    setNotice(null);
    setCopyNote(null);
    try {
      const response = await run("token", (signal) => requestConnectorToken(building.id, { signal }));
      if (response) setToken(response);
    } catch (caught) {
      setError(errorText(caught));
    }
  };

  const copyCommand = async () => {
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token.installCommand);
      setCopyNote("Copiado al portapapeles");
    } catch {
      // Sin permiso de portapapeles: se selecciona el texto para copiarlo a mano.
      const node = codeRef.current;
      const selection = window.getSelection();
      if (node && selection) {
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setCopyNote("No se pudo copiar: el comando quedó seleccionado, cópialo con Ctrl+C");
    }
  };

  const confirmToggle = async () => {
    if (!connector) return;
    const enabled = !connector.terminalEnabled;
    setDialogError(null);
    try {
      const result = await run("toggle", (signal) => setTerminalEnabled(building.id, enabled, { signal }));
      if (result === undefined) return;
      onConnectorChange?.(building.id, result ?? { ...connector, terminalEnabled: enabled });
      setNotice(enabled ? "Terminal completa habilitada." : "Terminal completa deshabilitada: solo lectura.");
      setDialog(null);
    } catch (caught) {
      setDialogError(errorText(caught));
    }
  };

  const confirmRevoke = async () => {
    if (!connector || revokeText !== building.name) return;
    setDialogError(null);
    try {
      const result = await run("revoke", (signal) => revokeConnector(connector.id, { signal }));
      if (result === undefined) return;
      onConnectorChange?.(building.id, result ?? { ...connector, status: "revoked", terminalEnabled: false });
      setNotice("Connector revocado: su conexión se cortó y no podrá volver a entrar.");
      setDialog(null);
    } catch (caught) {
      setDialogError(errorText(caught));
    }
  };

  const loadAudit = async () => {
    try {
      const entries = await run("audit", (signal) => fetchAuditLog(building.id, AUDIT_LIMIT, { signal }));
      if (entries) {
        // Más reciente primero, aunque el servidor ya las ordene.
        setAudit([...entries].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, AUDIT_LIMIT));
      }
    } catch (caught) {
      setError(errorText(caught));
    }
  };

  const toggleAudit = () => {
    const next = !auditOpen;
    setAuditOpen(next);
    if (next && audit === null) void loadAudit();
  };

  const openDialog = (kind: Exclude<Dialog, null>) => {
    setDialogError(null);
    setRevokeText("");
    setDialog(kind);
  };

  const online = connector?.status === "online";
  const active = connector !== null && connector.status !== "revoked";
  const canOpen = isApi && online;
  const canOpenPty = canOpen && connector.terminalEnabled;
  const busy = pending !== null;
  // Motivo visible de los botones deshabilitados (también enlazado por aria-describedby).
  const note = !isApi
    ? DEMO_NOTE
    : connector === null
      ? "Instala el connector para ver métricas reales y abrir la terminal."
      : !online
        ? "La terminal necesita el connector en línea."
        : null;
  const describedBy = note ? noteId : undefined;
  const statusInfo = connector ? CONNECTOR_STATUS_INFO[connector.status] : null;

  return (
    <div className="space-y-3 text-xs" data-testid="connector-panel">
      {/* Estado */}
      <div className="flex items-center justify-between gap-2">
        <span className={labelClass}>Estado</span>
        {statusInfo ? (
          <span data-testid="connector-status" data-status={connector?.status}>
            <StatusChip info={statusInfo} />
          </span>
        ) : (
          <span
            data-testid="connector-status"
            data-status="none"
            className="border border-dashed border-line px-1.5 py-0.5 text-[11px] uppercase tracking-[0.12em] text-ink-dim"
          >
            Sin connector
          </span>
        )}
      </div>

      {connector && (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
          <div className="min-w-0">
            <dt className={labelClass}>Hostname</dt>
            <dd className="truncate text-ink">{connector.hostname ?? <span className="text-ink-dim">—</span>}</dd>
          </div>
          <div className="min-w-0">
            <dt className={labelClass}>Versión</dt>
            <dd className="truncate text-ink">{connector.version ?? <span className="text-ink-dim">—</span>}</dd>
          </div>
          <div className="col-span-2 min-w-0">
            <dt className={labelClass}>Último heartbeat</dt>
            <dd className="text-ink">
              {connector.lastHeartbeatAt ? (
                <time dateTime={connector.lastHeartbeatAt}>{relativeTime(connector.lastHeartbeatAt)}</time>
              ) : (
                <span className="text-ink-dim">Nunca</span>
              )}
            </dd>
          </div>
          <div className="col-span-2 min-w-0">
            <dt className={labelClass}>Terminal completa</dt>
            <dd className="text-ink" data-testid="terminal-enabled">
              {connector.terminalEnabled ? "Habilitada (PTY auditado)" : "Deshabilitada (solo lectura)"}
            </dd>
          </div>
        </dl>
      )}

      {note && (
        <p id={noteId} className="border border-dashed border-line px-2.5 py-1.5 text-[11px] leading-relaxed text-ink-dim">
          {note}
        </p>
      )}

      {/* Terminal */}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="open-terminal"
          className={primaryButton}
          disabled={!canOpen}
          aria-describedby={describedBy}
          onClick={(event) => onOpenTerminal?.(building.id, "readonly", event.currentTarget)}
        >
          Abrir terminal
        </button>
        {connector?.terminalEnabled && (
          <button
            type="button"
            data-testid="open-terminal-pty"
            className={`${baseButton} border-[#FBBF24] text-[#FBBF24] hover:bg-[#FBBF24]/10`}
            disabled={!canOpenPty}
            aria-describedby={describedBy}
            onClick={(event) => onOpenTerminal?.(building.id, "pty", event.currentTarget)}
          >
            Terminal completa…
          </button>
        )}
      </div>

      {/* Gestión del connector */}
      <div className="flex flex-wrap gap-2">
        {onOpenAdmin && (
          <button
            type="button"
            data-testid="admin-open"
            className={secondaryButton}
            disabled={!isApi}
            aria-describedby={isApi ? undefined : noteId}
            onClick={() => onOpenAdmin(building.id)}
          >
            Administrar
          </button>
        )}
        <button
          type="button"
          data-testid="generate-token"
          className={secondaryButton}
          disabled={!isApi || busy}
          aria-describedby={isApi ? undefined : noteId}
          onClick={() => void generateToken()}
        >
          {pending === "token" ? "Generando…" : "Generar token de instalación"}
        </button>
        <button
          type="button"
          data-testid="toggle-terminal"
          className={secondaryButton}
          disabled={!isApi || !active || busy}
          aria-describedby={describedBy}
          onClick={() => openDialog("toggle")}
        >
          {connector?.terminalEnabled ? "Deshabilitar terminal completa" : "Habilitar terminal completa"}
        </button>
        <button
          type="button"
          data-testid="revoke-connector"
          className={dangerButton}
          disabled={!isApi || !active || busy}
          aria-describedby={describedBy}
          onClick={() => openDialog("revoke")}
        >
          Revocar connector
        </button>
        <button
          type="button"
          data-testid="uninstall-connector"
          className={secondaryButton}
          disabled={!isApi || !connector || busy}
          aria-describedby={isApi ? undefined : noteId}
          onClick={() => setUninstallOpen(true)}
        >
          Desinstalar…
        </button>
      </div>

      {error && (
        <p role="alert" className="border border-alert px-2.5 py-1.5 text-alert" data-testid="connector-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="border border-line px-2.5 py-1.5 text-ink" data-testid="connector-notice">
          {notice}
        </p>
      )}

      {/* Token de un solo uso: solo en memoria y solo mientras no caduque. */}
      {token && !expired && (
        <div className="space-y-2 border border-[#FBBF24] bg-panel-2/40 p-2.5" data-testid="install-token">
          <p className="text-[11px] uppercase tracking-[0.12em] text-[#FBBF24]">
            Comando de instalación · se muestra una sola vez
          </p>
          <p className="leading-relaxed text-ink-dim">
            Ejecútalo en el servidor: instala el connector como servicio, así que pide sudo. No lo ejecutes con <code>register</code> y{" "}
            <code>run</code> a mano: como root se niega a arrancar y el proceso muere al cerrar la sesión. El token es de un solo uso.
          </p>
          <pre
            className="max-h-40 overflow-auto whitespace-pre-wrap break-all border border-line bg-night p-2 text-[11px] text-ink"
            aria-label="Comando de instalación"
            tabIndex={0}
          >
            <code ref={codeRef} data-testid="install-command">
              {token.installCommand}
            </code>
          </pre>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="timer" aria-live="off" className="tabular-nums text-ink-dim" data-testid="token-countdown">
              Caduca en {formatCountdown(remaining)}
            </span>
            <span className="flex gap-2">
              <button type="button" className={primaryButton} onClick={() => void copyCommand()} data-testid="copy-install">
                Copiar
              </button>
              <button
                type="button"
                className={secondaryButton}
                onClick={() => {
                  setToken(null);
                  setCopyNote(null);
                }}
              >
                Ocultar
              </button>
            </span>
          </div>
          <p aria-live="polite" className="min-h-4 text-[11px] text-ink-dim">
            {copyNote}
          </p>
        </div>
      )}

      {/* Auditoría bajo demanda */}
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="audit-toggle"
            className={secondaryButton}
            aria-expanded={auditOpen}
            aria-controls={auditId}
            disabled={!isApi}
            aria-describedby={isApi ? undefined : noteId}
            onClick={toggleAudit}
          >
            {auditOpen ? "Ocultar auditoría" : "Auditoría"}
          </button>
          {auditOpen && (
            <button
              type="button"
              className={secondaryButton}
              disabled={pending === "audit"}
              onClick={() => void loadAudit()}
            >
              Actualizar
            </button>
          )}
        </div>
        {auditOpen && (
          <div id={auditId} className="mt-2" aria-busy={pending === "audit"}>
            {pending === "audit" && audit === null ? (
              <p className="text-ink-dim">Cargando auditoría…</p>
            ) : audit === null ? null : audit.length === 0 ? (
              <p className="text-ink-dim">Sin registros todavía.</p>
            ) : (
              <ol className="space-y-1.5" data-testid="audit-list" aria-label={`Auditoría (últimas ${AUDIT_LIMIT})`}>
                {audit.map((entry) => (
                  <li key={entry.id} className="border border-line bg-panel-2/40 px-2.5 py-1.5" data-testid="audit-entry">
                    <span className="flex flex-wrap items-baseline justify-between gap-x-2">
                      <span className="font-semibold text-ink">{AUDIT_KIND_LABELS[entry.kind]}</span>
                      <time dateTime={entry.createdAt} className="tabular-nums text-[11px] text-ink-dim">
                        {formatAuditTime(entry.createdAt)}
                      </time>
                    </span>
                    <span className="mt-0.5 block truncate text-[11px] text-ink-dim">
                      {entry.actor} · {entry.mode ? MODE_LABELS[entry.mode] : "—"}
                    </span>
                    {entry.detail !== null && (
                      <code className="mt-1 block whitespace-pre-wrap break-all text-[11px] text-ink">{entry.detail}</code>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
      </div>

      {dialog === "toggle" && connector && (
        <ConfirmDialog
          testId="confirm-toggle"
          title={connector.terminalEnabled ? "Deshabilitar terminal completa" : "Habilitar terminal completa"}
          confirmLabel={connector.terminalEnabled ? "Deshabilitar" : "Habilitar"}
          danger={!connector.terminalEnabled}
          busy={pending === "toggle"}
          error={dialogError}
          onConfirm={() => void confirmToggle()}
          onCancel={() => setDialog(null)}
        >
          {connector.terminalEnabled ? (
            <p>
              Solo quedará el modo solo lectura en <strong>{building.name}</strong>. Las sesiones de terminal completa
              nuevas se rechazarán.
            </p>
          ) : (
            <>
              <p>
                La terminal completa abre un PTY real en <strong>{building.host}</strong> con el usuario del connector:
                permite ejecutar cualquier comando.
              </p>
              <p>Cada sesión pedirá una confirmación explícita y cada línea quedará en la auditoría.</p>
            </>
          )}
        </ConfirmDialog>
      )}

      {uninstallOpen && connector && isApi && (
        <UninstallFlow
          building={building}
          connector={connector}
          onRevoked={(next) => onConnectorChange?.(building.id, next)}
          onClose={() => setUninstallOpen(false)}
        />
      )}

      {dialog === "revoke" && connector && (
        <ConfirmDialog
          testId="confirm-revoke"
          title="Revocar connector"
          confirmLabel="Revocar"
          danger
          confirmDisabled={revokeText !== building.name}
          busy={pending === "revoke"}
          error={dialogError}
          initialFocus={revokeInputRef}
          onConfirm={() => void confirmRevoke()}
          onCancel={() => setDialog(null)}
        >
          <p>
            La conexión de <strong>{building.name}</strong> se corta en el acto y el connector no podrá volver a
            entrar. Para reinstalarlo hará falta un token nuevo.
          </p>
          <label htmlFor={revokeInputId} className="block pt-1">
            Escribe <strong className="select-all">{building.name}</strong> para confirmar:
          </label>
          <input
            ref={revokeInputRef}
            id={revokeInputId}
            data-testid="revoke-input"
            value={revokeText}
            onChange={(event) => setRevokeText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && revokeText === building.name && pending === null) void confirmRevoke();
            }}
            autoComplete="off"
            spellCheck={false}
            className="w-full border border-line bg-night px-2 py-1.5 text-xs text-ink"
          />
        </ConfirmDialog>
      )}
    </div>
  );
}
