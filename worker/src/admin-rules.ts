// Reglas PURAS de la Fase 5: qué notificaciones genera cada cambio de estado, resultado de acción o
// transición del connector. Sin E/S: el WorldRoom las aplica y admin-db.ts las guarda.
// Las notificaciones solo las genera el Worker (el connector nunca las crea ni las edita).
import type {
  ActionStatus,
  NotificationKind,
  NotificationSeverity,
  SecurityState,
  ServerAction,
  UpdatesState,
} from "../../src/lib/admin-protocol";

/** Notificación sin servidor ni hora (los pone quien la inserta). */
export interface NotificationBody {
  kind: NotificationKind;
  severity: NotificationSeverity;
  title: string;
  body: string;
}

/** Notificación lista para insertar. */
export interface NotificationDraft extends NotificationBody {
  buildingId: string;
  /** ISO 8601 UTC de creación. */
  at: string;
}

/** Offline solo si pasan al menos 2 min sin latido (histéresis: los parpadeos no avisan). */
export const OFFLINE_NOTIFY_AFTER_MS = 120_000;
/** Si ya se avisó de «aplicadas» hace menos que esto, un estado con 0 pendientes no vuelve a avisar. */
export const APPLIED_DEDUPE_MS = 10 * 60_000;
/** Máximo de notificaciones por servidor (borra primero las leídas más antiguas). */
export const MAX_NOTIFICATIONS_PER_BUILDING = 500;

export const ACTION_LABELS: Record<ServerAction, string> = {
  "updates.check": "buscar actualizaciones",
  "updates.apply": "aplicar actualizaciones",
  "av.scan": "análisis antivirus",
  reboot: "reiniciar el servidor",
  "proc.list": "listar procesos",
  "proc.signal": "enviar una señal a un proceso",
  "connector.update": "actualizar el connector",
  "clamav.install": "instalar ClamAV",
  "cache.clean": "liberar caché de paquetes",
  shutdown: "apagar el servidor",
  "crowdsec.install": "instalar CrowdSec",
  "crowdsec.refresh": "actualizar alertas de CrowdSec",
  "crowdsec.enroll": "inscribir en la CrowdSec Console",
};

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** Notificaciones que produce un estado `updates` nuevo respecto del anterior (null = el primero). */
export function updatesNotifications(prev: UpdatesState | null, next: UpdatesState, recentlyApplied: boolean): NotificationBody[] {
  const out: NotificationBody[] = [];
  if (next.count > 0 && (prev === null || next.count > prev.count)) {
    const security = next.securityCount !== null && next.securityCount > 0 ? ` (${next.securityCount} de seguridad)` : "";
    out.push({
      kind: "updates.available",
      severity: "info",
      title: "Actualizaciones disponibles",
      body: `${next.count} ${plural(next.count, "paquete pendiente", "paquetes pendientes")}${security}.`,
    });
  }
  // De «hay pendientes» a «ninguna»: se aplicaron (p. ej. actualización automática) salvo que ya se avisó.
  if (prev !== null && prev.count > 0 && next.count === 0 && !recentlyApplied) {
    out.push({ kind: "updates.applied", severity: "info", title: "Actualizaciones aplicadas", body: "Ya no quedan paquetes pendientes." });
  }
  if (next.rebootRequired && prev?.rebootRequired !== true) {
    out.push({ kind: "server.reboot_required", severity: "warn", title: "Reinicio pendiente", body: "Hay actualizaciones que necesitan reiniciar el servidor." });
  }
  return out;
}

/** Escaneo con archivos infectados que antes no se había visto (otro `finishedAt`). */
export function securityNotifications(prev: SecurityState | null, next: SecurityState): NotificationBody[] {
  const scan = next.lastScan;
  if (scan === null || scan.infected.length === 0) return [];
  if (prev?.lastScan?.finishedAt === scan.finishedAt) return [];
  const signatures = [...new Set(scan.infected.map((f) => f.signature))].slice(0, 3).join(", ");
  const n = scan.infected.length;
  return [
    {
      kind: "security.infected",
      severity: "critical",
      title: "Archivos infectados detectados",
      body: `${n} ${plural(n, "archivo infectado", "archivos infectados")} en el último análisis: ${signatures}.`,
    },
  ];
}

/** Notificación de una acción que terminó mal (failed, rejected o timeout); null si terminó bien. */
export function failureNotification(action: ServerAction, status: ActionStatus, summary: string | null): NotificationBody | null {
  if (status !== "failed" && status !== "rejected" && status !== "timeout") return null;
  const detail = summary !== null && summary !== "" ? summary : status === "timeout" ? "Sin respuesta del servidor dentro del plazo." : "Sin detalle.";
  if (action === "av.scan") return { kind: "security.scan_failed", severity: "warn", title: "Falló el análisis antivirus", body: detail };
  return { kind: "action.failed", severity: "warn", title: `Acción fallida: ${ACTION_LABELS[action]}`, body: detail };
}

/** Notificación de una acción que terminó bien (solo las que la merecen). */
export function successNotification(action: ServerAction, status: ActionStatus, summary: string | null): NotificationBody | null {
  if (status !== "ok" || action !== "updates.apply") return null;
  return { kind: "updates.applied", severity: "info", title: "Actualizaciones aplicadas", body: summary !== null && summary !== "" ? summary : "Las actualizaciones se aplicaron." };
}

export const OFFLINE_NOTIFICATION: NotificationBody = {
  kind: "server.offline",
  severity: "warn",
  title: "Servidor sin conexión",
  body: "El connector lleva más de 2 minutos sin enviar señales.",
};

export const ONLINE_NOTIFICATION: NotificationBody = {
  kind: "server.online",
  severity: "info",
  title: "Servidor de nuevo en línea",
  body: "El connector volvió a enviar señales.",
};

/** ¿Hay que avisar de que el connector lleva offline el tiempo suficiente? */
export function shouldNotifyOffline(lastHeartbeatAt: string | null, nowMs: number, lastConnectivity: "server.offline" | "server.online" | null): boolean {
  if (lastConnectivity === "server.offline" || lastHeartbeatAt === null) return false;
  const last = Date.parse(lastHeartbeatAt);
  return !Number.isNaN(last) && nowMs - last >= OFFLINE_NOTIFY_AFTER_MS;
}
