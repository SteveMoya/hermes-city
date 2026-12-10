import { expect, test, type CDPSession, type Locator, type Page } from "@playwright/test";
import { installMockApi, makeBuilding, type MockApi } from "./helpers/mock-api";
import { installTerminalMock, type TerminalMock } from "./helpers/terminal-mock";

// T20: la salida de la terminal se puede recorrer (rueda, arrastre táctil, teclado) en los dos
// modos y el diálogo se ajusta a la pantalla del móvil. API y WebSocket simulados: sin Worker.

const AT = "2026-11-26T12:00:00.000Z";
/** Carpeta opcional para capturas de revisión (fuera del repo). */
const SHOTS = process.env["TERMINAL_SHOTS"];

interface ScrollState {
  viewportY: number;
  baseY: number;
  atBottom: boolean;
}

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));
  return errors;
}

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

// Dos modos por prueba sobre la escena 3D con SwiftShader: bajo carga, 120 s se quedan justos.
// Además, cada captura de la escena puede tardar decenas de segundos.
test.beforeEach(() => {
  test.setTimeout(SHOTS ? 420_000 : 240_000);
});

async function openCity(page: Page): Promise<{ api: MockApi; term: TerminalMock }> {
  const api = await installMockApi(page, {
    authed: true,
    buildings: [makeBuilding(1, { connector: { id: "c-1", status: "online" } })],
  });
  const term = await installTerminalMock(page);
  await page.goto("/?source=api");
  // El montaje de la escena con SwiftShader es lo caro: bajo carga supera los 30 s.
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 60_000 });
  await page.getByTestId("building-card").first().click();
  await expect(page.getByTestId("connector-panel")).toBeVisible();
  return { api, term };
}

async function openReadonly(page: Page): Promise<void> {
  await page.getByTestId("open-terminal").click();
  await expect(page.getByTestId("terminal-dialog")).toHaveAttribute("data-phase", "ready");
}

/** Habilita la terminal completa (llega por el WebSocket de administración) y la abre. */
async function openPty(page: Page, api: MockApi, term: TerminalMock): Promise<void> {
  api.pushToAdminSockets({
    type: "connector.status",
    buildingId: "srv-1",
    connector: { id: "c-1", status: "online", version: "0.4.0", hostname: "vps-demo.example", lastHeartbeatAt: AT, terminalEnabled: true },
    at: AT,
  });
  await page.getByTestId("open-terminal-pty").click();
  await page.getByTestId("terminal-pty-checkbox").check();
  await page.getByTestId("terminal-pty-open").click();
  await expect(page.getByTestId("terminal-dialog")).toHaveAttribute("data-phase", "ready");
  // Al desaparecer la confirmación la salida crece y xterm se reajusta. Con SwiftShader ese
  // fotograma puede tardar: sin esperarlo, el historial se mediría a medias. El tamaño ajustado
  // llega al servidor en `term.resize` o, si el ajuste ocurrió antes de abrir la sesión, ya dentro
  // de `term.open`: se espera al estado (salida llena y servidor al día), no a un mensaje concreto.
  await expect
    .poll(
      async () => {
        const fit = await fitState(page);
        return fit.rows > 0 && fit.freeRows < 2 && sessionSize(term).rows === fit.rows;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
}

/**
 * Tamaño que conoce el servidor: el del último `term.open` o `term.resize`. El cliente solo manda
 * `term.resize` si el tamaño cambió DESPUÉS de abrir la sesión; cuando xterm se ajusta antes, el
 * tamaño definitivo viaja en `term.open` y no hay ningún `term.resize`.
 */
function sessionSize(term: TerminalMock): { cols: number; rows: number } {
  const last = term.received.filter((m) => m["type"] === "term.open" || m["type"] === "term.resize").at(-1);
  return { cols: Number(last?.["cols"] ?? 0), rows: Number(last?.["rows"] ?? 0) };
}

/** Filas que pinta xterm y cuántas más cabrían en la salida (0 o 1 cuando ya se ajustó). */
async function fitState(page: Page): Promise<{ rows: number; freeRows: number }> {
  return output(page).evaluate((el) => {
    const rows = el.querySelectorAll(".xterm-rows > div");
    const cell = rows[0]?.getBoundingClientRect().height ?? 0;
    if (rows.length === 0 || cell === 0) return { rows: 0, freeRows: Number.POSITIVE_INFINITY };
    const style = getComputedStyle(el);
    const inner = el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return { rows: rows.length, freeRows: Math.floor((inner - rows.length * cell) / cell) };
  });
}

function output(page: Page): Locator {
  return page.getByTestId("terminal-output");
}

async function scrollState(page: Page): Promise<ScrollState> {
  return output(page).evaluate((el) => {
    const data = (el as HTMLElement).dataset;
    return {
      viewportY: Number(data["viewportY"]),
      baseY: Number(data["baseY"]),
      atBottom: data["atBottom"] === "true",
    };
  });
}

/**
 * Espera a que el historial tenga al menos `lines` líneas por encima de la pantalla y a que
 * deje de crecer (xterm procesa una escritura grande por trozos).
 */
async function waitForHistory(page: Page, lines: number): Promise<ScrollState> {
  let previous = -1;
  await expect
    .poll(
      async () => {
        const { baseY } = await scrollState(page);
        const settled = baseY >= lines && baseY === previous;
        previous = baseY;
        return settled;
      },
      { timeout: 15_000, intervals: [300] },
    )
    .toBe(true);
  return scrollState(page);
}

async function outputCenter(page: Page): Promise<{ x: number; y: number; height: number }> {
  const box = await output(page).boundingBox();
  if (!box) throw new Error("La salida de la terminal no tiene caja");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, height: box.height };
}

/** Arrastre táctil real (CDP): `dy` > 0 baja el dedo, es decir, sube hacia el historial. */
async function touchDrag(cdp: CDPSession, from: { x: number; y: number }, dy: number): Promise<void> {
  const steps = 10;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x, y: from.y }] });
  for (let i = 1; i <= steps; i++) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: from.x, y: from.y + (dy * i) / steps }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

