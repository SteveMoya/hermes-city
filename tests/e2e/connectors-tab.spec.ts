import { expect, test, type Page } from "@playwright/test";
import { defaultBundle, installMockApi, makeBuilding, type MockApi, type MockBuilding } from "./helpers/mock-api";

// «Conectores» es una vista propia: lista el connector instalado de cada servidor y permite
// actualizarlos en lote con una única confirmación. Reutiliza la acción `connector.update` por
// servidor (misma petición que la pestaña «Actualizaciones»); no hace falta Worker.

const HEARTBEAT = "2026-11-26T12:00:00.000Z";

function fleet(): MockBuilding[] {
  return [
    makeBuilding(1, { connector: { id: "c-1", status: "online" } }),
    makeBuilding(2, { connector: { id: "c-2", status: "online", version: "0.3.1" } }),
    makeBuilding(3, { connector: { id: "c-3", status: "offline" } }),
    makeBuilding(4),
    makeBuilding(5, { connector: { id: "c-5", status: "online", version: null } }),
  ];
}

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));
  return errors;
}

async function openCity(page: Page, buildings: MockBuilding[] = fleet()): Promise<MockApi> {
  const mock = await installMockApi(page, { authed: true, buildings });
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  return mock;
}

async function openConnectors(page: Page, buildings: MockBuilding[] = fleet()): Promise<MockApi> {
  const mock = await openCity(page, buildings);
  await page.getByTestId("admin-connectors").click();
  await expect(page.getByTestId("connectors-view")).toBeVisible();
  return mock;
}

const row = (page: Page, id: string) => page.locator(`[data-testid='connector-row'][data-building-id='${id}']`);

/** Cuerpos de las acciones pedidas, ordenados por servidor (el lote puede ir en paralelo). */
function actionBodies(mock: MockApi): Array<{ buildingId: string; body: unknown }> {
  return [...mock.admin.actionRequests].sort((a, b) => a.buildingId.localeCompare(b.buildingId));
}

