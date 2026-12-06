// Lógica pura de la administración de servidores (Fase 4). Sin React ni red: se prueba en Node.
import type { BuildingWrite, FloorCreate } from "../../lib/api-client";
import { DEPARTMENTS, FLOOR_KINDS, type BuildingStyle, type FloorKind, type TimeOfDay } from "../../lib/types";

/* ------------------------------------------------------------------ */
/* Plantillas de pisos                                                  */
/* ------------------------------------------------------------------ */

export interface FloorTemplate {
  id: "full" | "infra" | "empty";
  label: string;
  description: string;
  kinds: readonly FloorKind[];
}

export const FLOOR_TEMPLATES: readonly FloorTemplate[] = [
  { id: "full", label: "Completo", description: "Los 7 departamentos, de infraestructura a recreación.", kinds: FLOOR_KINDS },
  { id: "infra", label: "Solo infraestructura", description: "Un único piso de máquinas: ideal para un servidor de monitoreo.", kinds: ["infra"] },
  { id: "empty", label: "Vacío", description: "Sin pisos: los añades después, uno a uno.", kinds: [] },
];

export type FloorTemplateId = FloorTemplate["id"];

/** Pisos a crear (POST /api/floors) para una plantilla: posiciones 0..n-1 y nombre del departamento. */
export function floorPayloads(buildingId: string, templateId: FloorTemplateId): FloorCreate[] {
  const template = FLOOR_TEMPLATES.find((t) => t.id === templateId);
  return (template?.kinds ?? []).map((kind, position) => ({ buildingId, name: DEPARTMENTS[kind].label, kind, position }));
}

/** Posición del siguiente piso: máximo + 1 (0 si no hay pisos). */
export function nextFloorPosition(floors: ReadonlyArray<{ position: number }>): number {
  return floors.reduce((max, f) => Math.max(max, f.position), -1) + 1;
}

export interface PositionChange {
  id: string;
  position: number;
}

/**
 * Intercambia la posición de un piso con su vecino ("up" = hacia arriba, posición mayor).
 * Devuelve los dos cambios a enviar, o null si ya está en el extremo.
 */
export function moveFloor(
  floors: ReadonlyArray<{ id: string; position: number }>,
  id: string,
  direction: "up" | "down",
): [PositionChange, PositionChange] | null {
  const sorted = [...floors].sort((a, b) => a.position - b.position);
  const index = sorted.findIndex((f) => f.id === id);
  const current = sorted[index];
  const neighbour = sorted[direction === "up" ? index + 1 : index - 1];
  if (!current || !neighbour) return null;
  return [
    { id: current.id, position: neighbour.position },
    { id: neighbour.id, position: current.position },
  ];
}

/* ------------------------------------------------------------------ */
/* Borrador del asistente "Nuevo servidor"                              */
/* ------------------------------------------------------------------ */

export interface ServerDraft {
  name: string;
  host: string;
  provider: string;
  /** null = automático (la escena elige uno estable a partir del id). */
  style: BuildingStyle | null;
  facadeColor: string;
  accentColor: string;
  timeOfDay: TimeOfDay;
  templateId: FloorTemplateId;
}

export const DEFAULT_DRAFT: ServerDraft = {
  name: "",
  host: "",
  provider: "",
  style: null,
  facadeColor: "#35435F",
  accentColor: "#38BDF8",
  timeOfDay: "night",
  templateId: "full",
};

/** Paletas predefinidas del aspecto del edificio; los colores libres siguen permitidos. */
export interface SkinPalette {
  id: string;
  label: string;
  facadeColor: string;
  accentColor: string;
}

export const SKIN_PALETTES: readonly SkinPalette[] = [
  { id: "azul-noche", label: "Azul noche", facadeColor: "#35435F", accentColor: "#38BDF8" },
  { id: "grafito", label: "Grafito", facadeColor: "#2B2F3A", accentColor: "#A3E635" },
  { id: "ladrillo", label: "Ladrillo", facadeColor: "#7C3A2D", accentColor: "#FBBF24" },
  { id: "bosque", label: "Bosque", facadeColor: "#1F4D3A", accentColor: "#34D399" },
  { id: "violeta", label: "Violeta", facadeColor: "#4C3A7A", accentColor: "#F472B6" },
  { id: "arena", label: "Arena", facadeColor: "#B8A589", accentColor: "#0EA5E9" },
  { id: "hielo", label: "Hielo", facadeColor: "#8FA6BF", accentColor: "#1D4ED8" },
];

