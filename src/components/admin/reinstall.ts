// «Reinstalar» desde el panel: pasa a permisos gestionados un servidor instalado con una versión anterior.
// Si su connector aún no sabe hacerlo, antes se actualiza y se espera a que vuelva. Sin React: la vista
// individual y el lote usan la misma función.
import { getServerAdmin, pollAction, requestAction, requestReinstall } from "../../lib/admin-api";
import type { ServerCapabilities } from "../../lib/admin-protocol";
import { ApiError } from "../../lib/api-client";
import { outcomeOfRecord } from "./connectors-model";

export type ReinstallStep = "checking" | "updating" | "waiting" | "restarting";

export const REINSTALL_STEP_TEXT: Record<ReinstallStep, string> = {
  checking: "Comprobando el servidor…",
  updating: "Instalando la última versión firmada…",
  waiting: "Esperando a que el servidor vuelva con la versión nueva…",
  restarting: "Reiniciando el connector…",
};

const RETRY_MS = 4_000;
/** Vuelta tras actualizar: 5 s hasta el reinicio más la reconexión. */
const WAIT_TRIES = 30;
/** Reinicio, 12 s de vigilancia y, si hace falta, la vuelta atrás. */
const CONFIRM_TRIES = 20;

export interface ReinstallApi {
  getServerAdmin: typeof getServerAdmin;
  pollAction: typeof pollAction;
  requestAction: typeof requestAction;
  requestReinstall: typeof requestReinstall;
}

export interface ReinstallOptions {
  signal: AbortSignal;
  onStep?: (step: ReinstallStep) => void;
  api?: ReinstallApi;
  sleep?: (ms: number) => Promise<void>;
}

/** Con la contraseña mal o demasiados intentos no se sigue con otros servidores: cada uno gastaría un intento. */
export function stopsBatch(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 429);
}

/** Mientras reinicia es normal que no esté en línea (409) o que la consulta falle. */
function isTransient(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 0 || error.status === 409 || error.status >= 500);
}

export async function reinstallServer(server: { id: string; name: string }, password: string, options: ReinstallOptions): Promise<ServerCapabilities> {
  const { signal, onStep } = options;
  const api = options.api ?? { getServerAdmin, pollAction, requestAction, requestReinstall };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pause = async (): Promise<void> => {
    await sleep(RETRY_MS);
    if (signal.aborted) throw new DOMException("Seguimiento cancelado", "AbortError");
  };
  // Sin contraseña (Cloudflare Access) el campo no se envía.
  const request = { confirm: server.name, ...(password === "" ? {} : { password }) };

  onStep?.("checking");
  // Primero la contraseña: si está mal, no se llega a actualizar nada.
  let status = await api.requestReinstall(server.id, request, { signal });
  if (status === "update-required") {
    onStep?.("updating");
    const record = await api.requestAction(server.id, { action: "connector.update", confirm: server.name }, { signal });
    const outcome = outcomeOfRecord(await api.pollAction(server.id, record.id, { signal }));
    if (outcome.status === "error") throw new Error(outcome.message);
    onStep?.("waiting");
    let last: unknown = null;
    for (let i = 0; i < WAIT_TRIES && status === "update-required"; i++) {
      await pause();
      try {
        status = await api.requestReinstall(server.id, request, { signal });
        last = null;
      } catch (error) {
        if (!isTransient(error)) throw error;
        last = error;
      }
    }
    if (status === "update-required") {
      throw last instanceof Error ? last : new Error("El servidor se actualizó, pero no volvió con la versión nueva. Inténtalo de nuevo en unos minutos.");
    }
  }

  onStep?.("restarting");
  for (let i = 0; i < CONFIRM_TRIES; i++) {
    await pause();
    try {
      const { capabilities } = await api.getServerAdmin(server.id, { signal });
      if (capabilities.managed) return capabilities;
    } catch (error) {
      if (!isTransient(error)) throw error;
    }
  }
  throw new Error("El servidor no confirmó el cambio. Si el connector no arrancó, ha vuelto a la configuración anterior.");
}