/** El diálogo cabe en la pantalla y la página no desborda en horizontal. */
async function expectFitsViewport(page: Page): Promise<void> {
  const layout = await page.evaluate(() => {
    const rect = (id: string) => {
      const el = document.querySelector(`[data-testid='${id}']`);
      if (!el) return null;
      const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
      return { left, top, right, bottom, width, height };
    };
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      dialog: rect("terminal-dialog"),
      close: rect("terminal-close"),
      output: rect("terminal-output"),
    };
  });
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth);
  for (const box of [layout.dialog, layout.close, layout.output]) {
    expect(box).not.toBeNull();
    expect(box?.left ?? -1).toBeGreaterThanOrEqual(0);
    expect(box?.top ?? -1).toBeGreaterThanOrEqual(0);
    expect(box?.right ?? Infinity).toBeLessThanOrEqual(layout.innerWidth + 0.5);
    expect(box?.bottom ?? Infinity).toBeLessThanOrEqual(layout.innerHeight + 0.5);
  }
}

async function heightOf(locator: Locator): Promise<number> {
  return (await locator.boundingBox())?.height ?? 0;
}

test.describe("escritorio 1440×900", () => {
  test("solo lectura y PTY: rueda y teclado recorren el historial; la salida nueva no arrastra", async ({ page }) => {
    const errors = trackErrors(page);
    const { api, term } = await openCity(page);

    // --- Solo lectura ---
    await openReadonly(page);
    await page.getByTestId("terminal-command-button").first().click();
    const full = await waitForHistory(page, 150);
    expect(full.atBottom).toBe(true);
    expect(full.viewportY).toBe(full.baseY);
    await expect(page.getByTestId("terminal-scroll-bottom")).toHaveCount(0);
    await shot(page, "despues-escritorio-readonly");

    // Rueda hacia arriba: la vista sube y deja de estar pegada al final.
    const center = await outputCenter(page);
    await page.mouse.move(center.x, center.y);
    await page.mouse.wheel(0, -600);
    await expect.poll(async () => (await scrollState(page)).viewportY).toBeLessThan(full.baseY);
    await page.waitForTimeout(400); // fin del desplazamiento suave de xterm
    const up = await scrollState(page);
    expect(up.atBottom).toBe(false);
    await expect(page.getByTestId("terminal-scroll-bottom")).toBeVisible();

    // Llega salida nueva: el historial crece, pero la vista NO se mueve.
    term.outputLines(20, "nueva");
    await expect.poll(async () => (await scrollState(page)).baseY).toBe(full.baseY + 20);
    const held = await scrollState(page);
    expect(held.viewportY).toBe(up.viewportY);
    expect(held.atBottom).toBe(false);

    // Teclado sobre la salida: RePág sube una página, Inicio va al principio y Fin al final.
    await page.getByTestId("terminal-output-region").focus();
    await page.keyboard.press("PageUp");
    await expect.poll(async () => (await scrollState(page)).viewportY).toBeLessThan(held.viewportY);
    await page.keyboard.press("Home");
    await expect.poll(async () => (await scrollState(page)).viewportY).toBe(0);
    await page.keyboard.press("End");
    await expect.poll(async () => (await scrollState(page)).atBottom).toBe(true);
    await expect(page.getByTestId("terminal-scroll-bottom")).toHaveCount(0);

    // Pegada al final, la salida nueva sí se sigue.
    term.outputLines(5, "final");
    await expect.poll(async () => (await scrollState(page)).baseY).toBe(full.baseY + 25);
    const followed = await scrollState(page);
    expect(followed.viewportY).toBe(followed.baseY);
    expect(followed.atBottom).toBe(true);

    // El botón «Ir al final» devuelve la vista tras subir.
    await page.keyboard.press("PageUp");
    await page.getByTestId("terminal-scroll-bottom").click();
    await expect.poll(async () => (await scrollState(page)).atBottom).toBe(true);

    // --- PTY ---
    await page.getByTestId("terminal-close").click();
    await expect(page.getByTestId("terminal-dialog")).toHaveCount(0);
    await openPty(page, api, term);
    term.outputLines(200, "pty");
    const ptyFull = await waitForHistory(page, 150);
    expect(ptyFull.atBottom).toBe(true);

    const ptyCenter = await outputCenter(page);
    await page.mouse.move(ptyCenter.x, ptyCenter.y);
    await page.mouse.wheel(0, -600);
    await expect.poll(async () => (await scrollState(page)).viewportY).toBeLessThan(ptyFull.baseY);
    await page.waitForTimeout(400);
    const ptyUp = await scrollState(page);
    term.outputLines(10, "pty-nueva");
    await expect.poll(async () => (await scrollState(page)).baseY).toBe(ptyFull.baseY + 10);
    expect((await scrollState(page)).viewportY).toBe(ptyUp.viewportY);
    await shot(page, "despues-escritorio-pty-historial");

    await page.getByTestId("terminal-scroll-bottom").click();
    await expect.poll(async () => (await scrollState(page)).atBottom).toBe(true);
    // En el PTY las flechas son del shell: el historial se recorre con Mayús+RePág.
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("Shift+PageUp");
    await expect.poll(async () => (await scrollState(page)).atBottom).toBe(false);

    expect(errors).toEqual([]);
  });
});