/** Paleta que coincide con ambos colores (sin distinguir mayúsculas), o null si son colores libres. */
export function matchSkinPalette(facadeColor: string, accentColor: string): SkinPalette | null {
  const f = facadeColor.toUpperCase();
  const a = accentColor.toUpperCase();
  return SKIN_PALETTES.find((p) => p.facadeColor.toUpperCase() === f && p.accentColor.toUpperCase() === a) ?? null;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function isHexColor(value: string): boolean {
  return HEX_COLOR.test(value);
}

/** Mensaje de error del paso (en español) o null. Límites iguales a los del Worker. */
export function validateServerStep(draft: ServerDraft, step: 1 | 2): string | null {
  if (step === 1) {
    const name = draft.name.trim();
    if (name.length === 0) return "Escribe un nombre para el servidor";
    if (name.length > 64) return "El nombre admite hasta 64 caracteres";
    if (draft.host.trim().length > 255) return "El host admite hasta 255 caracteres";
    if (draft.provider.trim().length > 64) return "El proveedor admite hasta 64 caracteres";
    return null;
  }
  if (!isHexColor(draft.facadeColor)) return "El color de fachada debe ser #RRGGBB";
  if (!isHexColor(draft.accentColor)) return "El color de acento debe ser #RRGGBB";
  return null;
}

/** Cuerpo de POST /api/buildings: recorta textos y omite lo vacío. */
export function buildingPayload(draft: ServerDraft): BuildingWrite & { name: string } {
  const host = draft.host.trim();
  const provider = draft.provider.trim();
  return {
    name: draft.name.trim(),
    ...(host ? { host } : {}),
    ...(provider ? { provider } : {}),
    skin: {
      facadeColor: draft.facadeColor,
      accentColor: draft.accentColor,
      timeOfDay: draft.timeOfDay,
      ...(draft.style ? { style: draft.style } : {}),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Instalación del connector                                            */
/* ------------------------------------------------------------------ */

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface InstallOptions {
  /** Terminal completa (--allow-pty). */
  allowPty?: boolean;
  /** Acciones de administración (--allow-actions: instala el helper con sudoers mínimo). */
  allowActions?: boolean;
  /** `--allow-files-all`: abre TODO el sistema de ficheros (implica --allow-actions). */
  allowFilesAll?: boolean;
  /** Directorios del almacenamiento (`--allow-files=<dir1,dir2>`). */
  allowFiles?: string[];
  /** `--allow-files-write`: permite escribir (sin root sigue mandando el usuario del servicio). */
  allowFilesWrite?: boolean;
}

/**
 * Directorios válidos para `--allow-files`: absolutos, sin «..» y con el mismo juego de caracteres
 * que acepta install.sh. Se descartan en silencio los que no cumplen, porque este texto acaba en un
 * comando que corre con sudo: mejor un flag que no aparece que uno construido con basura.
 */
export function sanitizeFileDirs(dirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of dirs) {
    const dir = raw.trim();
    if (dir.length === 0 || dir.length > 4096 || dir === "/") continue;
    if (!dir.startsWith("/") || /[^A-Za-z0-9._/:-]/.test(dir)) continue;
    if (dir.split("/").includes("..")) continue;
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

export interface InstallCommands {
  /** Comando principal: `curl … | sudo sh -s -- --url … --token …` (instala usuario, servicio y registro). */
  oneLiner: string;
  /** URL del script, para que el usuario lo revise antes de ejecutarlo. */
  scriptUrl: string;
  /** Vía manual, paso 1 (binario ya instalado). */
  register: string;
  /** Vía manual, paso 2. */
  run: string;
}

/** Comandos que se ejecutan en el servidor. El token solo aparece tras `--token` (y entre comillas). */
export function installCommands(origin: string, token: string, options: InstallOptions = {}): InstallCommands {
  const scriptUrl = `${origin}/install.sh`;
  const dirs = sanitizeFileDirs(options.allowFiles ?? []);
  const all = options.allowFilesAll === true;
  // `--allow-files-all` y `--allow-files=<dirs>` son excluyentes; con todo el sistema, la lista no se usa.
  const storage = all ? " --allow-files-all" : dirs.length > 0 ? ` --allow-files ${dirs.join(",")}` : "";
  const storageWrite = (all || dirs.length > 0) && options.allowFilesWrite ? " --allow-files-write" : "";
  // El almacenamiento es una acción: el instalador activa --allow-actions igual, así que el comando lo
  // dice en vez de sorprender al ejecutarlo.
  const actions = options.allowActions || (all || dirs.length > 0) ? " --allow-actions" : "";
  const pty = options.allowPty ? " --allow-pty" : "";
  const files = `${storage}${storageWrite}`;
  return {
    oneLiner: `curl -fsSL ${shellQuote(scriptUrl)} | sudo sh -s -- --url ${shellQuote(origin)} --token ${shellQuote(token)}${pty}${actions}${files}`,
    scriptUrl,
    // Los flags de almacenamiento se guardan al registrar: la unidad no los necesita.
    register: `agents-city-connector register --url ${shellQuote(origin)} --token ${shellQuote(token)}${actions}${files}`,
    run: `agents-city-connector run${pty}${actions}`,
  };
}

/* ------------------------------------------------------------------ */
/* Sesión y borrado                                                     */
/* ------------------------------------------------------------------ */

export const SESSION_WARNING_MS = 5 * 60_000;

export interface SessionExpiry {
  state: "ok" | "soon" | "expired";
  minutesLeft: number;
}

/** Estado de la caducidad: aviso a 5 min o menos, caducada al llegar a la hora. */
export function sessionExpiry(expiresAt: string, now: number): SessionExpiry {
  const end = Date.parse(expiresAt);
  if (Number.isNaN(end)) return { state: "ok", minutesLeft: Number.POSITIVE_INFINITY };
  const left = end - now;
  if (left <= 0) return { state: "expired", minutesLeft: 0 };
  return { state: left <= SESSION_WARNING_MS ? "soon" : "ok", minutesLeft: Math.ceil(left / 60_000) };
}

/** Borrar exige escribir el nombre exacto del servidor. */
export function deleteConfirmMatches(typed: string, name: string): boolean {
  return name.length > 0 && typed === name;
}
