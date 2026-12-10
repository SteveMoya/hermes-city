// Reglas puras del desplazamiento de la terminal (src/lib/terminal-client.ts): pegado al final,
// arrastre táctil convertido en líneas, teclas de historial y caja del viewport visual.
import { describe, expect, it } from "vitest";
import {
  isAtBottom,
  scrollKeyAction,
  terminalViewportBox,
  touchScrollStep,
} from "../../src/lib/terminal-client";

describe("isAtBottom: ¿la vista sigue pegada al final?", () => {
  it("al final (o sin historial) sigue pegada; si el usuario subió, ya no", () => {
    expect(isAtBottom(0, 0)).toBe(true);
    expect(isAtBottom(180, 180)).toBe(true);
    expect(isAtBottom(179, 180)).toBe(false);
    expect(isAtBottom(0, 180)).toBe(false);
  });

  it("valores no finitos no bloquean el seguimiento de la salida", () => {
    expect(isAtBottom(Number.NaN, 10)).toBe(true);
    expect(isAtBottom(5, Number.POSITIVE_INFINITY)).toBe(true);
  });
});

describe("touchScrollStep: píxeles de arrastre → líneas enteras", () => {
  it("acumula el resto hasta completar una fila y conserva lo que sobra", () => {
    // Fila de 16 px: 10 px no mueven nada; con 10 más se completa una línea y sobran 4.
    const first = touchScrollStep(0, 10, 16);
    expect(first).toEqual({ lines: 0, restPx: 10 });
    const second = touchScrollStep(first.restPx, 10, 16);
    expect(second).toEqual({ lines: 1, restPx: 4 });
  });

  it("un arrastre largo mueve varias líneas de una vez", () => {
    expect(touchScrollStep(0, 50, 16)).toEqual({ lines: 3, restPx: 2 });
  });

  it("el sentido contrario da líneas negativas (hacia el historial) y resto negativo", () => {
    expect(touchScrollStep(0, -40, 16)).toEqual({ lines: -2, restPx: -8 });
    // Cambiar de sentido consume primero el resto acumulado.
    expect(touchScrollStep(-8, 24, 16)).toEqual({ lines: 1, restPx: 0 });
  });

  it("sin alto de fila válido no desplaza ni acumula", () => {
    for (const rowHeight of [0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(touchScrollStep(3, 100, rowHeight)).toEqual({ lines: 0, restPx: 0 });
    }
    expect(touchScrollStep(0, Number.NaN, 16)).toEqual({ lines: 0, restPx: 0 });
  });
});

describe("scrollKeyAction: teclas que recorren el historial", () => {
  it("RePág/AvPág avanzan una página menos una fila de contexto", () => {
    expect(scrollKeyAction("PageUp", 24)).toEqual({ kind: "lines", amount: -23 });
    expect(scrollKeyAction("PageDown", 24)).toEqual({ kind: "lines", amount: 23 });
  });

  it("con una terminal de una sola fila la página sigue moviendo una línea", () => {
    expect(scrollKeyAction("PageUp", 1)).toEqual({ kind: "lines", amount: -1 });
    expect(scrollKeyAction("PageDown", Number.NaN)).toEqual({ kind: "lines", amount: 1 });
  });

  it("las flechas mueven una línea; Inicio y Fin van a los extremos", () => {
    expect(scrollKeyAction("ArrowUp", 24)).toEqual({ kind: "lines", amount: -1 });
    expect(scrollKeyAction("ArrowDown", 24)).toEqual({ kind: "lines", amount: 1 });
    expect(scrollKeyAction("Home", 24)).toEqual({ kind: "top" });
    expect(scrollKeyAction("End", 24)).toEqual({ kind: "bottom" });
  });

  it("otras teclas y las combinaciones con Ctrl/Alt/Meta no se tocan", () => {
    expect(scrollKeyAction("Tab", 24)).toBeNull();
    expect(scrollKeyAction("Escape", 24)).toBeNull();
    expect(scrollKeyAction("a", 24)).toBeNull();
    expect(scrollKeyAction("PageUp", 24, { ctrlKey: true })).toBeNull();
    expect(scrollKeyAction("ArrowUp", 24, { altKey: true })).toBeNull();
    expect(scrollKeyAction("Home", 24, { metaKey: true })).toBeNull();
  });
});

describe("terminalViewportBox: zona visible con el teclado virtual abierto", () => {
  it("redondea el alto y el desplazamiento del viewport visual", () => {
    expect(terminalViewportBox({ height: 512.4, offsetTop: 0 })).toEqual({ height: 512, top: 0 });
    expect(terminalViewportBox({ height: 480, offsetTop: 31.6 })).toEqual({ height: 480, top: 32 });
  });

  it("con zoom de pellizco no se usa: el viewport visual encoge por el zoom, no por el teclado", () => {
    expect(terminalViewportBox({ height: 300, offsetTop: 120, scale: 2 })).toBeNull();
    expect(terminalViewportBox({ height: 600, offsetTop: 0, scale: 1 })).toEqual({ height: 600, top: 0 });
    // Los navegadores no siempre dan un 1 exacto.
    expect(terminalViewportBox({ height: 600, offsetTop: 0, scale: 1.004 })).toEqual({ height: 600, top: 0 });
  });

  it("sin viewport visual o con medidas inválidas devuelve null (manda el CSS con dvh)", () => {
    expect(terminalViewportBox(null)).toBeNull();
    expect(terminalViewportBox(undefined)).toBeNull();
    expect(terminalViewportBox({ height: 0, offsetTop: 0 })).toBeNull();
    expect(terminalViewportBox({ height: Number.NaN, offsetTop: 0 })).toBeNull();
    // Un desplazamiento negativo o no finito se trata como 0.
    expect(terminalViewportBox({ height: 600, offsetTop: -5 })).toEqual({ height: 600, top: 0 });
    expect(terminalViewportBox({ height: 600, offsetTop: Number.NaN })).toEqual({ height: 600, top: 0 });
  });
});