test.describe("móvil 390×844", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("el diálogo cabe en pantalla y el arrastre táctil recorre el historial en los dos modos", async ({ page }) => {
    const errors = trackErrors(page);
    const { api, term } = await openCity(page);
    const cdp = await page.context().newCDPSession(page);

    // --- Solo lectura ---
    await openReadonly(page);
    await expectFitsViewport(page);
    // Objetivos táctiles de al menos 40 px.
    for (const id of ["terminal-close", "terminal-run", "terminal-command-input"]) {
      expect(await heightOf(page.getByTestId(id))).toBeGreaterThanOrEqual(40);
    }
    expect(await heightOf(page.getByTestId("terminal-command-button").first())).toBeGreaterThanOrEqual(40);
    // La salida se queda con el alto disponible: más de un tercio de la pantalla.
    expect(await heightOf(output(page))).toBeGreaterThanOrEqual(300);
    // xterm se reajustó al ancho del móvil: menos columnas que las 80 por defecto.
    await expect.poll(() => sessionSize(term).cols).toBeLessThan(80);
    expect(sessionSize(term).cols).toBeGreaterThan(20);

    await page.getByTestId("terminal-command-button").first().tap();
    const full = await waitForHistory(page, 150);
    expect(full.atBottom).toBe(true);
    await shot(page, "despues-movil-readonly");

    // Arrastre táctil hacia abajo: sube al historial.
    const center = await outputCenter(page);
    await touchDrag(cdp, { x: center.x, y: center.y - center.height / 4 }, center.height / 2);
    await expect.poll(async () => (await scrollState(page)).viewportY).toBeLessThan(full.baseY);
    const up = await scrollState(page);
    expect(up.atBottom).toBe(false);

    // Salida nueva mientras se lee el historial: la vista se mantiene.
    term.outputLines(20, "nueva");
    await expect.poll(async () => (await scrollState(page)).baseY).toBe(full.baseY + 20);
    const held = await scrollState(page);
    expect(held.viewportY).toBe(up.viewportY);
    await shot(page, "despues-movil-historial");

    // Arrastre contrario: baja de nuevo; el botón «Ir al final» termina de volver.
    await touchDrag(cdp, { x: center.x, y: center.y + center.height / 4 }, -center.height / 4);
    await expect.poll(async () => (await scrollState(page)).viewportY).toBeGreaterThan(held.viewportY);
    const bottomButton = page.getByTestId("terminal-scroll-bottom");
    await expect(bottomButton).toBeVisible();
    expect(await heightOf(bottomButton)).toBeGreaterThanOrEqual(40);
    await bottomButton.tap();
    await expect.poll(async () => (await scrollState(page)).atBottom).toBe(true);
    await expect(bottomButton).toHaveCount(0);
    await expectFitsViewport(page);

    // --- PTY ---
    await page.getByTestId("terminal-close").tap();
    await expect(page.getByTestId("terminal-dialog")).toHaveCount(0);
    await openPty(page, api, term);
    await expectFitsViewport(page);
    term.outputLines(200, "pty");
    const ptyFull = await waitForHistory(page, 150);
    const ptyCenter = await outputCenter(page);
    await touchDrag(cdp, { x: ptyCenter.x, y: ptyCenter.y - ptyCenter.height / 4 }, ptyCenter.height / 2);
    await expect.poll(async () => (await scrollState(page)).viewportY).toBeLessThan(ptyFull.baseY);
    const ptyUp = await scrollState(page);
    term.outputLines(10, "pty-nueva");
    await expect.poll(async () => (await scrollState(page)).baseY).toBe(ptyFull.baseY + 10);
    expect((await scrollState(page)).viewportY).toBe(ptyUp.viewportY);
    await shot(page, "despues-movil-pty-historial");

    expect(errors).toEqual([]);
  });
});

