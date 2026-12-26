// Terminal web (Fase 3, S1): diálogo sobre la ciudad con xterm.js cargado bajo demanda.
// - Solo lectura (por defecto): botones y campo que solo aceptan comandos de READONLY_COMMANDS.
// - Completa (PTY): solo si el servidor la tiene habilitada y tras una confirmación explícita.
// xterm y su CSS se importan dinámicamente: el paquete principal de la ciudad no crece.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type SubmitEvent } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";
import type { FitAddon as XFitAddon } from "@xterm/addon-fit";
import { READONLY_COMMANDS, type TerminalMode } from "../lib/protocol";
import type { Building, StateInfo } from "../lib/types";
import { createLaunchGate, type LaunchGate } from "../lib/launch-gate";
import {
  describeIdleTimeout,
  isAtBottom,
  matchReadonlyCommand,
  normalizeCommand,
  openTerminalSession,
  scrollKeyAction,
  terminalSocketUrl,
  terminalViewportBox,
  touchScrollStep,
  type ScrollKeyAction,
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
  /**
   * Solo pty: comando que se escribe al abrirse la sesión (p. ej. `hermes -p default --tui` desde «Agentes»). Debe venir
   * ya validado (`agentLaunchCommand`); por si acaso, uno con saltos de línea o caracteres de control se ignora.
   */
  launch?: string | undefined;
}

/* ------------------------------------------------------------------ */
/* Carga diferida de xterm                                              */
/* ------------------------------------------------------------------ */

interface XtermModules {
  Terminal: typeof XTerm;
  FitAddon: typeof XFitAddon;
}

let xtermModules: Promise<XtermModules> | null = null;

/** Un comando de arranque es una sola línea imprimible: nada de \r, \n ni otros caracteres de control. */
function isSafeLaunch(command: string): boolean {
  return command.length <= 200 && !/[\u0000-\u001f\u007f]/.test(command);
}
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

// Objetivos táctiles de 40 px en móvil; desde 861 px vuelve la densidad de consola (32 px).
const buttonBase =
  "inline-flex min-h-10 items-center justify-center border px-2.5 py-1 text-[11px] uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-colors min-[861px]:min-h-8";
// Los comandos se muestran tal cual (sin mayúsculas): en un shell la caja importa.
const commandButton =
  "inline-flex min-h-10 shrink-0 items-center justify-center whitespace-nowrap border border-line px-2.5 py-1 font-mono text-[11px] text-ink hover:border-accent disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-colors min-[861px]:min-h-8";

/** Aplica a xterm un desplazamiento del historial pedido por teclado. */
function applyScrollAction(term: XTerm, action: ScrollKeyAction): void {
  if (action.kind === "top") term.scrollToTop();
  else if (action.kind === "bottom") term.scrollToBottom();
  else term.scrollLines(action.amount);
}

interface Banner {
  kind: "error" | "exit";
  text: string;
}

