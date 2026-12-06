// Pestaña «Procesos»: tabla con búsqueda y orden, refresco manual/automático (10 s) y TERM/KILL confirmados.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ProcessInfo, ProcessSignal, ServerAdminBundle } from "../../../lib/admin-protocol";
import { labelClass } from "../../ConnectorPanel";
import { inputClass } from "../parts";
import { filterProcesses, formatBytes, sortProcesses, type Availability, type ProcessSortKey, type SortDir } from "./model";
import { ActionButton, MeasuredAt, TypedConfirm, tableWrap } from "./parts";
import type { TabActions } from "./types";

export const PROCESS_REFRESH_MS = 10_000;

const COLUMNS: ReadonlyArray<{ key: ProcessSortKey; label: string; align?: "right" }> = [
  { key: "pid", label: "PID", align: "right" },
  { key: "name", label: "Nombre" },
  { key: "user", label: "Usuario" },
  { key: "cpu", label: "CPU %", align: "right" },
  { key: "mem", label: "Memoria", align: "right" },
];

export default function ProcessesTab({
  bundle,
  availability,
  busy,
  serverName,
  request,
  refresh,
}: TabActions & { bundle: ServerAdminBundle; availability: Availability; refresh: () => void | Promise<void> }) {
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<ProcessSortKey>("cpu");
  const [dir, setDir] = useState<SortDir>("desc");
  const [target, setTarget] = useState<{ process: ProcessInfo; signal: ProcessSignal } | null>(null);
  const searchId = useId();
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // La petición al connector tarda: sin un estado propio la tab parece congelada.
  const reload = () => {
    const pending = refreshRef.current();
    if (!pending) return;
    setLoading(true);
    void Promise.resolve(pending).finally(() => setLoading(false));
  };
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  // Refresco automático mientras la pestaña está abierta y visible; se pausa con un diálogo abierto.
  const paused = target !== null;
  useEffect(() => {
    if (paused) return;
    const id = window.setInterval(() => {
      if (!document.hidden) reloadRef.current();
    }, PROCESS_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [paused]);

  const state = bundle.processes;
  const rows = useMemo(() => (state ? sortProcesses(filterProcesses(state.processes, query), sortKey, dir) : []), [state, query, sortKey, dir]);
  const canSignal = availability.enabled && !busy;
  const reason = availability.reason ?? (busy ? "Hay otra acción en curso en este servidor." : null);

  const sortBy = (key: ProcessSortKey) => {
    if (key === sortKey) setDir(dir === "asc" ? "desc" : "asc");
    else {
      setSortKey(key);
      setDir(key === "name" || key === "user" ? "asc" : "desc");
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor={searchId} className={labelClass}>
            Buscar proceso
          </label>
          <input
            id={searchId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="nombre, usuario, PID o comando"
            data-testid="proc-search"
            autoComplete="off"
            className={inputClass}
          />
        </div>
        <ActionButton testId="btn-proc-refresh" enabled onClick={reload}>
          Actualizar
        </ActionButton>
      </div>
      <p className="text-[11px] text-ink-dim">
        Se actualiza solo cada {PROCESS_REFRESH_MS / 1000} s mientras esta pestaña esté abierta.
        {!availability.enabled && " Sin acciones activadas se muestra la última medición disponible."}
      </p>

      {loading && !state ? (
        <div data-testid="proc-loading" role="status" className="border border-line">
          <p className="px-2 py-1.5 text-[11px] text-ink-dim">Pidiendo la lista de procesos al connector…</p>
          <ul aria-hidden="true" className="space-y-1 border-t border-line p-2">
            {Array.from({ length: 6 }, (_, i) => (
              <li key={i} className="h-4 animate-pulse bg-line/50" style={{ width: `${92 - i * 7}%` }} />
            ))}
          </ul>
        </div>
      ) : !state ? (
        <p className="border border-line p-3 text-xs text-ink-dim" data-testid="proc-empty">
          Aún no hay una lista de procesos medida.{availability.enabled ? " Pulsa «Actualizar» para pedirla al connector." : ""}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline gap-2">
            <MeasuredAt iso={state.measuredAt} />
            {loading && <span className="text-[11px] text-ink-dim" data-testid="proc-updating">Actualizando…</span>}
          </div>
          <div className={`${tableWrap} max-h-[46dvh] overflow-y-auto`} data-testid="proc-table-wrap">
            <table className="w-full min-w-[640px] table-fixed border-collapse text-left text-[11px]" data-testid="proc-table">
              <colgroup>
                <col className="w-[8%]" />
                <col className="w-[18%]" />
                <col className="w-[13%]" />
                <col className="w-[8%]" />
                <col className="w-[10%]" />
                <col />
                <col className="w-[20%]" />
              </colgroup>
              <caption className="sr-only">Procesos de {serverName}, {rows.length} mostrados</caption>
              <thead className="sticky top-0 bg-panel text-ink-dim">
                <tr>
                  {COLUMNS.map((col) => (
                    <th
                      key={col.key}
                      scope="col"
                      aria-sort={sortKey === col.key ? (dir === "asc" ? "ascending" : "descending") : "none"}
                      className={`px-2 py-1 font-normal ${col.align === "right" ? "text-right" : ""}`}
                    >
                      <button type="button" data-testid={`proc-sort-${col.key}`} onClick={() => sortBy(col.key)} className="uppercase tracking-[0.08em] hover:text-accent">
                        {col.label}
                        <span aria-hidden="true">{sortKey === col.key ? (dir === "asc" ? " ▲" : " ▼") : ""}</span>
                      </button>
                    </th>
                  ))}
                  <th scope="col" className="px-2 py-1 font-normal">Comando</th>
                  <th scope="col" className="px-2 py-1 font-normal">Acciones</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.pid} data-testid="proc-row" className="border-t border-line align-top">
                    <td className="px-2 py-1 text-right tabular-nums text-ink">{p.pid}</td>
                    <td className="px-2 py-1 text-ink">{p.name}</td>
                    <td className="px-2 py-1 text-ink-dim">{p.user}</td>
                    <td className="px-2 py-1 text-right tabular-nums text-ink">{p.cpuPercent === null ? <span title="Primera muestra: aún sin medida">—</span> : p.cpuPercent.toFixed(1)}</td>
                    <td className="px-2 py-1 text-right tabular-nums text-ink">{formatBytes(p.memBytes)}</td>
                    <td className="max-w-56 truncate px-2 py-1 text-ink-dim" title={p.cmd}>{p.cmd}</td>
                    <td className="whitespace-nowrap px-2 py-1">
                      <span className="inline-flex gap-1">
                        <ActionButton compact testId={`proc-term-${p.pid}`} enabled={canSignal} reason={reason} onClick={() => setTarget({ process: p, signal: "TERM" })}>
                          Terminar
                        </ActionButton>
                        <ActionButton compact variant="danger" testId={`proc-kill-${p.pid}`} enabled={canSignal} reason={reason} onClick={() => setTarget({ process: p, signal: "KILL" })}>
                          Forzar
                        </ActionButton>
                      </span>
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-2 py-3 text-center text-ink-dim">Ningún proceso coincide con la búsqueda.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {target && (
        <TypedConfirm
          title={target.signal === "KILL" ? "Forzar cierre del proceso" : "Terminar proceso"}
          serverName={serverName}
          confirmLabel={target.signal === "KILL" ? "Forzar (KILL)" : "Terminar (TERM)"}
          onCancel={() => setTarget(null)}
          onConfirm={async (typed) => {
            await request({ action: "proc.signal", args: { pid: target.process.pid, signal: target.signal }, confirm: typed });
            setTarget(null);
          }}
        >
          <p>
            Se enviará <strong>{target.signal}</strong> al proceso <strong>{target.process.name}</strong> (PID {target.process.pid}) en <strong>{serverName}</strong>.
            {target.signal === "KILL" ? " KILL no permite al proceso cerrarse con orden: puede perder datos sin guardar." : ""}
          </p>
        </TypedConfirm>
      )}
    </div>
  );
}
