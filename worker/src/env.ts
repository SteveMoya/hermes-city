// Bindings y variables del Worker (ver worker/wrangler.toml). Sin secretos en el repo.
import type { WorldRoom } from "./world-do";

export interface Env {
  DB: D1Database;
  WORLD_ROOM: DurableObjectNamespace<WorldRoom>;
  /** Mundo servido por este despliegue (un WorldRoom por mundo: idFromName(WORLD_ID)). */
  WORLD_ID: string;
  /** Equipo de Cloudflare Access, p. ej. "steve.cloudflareaccess.com". Vacío = sin Access. */
  ACCESS_TEAM_DOMAIN: string;
  /** Audiencia (AUD tag) de la aplicación de Access. */
  ACCESS_AUD: string;
  /** "true" solo en worker/.dev.vars (local). Cualquier otro valor = desactivado. */
  DEV_AUTH_BYPASS?: string;
  /**
   * Secreto (Worker Secrets / .dev.vars): 32 bytes en base64 para AES-GCM de la auditoría.
   * Sin él, las rutas de terminal responden 503 (fallan cerradas).
   */
  AES_KEY?: string;
}
