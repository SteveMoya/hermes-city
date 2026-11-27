// Lista de sesiones cerradas (migración 0006). Una cookie de sesión es sin estado; para que cerrar
// sesión la invalide de verdad, el `sid` de la sesión cerrada se guarda hasta que la cookie caduca.
// El tipo de la base es estructural (no importa workers-types): así lo cargan las pruebas en Node.

export interface SessionStoreDb {
  prepare(sql: string): {
    bind(...params: Array<string | number>): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
}

/** Anota la sesión como cerrada hasta `exp` (s Unix) y poda las ya caducadas. Idempotente. */
export async function revokeSession(db: SessionStoreDb, sid: string, exp: number, nowMs: number): Promise<void> {
  await db.prepare("DELETE FROM revoked_sessions WHERE exp <= ?").bind(Math.floor(nowMs / 1000)).run();
  await db.prepare("INSERT INTO revoked_sessions (sid, exp) VALUES (?, ?) ON CONFLICT(sid) DO NOTHING").bind(sid, exp).run();
}

/** ¿Está cerrada esta sesión? Si no se puede comprobar, se trata como cerrada (falla cerrado). */
export async function isSessionRevoked(db: SessionStoreDb | undefined, sid: string): Promise<boolean> {
  if (!db) return true;
  try {
    const row = await db.prepare("SELECT sid FROM revoked_sessions WHERE sid = ?").bind(sid).first();
    return row !== null;
  } catch {
    return true;
  }
}
