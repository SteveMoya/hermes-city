// Limitador de ventana fija EN MEMORIA DEL ISOLATE (fase 10). Se usa para el límite de peticiones
// por clave de agente y para acotar cuántos rechazos se auditan.
//
// Por qué en el isolate y no en el Durable Object ni en D1: contar en el objeto obligaría a una
// llamada extra al objeto por petición (duplica las peticiones facturadas del plan gratuito) y
// contar en D1 gastaría una escritura por petición. Consecuencia aceptada: el contador se reinicia
// cuando el isolate se recicla y, si la plataforma reparte el tráfico entre varios isolates, cada
// uno lleva su cuenta (el límite efectivo es por isolate). Sirve para frenar un agente en bucle, no
// como cuota exacta.
import { AGENT_KEY_RATE_LIMIT_PER_MINUTE } from "../../src/lib/keys-protocol";

export type LimiterResult = { ok: true } | { ok: false; retryAfterSeconds: number };

export class FixedWindowLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    /** Tope de claves recordadas: el mapa nunca crece sin límite. */
    readonly maxEntries: number,
  ) {}

  get size(): number {
    return this.windows.size;
  }

  /** Cuenta un intento de `id`. Con el cupo agotado indica cuántos segundos faltan para la ventana siguiente. */
  take(id: string, now: number): LimiterResult {
    const current = this.windows.get(id);
    if (current && now - current.start < this.windowMs) {
      if (current.count >= this.limit) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((current.start + this.windowMs - now) / 1000)) };
      current.count += 1;
      return { ok: true };
    }
    if (!current && this.windows.size >= this.maxEntries) this.evict(now);
    // Se borra antes de insertar para que el orden del mapa sea el de la última ventana abierta.
    this.windows.delete(id);
    this.windows.set(id, { start: now, count: 1 });
    return { ok: true };
  }

  /** Poda las ventanas caducadas; si aun así no cabe, desaloja la más antigua. */
  private evict(now: number): void {
    for (const [id, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(id);
    }
    while (this.windows.size >= this.maxEntries) {
      const oldest = this.windows.keys().next();
      if (oldest.done) break;
      this.windows.delete(oldest.value);
    }
  }

  reset(): void {
    this.windows.clear();
  }
}

const MINUTE_MS = 60_000;

/** Peticiones por clave y minuto (por id de clave ya autenticada). */
export const keyRequestLimiter = new FixedWindowLimiter(AGENT_KEY_RATE_LIMIT_PER_MINUTE, MINUTE_MS, 2048);

/** Rechazos auditados de una clave CONOCIDA: uno por clave y motivo cada minuto. */
export const keyRejectAuditLimiter = new FixedWindowLimiter(1, MINUTE_MS, 2048);

/**
 * Rechazos auditados de secretos DESCONOCIDOS: tope global por minuto. Quien no tiene una clave no
 * puede convertir cada petición en una escritura de D1.
 */
export const unknownKeyRejectAuditLimiter = new FixedWindowLimiter(10, MINUTE_MS, 1);