test("«Conectores» abre una vista propia y «Servidores» sigue abriendo la lista de siempre", async ({ page }) => {
  await openCity(page);

  await page.getByTestId("admin-connectors").click();
  const manager = page.getByTestId("server-manager");
  await expect(manager.getByRole("heading", { level: 2 })).toHaveText("Conectores");
  await expect(page.getByTestId("connectors-view")).toBeVisible();
  await expect(page.getByTestId("server-list")).toHaveCount(0);
  await expect(page.getByTestId("new-server")).toHaveCount(0);
  // Es una vista de primer nivel: no ofrece «volver» y Escape cierra el panel.
  await expect(page.getByTestId("manager-back")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(manager).toHaveCount(0);

  await page.getByTestId("admin-servers").click();
  await expect(manager.getByRole("heading", { level: 2 })).toHaveText("Servidores");
  await expect(page.getByTestId("server-list")).toBeVisible();
  await expect(page.getByTestId("server-row")).toHaveCount(5);
  await expect(page.getByTestId("new-server")).toBeEnabled();
  await expect(page.getByTestId("connectors-view")).toHaveCount(0);
  await expect(page.getByTestId("manager-back")).toHaveCount(0);
});

test("lista el connector de cada servidor con estado, versión y último latido medidos", async ({ page }) => {
  const errors = trackErrors(page);
  await openConnectors(page);

  await expect(page.getByTestId("connector-row")).toHaveCount(5);
  await expect(page.getByTestId("connector-row-name")).toHaveText(["server-1", "server-2", "server-3", "server-4", "server-5"]);

  const online = row(page, "srv-1");
  await expect(online).toHaveAttribute("data-status", "online");
  await expect(online.getByTestId("connector-row-status")).toContainText("En línea");
  await expect(online.getByTestId("connector-row-version")).toHaveText("0.4.0");
  await expect(online.getByTestId("connector-row-heartbeat").locator("time")).toHaveAttribute("datetime", HEARTBEAT);
  await expect(online.getByTestId("connector-row-select")).toBeEnabled();

  await expect(row(page, "srv-2").getByTestId("connector-row-version")).toHaveText("0.3.1");

  // Sin conexión: se ve su estado y su último latido real, pero no se puede seleccionar.
  const offline = row(page, "srv-3");
  await expect(offline).toHaveAttribute("data-status", "offline");
  await expect(offline.getByTestId("connector-row-status")).toContainText("Sin conexión");
  await expect(offline.getByTestId("connector-row-heartbeat").locator("time")).toHaveAttribute("datetime", HEARTBEAT);
  await expect(offline.getByTestId("connector-row-select")).toBeDisabled();
  await expect(offline.getByTestId("connector-row-blocked")).toContainText("sin conexión");

  // Un connector que no declara versión no recibe una inventada.
  await expect(row(page, "srv-5").getByTestId("connector-row-version")).toHaveText("no declarada");

  // La versión disponible no está en el contrato: la vista no la muestra ni marca «desactualizado».
  await expect(page.getByTestId("connectors-view")).not.toContainText(/desactualizado/i);
  expect(errors).toEqual([]);
});

test("un servidor sin connector aparece como tal, no es seleccionable y lleva a «Instalar connector»", async ({ page }) => {
  await openConnectors(page);

  const none = row(page, "srv-4");
  await expect(none).toHaveAttribute("data-status", "none");
  await expect(none.getByTestId("connector-row-status")).toContainText("Sin connector");
  await expect(none.getByTestId("connector-row-version")).toHaveText("—");
  await expect(none.getByTestId("connector-row-heartbeat").locator("time")).toHaveCount(0);
  await expect(none.getByTestId("connector-row-select")).toBeDisabled();
  // Solo las filas sin connector ofrecen instalarlo.
  await expect(page.getByTestId("connector-row-install")).toHaveCount(1);

  await none.getByTestId("connector-row-install").click();
  const manager = page.getByTestId("server-manager");
  await expect(manager.getByRole("heading", { level: 2 })).toHaveText("Instalar connector · server-4");
  await expect(page.getByTestId("connectors-view")).toHaveCount(0);
  // «Volver» regresa a Conectores, no a la lista de servidores.
  await expect(page.getByTestId("manager-back")).toHaveText("← Conectores");
  await page.getByTestId("manager-back").click();
  await expect(page.getByTestId("connectors-view")).toBeVisible();
  await expect(page.getByTestId("server-list")).toHaveCount(0);
});

test("selección: casillas por fila y «seleccionar todos» solo marca los actualizables", async ({ page }) => {
  await openConnectors(page);
  const button = page.getByTestId("connectors-update-selected");
  const all = page.getByTestId("connectors-select-all");

  await expect(button).toHaveText("Actualizar seleccionados (0)");
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(all).not.toBeChecked();

  await row(page, "srv-2").getByTestId("connector-row-select").check();
  await expect(button).toHaveText("Actualizar seleccionados (1)");
  await expect(button).not.toHaveAttribute("aria-disabled", "true");
  await expect(all).not.toBeChecked();

  await all.check();
  await expect(button).toHaveText("Actualizar seleccionados (3)");
  for (const id of ["srv-1", "srv-2", "srv-5"]) await expect(row(page, id).getByTestId("connector-row-select")).toBeChecked();
  for (const id of ["srv-3", "srv-4"]) await expect(row(page, id).getByTestId("connector-row-select")).not.toBeChecked();

  await all.uncheck();
  await expect(button).toHaveText("Actualizar seleccionados (0)");
  for (const id of ["srv-1", "srv-2", "srv-5"]) await expect(row(page, id).getByTestId("connector-row-select")).not.toBeChecked();
});

test("actualización masiva: una sola confirmación que lista los servidores y una acción por servidor", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openConnectors(page);

  await row(page, "srv-1").getByTestId("connector-row-select").check();
  await row(page, "srv-2").getByTestId("connector-row-select").check();
  await page.getByTestId("connectors-update-selected").click();

  const dialog = page.getByTestId("connectors-batch-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("connectors-batch-target")).toHaveText(["server-1", "server-2"]);
  // Nada se pide hasta confirmar; cancelar no lanza nada y conserva la selección.
  expect(mock.admin.actionRequests).toEqual([]);
  await dialog.getByRole("button", { name: "Cancelar" }).click();
  await expect(dialog).toHaveCount(0);
  expect(mock.admin.actionRequests).toEqual([]);
  await expect(page.getByTestId("connectors-update-selected")).toHaveText("Actualizar seleccionados (2)");

  await page.getByTestId("connectors-update-selected").click();
  await expect(page.getByTestId("connectors-batch-dialog-confirm")).toHaveText("Actualizar 2 connectors");
  await page.getByTestId("connectors-batch-dialog-confirm").click();
  await expect(dialog).toHaveCount(0);

  // Resultado por fila con el resumen que devolvió cada servidor, y resumen del lote.
  for (const id of ["srv-1", "srv-2"]) {
    const result = row(page, id).getByTestId("connector-row-result");
    await expect(result).toHaveAttribute("data-result", "ok", { timeout: 30_000 });
    await expect(result).toContainText("v0.5.0");
  }
  await expect(page.getByTestId("connectors-batch-summary")).toHaveText("Lote terminado: 2 actualizados, 0 con error.");
  // Las filas que no iban en el lote no muestran resultado.
  for (const id of ["srv-3", "srv-4", "srv-5"]) await expect(row(page, id).getByTestId("connector-row-result")).toHaveCount(0);

  // Misma petición que la acción individual: `connector.update` con el nombre del servidor en `confirm`.
  expect(actionBodies(mock)).toEqual([
    { buildingId: "srv-1", body: { action: "connector.update", confirm: "server-1" } },
    { buildingId: "srv-2", body: { action: "connector.update", confirm: "server-2" } },
  ]);
  // Al terminar la selección queda vacía: repetir exige volver a elegir.
  await expect(page.getByTestId("connectors-update-selected")).toHaveText("Actualizar seleccionados (0)");
  expect(errors).toEqual([]);
});

test("un fallo en un servidor no detiene el lote y deja su mensaje en la fila", async ({ page }) => {
  const mock = await installMockApi(page, { authed: true, buildings: fleet() });
  // server-2 no tiene las acciones activadas: el Worker rechaza la suya con 409.
  mock.admin.bundles.set("srv-2", defaultBundle("srv-2", { capabilities: { managed: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: false, packageManager: "apt", clamav: true } }));
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-connectors").click();

  await page.getByTestId("connectors-select-all").check();
  await page.getByTestId("connectors-update-selected").click();
  await expect(page.getByTestId("connectors-batch-target")).toHaveText(["server-1", "server-2", "server-5"]);
  await page.getByTestId("connectors-batch-dialog-confirm").click();

  const failed = row(page, "srv-2").getByTestId("connector-row-result");
  await expect(failed).toHaveAttribute("data-result", "error", { timeout: 30_000 });
  // El cliente traduce el 409 del Worker a su mensaje de siempre para esa respuesta.
  await expect(failed).toContainText("tiene las acciones desactivadas");
  for (const id of ["srv-1", "srv-5"]) {
    await expect(row(page, id).getByTestId("connector-row-result")).toHaveAttribute("data-result", "ok", { timeout: 30_000 });
  }
  await expect(page.getByTestId("connectors-batch-summary")).toHaveText("Lote terminado: 2 actualizados, 1 con error.");
  expect(actionBodies(mock).map((r) => r.buildingId)).toEqual(["srv-1", "srv-2", "srv-5"]);
});

test("mientras el lote corre las filas muestran su progreso y no se puede lanzar otro", async ({ page }) => {
  const mock = await openConnectors(page);
  // Varias consultas «en curso» antes del final: da tiempo a observar el progreso.
  mock.admin.runningPolls = 2;
  await row(page, "srv-1").getByTestId("connector-row-select").check();
  await page.getByTestId("connectors-update-selected").click();
  await page.getByTestId("connectors-batch-dialog-confirm").click();

  const result = row(page, "srv-1").getByTestId("connector-row-result");
  await expect(result).toHaveAttribute("data-result", "running");
  await expect(result).toContainText("En curso");
  await expect(page.getByTestId("connectors-batch-summary")).toHaveText("Actualizando connectors: 0 de 1 terminados…");
  await expect(page.getByTestId("connectors-update-selected")).toHaveAttribute("aria-disabled", "true");
  await expect(row(page, "srv-2").getByTestId("connector-row-select")).toBeDisabled();
  await expect(page.getByTestId("connectors-select-all")).toBeDisabled();

  await expect(result).toHaveAttribute("data-result", "ok", { timeout: 30_000 });
  await expect(row(page, "srv-2").getByTestId("connector-row-select")).toBeEnabled();
  expect(mock.admin.actionRequests).toHaveLength(1);
});

test("modo demo: la lista se ve, pero actualizar queda deshabilitado con su explicación", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-connectors").click();

  await expect(page.getByTestId("connectors-view")).toBeVisible();
  expect(await page.getByTestId("connector-row").count()).toBeGreaterThan(0);
  const button = page.getByTestId("connectors-update-selected");
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("connectors-demo-note")).toContainText("Modo demo");
  await expect(page.getByTestId("connectors-select-all")).toBeDisabled();
  for (const box of await page.getByTestId("connector-row-select").all()) await expect(box).toBeDisabled();
  // Aunque se pulse, no abre la confirmación.
  await button.click({ force: true });
  await expect(page.getByTestId("connectors-batch-dialog")).toHaveCount(0);
});

