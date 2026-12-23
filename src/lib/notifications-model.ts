// Lógica pura de la campanita de notificaciones (sin React ni red): contador, hora relativa,
// agrupado por servidor, marcado y borrado optimistas y detección de notificaciones nuevas.
import type { AppNotification, NotificationSeverity } from "./admin-protocol";

/** Severidad: siempre texto + color (nunca solo color). */
export const SEVERITY_INFO: Record<NotificationSeverity, { label: string; color: string }> = {
  info: { label: "Info", color: "#38BDF8" },
  warn: { label: "Aviso", color: "#FBBF24" },
  critical: { label: "Crítica", color: "#F87171" },
};

/** Texto del globo del contador: vacío si no hay, "99+" a partir de 100. */
export function formatUnread(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  return count > 99 ? "99+" : String(Math.floor(count));
}

/** "hace X" respecto a `now`; las fechas futuras cuentan como "ahora" y las inválidas no se inventan. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "fecha desconocida";
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 45) return "ahora";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `hace ${Math.max(1, minutes)} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  return `hace ${Math.round(hours / 24)} d`;
}

export function sortNewestFirst(list: readonly AppNotification[]): AppNotification[] {
  return [...list].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export interface NotificationGroup {
  buildingId: string;
  buildingName: string;
  items: AppNotification[];
}

/** Agrupa por servidor; los grupos salen ordenados por su notificación más reciente. */
export function groupByBuilding(list: readonly AppNotification[]): NotificationGroup[] {
  const groups = new Map<string, NotificationGroup>();
  for (const item of sortNewestFirst(list)) {
    const group = groups.get(item.buildingId);
    if (group) group.items.push(item);
    else groups.set(item.buildingId, { buildingId: item.buildingId, buildingName: item.buildingName, items: [item] });
  }
  return [...groups.values()];
}

export function unreadCount(list: readonly AppNotification[]): number {
  return list.reduce((sum, n) => sum + (n.readAt === null ? 1 : 0), 0);
}

/** Marcado optimista: ids concretos o todas; las ya leídas conservan su hora. */
export function markRead(list: readonly AppNotification[], target: { ids?: readonly string[]; all?: boolean }, at: string): AppNotification[] {
  const ids = new Set(target.ids ?? []);
  return list.map((n) => (n.readAt === null && (target.all === true || ids.has(n.id)) ? { ...n, readAt: at } : n));
}

/** Papelera: quita las leídas (optimista; el servidor las borra con POST /api/notifications/clear-read). */
export function removeRead(list: readonly AppNotification[]): AppNotification[] {
  return list.filter((n) => n.readAt === null);
}

/** Ids no leídos que no se conocían. La primera carga (`known === null`) no anuncia nada. */
export function newNotificationIds(known: ReadonlySet<string> | null, list: readonly AppNotification[]): string[] {
  if (known === null) return [];
  return list.filter((n) => n.readAt === null && !known.has(n.id)).map((n) => n.id);
}

/** Texto discreto para la región aria-live. */
export function announceText(count: number): string {
  if (count <= 0) return "";
  return count === 1 ? "1 notificación nueva" : `${count} notificaciones nuevas`;
}
