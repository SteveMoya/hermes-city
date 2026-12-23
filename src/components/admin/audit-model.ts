// Lógica pura de la vista «Auditoría»: etiquetas en español de cada tipo, fecha mostrada, búsqueda
// en el cliente y servidor con el que arranca la vista. Sin React ni red.
import type { AuditEntry, TerminalMode } from "../../lib/protocol";
import { filterByQuery } from "../../lib/text-search";

export const AUDIT_KIND_LABELS: Record<AuditEntry["kind"], string> = {
  "terminal.open": "Terminal abierta",
  "terminal.close": "Terminal cerrada",
  command: "Comando",
  "connector.register": "Connector registrado",
  "connector.revoke": "Connector revocado",
  "terminal.toggle": "Terminal completa",
  "auth.login": "Inicio de sesión",
  "auth.fail": "Intento fallido",
  "auth.logout": "Cierre de sesión",
  "auth.lockout": "IP bloqueada",
  "building.delete": "Servidor eliminado",
  "action.request": "Acción solicitada",
  "action.result": "Resultado de acción",
  "settings.update": "Ajustes actualizados",
  "permission.update": "Permisos cambiados",
  "key.create": "Clave creada",
  "key.revoke": "Clave revocada",
  "key.pty.grant": "Terminal completa permitida a una clave",
  "key.pty.revoke": "Terminal completa retirada a una clave",
  "key.reject": "Clave rechazada",
  "task.create": "Tarea enviada a un agente",
  "task.cancel": "Tarea cancelada",
  "task.result": "Tarea terminada",
};

export const AUDIT_MODE_LABELS: Record<TerminalMode, string> = { readonly: "Solo lectura", pty: "Completa" };

/** Etiqueta en español; un tipo que esta versión de la interfaz no conoce se muestra tal cual. */
export function auditKindLabel(kind: AuditEntry["kind"]): string {
  return (AUDIT_KIND_LABELS as Partial<Record<string, string>>)[kind] ?? kind;
}

const auditTimeFormat = new Intl.DateTimeFormat("es-DO", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/** Fecha y hora locales de la entrada, la misma que se muestra y en la que se busca. */
export function formatAuditTime(iso: string): string {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? "fecha desconocida" : auditTimeFormat.format(time);
}

/** Entradas que coinciden: actor, tipo (crudo y en español), modo, detalle, sesión y fecha mostrada. */
export function filterAuditEntries(entries: readonly AuditEntry[], query: string): AuditEntry[] {
  return filterByQuery(entries, query, (entry) => [
    entry.actor,
    entry.kind,
    auditKindLabel(entry.kind),
    entry.mode,
    entry.mode ? AUDIT_MODE_LABELS[entry.mode] : null,
    entry.detail,
    entry.sessionId,
    formatAuditTime(entry.createdAt),
  ]);
}

/** Servidor con el que arranca la vista: el pedido si sigue existiendo; si no, el primero. */
export function initialAuditBuilding(buildings: readonly { id: string }[], preferred?: string): string {
  if (preferred !== undefined && buildings.some((b) => b.id === preferred)) return preferred;
  return buildings[0]?.id ?? "";
}
