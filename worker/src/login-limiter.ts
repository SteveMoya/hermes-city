// Límite de intentos de login (Fase 4): 5 intentos / 15 min por IP, en D1 (tabla login_attempts,
// migración 0005). Ventana fija desde el primer intento. Solo se guarda el HMAC de la IP.
//
// El intento se RESERVA antes de mirar la contraseña, con un único INSERT … ON CONFLICT … RETURNING
// (atómico en D1): peticiones en paralelo reciben cada una un número de intento distinto, así que
// una ráfaga no puede desbordar el límite (T18: con "consultar y luego contar" 50 intentos
// simultáneos dejaban pasar 28). Además, una IP bloqueada nunca llega a comprobar la contraseña.
// Un acierto borra la fila (reinicia el contador).
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60_000;

export interface Reservation {
  /** true si este intento puede comprobar la contraseña (intento 1…5 de la ventana). */
  allowed: boolean;
  /** Número de intento dentro de la ventana (se satura en MAX + 1). */
  attempt: number;
  /** true si, de fallar, ESTE intento es el que bloquea la IP (el quinto). */
  lastAllowed: boolean;
  /** Segundos que faltan para poder reintentar (0 si allowed). */
  retryAfterSec: number;
}

export class LoginLimiter {
  constructor(private readonly db: D1Database) {}

  /** Reserva un intento para esta IP (reinicia la ventana si caducó) y poda las filas viejas. */
  async reserve(ipHash: string, nowMs: number): Promise<Reservation> {
    await this.db.prepare("DELETE FROM login_attempts WHERE window_start + ? <= ?").bind(LOGIN_WINDOW_MS, nowMs).run();
    const result = await this.db
      .prepare(
        `INSERT INTO login_attempts (ip_hash, window_start, failures) VALUES (?1, ?2, 1)
         ON CONFLICT(ip_hash) DO UPDATE SET
           failures = CASE WHEN window_start + ?3 <= ?2 THEN 1 ELSE MIN(failures + 1, ?4) END,
           window_start = CASE WHEN window_start + ?3 <= ?2 THEN ?2 ELSE window_start END
         RETURNING failures, window_start`,
      )
      .bind(ipHash, nowMs, LOGIN_WINDOW_MS, LOGIN_MAX_FAILURES + 1)
      .all<{ failures: number; window_start: number }>();
    const row = result.results[0];
    const attempt = row?.failures ?? 1;
    const windowStart = row?.window_start ?? nowMs;
    const allowed = attempt <= LOGIN_MAX_FAILURES;
    const remainingMs = windowStart + LOGIN_WINDOW_MS - nowMs;
    return {
      allowed,
      attempt,
      lastAllowed: attempt === LOGIN_MAX_FAILURES,
      retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil(remainingMs / 1000)),
    };
  }

  /** Un acierto reinicia el contador de esa IP. */
  async reset(ipHash: string): Promise<void> {
    await this.db.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").bind(ipHash).run();
  }
}
