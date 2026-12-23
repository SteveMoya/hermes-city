// Campanita de notificaciones del navbar de administración: contador, desplegable accesible,
// sondeo cada 20 s (pausado con la pestaña oculta) y apertura de la vista del servidor.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { clearReadNotifications, listNotifications, markNotificationsRead } from "../lib/admin-api";
import type { AppNotification } from "../lib/admin-protocol";
import { announceText, formatUnread, groupByBuilding, markRead, newNotificationIds, relativeTime, removeRead, SEVERITY_INFO, unreadCount } from "../lib/notifications-model";
import { errorText, useTicker } from "./ConnectorPanel";

export const NOTIFICATION_POLL_MS = 60_000;

export interface NotificationBellProps {
  /** Abre la vista de administración del servidor de una notificación. */
  onOpenServer: (buildingId: string) => void;
}

function BellIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" aria-hidden="true" focusable="false">
      <path d="M10 2.5c-2.8 0-4.6 2-4.6 4.8v2.6L3.7 13.5h12.6l-1.7-3.6V7.3c0-2.8-1.8-4.8-4.6-4.8Z" />
      <path d="M8 16.2a2 2 0 0 0 4 0" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" aria-hidden="true" focusable="false">
      <path d="M3.5 5.5h13M8 5.5V3.5h4v2M5.5 5.5l.8 11h7.4l.8-11M8.5 8.5v5.5M11.5 8.5v5.5" />
    </svg>
  );
}

