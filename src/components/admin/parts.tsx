// Piezas compartidas de la administración: acción con pendiente/error, campos y selector de estilo.
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../../lib/api-client";
import { BUILDING_STYLES, BUILDING_STYLE_LABELS, type BuildingStyle } from "../../lib/types";
import { labelClass } from "../ConnectorPanel";
import { SKIN_PALETTES, matchSkinPalette } from "./model";

export const inputClass =
  "mt-1 block w-full border border-line bg-night px-2.5 py-1.5 text-sm text-ink placeholder:text-ink-dim/70 focus:border-accent disabled:opacity-50";

export function messageOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Error inesperado: inténtalo de nuevo";
}

export interface Action {
  pending: boolean;
  error: string | null;
  /** Ejecuta la acción; ignora el doble envío. Devuelve true si salió bien. */
  run: (task: () => Promise<void>) => Promise<boolean>;
  clearError: () => void;
}

/** Estado común de una acción de red: pendiente (bloquea el doble envío) y error en español. */
export function useAction(): Action {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const run = useCallback(async (task: () => Promise<void>): Promise<boolean> => {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await task();
      return true;
    } catch (caught) {
      if (alive.current) setError(messageOf(caught));
      return false;
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }, []);
  const clearError = useCallback(() => setError(null), []);
  return { pending, error, run, clearError };
}

export function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" data-testid="admin-error" className="border border-alert px-2 py-1.5 text-xs text-alert">
      {message}
    </p>
  );
}

/**
 * Ficha con el nombre del servidor dentro del párrafo de un diálogo de confirmación: tiene borde y
 * fondo propios para que se vea qué hay que escribir, y al pulsarla copia el nombre. Si el
 * navegador niega el portapapeles (HTTP o permisos), deja el nombre seleccionado para copiarlo a
 * mano y lo dice; nunca anuncia «Copiado» cuando no se copió.
 */
export function ConfirmNameChip({ name }: { name: string }) {
  const [note, setNote] = useState<"copied" | "selected" | null>(null);
  const timer = useRef<number | null>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const copy = async () => {
    let copied = true;
    try {
      await navigator.clipboard.writeText(name);
    } catch {
      copied = false;
      const node = textRef.current;
      if (node) window.getSelection()?.selectAllChildren(node);
    }
    setNote(copied ? "copied" : "selected");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setNote(null), 3000);
  };
  return (
    <span className="inline-flex flex-wrap items-baseline gap-1.5">
      <button
        type="button"
        data-testid="confirm-name-chip"
        aria-label={`Copiar el nombre del servidor: ${name}`}
        title="Pulsa para copiar el nombre"
        onClick={() => void copy()}
        className="inline-flex max-w-full items-center border border-line bg-panel-2 px-1.5 py-0.5 font-mono text-[11px] tracking-[0.06em] text-ink hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <span ref={textRef} className="min-w-0 break-all">
          {name}
        </span>
      </button>
      <span role="status" aria-live="polite" data-testid="confirm-name-chip-status" className="text-[11px] text-ink-dim">
        {note === "copied" ? "Copiado" : note === "selected" ? "No se pudo copiar: el nombre quedó seleccionado" : ""}
      </span>
    </span>
  );
}

export function Field({
  label,
  value,
  onChange,
  disabled = false,
  placeholder,
  maxLength,
  testId,
  hint,
  autoFocus = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  maxLength?: number;
  testId?: string;
  hint?: string;
  autoFocus?: boolean;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className={labelClass}>
        {label}
      </label>
      <input
        id={id}
        type="text"
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        placeholder={placeholder}
        maxLength={maxLength}
        data-testid={testId}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        className={inputClass}
      />
      {hint && <p className="mt-1 text-[10px] text-ink-dim">{hint}</p>}
    </div>
  );
}

export function ColorField({ label, value, onChange, disabled = false, testId }: { label: string; value: string; onChange: (v: string) => void; disabled?: boolean; testId: string }) {
  const id = useId();
  const valid = /^#[0-9a-fA-F]{6}$/.test(value);
  return (
    <div>
      <label htmlFor={id} className={labelClass}>
        {label}
      </label>
      <div className="mt-1 flex items-center gap-2">
        <input
          id={id}
          type="color"
          value={valid ? value : "#000000"}
          disabled={disabled}
          data-testid={`${testId}-picker`}
          onChange={(event) => onChange(event.target.value.toUpperCase())}
          className="h-8 w-10 shrink-0 cursor-pointer border border-line bg-night p-0.5 disabled:opacity-50"
        />
        <input
          type="text"
          aria-label={`${label} (hexadecimal)`}
          value={value}
          disabled={disabled}
          data-testid={testId}
          maxLength={7}
          onChange={(event) => onChange(event.target.value)}
          className={`${inputClass} mt-0 font-mono`}
        />
      </div>
    </div>
  );
}

