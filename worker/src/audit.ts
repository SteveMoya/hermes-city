// Auditoría (RF-34, IMPLEMENTATION §3 Fase 3): cada apertura/cierre de terminal, cada comando
// de solo lectura, cada línea tecleada en la PTY, el alta, la revocación y el cambio de modo
// quedan registrados con actor y hora. El DETALLE (comando o línea) se guarda cifrado con
// AES-GCM; actor, tipo y hora quedan en claro para poder filtrar.
// Datos asociados (AAD) versionados (T10, A6): v1 = id, servidor, tipo y hora (filas antiguas,
// ya en producción); v2 = además actor, sesión y modo (todas las filas nuevas). Cambiar
// cualquiera de esos campos en una fila v2 la vuelve ilegible.
// Módulo PURO: la escritura en D1 vive en connector-db.ts.
import type { AuditEntry, TerminalMode } from "../../src/lib/protocol";
import { openText, sealText } from "./crypto";

/** Eventos de sesión y borrado de servidores (migración 0005). Los de sesión usan building_id "_auth". */
export const AUTH_AUDIT_KINDS = ["auth.login", "auth.fail", "auth.logout", "auth.lockout", "building.delete"] as const;
export type ExtraAuditKind = (typeof AUTH_AUDIT_KINDS)[number];
/**
 * Fase 5 (migración 0007): acciones de administración y ajustes. Solo el Worker los conoce por ahora;
 * `AuditEntry["kind"]` (src/lib/protocol.ts) los añadirá el padre.
 */
export const ADMIN_AUDIT_KINDS = ["action.request", "action.result", "settings.update", "permission.update"] as const;
export type AdminAuditKind = (typeof ADMIN_AUDIT_KINDS)[number];
/**
 * Fase 10 (migración 0011): gestión de claves de agente. Alta, revocación, concesión y retirada de
 * la terminal completa, y Bearer de clave rechazado. Los que no pertenecen a un servidor usan "_auth".
 */
export const KEY_AUDIT_KINDS = ["key.create", "key.revoke", "key.pty.grant", "key.pty.revoke", "key.reject"] as const;
export type KeyAuditKind = (typeof KEY_AUDIT_KINDS)[number];
/** Parte A (migración 0014): tareas a agentes. El detalle nunca lleva instrucciones ni resultados. */
export const TASK_AUDIT_KINDS = ["task.create", "task.cancel", "task.result"] as const;
export type TaskAuditKind = (typeof TASK_AUDIT_KINDS)[number];
export type AuditKind = AuditEntry["kind"] | AdminAuditKind | KeyAuditKind | TaskAuditKind;
/** building_id de los eventos que no pertenecen a ningún servidor (login, logout, bloqueo). */
export const AUTH_AUDIT_BUILDING = "_auth";

export const AUDIT_KINDS: readonly AuditKind[] = [
  "terminal.open",
  "terminal.close",
  "command",
  "connector.register",
  "connector.revoke",
  "terminal.toggle",
  ...AUTH_AUDIT_KINDS,
  ...ADMIN_AUDIT_KINDS,
  ...KEY_AUDIT_KINDS,
  ...TASK_AUDIT_KINDS,
];

/** Lo que el llamador quiere registrar (el detalle va en claro hasta sellarse). */
export interface AuditInput {
  buildingId: string;
  sessionId: string | null;
  actor: string;
  kind: AuditKind;
  mode: TerminalMode | null;
  detail: string | null;
}

/** Versiones del AAD: 1 (filas previas a T10) y 2 (actual). */
export type AuditAadVersion = 1 | 2;
export const CURRENT_AAD_VERSION: AuditAadVersion = 2;

/** Fila tal como se guarda en D1 (audit_log). */
export interface AuditRecord {
  id: string;
  buildingId: string;
  sessionId: string | null;
  actor: string;
  kind: AuditKind;
  mode: TerminalMode | null;
  detailCiphertext: string | null;
  detailIv: string | null;
  createdAt: string;
  /** Versión del AAD con que se selló el detalle (columna aad_version; las filas previas = 1). */
  aadVersion: AuditAadVersion;
}

/** Texto que se sirve si el detalle no se puede descifrar (otra clave o fila manipulada). */
export const UNREADABLE_DETAIL = "⚠ detalle ilegible (clave distinta o registro manipulado)";
const MAX_DETAIL = 2000;
const MAX_ACTOR = 254;

/**
 * Datos asociados de AES-GCM: atan el cifrado a SU fila. v1 (legado): id, servidor, tipo y
 * hora. v2: además actor, sesión y modo, codificados como JSON (sin ambigüedad de separadores).
 * Una versión desconocida devuelve null: la fila no se abre.
 */
export function auditAad(
  record: Pick<AuditRecord, "id" | "buildingId" | "kind" | "createdAt" | "actor" | "sessionId" | "mode">,
  version: number,
): string | null {
  if (version === 1) return `agents-city/audit/v1|${record.id}|${record.buildingId}|${record.kind}|${record.createdAt}`;
  if (version === 2) {
    return `agents-city/audit/v2|${JSON.stringify([record.id, record.buildingId, record.kind, record.createdAt, record.actor, record.sessionId, record.mode])}`;
  }
  return null;
}

/**
 * Sella una entrada. Sin clave (`key` null) el detalle NO se guarda: se registra el hecho
 * (actor, tipo, hora) pero nunca texto en claro.
 */
export async function sealAuditRecord(key: CryptoKey | null, input: AuditInput, id: string, createdAt: string): Promise<AuditRecord> {
  const record: AuditRecord = {
    id,
    buildingId: input.buildingId,
    sessionId: input.sessionId,
    actor: input.actor.slice(0, MAX_ACTOR) || "desconocido",
    kind: input.kind,
    mode: input.mode,
    detailCiphertext: null,
    detailIv: null,
    createdAt,
    aadVersion: CURRENT_AAD_VERSION,
  };
  const aad = auditAad(record, record.aadVersion);
  if (key && input.detail !== null && aad !== null) {
    const sealed = await sealText(key, input.detail.slice(0, MAX_DETAIL), aad);
    record.detailCiphertext = sealed.ciphertext;
    record.detailIv = sealed.iv;
  }
  return record;
}

/** Fila de D1 → AuditEntry del protocolo, con el detalle descifrado. */
export async function openAuditRecord(key: CryptoKey, record: AuditRecord): Promise<AuditEntry> {
  let detail: string | null = null;
  if (record.detailCiphertext !== null && record.detailIv !== null) {
    const aad = auditAad(record, record.aadVersion);
    detail = aad === null ? UNREADABLE_DETAIL : ((await openText(key, { ciphertext: record.detailCiphertext, iv: record.detailIv }, aad)) ?? UNREADABLE_DETAIL);
  }
  return {
    id: record.id,
    buildingId: record.buildingId,
    sessionId: record.sessionId,
    actor: record.actor,
    // Los tipos de la Fase 5 aún no están en el contrato público de AuditEntry (lo amplía el padre).
    kind: record.kind as AuditEntry["kind"],
    mode: record.mode,
    detail,
    createdAt: record.createdAt,
  };
}
