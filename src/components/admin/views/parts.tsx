// Piezas compartidas de las vistas de administración: botón con aria-disabled, hora de medición,
// confirmación escribiendo el nombre y el historial de acciones recientes.
import { useId, useRef, useState, type ReactNode } from "react";
import type { ActionRecord } from "../../../lib/admin-protocol";
import { relativeTime } from "../../../lib/notifications-model";
import { ConfirmDialog, dangerButton, labelClass, primaryButton, secondaryButton, useTicker } from "../../ConnectorPanel";
import { inputClass, useAction } from "../parts";
import { STATUS_INFO, confirmTypedMatches, describeAction, isFinalStatus } from "./model";

export const tableWrap = "max-w-full overflow-x-auto overscroll-x-contain border border-line";

/** Fecha exacta local para el `title` (24 h). */
export function exactTime(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "fecha desconocida" : new Date(t).toLocaleString("es-DO", { hour12: false });
}

/** «Medido hace X»: toda cifra lleva su hora de medición. */
export function MeasuredAt({ iso, label = "Medido" }: { iso: string; label?: string }) {
  const now = useTicker(true, 15_000);
  return (
    <p className="text-[11px] text-ink-dim" data-testid="measured-at">
      {label} <time dateTime={iso} title={exactTime(iso)}>{relativeTime(iso, now)}</time>
    </p>
  );
}

type Variant = "primary" | "secondary" | "danger";
const VARIANT: Record<Variant, string> = { primary: primaryButton, secondary: secondaryButton, danger: dangerButton };

/**
 * Botón que se «deshabilita» con aria-disabled (sigue enfocable y deja leer el motivo) y que
 * ignora el clic mientras no esté disponible.
 */
export function ActionButton({
  children,
  onClick,
  enabled,
  reason,
  variant = "secondary",
  testId,
  compact = false,
}: {
  children: ReactNode;
  onClick: () => void;
  enabled: boolean;
  reason?: string | null;
  variant?: Variant;
  testId?: string;
  compact?: boolean;
}) {
  const reasonId = useId();
  const size = compact ? "!min-h-7 !px-2 !py-0.5 !text-[11px]" : "";
  return (
    <>
      <button
        type="button"
        data-testid={testId}
        aria-disabled={enabled ? undefined : "true"}
        aria-describedby={!enabled && reason ? reasonId : undefined}
        title={!enabled && reason ? reason : undefined}
        onClick={() => {
          if (enabled) onClick();
        }}
        className={`${VARIANT[variant]} ${size} ${enabled ? "" : "cursor-not-allowed opacity-45"}`}
      >
        {children}
      </button>
      {!enabled && reason && !compact && (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
    </>
  );
}

/** Confirmación que exige escribir el nombre exacto del servidor (campo `confirm` del POST). */
export function TypedConfirm({
  title,
  serverName,
  confirmLabel,
  danger = true,
  children,
  onConfirm,
  onCancel,
}: {
  title: string;
  serverName: string;
  confirmLabel: string;
  danger?: boolean;
  children: ReactNode;
  /** Recibe el texto escrito; si lanza, el error se muestra en el diálogo. */
  onConfirm: (typed: string) => Promise<void>;
  onCancel: () => void;
}) {
  const action = useAction();
  const [typed, setTyped] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  return (
    <ConfirmDialog
      title={title}
      testId="typed-confirm"
      confirmLabel={confirmLabel}
      danger={danger}
      busy={action.pending}
      error={action.error}
      confirmDisabled={!confirmTypedMatches(typed, serverName)}
      initialFocus={inputRef}
      onCancel={onCancel}
      onConfirm={() =>
        void action.run(async () => {
          await onConfirm(typed);
        })
      }
    >
      {children}
      <label htmlFor={inputId} className={labelClass}>
        Escribe el nombre exacto del servidor para confirmar
      </label>
      <input
        ref={inputRef}
        id={inputId}
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        disabled={action.pending}
        autoComplete="off"
        spellCheck={false}
        data-testid="typed-confirm-input"
        placeholder={serverName}
        className={inputClass}
      />
    </ConfirmDialog>
  );
}

/** Historial de acciones recientes: estado (texto + color), cuándo y resumen. */
export function ActionHistory({ actions }: { actions: readonly ActionRecord[] }) {
  const now = useTicker(true, 15_000);
  // El sondeo automático de procesos (cada 10 s) taparía el resto: solo se muestran sus fallos.
  const shown = actions.filter((a) => !(a.action === "proc.list" && a.status === "ok"));
  return (
    <section aria-labelledby="action-history-title" data-testid="action-history" className="mt-5 space-y-2">
      <h3 id="action-history-title" className={labelClass}>
        Acciones recientes
      </h3>
      {shown.length === 0 ? (
        <p className="text-xs text-ink-dim">Aún no se ha pedido ninguna acción en este servidor.</p>
      ) : (
        <ul className="space-y-1 text-[11px]">
          {shown.map((record) => {
            const info = STATUS_INFO[record.status];
            return (
              <li key={record.id} data-testid="action-row" className="border border-line px-2 py-1">
                <span className="mr-2 inline-flex items-center gap-1 border px-1 uppercase tracking-[0.08em]" style={{ borderColor: info.color, color: info.color }}>
                  <span aria-hidden="true" className="inline-block size-1.5" style={{ backgroundColor: info.color }} />
                  {info.label}
                </span>
                <span className="text-ink">{describeAction(record)}</span> ·{" "}
                <time dateTime={record.requestedAt} title={exactTime(record.requestedAt)} className="text-ink-dim">
                  {relativeTime(record.requestedAt, now)}
                </time>
                {!isFinalStatus(record.status) && <span className="text-ink-dim"> · en proceso…</span>}
                {record.summary && <span className="block break-words text-ink-dim">{record.summary}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