/** Mini silueta de un estilo: solo orienta; la ciudad 3D es la vista de verdad. */
function StyleSwatch({ style, facade, accent }: { style: BuildingStyle | null; facade: string; accent: string }) {
  const crown: Record<BuildingStyle | "auto", string> = {
    glass: "h-1 w-3",
    brick: "h-1.5 w-5",
    artdeco: "h-2 w-2",
    datacenter: "h-1 w-6",
    neon: "h-0.5 w-6",
    eco: "h-1.5 w-4 rounded-t-full",
    classic: "h-2 w-5",
    auto: "h-1 w-4",
  };
  return (
    <span aria-hidden="true" className="flex h-9 w-8 shrink-0 flex-col items-center justify-end">
      <span className={crown[style ?? "auto"]} style={{ backgroundColor: accent }} />
      <span className="h-6 w-6 border-x border-t border-black/30" style={{ backgroundColor: facade }}>
        <span className="mt-1 block h-0.5 w-full opacity-70" style={{ backgroundColor: accent }} />
      </span>
    </span>
  );
}

/** Selector de estilo con tarjetas etiquetadas (radio-group accesible). null = automático. */
export function StylePicker({
  value,
  onChange,
  facade,
  accent,
  disabled = false,
}: {
  value: BuildingStyle | null;
  onChange: (style: BuildingStyle | null) => void;
  facade: string;
  accent: string;
  disabled?: boolean;
}): ReactNode {
  const options: Array<{ key: string; style: BuildingStyle | null; label: string }> = [
    { key: "auto", style: null, label: "Automático" },
    ...BUILDING_STYLES.map((style) => ({ key: style, style, label: BUILDING_STYLE_LABELS[style] })),
  ];
  return (
    <div role="radiogroup" aria-label="Estilo del edificio" className="grid grid-cols-2 gap-1.5 min-[480px]:grid-cols-4">
      {options.map((option) => {
        const checked = value === option.style;
        return (
          <label
            key={option.key}
            className={`flex cursor-pointer items-center gap-2 border px-2 py-1.5 text-[11px] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${checked ? "border-accent bg-accent/10 text-accent" : "border-line text-ink hover:border-accent"} ${disabled ? "opacity-50" : ""}`}
          >
            <input
              type="radio"
              name="building-style"
              className="sr-only"
              checked={checked}
              disabled={disabled}
              data-testid={`style-${option.key}`}
              onChange={() => onChange(option.style)}
            />
            <StyleSwatch style={option.style} facade={facade} accent={accent} />
            <span className="leading-tight">{option.label}</span>
          </label>
        );
      })}
    </div>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-t border-line pt-3 first:border-t-0 first:pt-0">
      <h3 className={labelClass}>{title}</h3>
      {children}
    </section>
  );
}

/** Paletas predefinidas del aspecto; elegir una rellena fachada y acento, que luego se pueden ajustar a mano. */
export function SkinPalettePicker({
  facade,
  accent,
  onPick,
  disabled = false,
}: {
  facade: string;
  accent: string;
  onPick: (facadeColor: string, accentColor: string) => void;
  disabled?: boolean;
}) {
  const current = matchSkinPalette(facade, accent);
  return (
    <div role="group" aria-label="Paletas predefinidas" className="flex flex-wrap items-center gap-1.5" data-testid="skin-palettes">
      {SKIN_PALETTES.map((palette) => (
        <button
          key={palette.id}
          type="button"
          disabled={disabled}
          aria-pressed={current?.id === palette.id}
          title={palette.label}
          data-testid={`skin-palette-${palette.id}`}
          onClick={() => onPick(palette.facadeColor, palette.accentColor)}
          className={`flex items-center gap-1.5 border px-2 py-1 text-[11px] uppercase tracking-[0.1em] focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50 ${current?.id === palette.id ? "border-accent text-accent" : "border-line text-ink"}`}
        >
          <span aria-hidden="true" className="inline-block size-3 border border-black/30" style={{ background: `linear-gradient(135deg, ${palette.facadeColor} 55%, ${palette.accentColor} 55%)` }} />
          {palette.label}
        </button>
      ))}
      {current === null && <span className="text-[11px] text-ink-dim">Colores personalizados</span>}
    </div>
  );
}