test.describe("móvil apaisado 844×390", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("la salida conserva varias filas y los controles siguen alcanzables", async ({ page }) => {
    const errors = trackErrors(page);
    const { term } = await openCity(page);
    await openReadonly(page);
    await expectFitsViewport(page);

    // Antes quedaban 2 filas (41 px): ahora la salida conserva alto útil.
    expect(await heightOf(output(page))).toBeGreaterThanOrEqual(110);
    await expect.poll(() => sessionSize(term).rows).toBeGreaterThanOrEqual(6);
    // …y no las 24 por defecto: el servidor conoce el tamaño ya ajustado a la pantalla apaisada.
    await expect.poll(async () => sessionSize(term).rows === (await fitState(page)).rows).toBe(true);

    // Controles dentro de la pantalla y utilizables.
    for (const id of ["terminal-close", "terminal-run", "terminal-command-input"]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box).not.toBeNull();
      expect((box?.y ?? -1) >= 0 && (box?.y ?? 0) + (box?.height ?? 0) <= 390.5).toBe(true);
    }
    await page.getByTestId("terminal-command-button").first().tap();
    const full = await waitForHistory(page, 150);
    expect(full.atBottom).toBe(true);
    await shot(page, "despues-apaisado-readonly");
    expect(errors).toEqual([]);
  });
});
