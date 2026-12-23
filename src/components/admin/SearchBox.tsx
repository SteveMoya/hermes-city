// Campo de búsqueda compartido de las listas del panel (Servidores, Conectores, Claves, Auditoría).
// Filtra en el cliente con `filterByQuery` (src/lib/text-search.ts); muestra cuántos coinciden.
import { useId } from "react";
import { labelClass } from "../ConnectorPanel";
import { inputClass } from "./parts";

export default function SearchBox({
  value,
  onChange,
  label,
  placeholder,
  testId,
  shown,
  total,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder: string;
  testId: string;
  /** Elementos que coinciden y total, para el recuento accesible. */
  shown: number;
  total: number;
}) {
  const id = useId();
  const filtering = value.trim() !== "";
  return (
    <div className="space-y-1">
      <label htmlFor={id} className={labelClass}>
        {label}
      </label>
      <input
        id={id}
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        data-testid={testId}
        autoComplete="off"
        className={inputClass}
      />
      <p role="status" aria-live="polite" data-testid={`${testId}-count`} className="text-[11px] text-ink-dim">
        {filtering ? (shown === 0 ? "Sin resultados para esa búsqueda." : `${shown} de ${total}`) : ""}
      </p>
    </div>
  );
}
