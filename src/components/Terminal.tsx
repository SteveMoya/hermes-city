// Terminal web (Fase 3, S1): diálogo sobre la ciudad con xterm.js cargado bajo demanda.
// - Solo lectura (por defecto): botones y campo que solo aceptan comandos de READONLY_COMMANDS.
// - Completa (PTY): solo si el servidor la tiene habilitada y tras una confirmación explícita.
// xterm y su CSS se importan dinámicamente: el paquete principal de la ciudad no crece.
import { useEffect, useId, useRef, useState, type SubmitEvent } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";
import type { FitAddon as XFitAddon } from "@xterm/addon-fit";
import { READONLY_COMMANDS, type TerminalMode } from "../lib/protocol";
import type { Building, StateInfo } from "../lib/types";
import {
  describeIdleTimeout,
  matchReadonlyCommand,
  normalizeCommand,
  openTerminalSession,
  terminalSocketUrl,
  type TerminalClient,
  type TerminalSessionInfo,
  type TerminalSessionStatus,
} from "../lib/terminal-client";
import { useModalDialog } from "./ConnectorPanel";

export interface TerminalProps {
  building: Building;
  mode: TerminalMode;
  onClose: () => void;
  /** Botón que abrió la terminal: recibe el foco al cerrar. */
  returnFocusTo?: HTMLElement | null;
  /** Prefijo de la API (por defecto, el mismo origen). */
  baseUrl?: string;
}

/* ------------------------------------------------------------------ */
/* Carga diferida de xterm                                              */
/* ------------------------------------------------------------------ */

interface XtermModules {
  Terminal: typeof XTerm;
  FitAddon: typeof XFitAddon;
}

let xtermModules: Promise<XtermModules> | null = null;
let xtermStylesApplied = false;

/**
 * Aplica el CSS de xterm una sola vez. Va como texto (`?inline`) porque Astro no emite el .css
 * de un import dinámico dentro de una isla client:only (el chunk lo referenciaba y daba 404).
 * Hoja construible primero (no depende de CSP para estilos en línea); <style> como respaldo.
 */
function applyXtermStyles(css: string): void {
  if (xtermStylesApplied) return;
  xtermStylesApplied = true;
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } catch {
    const style = document.createElement("style");
    style.dataset["xterm"] = "true";
    style.textContent = css;
    document.head.appendChild(style);
  }
}

/** Un solo import por página; si falla (red), el siguiente intento vuelve a pedirlo. */
function loadXterm(): Promise<XtermModules> {
  xtermModules ??= Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/xterm/css/xterm.css?inline"),
  ]).then(
    ([xterm, fit, styles]) => {
      applyXtermStyles(styles.default);
      return { Terminal: xterm.Terminal, FitAddon: fit.FitAddon };
    },
    (error: unknown) => {
      xtermModules = null;
      throw error;
    },
  );
  return xtermModules;
}

/* ------------------------------------------------------------------ */
/* Presentación                                                          */
/* ------------------------------------------------------------------ */

/** Modo: siempre texto + color. */
const MODE_INFO: Record<TerminalMode, StateInfo> = {
  readonly: { label: "Solo lectura", color: "#34D399" },
  pty: { label: "Terminal completa", color: "#FBBF24" },
};

type Phase = TerminalSessionStatus | "loading" | "awaiting-confirm";

const PHASE_LABELS: Record<Phase, string> = {
  loading: "Cargando terminal…",
  "awaiting-confirm": "Esperando confirmación",
  connecting: "Conectando…",
  opening: "Abriendo sesión…",
  ready: "Sesión activa",
  closed: "Sesión cerrada",
};

// Secuencias ANSI para los mensajes locales (no vienen del servidor).
const DIM = "\x1b[2m";
const CYAN = "\x1b[1;36m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

const TERMINAL_THEME = {
  background: "#05080f",
  foreground: "#e2e8f0",
  cursor: "#38bdf8",
  cursorAccent: "#05080f",
  selectionBackground: "#2a3b5c",
};

const buttonBase =
  "inline-flex min-h-8 items-center justify-center border px-2.5 py-1 text-[11px] uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-colors";
// Los comandos se muestran tal cual (sin mayúsculas): en un shell la caja importa.
const commandButton =
  "inline-flex min-h-8 items-center justify-center border border-line px-2.5 py-1 font-mono text-[11px] text-ink hover:border-accent disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-colors";

interface Banner {
  kind: "error" | "exit";
  text: string;
}

