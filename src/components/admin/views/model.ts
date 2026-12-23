// Lógica pura de las vistas de administración por servidor (sin React ni red).
import { CROWDSEC_MIN_VERSION, SHUTDOWN_MIN_VERSION, type ActionRecord, type ActionStatus, type ConnectorPermissions, type PackageManager, type ProcessInfo, type ServerAction, type ServerCapabilities } from "../../../lib/admin-protocol";
import { WHOLE_SYSTEM, checkPermissions, versionAtLeast, type PermissionsCheck } from "../../../lib/permissions";
import { TASKS_MIN_VERSION } from "../../../lib/tasks-protocol";
import type { ConnectorStatus } from "../../../lib/types";

/** Confirmar escribiendo el nombre exacto del servidor (sin recortar ni ignorar mayúsculas). */
export function confirmTypedMatches(typed: string, name: string): boolean {
  return name.length > 0 && typed === name;
}

export interface Availability {
  enabled: boolean;
  reason: string | null;
}

export const ALLOW_ACTIONS_HINT = "Las acciones están desactivadas en este servidor: actívalas en la pestaña «Permisos».";

/** ¿Se pueden pedir acciones? Si no, el motivo se muestra junto a los botones deshabilitados. */
export function actionAvailability(capabilities: ServerCapabilities | null, connectorStatus: ConnectorStatus | null): Availability {
  if (connectorStatus !== "online") {
    return { enabled: false, reason: "El connector no está en línea: las acciones se habilitan cuando vuelva a conectarse." };
  }
  if (!capabilities || !capabilities.allowActions) return { enabled: false, reason: ALLOW_ACTIONS_HINT };
  return { enabled: true, reason: null };
}

export const ACTION_LABELS: Record<ServerAction, string> = {
  "updates.check": "Buscar actualizaciones",
  "updates.apply": "Aplicar actualizaciones",
  "av.scan": "Escanear en busca de virus",
  reboot: "Reiniciar",
  "proc.list": "Listar procesos",
  "connector.update": "Actualizar el connector",
  "clamav.install": "Instalar ClamAV",
  "proc.signal": "Señal a proceso",
  "cache.clean": "Liberar caché",
  shutdown: "Apagar",
  "crowdsec.install": "Instalar CrowdSec",
  "crowdsec.refresh": "Actualizar CrowdSec",
  "crowdsec.enroll": "Inscribir en CrowdSec Console",
};

/**
 * Qué hace «Liberar caché» con cada gestor. Debe coincidir con la orden fija de `cmd_clean_cache`
 * en scripts/agents-city-helper.sh: el panel explica exactamente lo que el helper ejecuta.
 */
export const CACHE_CLEAN_INFO: Record<PackageManager, { command: string; dir: string; note: string }> = {
  apt: {
    command: "apt-get clean",
    dir: "/var/cache/apt/archives",
    note: "Borra los paquetes .deb ya descargados. No desinstala nada.",
  },
  dnf: {
    command: "dnf clean all",
    dir: "/var/cache/dnf",
    note: "Borra los paquetes y metadatos en caché. No desinstala nada.",
  },
  pacman: {
    command: "paccache -r -k 2",
    dir: "/var/cache/pacman/pkg",
    note: "Conserva las dos últimas versiones de cada paquete para poder volver atrás. Necesita pacman-contrib instalado en el servidor.",
  },
};

export const STATUS_INFO: Record<ActionStatus, { label: string; color: string }> = {
  pending: { label: "En cola", color: "#94A3B8" },
  running: { label: "En curso", color: "#38BDF8" },
  ok: { label: "Correcta", color: "#34D399" },
  failed: { label: "Fallida", color: "#F87171" },
  timeout: { label: "Sin respuesta", color: "#FBBF24" },
  rejected: { label: "Rechazada", color: "#F87171" },
};

export function isFinalStatus(status: ActionRecord["status"]): boolean {
  return status === "ok" || status === "failed" || status === "timeout" || status === "rejected";
}

