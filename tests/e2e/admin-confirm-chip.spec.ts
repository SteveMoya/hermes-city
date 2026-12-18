import { expect, test, type Page } from "@playwright/test";
import { defaultBundle, installMockApi, makeBuilding, type MockApi } from "./helpers/mock-api";

// Fase 7: el nombre del servidor en los diálogos de confirmación es una ficha que copia al pulsarla,
// y la pestaña Seguridad ofrece instalar ClamAV cuando falta.

const ONLINE = { id: "c-1", status: "online" as const };

// Sin portapapeles concedido, Chromium rechaza `clipboard-write` y la ficha usaría el respaldo de
// selección: aquí interesa comprobar la copia real.
test.use({ permissions: ["clipboard-read", "clipboard-write"] });

async function openCity(page: Page, init: (mock: MockApi) => void = () => undefined): Promise<MockApi> {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  init(mock);
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  return mock;
}

async function openAdmin(page: Page): Promise<void> {
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").first().click();
  await expect(page.getByTestId("admin-view")).toBeVisible();
}

test("eliminar servidor: el nombre es una ficha con borde y fondo propios, y copia al pulsarla", async ({ page }) => {
  await openCity(page);

  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-delete").first().click();
  const dialog = page.getByTestId("delete-dialog");
  await expect(dialog).toBeVisible();

  // Es un botón de verdad, no un texto con estilo: se puede enfocar y pulsar.
  const chip = dialog.locator("button[data-testid='confirm-name-chip']");
  await expect(chip).toHaveCount(1);
  await expect(chip).toContainText("server-1");
  await expect(chip).toHaveAttribute("aria-label", /copiar el nombre/i);

  const styles = await chip.evaluate((el) => {
    const own = getComputedStyle(el);
    const panel = el.closest("[role='alertdialog']");
    return {
      borderWidth: own.borderTopWidth,
      borderStyle: own.borderTopStyle,
      background: own.backgroundColor,
      dialogBackground: panel ? getComputedStyle(panel).backgroundColor : "",
      fontFamily: own.fontFamily,
    };
  });
  expect(styles.borderStyle).not.toBe("none");
  expect(styles.borderWidth).not.toBe("0px");
  expect(styles.background).not.toBe(styles.dialogBackground);
  expect(styles.fontFamily.toLowerCase()).toContain("mono");

  await page.bringToFront();
  await chip.click();
  await expect(page.getByTestId("confirm-name-chip-status")).toHaveText("Copiado");
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toBe("server-1");
});

test("actualizar connector: el diálogo mecanografiado también muestra la ficha copiable", async ({ page }) => {
  await openCity(page);
  await openAdmin(page);

  await page.getByTestId("btn-connector-update").click();
  const dialog = page.getByTestId("typed-confirm");
  await expect(dialog).toBeVisible();

  const chip = dialog.locator("button[data-testid='confirm-name-chip']");
  await expect(chip).toContainText("server-1");
  await page.bringToFront();
  await chip.click();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toBe("server-1");
});

test("seguridad: sin ClamAV se ofrece Instalar ClamAV y exige el nombre antes de pedir la acción", async ({ page }) => {
  // El connector dice que no hay ClamAV ni capacidad de escanear, pero sí de ejecutar acciones.
  const mock = await openCity(page, (api) => {
    api.admin.bundles.set(
      "srv-1",
      defaultBundle("srv-1", {
        capabilities: { managed: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: true, packageManager: "apt", clamav: false },
        security: { engine: "clamav", available: false, lastScan: null, measuredAt: new Date().toISOString() },
      }),
    );
    api.admin.runningPolls = 6;
  });
  await openAdmin(page);
  await page.getByTestId("tab-security").click();

  await expect(page.getByTestId("av-unavailable")).toContainText("ClamAV no instalado en este servidor");
  await expect(page.getByTestId("btn-av-scan")).toHaveAttribute("aria-disabled", "true");
  const install = page.getByTestId("btn-install-clamav");
  await expect(install).toBeVisible();
  await expect(install).toHaveText("Instalar ClamAV");

  await install.click();
  const dialog = page.getByTestId("typed-confirm");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("auditoría");

  const confirm = page.getByTestId("typed-confirm-confirm");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await expect(confirm).toBeEnabled();
  await confirm.click();

  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("clamav-installing")).toContainText("Instalando ClamAV");

  await expect
    .poll(() => mock.admin.actionRequests.filter((r) => (r.body as { action?: string }).action === "clamav.install").length)
    .toBe(1);
  const sent = mock.admin.actionRequests.find((r) => (r.body as { action?: string }).action === "clamav.install");
  expect(sent?.body).toMatchObject({ action: "clamav.install", confirm: "server-1" });
});

test("seguridad: con las acciones desactivadas el botón de instalar queda deshabilitado con el motivo", async ({ page }) => {
  await openCity(page, (api) => {
    api.admin.bundles.set(
      "srv-1",
      defaultBundle("srv-1", {
        capabilities: { managed: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: false, packageManager: "apt", clamav: false },
        security: { engine: "clamav", available: false, lastScan: null, measuredAt: new Date().toISOString() },
      }),
    );
  });
  await openAdmin(page);
  await page.getByTestId("tab-security").click();

  await expect(page.getByTestId("btn-install-clamav")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("clamav-install-reason")).toContainText("actívalas en la pestaña «Permisos»");
});
