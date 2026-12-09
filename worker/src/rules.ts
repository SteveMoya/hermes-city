// Reglas de alerta de la Fase 2 (IMPLEMENTATION §3, Fase 2, punto 6). Funciones PURAS:
// sin I/O, sin Date.now(); todo depende del mundo, las alertas abiertas y `now`.
//
// Decisiones (registrar en IMPLEMENTATION §12):
// - disk_high: disco > 90 % → critical (un disco lleno rompe escrituras, logs y bases).
// - ram_high: RAM > 90 % → warning (Linux usa la RAM libre como caché; con swap aún responde).
// - agent_error: agente en error durante > 15 min → warning. "Desde cuándo" sale del último
//   cambio de estado conocido (agent_events / ingesta); si no existe, de lastSeenAt.
// - heartbeat_missing: servidor que tuvo métricas y cuya última medición tiene > 2 min →
//   critical. En Fase 2 la "señal de vida" es la última métrica; el heartbeat propio del
//   connector llega en la Fase 3 y alimentará la misma regla.
// - Los umbrales son estrictos: 90 % exacto o 15 min exactos NO disparan.
import type { Alert, AlertRule, AlertSeverity } from "../../src/lib/protocol";
import type { Building, ServerState, World } from "../../src/lib/types";

export const DISK_HIGH_PCT = 90;
export const RAM_HIGH_PCT = 90;
export const AGENT_ERROR_MAX_MS = 15 * 60_000;
export const HEARTBEAT_MAX_MS = 2 * 60_000;

/** Alerta candidata: el llamador le asigna id y createdAt al persistirla. */
export interface NewAlert {
  buildingId: string | null;
  agentId: string | null;
  rule: AlertRule;
  severity: AlertSeverity;
  message: string;
}

export interface RuleContext {
  /** Instante de evaluación en ms (epoch). */
  now: number;
  /** agentId → ISO del momento en que entró en error (si se conoce). */
  errorSince: Readonly<Record<string, string>>;
}

export interface RuleDiff {
  create: NewAlert[];
  resolve: string[];
}

/** Identidad lógica de una alerta: una abierta como máximo por regla + objetivo. */
export function alertKey(alert: Pick<NewAlert, "rule" | "buildingId" | "agentId">): string {
  return `${alert.rule}|${alert.buildingId ?? ""}|${alert.agentId ?? ""}`;
}

function formatPct(value: number): string {
  return `${Math.round(value * 10) / 10} %`;
}

function formatMinutes(ms: number): string {
  return `${Math.floor(ms / 60_000)} min`;
}

/** Condiciones que se cumplen ahora mismo, como alertas deseadas. */
export function desiredAlerts(world: World, ctx: RuleContext): NewAlert[] {
  const result: NewAlert[] = [];
  for (const building of world.buildings) {
    const metrics = building.metrics;
    if (metrics) {
      if (metrics.disk > DISK_HIGH_PCT) {
        result.push({
          buildingId: building.id,
          agentId: null,
          rule: "disk_high",
          severity: "critical",
          message: `Disco al ${formatPct(metrics.disk)} en ${building.name}`,
        });
      }
      if (metrics.ram > RAM_HIGH_PCT) {
        result.push({
          buildingId: building.id,
          agentId: null,
          rule: "ram_high",
          severity: "warning",
          message: `RAM al ${formatPct(metrics.ram)} en ${building.name}`,
        });
      }
      const measuredAt = Date.parse(metrics.measuredAt);
      const age = ctx.now - measuredAt;
      if (Number.isNaN(measuredAt) || age > HEARTBEAT_MAX_MS) {
        result.push({
          buildingId: building.id,
          agentId: null,
          rule: "heartbeat_missing",
          severity: "critical",
          message: Number.isNaN(measuredAt)
            ? `${building.name} sin telemetría válida`
            : `${building.name} sin telemetría desde hace ${formatMinutes(age)}`,
        });
      }
    }
    for (const floor of building.floors) {
      for (const agent of floor.agents) {
        if (agent.state !== "error") continue;
        const since = Date.parse(ctx.errorSince[agent.id] ?? agent.lastSeenAt);
        if (Number.isNaN(since)) continue;
        const elapsed = ctx.now - since;
        if (elapsed > AGENT_ERROR_MAX_MS) {
          result.push({
            buildingId: building.id,
            agentId: agent.id,
            rule: "agent_error",
            severity: "warning",
            message: `${agent.name} lleva ${formatMinutes(elapsed)} en error`,
          });
        }
      }
    }
  }
  return result;
}

/** Compara lo deseado con lo abierto: qué crear y qué resolver. */
export function diffAlerts(open: readonly Alert[], desired: readonly NewAlert[]): RuleDiff {
  const openKeys = new Set(open.filter((a) => a.resolvedAt === null).map(alertKey));
  const desiredKeys = new Set(desired.map(alertKey));
  return {
    create: desired.filter((a) => !openKeys.has(alertKey(a))),
    resolve: open.filter((a) => a.resolvedAt === null && !desiredKeys.has(alertKey(a))).map((a) => a.id),
  };
}

export function evaluateRules(world: World, open: readonly Alert[], ctx: RuleContext): RuleDiff {
  return diffAlerts(open, desiredAlerts(world, ctx));
}

/**
 * Estado derivado de un servidor. Un connector `offline` manda siempre: las métricas viven solo
 * en memoria del Durable Object, así que tras un reinicio pueden faltar (o estar rancias) y el
 * servidor apagado seguiría figurando como sano. Si no hay connector caído y tampoco métricas,
 * no afirmamos nada y se conserva el estado guardado (editable por REST).
 * Prioridad: sin heartbeat → offline; alerta critical → critical; warning → warning; si no, healthy.
 */
export function deriveBuildingState(building: Building, openAlerts: readonly Alert[]): ServerState {
  if (building.connector?.status === "offline") return "offline";
  if (building.metrics === null) return building.state;
  const own = openAlerts.filter((a) => a.buildingId === building.id && a.resolvedAt === null);
  if (own.some((a) => a.rule === "heartbeat_missing")) return "offline";
  if (own.some((a) => a.severity === "critical")) return "critical";
  if (own.some((a) => a.severity === "warning")) return "warning";
  return "healthy";
}

/** Servidores cuyo estado derivado difiere del actual. */
export function buildingStateChanges(
  world: World,
  openAlerts: readonly Alert[],
): Array<{ buildingId: string; state: ServerState }> {
  const changes: Array<{ buildingId: string; state: ServerState }> = [];
  for (const building of world.buildings) {
    const next = deriveBuildingState(building, openAlerts);
    if (next !== building.state) changes.push({ buildingId: building.id, state: next });
  }
  return changes;
}
