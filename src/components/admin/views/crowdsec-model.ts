// Lógica pura de la sección «CrowdSec» de la pestaña «Seguridad» (sin React ni red): validar la clave de
// inscripción, ordenar y contar, campos de búsqueda y la vista «Todos los servidores».
import { CROWDSEC_ENROLL_KEY_PATTERN, type CrowdSecAlert, type CrowdSecDecision, type CrowdSecState } from "../../../lib/admin-protocol";
import type { SearchField } from "../../../lib/text-search";

/** Motivo por el que la clave no vale (null si vale). Se compara sin espacios de los extremos. */
export function enrollKeyProblem(raw: string): string | null {
  const key = raw.trim();
  if (key === "") return "Pega la clave de inscripción de la CrowdSec Console.";
  return CROWDSEC_ENROLL_KEY_PATTERN.test(key) ? null : "La clave no tiene el formato de la CrowdSec Console (10 a 64 letras, dígitos, «-» o «_»).";
}

function timeOf(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

/** De la más reciente a la más antigua (copia: no muta la lista recibida). */
export function sortAlertsNewestFirst<T extends Pick<CrowdSecAlert, "createdAt">>(alerts: readonly T[]): T[] {
  return [...alerts].sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
}

export interface DecisionCounts {
  total: number;
  byType: Array<{ type: string; count: number }>;
}

export function decisionCounts(decisions: readonly CrowdSecDecision[]): DecisionCounts {
  const counts = new Map<string, number>();
  for (const d of decisions) counts.set(d.type, (counts.get(d.type) ?? 0) + 1);
  const byType = [...counts.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
  return { total: decisions.length, byType };
}

export const alertSearchFields = (a: CrowdSecAlert): readonly SearchField[] => [a.scenario, a.sourceIp, a.sourceCountry];
export const decisionSearchFields = (d: CrowdSecDecision): readonly SearchField[] => [d.value, d.type, d.scope, d.origin, d.scenario, d.duration];

/** Lo que se sabe de un servidor en «Todos los servidores»: su último estado o por qué no se pudo leer. */
export interface ServerCrowdSec {
  buildingId: string;
  name: string;
  state: CrowdSecState | null;
  error: string | null;
}

export interface ServerCrowdSecRow {
  buildingId: string;
  name: string;
  /** null: sin datos (el connector aún no informó o no se pudo leer). */
  installed: boolean | null;
  alerts: number;
  decisions: number;
  measuredAt: string | null;
  error: string | null;
}

export interface MergedAlert extends CrowdSecAlert {
  /** Única entre servidores (los ids de alerta solo son únicos en cada servidor). */
  key: string;
  buildingId: string;
  serverName: string;
}

export interface CrowdSecOverview {
  servers: ServerCrowdSecRow[];
  alerts: MergedAlert[];
  totals: { alerts: number; decisions: number };
}

/** Recuento por servidor y alertas de todos mezcladas por hora (más reciente primero). */
export function aggregateCrowdSec(entries: readonly ServerCrowdSec[]): CrowdSecOverview {
  const servers: ServerCrowdSecRow[] = [];
  const alerts: MergedAlert[] = [];
  let decisions = 0;
  for (const entry of entries) {
    const s = entry.state;
    servers.push({
      buildingId: entry.buildingId,
      name: entry.name,
      installed: s ? s.installed : null,
      alerts: s?.alerts.length ?? 0,
      decisions: s?.decisions.length ?? 0,
      measuredAt: s?.measuredAt ?? null,
      error: entry.error,
    });
    decisions += s?.decisions.length ?? 0;
    for (const a of s?.alerts ?? []) alerts.push({ ...a, key: `${entry.buildingId}:${a.id}`, buildingId: entry.buildingId, serverName: entry.name });
  }
  return { servers, alerts: sortAlertsNewestFirst(alerts), totals: { alerts: alerts.length, decisions } };
}

/** Aplica `fn` a cada elemento con como mucho `limit` llamadas a la vez; el resultado conserva el orden. */
export async function mapWithLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
