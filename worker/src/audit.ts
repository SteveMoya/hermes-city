// Auditoría (RF-34, IMPLEMENTATION §3 Fase 3): cada apertura/cierre de terminal, cada comando
// de solo lectura, cada línea tecleada en la PTY, el alta, la revocación y el cambio de modo
// quedan registrados con actor y hora. El DETALLE (comando o línea) se guarda cifrado con
// AES-GCM; actor, tipo y hora quedan en claro para poder filtrar.
// Módulo PURO: la escritura en D1 vive en connector-db.ts.
import type { AuditEntry, TerminalMode } from "../../src/lib/protocol";
import { openText, sealText } from "./crypto";

export type AuditKind = AuditEntry["kind"];

export const AUDIT_KINDS: readonly AuditKind[] = [
  "terminal.open",
  "terminal.close",
  "command",
  "connector.register",
  "connector.revoke",
  "terminal.toggle",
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
}

/** Texto que se sirve si el detalle no se puede descifrar (otra clave o fila manipulada). */
export const UNREADABLE_DETAIL = "⚠ detalle ilegible (clave distinta o registro manipulado)";
const MAX_DETAIL = 2000;
const MAX_ACTOR = 254;

/** Datos asociados de AES-GCM: atan el cifrado a SU fila (id, servidor, tipo y hora). */
export function auditAad(record: Pick<AuditRecord, "id" | "buildingId" | "kind" | "createdAt">): string {
  return `agents-city/audit/v1|${record.id}|${record.buildingId}|${record.kind}|${record.createdAt}`;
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
  };
  if (key && input.detail !== null) {
    const sealed = await sealText(key, input.detail.slice(0, MAX_DETAIL), auditAad(record));
    record.detailCiphertext = sealed.ciphertext;
    record.detailIv = sealed.iv;
  }
  return record;
}

/** Fila de D1 → AuditEntry del protocolo, con el detalle descifrado. */
export async function openAuditRecord(key: CryptoKey, record: AuditRecord): Promise<AuditEntry> {
  let detail: string | null = null;
  if (record.detailCiphertext !== null && record.detailIv !== null) {
    detail = (await openText(key, { ciphertext: record.detailCiphertext, iv: record.detailIv }, auditAad(record))) ?? UNREADABLE_DETAIL;
  }
  return {
    id: record.id,
    buildingId: record.buildingId,
    sessionId: record.sessionId,
    actor: record.actor,
    kind: record.kind,
    mode: record.mode,
    detail,
    createdAt: record.createdAt,
  };
}
