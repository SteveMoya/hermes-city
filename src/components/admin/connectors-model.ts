// Lógica pura de la vista «Conectores»: una fila por servidor con su connector instalado, quién se
// puede actualizar, la selección y el lote de actualización. Sin React ni red: el componente pinta
// y pasa la función que pide la acción.
import type { ActionRecord } from "../../lib/admin-protocol";
import { filterByQuery } from "../../lib/text-search";
import type { Building, ConnectorStatus } from "../../lib/types";

/** Estado del connector de la fila; «none» = el servidor no tiene connector instalado. */
export type ConnectorRowStatus = ConnectorStatus | "none";

export interface ConnectorRow {
  buildingId: string;
  name: string;
  host: string;
  status: ConnectorRowStatus;
  /** Versión que declara el connector; null si no la declara o no hay connector. Nunca inventada. */
  version: string | null;
  /** Último latido real recibido (ISO 8601); null si aún no hubo ninguno. */
  lastHeartbeatAt: string | null;
  /** Solo un connector en línea puede recibir la orden de actualizarse. */
  updatable: boolean;
  /** Motivo por el que no se puede seleccionar; null si es actualizable. */
  blockedReason: string | null;
}

const BLOCKED_REASON: Record<Exclude<ConnectorRowStatus, "online">, string> = {
  none: "Sin connector instalado: instálalo antes de poder actualizarlo.",
  pending: "Connector pendiente de registrarse: todavía no puede recibir órdenes.",
  offline: "Connector sin conexión: no puede recibir la orden de actualizarse.",
  revoked: "Connector revocado: reinstálalo con un token nuevo.",
};

/** Una fila por servidor, en el orden del mundo. */
export function connectorRows(buildings: readonly Building[]): ConnectorRow[] {
  return buildings.map((building) => {
    const connector = building.connector ?? null;
    const status: ConnectorRowStatus = connector ? connector.status : "none";
    return {
      buildingId: building.id,
      name: building.name,
      host: building.host,
      status,
      version: connector?.version ?? null,
      lastHeartbeatAt: connector?.lastHeartbeatAt ?? null,
      updatable: status === "online",
      blockedReason: status === "online" ? null : BLOCKED_REASON[status],
    };
  });
}

export function updatableIds(rows: readonly ConnectorRow[]): string[] {
  return rows.filter((row) => row.updatable).map((row) => row.buildingId);
}

/** Deja solo los ids que siguen siendo actualizables, en el orden de la lista. */
export function pruneSelection(selected: readonly string[], rows: readonly ConnectorRow[]): string[] {
  return updatableIds(rows).filter((id) => selected.includes(id));
}

/** Marca o desmarca un servidor; los no actualizables se ignoran. */
export function toggleSelection(selected: readonly string[], rows: readonly ConnectorRow[], buildingId: string): string[] {
  const current = pruneSelection(selected, rows);
  if (!updatableIds(rows).includes(buildingId)) return current;
  return current.includes(buildingId) ? current.filter((id) => id !== buildingId) : pruneSelection([...current, buildingId], rows);
}

export function allUpdatableSelected(rows: readonly ConnectorRow[], selected: readonly string[]): boolean {
  const ids = updatableIds(rows);
  return ids.length > 0 && ids.every((id) => selected.includes(id));
}

/** «Seleccionar todos los actualizables»; si ya lo estaban todos, los desmarca. */
export function selectAllUpdatable(rows: readonly ConnectorRow[], selected: readonly string[]): string[] {
  return allUpdatableSelected(rows, selected) ? [] : updatableIds(rows);
}

/* ------------------------------------------------------------------ */
/* Búsqueda                                                             */
/* ------------------------------------------------------------------ */

/**
 * Filas que coinciden con la búsqueda: nombre, host, etiqueta del estado y versión. La etiqueta la
 * pone la vista (`statusLabel`), que es quien tiene los textos que se ven en pantalla.
 */
export function filterConnectorRows(rows: readonly ConnectorRow[], query: string, statusLabel: (status: ConnectorRowStatus) => string): ConnectorRow[] {
  return filterByQuery(rows, query, (row) => [row.name, row.host, statusLabel(row.status), row.version]);
}

/**
 * Seleccionados que la búsqueda oculta. Siguen marcados (al borrar la búsqueda reaparecen
 * marcados), pero el lote solo actúa sobre lo seleccionado y visible: `startBatch(visibles, …)`.
 */
export function hiddenSelected(selected: readonly string[], visible: readonly ConnectorRow[]): string[] {
  const shown = new Set(visible.map((row) => row.buildingId));
  return selected.filter((id) => !shown.has(id));
}