test("móvil 360 px: la lista cabe sin desbordamiento horizontal", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openConnectors(page);
  await page.getByTestId("connectors-select-all").check();

  const manager = page.getByTestId("server-manager");
  const box = await manager.boundingBox();
  expect(box && box.width <= 360).toBe(true);
  const overflow = await page.evaluate(() => {
    const scroller = document.querySelector("[data-testid='connectors-view']")?.parentElement;
    return {
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      panel: scroller ? scroller.scrollWidth - scroller.clientWidth : -1,
    };
  });
  expect(overflow).toEqual({ page: 0, panel: 0 });
  // Cada fila queda dentro del ancho de la pantalla.
  for (const item of await page.getByTestId("connector-row").all()) {
    const rect = await item.boundingBox();
    expect(rect && rect.x >= 0 && rect.x + rect.width <= 360).toBe(true);
  }
  await expect(page.getByTestId("connectors-update-selected")).toHaveText("Actualizar seleccionados (3)");
});

test("búsqueda: filtra por nombre, estado y versión en el cliente, y avisa si no hay resultados", async ({ page }) => {
  const mock = await openConnectors(page);
  const search = page.getByTestId("connectors-search");
  const requestsBefore = mock.requests.length;

  await search.fill("server-2");
  await expect(page.getByTestId("connector-row-name")).toHaveText(["server-2"]);
  await expect(page.getByTestId("connectors-search-count")).toHaveText("1 de 5");

  // Sin tildes ni mayúsculas: «sin conexion» encuentra el estado «Sin conexión».
  await search.fill("SIN CONEXION");
  await expect(page.getByTestId("connector-row-name")).toHaveText(["server-3"]);
  await search.fill("sin connector");
  await expect(page.getByTestId("connector-row-name")).toHaveText(["server-4"]);
  await search.fill("0.3.1");
  await expect(page.getByTestId("connector-row-name")).toHaveText(["server-2"]);

  await search.fill("no-existe");
  await expect(page.getByTestId("connector-row")).toHaveCount(0);
  await expect(page.getByTestId("connectors-search-count")).toHaveText("Sin resultados para esa búsqueda.");

  await search.fill("");
  await expect(page.getByTestId("connector-row")).toHaveCount(5);
  // Filtrar es en el cliente: ninguna tecla pide nada a la API de conectores.
  expect(mock.requests.slice(requestsBefore).filter((r) => r.path.startsWith("/api/connectors"))).toEqual([]);
});