export default function Terminal({ building, mode, onClose, returnFocusTo = null, baseUrl = "", launch }: TerminalProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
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
  // Pegada al final: si el usuario subió a leer, se ofrece el botón «Ir al final».
  const [atBottom, setAtBottom] = useState(true);
  // La casilla se desmonta al abrir la sesión: su valor se lee de aquí, no del DOM.
  const confirmedRef = useRef(confirmed);
  /** Sesión en la que ya se escribió `launch`: un `term.ready` repetido no lo vuelve a escribir. */
  const launchedRef = useRef<string | null>(null);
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

  // 0) Zona visible real: con el teclado virtual abierto, visualViewport es más bajo que la
  // ventana y `dvh` no lo refleja. Se publica en variables CSS que usan el fondo y el diálogo;
  // al cambiar el alto, el ResizeObserver de abajo reajusta columnas y filas.
  useEffect(() => {
    const overlay = overlayRef.current;
    const viewport = window.visualViewport;
    if (!overlay || !viewport) return;
    const apply = () => {
      const box = terminalViewportBox(viewport);
      if (!box) {
        overlay.style.removeProperty("--terminal-vv-height");
        overlay.style.removeProperty("--terminal-vv-top");
        return;
      }
      overlay.style.setProperty("--terminal-vv-height", `${box.height}px`);
      overlay.style.setProperty("--terminal-vv-top", `${box.top}px`);
    };
    apply();
    viewport.addEventListener("resize", apply);
    viewport.addEventListener("scroll", apply);
    return () => {
      viewport.removeEventListener("resize", apply);
      viewport.removeEventListener("scroll", apply);
    };
  }, []);

  // 1) Carga xterm, lo monta y lo ajusta al contenedor (FitAddon + ResizeObserver).
  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | null = null;
    let frame = 0;
    let term: XTerm | null = null;
    let fit: XFitAddon | null = null;
    let removeTouch: (() => void) | null = null;

    loadXterm().then(
      ({ Terminal: XTermClass, FitAddon }) => {
        const screen = screenRef.current;
        if (disposed || !screen) return;
        const isPty = mode === "pty";
        const xterm = new XTermClass({
          convertEol: !isPty, // la salida de exec usa \n; el PTY ya manda \r\n
          disableStdin: !isPty,
          cursorBlink: isPty,
          cursorInactiveStyle: isPty ? "outline" : "none",
          fontFamily: '"JetBrains Mono", "Cascadia Mono", ui-monospace, Menlo, Consolas, monospace',
          fontSize: window.matchMedia("(max-width: 860px)").matches ? 12 : 13,
          scrollback: 3000,
          theme: TERMINAL_THEME,
        });
        term = xterm;
        fit = new FitAddon();
        xterm.loadAddon(fit);
        xterm.open(screen);
        termRef.current = xterm;
        if (!isPty) {
          // Solo lectura: en xterm no se escribe. Sin teclado virtual al tocar la salida y un
          // único alto de tabulación (la región de salida, que recorre el historial con teclas).
          xterm.textarea?.setAttribute("inputmode", "none");
          xterm.textarea?.setAttribute("tabindex", "-1");
        }

        // Posición del historial: se publica en el DOM (pruebas y botón «Ir al final»).
        const syncScroll = () => {
          const buffer = xterm.buffer.active;
          const bottom = isAtBottom(buffer.viewportY, buffer.baseY);
          screen.dataset["viewportY"] = String(buffer.viewportY);
          screen.dataset["baseY"] = String(buffer.baseY);
          screen.dataset["atBottom"] = String(bottom);
          setAtBottom(bottom);
        };
        xterm.onScroll(syncScroll);
        xterm.onWriteParsed(syncScroll);
        xterm.onRender(syncScroll);
        syncScroll();

        // Arrastre táctil: xterm 6 no desplaza el historial con el dedo (solo rueda y barra),
        // así que los píxeles del gesto se convierten aquí en líneas.
        let touchY: number | null = null;
        let touchRest = 0;
        const onTouchStart = (event: TouchEvent) => {
          const touch = event.touches[0];
          const onScrollbar = event.target instanceof Element && event.target.closest(".scrollbar") !== null;
          touchY = event.touches.length === 1 && touch && !onScrollbar ? touch.clientY : null;
          touchRest = 0;
        };
        const onTouchMove = (event: TouchEvent) => {
          const touch = event.touches[0];
          if (touchY === null || event.touches.length !== 1 || !touch) return;
          const rowsHeight = screen.querySelector(".xterm-screen")?.clientHeight ?? screen.clientHeight;
          // El dedo baja → el contenido baja → aparece historial anterior (líneas negativas).
          const step = touchScrollStep(touchRest, touchY - touch.clientY, rowsHeight / xterm.rows);
          touchY = touch.clientY;
          touchRest = step.restPx;
          if (step.lines !== 0) xterm.scrollLines(step.lines);
          if (event.cancelable) event.preventDefault(); // ni la página ni «tirar para recargar»
        };
        const onTouchEnd = () => {
          touchY = null;
        };
        screen.addEventListener("touchstart", onTouchStart, { passive: true });
        screen.addEventListener("touchmove", onTouchMove, { passive: false });
        screen.addEventListener("touchend", onTouchEnd);
        screen.addEventListener("touchcancel", onTouchEnd);
        removeTouch = () => {
          screen.removeEventListener("touchstart", onTouchStart);
          screen.removeEventListener("touchmove", onTouchMove);
          screen.removeEventListener("touchend", onTouchEnd);
          screen.removeEventListener("touchcancel", onTouchEnd);
        };

        // Teclado: en solo lectura, Tab y Esc vuelven al diálogo (trampa de foco y cierre) y las
        // teclas de historial las atiende la región de salida. En el PTY van al shell
        // (autocompletado, vim; xterm recorre el historial con Mayús+RePág/AvPág);
        // Mayús+Esc saca el foco al botón Cerrar.
        xterm.attachCustomKeyEventHandler((event) => {
          if (event.key === "Escape" && event.shiftKey && isPty) {
            if (event.type === "keydown") {
              event.preventDefault();
              event.stopPropagation();
              closeRef.current?.focus();
            }
            return false;
          }
          if (!isPty && (event.key === "Tab" || event.key === "Escape")) return false;
          if (!isPty && scrollKeyAction(event.key, xterm.rows, event) !== null) return false;
          return true;
        });
        xterm.onData((data) => {
          if (isPty) clientRef.current?.input(data);
        });
        xterm.onResize(({ cols, rows }) => clientRef.current?.resize(cols, rows));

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
      removeTouch?.();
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
    let gate: LaunchGate | null = null;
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
        if (mode === "pty" && launch && isSafeLaunch(launch) && launchedRef.current !== info.sessionId) {
          launchedRef.current = info.sessionId;
          // Se escribe cuando el shell terminó de arrancar: lo tecleado antes del prompt se pierde.
          gate = createLaunchGate(() => client.input(`${launch}\r`));
          gate.start();
        }
      },
      onOutput: (bytes) => {
        term.write(bytes);
        gate?.output();
      },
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
      gate?.cancel();
      client.close();
      if (clientRef.current === client) clientRef.current = null;
    };
  }, [xtermReady, requested, sessionKey, mode, building.id, baseUrl, launch]);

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
    // Ejecutar es una acción del usuario: la vista vuelve al final para ver el resultado.
    term.scrollToBottom();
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

  // Solo lectura: RePág/AvPág, flechas, Inicio y Fin recorren el historial desde la salida.
  const onOutputKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const term = termRef.current;
    if (!term || mode !== "readonly") return;
    const action = scrollKeyAction(event.key, term.rows, event);
    if (!action) return;
    event.preventDefault();
    applyScrollAction(term, action);
  };

  const scrollToBottom = () => {
    termRef.current?.scrollToBottom();
    // El botón desaparece al llegar al final: el foco no debe caer fuera del diálogo.
    (mode === "readonly" ? regionRef.current : dialogRef.current)?.focus();
  };

  const serverAllowlist = session?.allowlist;

  return (
    <div
      ref={overlayRef}
      className="fixed inset-x-0 top-[var(--terminal-vv-top,0px)] z-50 flex h-[var(--terminal-vv-height,100dvh)] items-end justify-center bg-night/80 min-[861px]:items-center min-[861px]:p-6"
    >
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
        className="terminal-dialog flex h-[min(92dvh,var(--terminal-vv-height,100dvh))] w-full flex-col overflow-y-auto overscroll-contain border-t border-line bg-panel text-ink shadow-[0_-12px_40px_rgba(0,0,0,0.6)] min-[861px]:h-[min(720px,calc(var(--terminal-vv-height,100dvh)-3rem))] min-[861px]:max-w-[1000px] min-[861px]:border"
      >
        {/* Cabecera: servidor, modo, sesión y aviso de inactividad */}
        <header className="terminal-header shrink-0 border-b border-line px-4 py-3">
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
            {mode === "pty" && <span>Mayús+RePág/AvPág: recorrer el historial</span>}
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
            <label
              htmlFor={confirmId}
              className="flex min-h-10 items-center gap-2 text-ink min-[861px]:min-h-0 min-[861px]:items-start"
            >
              <input
                ref={confirmRef}
                id={confirmId}
                type="checkbox"
                data-testid="terminal-pty-checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
                className="size-5 shrink-0 accent-[#FBBF24] min-[861px]:mt-0.5 min-[861px]:size-4"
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
            {/* En móvil, una sola fila con desplazamiento horizontal: el alto es para la salida. */}
            <div
              role="group"
              aria-label="Comandos permitidos"
              className="-m-1 flex gap-1.5 overflow-x-auto overscroll-x-contain p-1 min-[861px]:flex-wrap min-[861px]:overflow-visible"
            >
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
                  enterKeyHint="go"
                  aria-invalid={commandError !== null}
                  aria-describedby={commandError ? `${commandErrorId} ${commandHintId}` : commandHintId}
                  // 16 px en móvil: con menos, iOS amplía la página al enfocar el campo.
                  className="mt-1 min-h-10 w-full border border-line bg-night px-2 py-1.5 font-mono text-base text-ink aria-[invalid=true]:border-alert min-[861px]:min-h-0 min-[861px]:text-xs"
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
            <p id={commandHintId} className="terminal-hint text-[11px] text-ink-dim">
              Solo se aceptan los comandos de la lista; el servidor y el connector los vuelven a validar.
            </p>
            {commandError && (
              <p id={commandErrorId} role="alert" data-testid="terminal-command-error" className="text-xs text-alert">
                {commandError}
              </p>
            )}
          </div>
        )}

        {/* Salida (xterm): se queda con el alto libre. El mínimo (7,5 rem) evita que desaparezca en
            pantallas bajas; si aun así no cabe todo, es el diálogo el que se desplaza. */}
        <div className="flex min-h-[7.5rem] flex-1 flex-col px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
          <div
            ref={regionRef}
            role="region"
            aria-label={
              mode === "readonly"
                ? "Salida de la terminal. Flechas, RePág, AvPág, Inicio y Fin recorren el historial."
                : "Salida de la terminal"
            }
            data-testid="terminal-output-region"
            // Solo lectura: la región recibe el foco para recorrer el historial con el teclado.
            // En el PTY el foco es de xterm, que ya lo recorre con Mayús+RePág/AvPág.
            tabIndex={mode === "readonly" ? 0 : -1}
            onKeyDown={onOutputKeyDown}
            className="relative min-h-0 flex-1 border border-line bg-[#05080f]"
          >
            {/* Posición absoluta: el tamaño de xterm nunca empuja el diálogo (FitAddon se ajusta
                a esta caja). touch-none: el arrastre lo convierte en líneas el manejador táctil. */}
            <div
              ref={screenRef}
              data-testid="terminal-output"
              className="terminal-screen absolute inset-1.5 touch-none overflow-hidden"
            />
            {!atBottom && (
              <button
                type="button"
                data-testid="terminal-scroll-bottom"
                onClick={scrollToBottom}
                className={`${buttonBase} absolute bottom-2 right-6 border-accent bg-panel text-accent hover:bg-panel-2`}
              >
                <span aria-hidden="true" className="mr-1">
                  ↓
                </span>
                Ir al final
              </button>
            )}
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
