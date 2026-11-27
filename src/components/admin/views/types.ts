// Contrato interno entre el contenedor de la vista y sus pestañas.
import type { ActionRequest } from "../../../lib/admin-api";

export interface TabActions {
  serverName: string;
  /** Hay una acción en curso en este servidor. */
  busy: boolean;
  /** Pide la acción y espera a que se registre; lanza si el Worker la rechaza (para los diálogos). */
  request: (request: ActionRequest) => Promise<void>;
  /** Igual, pero el error se muestra en la línea de error de la vista. */
  trigger: (request: ActionRequest) => void;
}
