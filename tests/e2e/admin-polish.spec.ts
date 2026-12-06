import { expect, test, type Page } from "@playwright/test";
import { defaultBundle, installMockApi, makeBuilding, type MockApi } from "./helpers/mock-api";

// Fase 6: defectos reportados en la administración por servidor — franja de tabs que desborda,
// falta de estado de carga en Procesos, tabla que se sale del contenedor y botón «Administrar»
// en el panel lateral.

const CAPTURES = "tests/e2e/captures";
const ONLINE = { id: "c-1", status: "online" as const };

async function openCity(page: Page): Promise<MockApi> {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  return mock;
}

async function openAdmin(page: Page, mock: MockApi): Promise<void> {
  void mock;
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").first().click();
  await expect(page.getByTestId("admin-view")).toBeVisible();
}

test("tabs: la franja no muestra scroll vertical propio", async ({ page }) => {
  const mock = await openCity(page);
  await openAdmin(page, mock);

  const sizes = await page.getByRole("tablist").evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
  expect(sizes.scroll).toBeLessThanOrEqual(sizes.client);
  await page.screenshot({ path: `${CAPTURES}/f6-tabs.png` });

  // En móvil tampoco: la franja puede desplazarse en horizontal, nunca en vertical.
  await page.setViewportSize({ width: 414, height: 896 });
  const narrow = await page.getByRole("tablist").evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
  expect(narrow.scroll).toBeLessThanOrEqual(narrow.client);
});

test("procesos: muestra un estado de carga mientras pide la lista", async ({ page }) => {
  const mock = await openCity(page);
  // Sin medición previa y con la acción tardando varias consultas: el hueco de carga es observable.
  mock.admin.bundles.set("srv-1", defaultBundle("srv-1", { processes: null }));
  mock.admin.runningPolls = 4;
  await openAdmin(page, mock);

  await page.getByTestId("tab-processes").click();
  await expect(page.getByTestId("proc-empty")).toBeVisible();

  await page.getByTestId("btn-proc-refresh").click();
  await expect(page.getByTestId("proc-loading")).toBeVisible();
  await page.screenshot({ path: `${CAPTURES}/f6-procesos-cargando.png` });
  await expect(page.getByTestId("proc-row")).toHaveCount(0);

  // Al terminar, el hueco de carga desaparece y aparece la tabla medida.
  await expect(page.getByTestId("proc-table")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("proc-loading")).toHaveCount(0);
  await expect(page.getByTestId("proc-row").first()).toBeVisible();
});

test("procesos: la tabla no desborda su contenedor con comandos largos", async ({ page }) => {
  // Ancho de portátil: es donde el modal se queda sin sitio y la tabla se salía del contenedor.
  await page.setViewportSize({ width: 1024, height: 800 });
  const mock = await openCity(page);
  const long = "/usr/bin/very-long-binary --flag-one=value --flag-two=value --flag-three=value --flag-four=value --flag-five=value --flag-six=value --flag-seven=value";
  const base = defaultBundle("srv-1");
  mock.admin.bundles.set("srv-1", {
    ...base,
    processes: base.processes
      ? { ...base.processes, processes: base.processes.processes.map((p) => ({ ...p, cmd: long })) }
      : null,
  });
  await openAdmin(page, mock);

  await page.getByTestId("tab-processes").click();
  await expect(page.getByTestId("proc-table")).toBeVisible();

  const sizes = await page.getByTestId("proc-table-wrap").evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(sizes.scroll).toBeLessThanOrEqual(sizes.client);
  // Y el modal no se desplaza en horizontal: el desborde no llega al contenedor de arriba.
  const modal = await page.getByTestId("server-manager").evaluate((el) => el.scrollWidth <= el.clientWidth);
  expect(modal).toBe(true);
});

test("inspector: «Administrar» abre la administración del servidor", async ({ page }) => {
  const mock = await openCity(page);
  void mock;

  await page.getByTestId("building-card").first().click();
  await expect(page.getByTestId("connector-panel")).toBeVisible();

  await page.getByTestId("admin-open").click();
  await expect(page.getByTestId("admin-view")).toBeVisible();
  await expect(page.getByTestId("tab-updates")).toBeVisible();
});
