// Permisos del connector: reglas compartidas por el panel y el Worker (el connector las repite por su
// cuenta en connector/permissions.go: es quien tiene la última palabra).
import type { ConnectorPermissions } from "./admin-protocol";

export const MAX_FILE_ROOTS = 32;
const MAX_ROOT_LENGTH = 4096;
/** Única raíz que significa «todo el sistema»: solo se admite sola. */
export const WHOLE_SYSTEM = "/";

export type PermissionsCheck = { ok: true; value: ConnectorPermissions } | { ok: false; error: string };

/**
 * ¿`version` (vX.Y.Z) es igual o posterior a `min`? Una versión que no tiene esa forma (compilación local)
 * o que no se declara cuenta como posterior: el connector es quien acepta o rechaza.
 */
export function versionAtLeast(version: string | null, min: string): boolean {
  const parse = (text: string): number[] | null => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text)?.slice(1).map(Number) ?? null;
  const have = parse(version ?? "");
  const want = parse(min);
  if (!have || !want) return true;
  for (let i = 0; i < 3; i++) {
    const diff = (have[i] ?? 0) - (want[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

const fail = (error: string): PermissionsCheck => ({ ok: false, error });

/** Ruta absoluta sin barra final, o null si no es una carpeta admisible. */
function cleanRoot(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_ROOT_LENGTH || !raw.startsWith("/")) return null;
  // Sin controles (tampoco bidi/anchura cero) ni comas: la lista se guarda y se muestra separada por comas.
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff,]/.test(raw) || raw !== raw.trim()) return null;
  const path = raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (path === WHOLE_SYSTEM) return raw === WHOLE_SYSTEM ? path : null;
  return path.slice(1).split("/").every((part) => part !== "" && part !== "." && part !== "..") ? path : null;
}

/** Valida los cinco campos (ninguno se da por supuesto) y devuelve las carpetas limpias y sin repetir. */
export function checkPermissions(input: unknown): PermissionsCheck {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return fail("permissions es obligatorio y debe ser un objeto");
  const { allowActions, allowPty, allowTasks, fileRoots, filesWrite, ...extra } = input as Record<string, unknown>;
  const unknown = Object.keys(extra)[0];
  if (unknown !== undefined) return fail(`Permiso no admitido: ${unknown}`);
  if (typeof allowActions !== "boolean" || typeof allowPty !== "boolean" || typeof allowTasks !== "boolean" || typeof filesWrite !== "boolean") {
    return fail("allowActions, allowPty, allowTasks y filesWrite son obligatorios y deben ser true o false");
  }
  if (!Array.isArray(fileRoots)) return fail("fileRoots es obligatorio y debe ser una lista de carpetas");
  if (fileRoots.length > MAX_FILE_ROOTS) return fail(`Se admiten como mucho ${MAX_FILE_ROOTS} carpetas`);
  const roots: string[] = [];
  for (const raw of fileRoots) {
    const root = cleanRoot(raw);
    if (root === null) return fail("Cada carpeta debe ser una ruta absoluta, sin «..» ni comas");
    if (!roots.includes(root)) roots.push(root);
  }
  if (roots.includes(WHOLE_SYSTEM) && roots.length > 1) return fail("«/» ya es todo el sistema: no se combina con otras carpetas");
  if (roots.length > 0 && !allowActions) return fail("El almacenamiento exige las acciones de administración");
  if (filesWrite && roots.length === 0) return fail("Escribir exige al menos una carpeta");
  return { ok: true, value: { allowActions, allowPty, allowTasks, fileRoots: roots, filesWrite } };
}

/**
 * ¿El cambio abre algo que estaba cerrado? Solo entonces se pide nombre y contraseña. Una subcarpeta de
 * una carpeta ya abierta TAMBIÉN cuenta: podría ser un enlace que apunte fuera de ella. Con todo el
 * sistema abierto, cualquier carpeta es un recorte.
 */
export function permissionsExpand(from: ConnectorPermissions, to: ConnectorPermissions): boolean {
  const opens = (key: "allowActions" | "allowPty" | "allowTasks" | "filesWrite") => to[key] && !from[key];
  if (opens("allowActions") || opens("allowPty") || opens("allowTasks") || opens("filesWrite")) return true;
  if (from.fileRoots.includes(WHOLE_SYSTEM)) return false;
  return to.fileRoots.some((root) => !from.fileRoots.includes(root));
}

/** Resumen legible para la notificación, sin datos sensibles. */
export function describePermissions(p: ConnectorPermissions): string {
  const files = p.fileRoots.length === 0 ? "cerrado" : `${p.fileRoots.includes(WHOLE_SYSTEM) ? "todo el sistema" : p.fileRoots.join(", ")} (${p.filesWrite ? "lectura y escritura" : "solo lectura"})`;
  return `Acciones: ${p.allowActions ? "sí" : "no"} · Terminal completa: ${p.allowPty ? "sí" : "no"} · Tareas: ${p.allowTasks ? "sí" : "no"} · Ficheros: ${files}`;
}