/** Etiqueta de una acción con sus argumentos relevantes (PID y señal). */
export function describeAction(record: Pick<ActionRecord, "action" | "args">): string {
  if (record.action === "proc.signal" && record.args?.pid !== undefined) {
    return `${ACTION_LABELS[record.action]} ${record.args.signal ?? "TERM"} → PID ${record.args.pid}`;
  }
  // La clave de inscripción solo se muestra en la forma redactada que guarda el Worker («…» + 4 caracteres).
  if (record.action === "crowdsec.enroll" && record.args?.key !== undefined && /^…[A-Za-z0-9_-]{1,4}$/.test(record.args.key)) {
    return `${ACTION_LABELS[record.action]} (clave ${record.args.key})`;
  }
  return ACTION_LABELS[record.action];
}

/* ------------------------------------------------------------------ */
/* Procesos                                                             */
/* ------------------------------------------------------------------ */

export type ProcessSortKey = "pid" | "name" | "user" | "cpu" | "mem";
export type SortDir = "asc" | "desc";

export function filterProcesses(list: readonly ProcessInfo[], query: string): ProcessInfo[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...list];
  return list.filter((p) => String(p.pid).includes(q) || p.name.toLowerCase().includes(q) || p.user.toLowerCase().includes(q) || p.cmd.toLowerCase().includes(q));
}