/**
 * «Seleccionar todos» sobre lo visible: si ya estaban marcados todos los actualizables visibles se
 * desmarcan; si no, se marcan. Los ocultos por la búsqueda no se tocan. Orden: el de la lista.
 */
export function toggleAllVisible(rows: readonly ConnectorRow[], visible: readonly ConnectorRow[], selected: readonly string[]): string[] {
  const current = pruneSelection(selected, rows);
  const ids = updatableIds(visible);
  if (allUpdatableSelected(visible, current)) return current.filter((id) => !ids.includes(id));
  return pruneSelection([...current, ...ids], rows);
}

/* ------------------------------------------------------------------ */
/* Lote                                                                 */
/* ------------------------------------------------------------------ */

/** Máximo de actualizaciones simultáneas del lote. */
export const BATCH_CONCURRENCY = 3;

export type BatchItemStatus = "pending" | "running" | "ok" | "error";

export interface BatchItem {
  buildingId: string;
  name: string;
  status: BatchItemStatus;
  /** Resumen del servidor (ok) o mensaje del fallo (error). */
  message: string | null;
}

export interface BatchOutcome {
  status: "ok" | "error";
  message: string;
}

/** Elementos iniciales del lote: los seleccionados que siguen siendo actualizables. */
export function startBatch(rows: readonly ConnectorRow[], selected: readonly string[]): BatchItem[] {
  return rows
    .filter((row) => row.updatable && selected.includes(row.buildingId))
    .map((row) => ({ buildingId: row.buildingId, name: row.name, status: "pending", message: null }));
}

const FAILURE_FALLBACK: Record<Exclude<ActionRecord["status"], "ok">, string> = {
  failed: "La actualización falló en el servidor.",
  timeout: "La actualización agotó el tiempo de espera.",
  rejected: "El connector rechazó la actualización.",
  pending: "La actualización no llegó a terminar.",
  running: "La actualización no llegó a terminar.",
};

/** Resultado de una fila a partir del registro final de la acción. */
export function outcomeOfRecord(record: Pick<ActionRecord, "status" | "summary">): BatchOutcome {
  if (record.status === "ok") return { status: "ok", message: record.summary ?? "Actualizado" };
  return { status: "error", message: record.summary ?? FAILURE_FALLBACK[record.status] };
}

export interface BatchSummary {
  total: number;
  ok: number;
  failed: number;
  finished: number;
  done: boolean;
  text: string;
}

/** Lo que hace el lote: actualizar el connector o reinstalarlo (pasar a permisos gestionados). */
export type BatchKind = "update" | "reinstall";

const BATCH_WORDS: Record<BatchKind, { one: string; many: string; doing: string }> = {
  update: { one: "actualizado", many: "actualizados", doing: "Actualizando connectors" },
  reinstall: { one: "reinstalado", many: "reinstalados", doing: "Reinstalando connectors" },
};

export function batchSummary(items: readonly BatchItem[], kind: BatchKind = "update"): BatchSummary {
  const words = BATCH_WORDS[kind];
  const ok = items.filter((item) => item.status === "ok").length;
  const failed = items.filter((item) => item.status === "error").length;
  const finished = ok + failed;
  const done = finished === items.length;
  const text = done
    ? `Lote terminado: ${ok} ${ok === 1 ? words.one : words.many}, ${failed} con error.`
    : `${words.doing}: ${finished} de ${items.length} terminados…`;
  return { total: items.length, ok, failed, finished, done, text };
}

/**
 * Ejecuta el lote con un máximo de `concurrency` a la vez. Un fallo (excepción o resultado de error)
 * se anota en su fila y no detiene al resto. `onChange` recibe una copia tras cada cambio.
 */
export async function runBatch(
  items: readonly BatchItem[],
  runOne: (item: BatchItem) => Promise<BatchOutcome>,
  onChange: (items: BatchItem[]) => void,
  describeError: (error: unknown) => string,
  concurrency: number = BATCH_CONCURRENCY,
): Promise<BatchItem[]> {
  const state: BatchItem[] = items.map((item) => ({ ...item, status: "pending", message: null }));
  const emit = (): void => onChange(state.map((item) => ({ ...item })));
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const item = state[index];
      if (!item) return;
      state[index] = { ...item, status: "running", message: null };
      emit();
      let outcome: BatchOutcome;
      try {
        outcome = await runOne(item);
      } catch (error) {
        outcome = { status: "error", message: describeError(error) };
      }
      state[index] = { ...item, status: outcome.status, message: outcome.message };
      emit();
    }
  };
  const lanes = Math.max(1, Math.min(Math.floor(concurrency), BATCH_CONCURRENCY, state.length));
  await Promise.all(Array.from({ length: lanes }, () => worker()));
  return state.map((item) => ({ ...item }));
}