test("búsqueda y lote: las acciones masivas solo actúan sobre lo seleccionado y visible", async ({ page }) => {
  const mock = await openConnectors(page);
  const button = page.getByTestId("connectors-update-selected");

  await row(page, "srv-1").getByTestId("connector-row-select").check();
  await row(page, "srv-2").getByTestId("connector-row-select").check();
  await expect(button).toHaveText("Actualizar seleccionados (2)");

  // server-1 queda oculto: sigue marcado, pero el lote ya no lo incluye y se avisa.
  await page.getByTestId("connectors-search").fill("server-2");
  await expect(button).toHaveText("Actualizar seleccionados (1)");
  await expect(page.getByTestId("connectors-reinstall-selected")).toHaveText("Reinstalar seleccionados (1)");
  await expect(page.getByTestId("connectors-hidden-selected")).toContainText("1 seleccionado queda oculto");

  await button.click();
  const dialog = page.getByTestId("connectors-batch-dialog");
  await expect(dialog.getByTestId("connectors-batch-target")).toHaveText(["server-2"]);
  await page.getByTestId("connectors-batch-dialog-confirm").click();
  await expect(row(page, "srv-2").getByTestId("connector-row-result")).toHaveAttribute("data-result", "ok", { timeout: 30_000 });
  expect(actionBodies(mock)).toEqual([{ buildingId: "srv-2", body: { action: "connector.update", confirm: "server-2" } }]);
});

