// Compuerta del comando de arranque de la terminal con un agente: se escribe cuando el shell terminó de
// arrancar (su salida quedó quieta un momento), no en `term.ready`, porque lo tecleado antes del prompt se
// pierde (p. ej. tras un fastfetch en el .bashrc).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLaunchGate } from "../../src/lib/launch-gate";

describe("createLaunchGate", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("espera a que la salida del shell quede quieta antes de escribir, una sola vez", () => {
    const send = vi.fn();
    const gate = createLaunchGate(send, { quietMs: 500, maxWaitMs: 8000 });
    gate.start();
    gate.output();
    vi.advanceTimersByTime(400);
    gate.output();
    vi.advanceTimersByTime(400);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(send).toHaveBeenCalledTimes(1);
    gate.output();
    vi.advanceTimersByTime(10_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sin ninguna salida, escribe igual al cumplirse la espera máxima de silencio inicial", () => {
    const send = vi.fn();
    const gate = createLaunchGate(send, { quietMs: 500, maxWaitMs: 8000, firstOutputMs: 2000 });
    gate.start();
    vi.advanceTimersByTime(1999);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("si el shell no deja de escribir, escribe al llegar a la espera máxima", () => {
    const send = vi.fn();
    const gate = createLaunchGate(send, { quietMs: 500, maxWaitMs: 3000 });
    gate.start();
    for (let t = 0; t < 2900; t += 100) {
      gate.output();
      vi.advanceTimersByTime(100);
    }
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("la salida antes de start no cuenta y cancel evita escribir", () => {
    const send = vi.fn();
    const gate = createLaunchGate(send, { quietMs: 500, maxWaitMs: 3000 });
    gate.output();
    vi.advanceTimersByTime(5000);
    expect(send).not.toHaveBeenCalled();
    gate.start();
    gate.cancel();
    vi.advanceTimersByTime(5000);
    expect(send).not.toHaveBeenCalled();
  });
});
