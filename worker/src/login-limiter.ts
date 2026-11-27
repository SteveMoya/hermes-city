// Límite de intentos de login (Fase 4): 5 fallos / 15 min por IP, en D1 (tabla login_attempts,
// migración 0005). Ventana fija desde el primer fallo. Solo se guarda el HMAC de la IP.
// Se consulta ANTES de mirar la contraseña: una IP bloqueada no puede saber si acertó.
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60_000;

export interface FailureResult {
  failures: number;
  /** true si ESTE fallo es el que bloquea la IP. */
  justLocked: boolean;
}

export class LoginLimiter {
  constructor(private readonly db: D1Database) {}

  /** Segundos que faltan para poder reintentar, o 0 si la IP no está bloqueada. */
  async retryAfterSec(ipHash: string, nowMs: number): Promise<number> {
    const row = await this.db
      .prepare("SELECT window_start, failures FROM login_attempts WHERE ip_hash = ?")
      .bind(ipHash)
      .first<{ window_start: number; failures: number }>();
    if (!row || row.failures < LOGIN_MAX_FAILURES) return 0;
    const remainingMs = row.window_start + LOGIN_WINDOW_MS - nowMs;
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }

  /** Cuenta un fallo (reinicia la ventana si caducó) y poda las filas viejas. */
  async recordFailure(ipHash: string, nowMs: number): Promise<FailureResult> {
    await this.db.prepare("DELETE FROM login_attempts WHERE window_start + ? <= ?").bind(LOGIN_WINDOW_MS, nowMs).run();
    const result = await this.db
      .prepare(
        `INSERT INTO login_attempts (ip_hash, window_start, failures) VALUES (?, ?, 1)
         ON CONFLICT(ip_hash) DO UPDATE SET
           failures = CASE WHEN window_start + ? <= ? THEN 1 ELSE failures + 1 END,
           window_start = CASE WHEN window_start + ? <= ? THEN ? ELSE window_start END
         RETURNING failures`,
      )
      .bind(ipHash, nowMs, LOGIN_WINDOW_MS, nowMs, LOGIN_WINDOW_MS, nowMs, nowMs)
      .all<{ failures: number }>();
    const failures = result.results[0]?.failures ?? 1;
    return { failures, justLocked: failures === LOGIN_MAX_FAILURES };
  }

  /** Un acierto reinicia el contador de esa IP. */
  async reset(ipHash: string): Promise<void> {
    await this.db.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").bind(ipHash).run();
  }
}