export default function Terminal({ building, mode, onClose, returnFocusTo = null, baseUrl = "" }: TerminalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const clientRef = useRef<TerminalClient | null>(null);

  const [xtermReady, setXtermReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<TerminalSessionStatus | null>(null);
  const [session, setSession] = useState<TerminalSessionInfo | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  // Solo lectura arranca sola; la completa espera a la confirmación de esta sesión.
  const [requested, setRequested] = useState(mode === "readonly");
  const [confirmed, setConfirmed] = useState(false);
  const [sessionKey, setSessionKey] = useState(0);
  const [command, setCommand] = useState("");
  const [commandError, setCommandError] = useState<string | null>(null);
  // La casilla se desmonta al abrir la sesión: su valor se lee de aquí, no del DOM.
  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;

  const titleId = useId();
  const descId = useId();
  const commandId = useId();
  const commandErrorId = useId();
  const commandHintId = useId();
  const listId = useId();
  const confirmId = useId();

  const close = () => {
    clientRef.current?.close();
    onClose();
  };

  const onKeyDown = useModalDialog(dialogRef, {
    onEscape: close,
    initialFocus: mode === "readonly" ? inputRef : confirmRef,
    returnFocusTo,
  });

  // 1) Carga xterm, lo monta y lo ajusta al contenedor (FitAddon + ResizeObserver).
  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | null = null;
    let frame = 0;
    let term: XTerm | null = null;
    let fit: XFitAddon | null = null;

    loadXterm().then(
      ({ Terminal: XTermClass, FitAddon }) => {
        const screen = screenRef.current;
        if (disposed || !screen) return;
        const isPty = mode === "pty";
        term = new XTermClass({
          convertEol: !isPty, // la salida de exec usa \n; el PTY ya manda \r\n
          disableStdin: !isPty,
          cursorBlink: isPty,
          cursorInactiveStyle: isPty ? "outline" : "none",
          fontFamily: '"JetBrains Mono", "Cascadia Mono", ui-monospace, Menlo, Consolas, monospace',
          fontSize: window.matchMedia("(max-width: 860px)").matches ? 12 : 13,
          scrollback: 3000,
          theme: TERMINAL_THEME,
        });
        fit = new FitAddon();
        term.loadAddon(fit);
        term.open(screen);
        termRef.current = term;

        // Teclado: en solo lectura, Tab y Esc vuelven al diálogo (trampa de foco y cierre).
        // En el PTY van al shell (autocompletado, vim); Mayús+Esc saca el foco al botón Cerrar.
        term.attachCustomKeyEventHandler((event) => {
          if (event.key === "Escape" && event.shiftKey && isPty) {
            if (event.type === "keydown") {
              event.preventDefault();
              event.stopPropagation();
              closeRef.current?.focus();
            }
            return false;
          }
          if (!isPty && (event.key === "Tab" || event.key === "Escape")) return false;
          return true;
        });
        term.onData((data) => {
          if (isPty) clientRef.current?.input(data);
        });
        term.onResize(({ cols, rows }) => clientRef.current?.resize(cols, rows));

        const refit = () => {
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(() => {
            // fit() lanza si el contenedor aún no tiene tamaño (p. ej. diálogo oculto).
            try {
              fit?.fit();
            } catch {
              /* se reintenta en el siguiente cambio de tamaño */
            }
          });
        };
        observer = new ResizeObserver(refit);
        observer.observe(screen);
        refit();
        setXtermReady(true);
      },
      () => {
        if (!disposed) setLoadError("No se pudo cargar la terminal. Revisa la conexión y vuelve a abrirla.");
      },
    );

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      termRef.current = null;
      fit?.dispose();
      term?.dispose();
    };
  }, [mode]);

  // 2) Sesión: se abre cuando xterm está listo y la sesión fue pedida (y confirmada si es PTY).
  // El nombre/host del edificio solo se usa al arrancar: un heartbeat no reabre la sesión.
  useEffect(() => {
    const term = termRef.current;
    if (!xtermReady || !requested || !term) return;
    setBanner(null);
    setSession(null);
    const host = building.connector?.hostname ?? building.host;
    term.writeln(`${DIM}Conectando con ${host} (${MODE_INFO[mode].label.toLowerCase()})…${RESET}`);
    const client = openTerminalSession({
      url: terminalSocketUrl(building.id, window.location, baseUrl),
      mode,
      cols: term.cols,
      rows: term.rows,
      confirm: mode === "pty" && confirmedRef.current,
      onStatus: setStatus,
      onReady: (info) => {
        setSession(info);
        term.writeln(`${DIM}Sesión ${info.sessionId} abierta. Todo queda en la auditoría.${RESET}`);
        if (mode === "pty") term.focus();
      },
      onOutput: (bytes) => term.write(bytes),
      onExit: (code, reason) => {
        const text = `La sesión terminó${code === null ? "" : ` (código ${code})`}: ${reason}`;
        setBanner({ kind: "exit", text });
        term.writeln(`\r\n${DIM}${text}${RESET}`);
      },
      onError: (message) => {
        setBanner({ kind: "error", text: message });
        term.writeln(`\r\n${RED}${message}${RESET}`);
      },
    });
    clientRef.current = client;
    setStatus(client.getStatus());
    return () => {
      client.close();
      if (clientRef.current === client) clientRef.current = null;
    };
  }, [xtermReady, requested, sessionKey, mode, building.id, baseUrl]);

  const phase: Phase =
    !xtermReady && !loadError ? "loading" : !requested ? "awaiting-confirm" : (status ?? "connecting");
  const ready = status === "ready";
  const closed = status === "closed";
  const ptyAvailable = building.connector?.status === "online" && building.connector.terminalEnabled;
  const modeInfo = MODE_INFO[mode];
  const hostname = building.connector?.hostname;

  const runCommand = (raw: string) => {
    const term = termRef.current;
    const normalized = normalizeCommand(raw);
    if (normalized.length === 0) {
      setCommandError("Escribe un comando de la lista o pulsa uno de los botones.");
      return;
    }
    // Lo que no está en la allowlist no sale del navegador.
    const allowed = matchReadonlyCommand(normalized, session?.allowlist);
    if (!allowed) {
      setCommandError(`«${normalized}» no está permitido en solo lectura. Usa uno de los comandos de la lista.`);
      return;
    }
    const client = clientRef.current;
    if (!client || !ready || !term) {
      setCommandError("La sesión todavía no está lista.");
      return;
    }
    term.write(`\r\n${CYAN}$ ${allowed}${RESET}\r\n`);
    const result = client.exec(allowed);
    if (!result.ok) {
      setCommandError(result.message);
      return;
    }
    setCommandError(null);
    setCommand("");
  };

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    runCommand(command);
  };

  const newSession = () => {
    termRef.current?.writeln(`\r\n${DIM}──────── nueva sesión ────────${RESET}`);
    setStatus(null);
    if (mode === "pty") {
      // La confirmación es por sesión: hay que volver a marcarla.
      setConfirmed(false);
      setRequested(false);
      requestAnimationFrame(() => confirmRef.current?.focus());
    } else {
      setSessionKey((k) => k + 1);
      inputRef.current?.focus();
    }
  };

  const serverAllowlist = session?.allowlist;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-night/80 min-[861px]:items-center min-[861px]:p-6">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        data-testid="terminal-dialog"
        data-mode={mode}
        data-phase={phase}
        onKeyDown={onKeyDown}
        className="flex h-[92dvh] w-full flex-col border-t border-line bg-panel text-ink shadow-[0_-12px_40px_rgba(0,0,0,0.6)] min-[861px]:h-[min(720px,calc(100dvh-3rem))] min-[861px]:max-w-[1000px] min-[861px]:border"
      >
        {/* Cabecera: servidor, modo, sesión y aviso de inactividad */}
        <header className="shrink-0 border-b border-line px-4 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-[0.14em] text-ink-dim">Terminal</p>
              <h2 id={titleId} className="truncate text-base font-semibold tracking-wide text-ink">
                {building.name}
              </h2>
              <p className="truncate text-xs text-ink-dim">
                {building.host}
                {hostname && hostname !== building.host ? ` · ${hostname}` : ""}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span
                data-testid="terminal-mode"
                className="inline-flex items-center gap-1.5 border px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-[0.12em]"
                style={{ borderColor: modeInfo.color, color: modeInfo.color }}
              >
                <span aria-hidden="true" className="inline-block size-2" style={{ backgroundColor: modeInfo.color }} />
                <span className="sr-only">Modo: </span>
                {modeInfo.label}
              </span>
              <button
                ref={closeRef}
                type="button"
                data-testid="terminal-close"
                onClick={close}
                className={`${buttonBase} border-line text-ink hover:border-accent`}
              >
                Cerrar <span aria-hidden="true" className="ml-1">✕</span>
              </button>
            </div>
          </div>
          <p id={descId} className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-dim">
            <span>
              Sesión:{" "}
              <code data-testid="terminal-session" className="text-ink">
                {session?.sessionId ?? "—"}
              </code>
            </span>
            <span data-testid="terminal-phase" aria-live="polite">
              {loadError ? "Error al cargar" : PHASE_LABELS[phase]}
            </span>
            <span>
              {session
                ? `Se cierra tras ${describeIdleTimeout(session.idleTimeoutSec)} sin actividad`
                : "Sesión efímera, con tiempo límite de inactividad y auditada"}
            </span>
            {mode === "pty" && <span>Mayús+Esc: salir del teclado de la terminal</span>}
          </p>
        </header>

        {(banner || loadError) && (
          <p
            role={banner?.kind === "exit" ? "status" : "alert"}
            data-testid={banner?.kind === "exit" ? "terminal-exit" : "terminal-error"}
            className={`mx-4 mt-3 shrink-0 border px-3 py-2 text-xs ${
              banner?.kind === "exit" ? "border-line text-ink" : "border-alert text-alert"
            }`}
          >
            {loadError ?? banner?.text}
          </p>
        )}

        {/* PTY: confirmación explícita por sesión antes de abrir nada */}
        {mode === "pty" && !requested && (
          <div
            className="mx-4 mt-3 shrink-0 space-y-2 border border-[#FBBF24] bg-panel-2/40 p-3 text-xs"
            data-testid="terminal-pty-confirm"
          >
            <p className="leading-relaxed text-ink">
              La terminal completa abre un PTY real en <strong>{building.host}</strong> con el usuario del connector.
              Lo que escribas se ejecuta tal cual y cada línea queda en la auditoría.
            </p>
            <label htmlFor={confirmId} className="flex items-start gap-2 text-ink">
              <input
                ref={confirmRef}
                id={confirmId}
                type="checkbox"
                data-testid="terminal-pty-checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
                className="mt-0.5 size-4 shrink-0 accent-[#FBBF24]"
              />
              <span>
                Entiendo que esta terminal ejecuta comandos reales en {building.host} y queda auditada
              </span>
            </label>
            {!ptyAvailable && (
              <p className="text-alert">La terminal completa no está disponible: el connector no está en línea o se deshabilitó.</p>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-testid="terminal-pty-open"
                disabled={!confirmed || !xtermReady || !ptyAvailable}
                onClick={() => {
                  setRequested(true);
                  // El botón desaparece: el foco queda en el diálogo hasta que xterm lo tome.
                  dialogRef.current?.focus();
                }}
                className={`${buttonBase} border-[#FBBF24] text-[#FBBF24] hover:bg-[#FBBF24]/10`}
              >
                Abrir terminal completa
              </button>
              <button type="button" onClick={close} className={`${buttonBase} border-line text-ink hover:border-accent`}>
                Cancelar
              </button>
            </div>
          </div>
        )}

        {/* Solo lectura: comandos permitidos */}
        {mode === "readonly" && (
          <div className="shrink-0 space-y-2 px-4 pt-3">
            <div role="group" aria-label="Comandos permitidos" className="flex flex-wrap gap-1.5">
              {READONLY_COMMANDS.map((cmd) => {
                const allowed = !serverAllowlist || serverAllowlist.includes(cmd);
                return (
                  <button
                    key={cmd}
                    type="button"
                    data-testid="terminal-command-button"
                    disabled={!ready || !allowed}
                    onClick={() => runCommand(cmd)}
                    className={commandButton}
                  >
                    {cmd}
                  </button>
                );
              })}
            </div>
            <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-2" noValidate>
              <div className="min-w-0 flex-1">
                <label htmlFor={commandId} className="text-[11px] uppercase tracking-[0.14em] text-ink-dim">
                  Comando (solo lectura)
                </label>
                <input
                  ref={inputRef}
                  id={commandId}
                  data-testid="terminal-command-input"
                  value={command}
                  onChange={(event) => {
                    setCommand(event.target.value);
                    if (commandError) setCommandError(null);
                  }}
                  list={listId}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  aria-invalid={commandError !== null}
                  aria-describedby={commandError ? `${commandErrorId} ${commandHintId}` : commandHintId}
                  className="mt-1 w-full border border-line bg-night px-2 py-1.5 font-mono text-xs text-ink aria-[invalid=true]:border-alert"
                />
                <datalist id={listId}>
                  {READONLY_COMMANDS.map((cmd) => (
                    <option key={cmd} value={cmd} />
                  ))}
                </datalist>
              </div>
              <button
                type="submit"
                data-testid="terminal-run"
                className={`${buttonBase} border-accent text-accent hover:bg-accent/10`}
              >
                Ejecutar
              </button>
            </form>
            <p id={commandHintId} className="text-[11px] text-ink-dim">
              Solo se aceptan los comandos de la lista; el servidor y el connector los vuelven a validar.
            </p>
            {commandError && (
              <p id={commandErrorId} role="alert" data-testid="terminal-command-error" className="text-xs text-alert">
                {commandError}
              </p>
            )}
          </div>
        )}

        {/* Salida (xterm). El contenedor necesita alto explícito: flex-1 con min-h-0. */}
        <div className="flex min-h-0 flex-1 flex-col px-4 pb-3 pt-3">
          <div
            role="region"
            aria-label="Salida de la terminal"
            className="relative min-h-0 flex-1 border border-line bg-[#05080f] p-1.5"
          >
            <div ref={screenRef} data-testid="terminal-output" className="h-full w-full" />
          </div>
          {closed && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="terminal-new-session"
                onClick={newSession}
                className={`${buttonBase} border-accent text-accent hover:bg-accent/10`}
              >
                Nueva sesión
              </button>
              <span className="text-[11px] text-ink-dim">Abre otra sesión auditada en el mismo servidor.</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
