// Diálogo de acceso de administrador (Fase 4): modal accesible, Enter envía, Escape cierra,
// errores en español con aria-live y campos desactivados mientras se envía.
import { useId, useRef, useState, type SyntheticEvent } from "react";
import { ApiError } from "../lib/api-client";
import { login } from "../lib/auth-client";
import type { AuthState } from "../lib/protocol";
import { primaryButton, secondaryButton, useModalDialog } from "./ConnectorPanel";

export interface LoginDialogProps {
  /** Mensaje previo (p. ej. "Tu sesión caducó"). */
  notice?: string | null;
  onSuccess: (state: AuthState) => void;
  onClose: () => void;
  /** Elemento al que vuelve el foco al cerrar. */
  returnFocusTo?: HTMLElement | null;
}

const inputClass =
  "mt-1 block w-full border border-line bg-night px-2.5 py-2 text-sm text-ink placeholder:text-ink-dim/60 focus:border-accent disabled:opacity-50";

export default function LoginDialog({ notice = null, onSuccess, onClose, returnFocusTo = null }: LoginDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const userId = useId();
  const passwordId = useId();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onKeyDown = useModalDialog(dialogRef, {
    onEscape: () => {
      if (!busy) onClose();
    },
    initialFocus: userRef,
    returnFocusTo,
  });

  const submit = async (event: SyntheticEvent<HTMLFormElement, SubmitEvent>) => {
    event.preventDefault();
    if (busy) return;
    if (username.trim().length === 0 || password.length === 0) {
      setError("Escribe usuario y contraseña");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const state = await login(username.trim(), password);
      setPassword("");
      onSuccess(state);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Error inesperado: inténtalo de nuevo");
      setPassword("");
      setBusy(false);
      // El foco vuelve al campo de contraseña para reintentar sin ratón.
      window.setTimeout(() => passwordRef.current?.focus(), 0);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-night/80 p-3 min-[861px]:items-center" data-testid="login-backdrop">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="login-dialog"
        onKeyDown={onKeyDown}
        className="w-full max-w-sm border border-accent bg-panel p-4 text-ink shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
      >
        <h2 id={titleId} className="text-sm font-semibold uppercase tracking-[0.18em] text-accent">
          Acceso de administración
        </h2>
        <p className="mt-1 text-[11px] leading-relaxed text-ink-dim">
          Inicia sesión para ver los datos, gestionar servidores y agentes.
        </p>

        <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-3" noValidate>
          <div>
            <label htmlFor={userId} className="text-[11px] uppercase tracking-[0.14em] text-ink-dim">
              Usuario
            </label>
            <input
              ref={userRef}
              id={userId}
              name="admin-user"
              type="text"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              disabled={busy}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className={inputClass}
            />
          </div>
          <div>
            <label htmlFor={passwordId} className="text-[11px] uppercase tracking-[0.14em] text-ink-dim">
              Contraseña
            </label>
            <input
              ref={passwordRef}
              id={passwordId}
              name="admin-pass"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={busy}
              autoComplete="off"
              className={inputClass}
            />
          </div>

          {/* Región viva siempre presente: los lectores de pantalla anuncian el texto al aparecer. */}
          <div aria-live="polite" role="status" data-testid="login-feedback" className="min-h-4">
            {notice && !error && <p className="border border-line px-2 py-1.5 text-xs text-ink-dim">{notice}</p>}
            {error && (
              <p role="alert" data-testid="login-error" className="border border-alert px-2 py-1.5 text-xs text-alert">
                {error}
              </p>
            )}
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={secondaryButton} onClick={onClose} disabled={busy}>
              Cancelar
            </button>
            <button type="submit" data-testid="login-submit" className={primaryButton} disabled={busy}>
              {busy ? "Entrando…" : "Entrar"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