test("búsqueda y «seleccionar todos»: marca solo los actualizables visibles", async ({ page }) => {
  await openConnectors(page);
  await page.getByTestId("connectors-search").fill("server-5");
  await page.getByTestId("connectors-select-all").check();
  await expect(page.getByTestId("connectors-update-selected")).toHaveText("Actualizar seleccionados (1)");

  await page.getByTestId("connectors-search").fill("");
  await expect(row(page, "srv-5").getByTestId("connector-row-select")).toBeChecked();
  for (const id of ["srv-1", "srv-2"]) await expect(row(page, id).getByTestId("connector-row-select")).not.toBeChecked();
});

test("desinstalar desde «Conectores»: abre el flujo de siempre y la fila queda revocada", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openConnectors(page);

  // Solo las filas con connector lo ofrecen.
  await expect(row(page, "srv-4").getByTestId("connector-uninstall")).toHaveCount(0);
  await expect(page.getByTestId("connector-uninstall")).toHaveCount(4);

  await row(page, "srv-1").getByTestId("connector-uninstall").click();
  const flow = page.getByTestId("uninstall-flow");
  await expect(flow).toBeVisible();
  await expect(page.getByTestId("uninstall-step")).toContainText("Paso 1 de 3");
  await page.getByTestId("uninstall-confirm-input").fill("server-1");
  await page.getByTestId("uninstall-confirm").click();
  await expect(page.getByTestId("uninstall-step")).toContainText("Paso 2 de 3");
  expect(mock.requests.filter((r) => r.path === "/api/connectors/c-1/revoke" && r.method === "POST")).toHaveLength(1);

  // La fila se actualiza en cuanto se revoca, sin esperar al WebSocket.
  await expect(row(page, "srv-1")).toHaveAttribute("data-status", "revoked");

  await page.getByTestId("uninstall-next").click();
  await expect(page.getByTestId("uninstall-step")).toContainText("Paso 3 de 3");
  await page.getByTestId("uninstall-done").click();
  await expect(flow).toHaveCount(0);
  await expect(page.getByTestId("connectors-view")).toBeVisible();
  expect(errors).toEqual([]);
});
