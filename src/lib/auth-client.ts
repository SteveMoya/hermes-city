// Cliente de sesión de administrador (Fase 4): GET /api/auth/me, POST /api/auth/login y /logout.
// Misma cookie de origen (SameSite=Strict) y la cabecera X-AC-Client en lo que modifica estado.
import { ApiError, requestJson, type ApiOptions } from "./api-client";
import type { AuthState } from "./protocol";

export const INVALID_CREDENTIALS_MESSAGE = "Credenciales no válidas";
export const ADMIN_NOT_CONFIGURED_MESSAGE = "Administración no configurada";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Estado de sesión validado; cualquier forma dudosa cuenta como "no autenticado". */
export function parseAuthState(value: unknown): AuthState {
  if (!isRecord(value) || value["authenticated"] !== true) return { authenticated: false };
  const { username, expiresAt } = value;
  if (typeof username !== "string" || username.length === 0) return { authenticated: false };
  if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) return { authenticated: false };
  return { authenticated: true, username, expiresAt };
}

/** Mensaje en español de un fallo de login; Retry-After (segundos) se convierte en minutos. */
export function loginErrorMessage(status: number, retryAfter: string | null): string {
  if (status === 401) return INVALID_CREDENTIALS_MESSAGE;
  if (status === 503) return ADMIN_NOT_CONFIGURED_MESSAGE;
  if (status === 429) {
    const seconds = retryAfter === null ? Number.NaN : Number(retryAfter);
    if (!Number.isFinite(seconds) || seconds <= 0) return "Demasiados intentos. Prueba de nuevo más tarde";
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    return `Demasiados intentos. Prueba de nuevo en ${minutes} ${minutes === 1 ? "minuto" : "minutos"}`;
  }
  if (status === 0) return "Sin conexión con el servidor";
  return status >= 500 ? `Error del servidor (${status})` : `Solicitud rechazada (${status})`;
}

/** ¿Hay sesión? Un fallo de red o de servidor se trata como sesión ausente (vista pública). */
export async function fetchAuthState(options: ApiOptions = {}): Promise<AuthState> {
  try {
    return parseAuthState(await requestJson("GET", "/api/auth/me", undefined, options));
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return { authenticated: false };
  }
}

/** Inicia sesión. Lanza ApiError con el mensaje listo para mostrar (sin distinguir usuario/contraseña). */
export async function login(username: string, password: string, options: ApiOptions = {}): Promise<AuthState> {
  const data = await requestJson("POST", "/api/auth/login", { username, password }, options, {
    errorMessage: (status, headers) => loginErrorMessage(status, headers.get("retry-after")),
  });
  const state = parseAuthState(data);
  if (!state.authenticated) throw new ApiError(INVALID_CREDENTIALS_MESSAGE, 401);
  return state;
}

/** Cierra la sesión. Nunca lanza: si la red falla, la cookie caducará sola y la UI ya vuelve a público. */
export async function logout(options: ApiOptions = {}): Promise<void> {
  try {
    await requestJson("POST", "/api/auth/logout", undefined, options);
  } catch {
    // Sin respuesta: se sigue adelante (el cierre local es lo que importa a la interfaz).
  }
}
