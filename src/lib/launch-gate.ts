/**
 * Compuerta del comando de arranque de la terminal con un agente. Lo tecleado antes de que el shell muestre su
 * prompt se pierde (un fastfetch o un prompt que limpia la entrada en el .bashrc), así que el comando se escribe
 * cuando la salida del shell queda quieta `quietMs`; si no llega salida en `firstOutputMs`, o el shell no deja de
 * escribir en `maxWaitMs`, se escribe igual. Se escribe una sola vez.
 */
export interface LaunchGateOptions {
  quietMs?: number;
  firstOutputMs?: number;
  maxWaitMs?: number;
}

export interface LaunchGate {
  /** La sesión está lista (`term.ready`): empieza a esperar. */
  start(): void;
  /** Llegó salida del shell. */
  output(): void;
  /** La sesión se cerró: no se escribe nada. */
  cancel(): void;
}

export function createLaunchGate(send: () => void, options: LaunchGateOptions = {}): LaunchGate {
  const quietMs = options.quietMs ?? 600;
  const firstOutputMs = options.firstOutputMs ?? 2500;
  const maxWaitMs = options.maxWaitMs ?? 8000;
  let state: "idle" | "waiting" | "done" = "idle";
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;

  const clear = (): void => {
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
    quietTimer = undefined;
    maxTimer = undefined;
  };
  const fire = (): void => {
    if (state !== "waiting") return;
    state = "done";
    clear();
    send();
  };

  return {
    start() {
      if (state !== "idle") return;
      state = "waiting";
      quietTimer = setTimeout(fire, firstOutputMs);
      maxTimer = setTimeout(fire, maxWaitMs);
    },
    output() {
      if (state !== "waiting") return;
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      quietTimer = setTimeout(fire, quietMs);
    },
    cancel() {
      state = "done";
      clear();
    },
  };
}