export function sortProcesses(list: readonly ProcessInfo[], key: ProcessSortKey, dir: SortDir): ProcessInfo[] {
  const sign = dir === "asc" ? 1 : -1;
  const out = [...list];
  out.sort((a, b) => {
    if (key === "cpu") {
      // Sin muestra (null) siempre al final, sea cual sea el sentido.
      if (a.cpuPercent === null && b.cpuPercent === null) return 0;
      if (a.cpuPercent === null) return 1;
      if (b.cpuPercent === null) return -1;
      return sign * (a.cpuPercent - b.cpuPercent);
    }
    if (key === "pid") return sign * (a.pid - b.pid);
    if (key === "mem") return sign * (a.memBytes - b.memBytes);
    return sign * a[key].localeCompare(b[key], "es");
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* Formato                                                              */
/* ------------------------------------------------------------------ */

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

export function autoUpdateHourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/* ------------------------------------------------------------------ */
/* Reinicio                                                             */
/* ------------------------------------------------------------------ */

export type RebootPhase = "idle" | "requested" | "down";
export interface RebootState {
  phase: RebootPhase;
  startedAt: number;
}
export type RebootEvent =
  | { type: "requested"; now: number }
  | { type: "connector"; online: boolean; now: number }
  | { type: "tick"; now: number }
  | { type: "failed"; now: number };

/** Plazo máximo esperando la desconexión antes de dar el reinicio por terminado. */
export const REBOOT_GRACE_MS = 5 * 60_000;

/** «Reiniciando…» desde que se pide hasta que el connector se cae y vuelve (o vence el plazo). */
export function advanceReboot(state: RebootState, event: RebootEvent): RebootState {
  switch (event.type) {
    case "requested":
      return { phase: "requested", startedAt: event.now };
    case "failed":
      return { phase: "idle", startedAt: state.startedAt };
    case "connector":
      if (state.phase === "requested" && !event.online) return { ...state, phase: "down" };
      if (state.phase === "down" && event.online) return { ...state, phase: "idle" };
      return state;
    case "tick":
      if (state.phase !== "idle" && event.now - state.startedAt >= REBOOT_GRACE_MS * (state.phase === "down" ? 6 : 1)) return { ...state, phase: "idle" };
      return state;
  }
}

/* ------------------------------------------------------------------ */
/* Permisos                                                             */
/* ------------------------------------------------------------------ */

export type FilesMode = "none" | "list" | "all";

/** Formulario de la pestaña «Permisos»: las carpetas se escriben una por línea. */
export interface PermissionsDraft {
  allowActions: boolean;
  allowPty: boolean;
  allowTasks: boolean;
  filesMode: FilesMode;
  roots: string;
  filesWrite: boolean;
}

/** Permisos que valen ahora: la terminal exige además la llave del servidor (`terminalEnabled`). */
export function effectivePermissions(capabilities: ServerCapabilities, terminalEnabled: boolean): ConnectorPermissions {
  const { allowActions, allowPty, allowTasks, fileRoots, filesWrite } = capabilities;
  return { allowActions, allowPty: allowPty && terminalEnabled, allowTasks, fileRoots, filesWrite };
}

export function permissionsToDraft(p: ConnectorPermissions): PermissionsDraft {
  const all = p.fileRoots.includes(WHOLE_SYSTEM);
  return {
    allowActions: p.allowActions,
    allowPty: p.allowPty,
    allowTasks: p.allowTasks,
    filesMode: all ? "all" : p.fileRoots.length > 0 ? "list" : "none",
    roots: all ? "" : p.fileRoots.join("\n"),
    filesWrite: p.filesWrite,
  };
}

/** Sin acciones no hay ficheros, y sin ficheros no hay escritura: lo que queda oculto se envía apagado. */
export function draftToPermissions(draft: PermissionsDraft): PermissionsCheck {
  const mode = draft.allowActions ? draft.filesMode : "none";
  const roots = mode === "all" ? [WHOLE_SYSTEM] : mode === "list" ? draft.roots.split("\n").map((line) => line.trim()).filter((line) => line !== "") : [];
  if (mode === "list" && roots.length === 0) return { ok: false, error: "Escribe al menos una carpeta, o elige «sin ficheros»" };
  // «Todo el sistema» se elige en la lista, para que nadie lo abra con una barra escrita por descuido.
  if (mode === "list" && roots.includes(WHOLE_SYSTEM)) return { ok: false, error: "Para abrir «/» elige «todo el sistema»" };
  return checkPermissions({ allowActions: draft.allowActions, allowPty: draft.allowPty, allowTasks: draft.allowTasks, fileRoots: roots, filesWrite: mode !== "none" && draft.filesWrite });
}

/** Motivo por el que «Apagar» no se puede usar: un connector anterior responde «Acción no permitida». */
export function shutdownBlock(connectorVersion: string | null): string | null {
  return versionAtLeast(connectorVersion, SHUTDOWN_MIN_VERSION) ? null : `Actualiza el connector a ${SHUTDOWN_MIN_VERSION} para apagar desde el panel`;
}

/** Motivo por el que la sección «CrowdSec» no se puede usar: un connector anterior responde «Acción no permitida». */
export function crowdsecBlock(connectorVersion: string | null): string | null {
  return versionAtLeast(connectorVersion, CROWDSEC_MIN_VERSION) ? null : `Actualiza el connector a ${CROWDSEC_MIN_VERSION} para usar CrowdSec desde el panel`;
}

/** Motivo por el que el interruptor «Tareas» no se puede usar: un connector anterior no entiende `task.*`. */
export function tasksToggleBlock(connectorVersion: string | null): string | null {
  return versionAtLeast(connectorVersion, TASKS_MIN_VERSION) ? null : `Actualiza el connector a ${TASKS_MIN_VERSION} para usar tareas`;
}

/* ------------------------------------------------------------------ */
/* Pestañas                                                             */
/* ------------------------------------------------------------------ */

export const VIEW_TABS = [
  { id: "updates", label: "Actualizaciones" },
  // Justo tras «Actualizaciones» (que sigue siendo la pestaña inicial: lo que pide acción) y antes de las
  // pestañas que actúan: Monitoreo es la lectura de salud que da contexto a Procesos y Almacenamiento.
  { id: "monitoring", label: "Monitoreo" },
  { id: "security", label: "Seguridad" },
  { id: "processes", label: "Procesos" },
  { id: "storage", label: "Almacenamiento" },
  { id: "power", label: "Energía" },
  { id: "permissions", label: "Permisos" },
] as const;
export type ViewTabId = (typeof VIEW_TABS)[number]["id"];

/** Pestaña a la que lleva una tecla (flechas circulares, Home, End); null si la tecla no navega. */
export function tabAfterKey(current: ViewTabId, key: string): ViewTabId | null {
  const index = VIEW_TABS.findIndex((t) => t.id === current);
  const last = VIEW_TABS.length - 1;
  const at = (i: number): ViewTabId => (VIEW_TABS[(i + VIEW_TABS.length) % VIEW_TABS.length] ?? VIEW_TABS[0]).id;
  if (key === "ArrowRight") return at(index + 1);
  if (key === "ArrowLeft") return at(index - 1);
  if (key === "Home") return at(0);
  if (key === "End") return at(last);
  return null;
}