export default function NotificationBell({ onOpenServer }: NotificationBellProps) {
  const [items, setItems] = useState<AppNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const known = useRef<Set<string> | null>(null);
  const alive = useRef(true);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const now = useTicker(open, 15_000);

  const apply = useCallback((list: AppNotification[], count: number) => {
    const fresh = newNotificationIds(known.current, list);
    known.current = new Set(list.map((n) => n.id));
    setItems(list);
    setUnread(count);
    if (fresh.length > 0) setAnnouncement(announceText(fresh.length));
  }, []);

  const poll = useCallback(async () => {
    try {
      const result = await listNotifications({ limit: 50 });
      if (!alive.current) return;
      apply(result.notifications, result.unreadCount);
      setError(null);
    } catch (caught) {
      if (alive.current) setError(errorText(caught));
    }
  }, [apply]);

  useEffect(() => {
    alive.current = true;
    void poll();
    const id = window.setInterval(() => {
      if (!document.hidden) void poll();
    }, NOTIFICATION_POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive.current = false;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll]);

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  }, []);

  // Al abrir, el foco pasa al desplegable; Escape (desde donde esté el foco) lo cierra y devuelve el foco al botón.
  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  // Clic fuera cierra el desplegable.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const markAll = async () => {
    const at = new Date().toISOString();
    const previous = { items, unread };
    setItems((list) => markRead(list, { all: true }, at));
    setUnread(0);
    try {
      const result = await markNotificationsRead({ all: true });
      if (alive.current) apply(result.notifications, result.unreadCount);
    } catch (caught) {
      if (!alive.current) return;
      setItems(previous.items);
      setUnread(previous.unread);
      setError(errorText(caught));
    }
  };

  // Papelera: borra las leídas en el servidor; si falla, vuelve la lista anterior.
  const clearRead = async () => {
    const previous = items;
    setItems((list) => removeRead(list));
    try {
      const result = await clearReadNotifications();
      if (alive.current) apply(result.notifications, result.unreadCount);
    } catch (caught) {
      if (!alive.current) return;
      setItems(previous);
      setError(errorText(caught));
    }
  };

  const openNotification = (n: AppNotification) => {
    if (n.readAt === null) {
      const at = new Date().toISOString();
      setItems((list) => markRead(list, { ids: [n.id] }, at));
      setUnread((count) => Math.max(0, count - 1));
      void markNotificationsRead({ ids: [n.id] })
        .then((result) => {
          if (alive.current) apply(result.notifications, result.unreadCount);
        })
        .catch((caught: unknown) => {
          if (alive.current) setError(errorText(caught));
        });
    }
    setOpen(false);
    onOpenServer(n.buildingId);
  };

  const count = Math.max(unread, unreadCount(items));
  const badge = formatUnread(count);
  const groups = groupByBuilding(items);
  const hasRead = items.some((n) => n.readAt !== null);

  return (
    <div className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        data-testid="bell-button"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={count > 0 ? `Notificaciones: ${count} sin leer` : "Notificaciones"}
        onClick={() => setOpen((v) => !v)}
        className="relative inline-flex h-8 w-8 items-center justify-center border border-line bg-panel text-ink hover:border-accent hover:text-accent motion-safe:transition-colors"
      >
        <BellIcon />
        {badge && (
          <span
            data-testid="bell-count"
            aria-hidden="true"
            className="absolute -right-1.5 -top-1.5 min-w-4 border border-night bg-alert px-1 text-center text-[10px] font-semibold leading-4 text-night"
          >
            {badge}
          </span>
        )}
      </button>
      <span role="status" aria-live="polite" data-testid="bell-live" className="sr-only">
        {announcement}
      </span>

      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="region"
          aria-label="Notificaciones"
          data-testid="bell-panel"
          tabIndex={-1}
          className="fixed right-2 top-12 z-50 flex max-h-[70dvh] w-[min(24rem,calc(100vw-1rem))] flex-col border border-line bg-panel text-ink shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2">
            <h2 className="text-[11px] font-semibold uppercase tracking-[0.16em]">Notificaciones</h2>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="bell-mark-all"
                onClick={() => void markAll()}
                disabled={count === 0}
                className="border border-line px-2 py-0.5 text-[10px] uppercase tracking-[0.08em] hover:border-accent disabled:cursor-not-allowed disabled:opacity-45"
              >
                Marcar todas como leídas
              </button>
              <button
                type="button"
                data-testid="bell-clear-read"
                aria-label="Eliminar notificaciones leídas"
                title="Eliminar notificaciones leídas"
                onClick={() => void clearRead()}
                disabled={!hasRead}
                className="inline-flex h-6 w-6 items-center justify-center border border-line hover:border-alert hover:text-alert disabled:cursor-not-allowed disabled:opacity-45"
              >
                <TrashIcon />
              </button>
            </div>
          </div>
          {error && (
            <p role="alert" className="shrink-0 border-b border-alert px-3 py-1.5 text-[11px] text-alert">
              {error}
            </p>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {items.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-ink-dim" data-testid="bell-empty">
                No hay notificaciones.
              </p>
            ) : (
              groups.map((group) => (
                <section key={group.buildingId} aria-label={`Servidor ${group.buildingName}`}>
                  <h3 className="sticky top-0 bg-panel px-3 py-1 text-[10px] uppercase tracking-[0.14em] text-ink-dim">{group.buildingName}</h3>
                  <ul>
                    {group.items.map((n) => {
                      const sev = SEVERITY_INFO[n.severity];
                      return (
                        <li key={n.id}>
                          <button
                            type="button"
                            data-testid="bell-item"
                            data-unread={n.readAt === null}
                            onClick={() => openNotification(n)}
                            className={`block w-full border-t border-line px-3 py-2 text-left hover:bg-accent/10 ${n.readAt === null ? "" : "opacity-70"}`}
                          >
                            <span className="flex items-center gap-2 text-[10px] uppercase tracking-[0.08em]">
                              <span className="inline-flex items-center gap-1 border px-1" style={{ borderColor: sev.color, color: sev.color }}>
                                <span aria-hidden="true" className="inline-block size-1.5" style={{ backgroundColor: sev.color }} />
                                {sev.label}
                              </span>
                              <span className="text-ink-dim">{relativeTime(n.createdAt, now)}</span>
                              {n.readAt === null && <span className="ml-auto text-accent">Nueva</span>}
                            </span>
                            <span className="mt-1 block break-words text-xs font-semibold">{n.title}</span>
                            <span className="block break-words text-[11px] text-ink-dim">{n.body}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
