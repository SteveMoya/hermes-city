import { expect, test, type Page } from "@playwright/test";
import { defaultBundle, installMockApi, makeBuilding, type MockApi } from "./helpers/mock-api";

// Fase 6: el connector se actualiza desde el panel. Antes había que reinstalar en cada servidor
// con cada Release; ahora la acción `connector.update` lanza el `self-update` del helper, que
// verifica la firma de la Release antes de reemplazar nada.

const ONLINE = { id: "c-1", status: "online" as const };

async function openAdmin(page: Page): Promise<MockApi> {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").first().click();
  await expect(page.getByTestId("admin-view")).toBeVisible();
  return mock;
}

test("el panel muestra la versión del connector y ofrece actualizarla", async ({ page }) => {
  await openAdmin(page);
  await expect(page.getByTestId("connector-update")).toBeVisible();
  await expect(page.getByTestId("connector-version")).toHaveText("0.4.0");
  await expect(page.getByTestId("btn-connector-update")).toBeEnabled();
});

test("actualizar el connector exige escribir el nombre y queda en el historial", async ({ page }) => {
  const mock = await openAdmin(page);
  await page.getByTestId("btn-connector-update").click();

  const confirm = page.getByTestId("typed-confirm-confirm");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("otro-servidor");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await expect(confirm).toBeEnabled();
  await confirm.click();

  // La acción se registra con su etiqueta y el resumen que devolvió el servidor.
  const row = page.getByTestId("action-row").first();
  await expect(row).toContainText("Actualizar el connector");
  await expect(row).toContainText("v0.5.0");
  expect(mock.admin.actionRequests.map((r) => r.body)).toEqual([{ action: "connector.update", confirm: "server-1" }]);
});

test("sin allowActions el botón queda deshabilitado con el motivo", async ({ page }) => {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  // Sin --allow-actions el connector no tiene helper: la acción no se puede pedir.
  mock.admin.bundles.set("srv-1", defaultBundle("srv-1", { capabilities: { managed: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: false, packageManager: "apt", clamav: true } }));
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").first().click();
  await expect(page.getByTestId("admin-view")).toBeVisible();

  const button = page.getByTestId("btn-connector-update");
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("connector-update")).toContainText("Las acciones están desactivadas en este servidor");
});
