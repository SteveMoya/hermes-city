// Escritura de una entrada de auditoría (compartida por el Worker y las rutas de sesión).
// Sin AES_KEY se registra el hecho (actor, tipo, hora) pero no el detalle.
import { sealAuditRecord, type AuditInput } from "./audit";
import { D1ConnectorRepository } from "./connector-db";
import { importAuditKey } from "./crypto";

export async function writeAuditEntry(env: { DB: D1Database; AES_KEY?: string | undefined }, input: AuditInput): Promise<void> {
  const key = await importAuditKey(env.AES_KEY);
  const record = await sealAuditRecord(key.ok ? key.key : null, input, crypto.randomUUID(), new Date().toISOString());
  await new D1ConnectorRepository(env.DB).insertAudit(record);
}
