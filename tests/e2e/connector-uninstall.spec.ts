import { expect, test, type Page } from "@playwright/test";
import { installMockApi, makeBuilding, type MockApi } from "./helpers/mock-api";

// Fase 5: flujo guiado de desinstalación del connector (revocar → comandos → comprobar).
// Todo contra la API simulada: no toca el Worker ni una máquina real.

const CAPTURES = "tests/e2e/captures";

async function openPanel(page: Page, status: "online" | "revoked"): Promise<MockApi> {
  const mock = await installMockApi(page, {
    authed: true,
    buildings: [makeBuilding(1, { connector: { id: "c-1", status } })],
  });
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-edit").first().click();
  await expect(page.getByTestId("connector-panel")).toBeVisible();
  return mock;
}

test("desinstalar: revoca, muestra los comandos de los dos casos y termina sin conector", async ({ page }) => {
  const mock = await openPanel(page, "online");

  await page.getByTestId("uninstall-connector").click();
  await expect(page.getByTestId("uninstall-flow")).toBeVisible();
  await expect(page.getByTestId("uninstall-step")).toContainText("Paso 1 de 3");

  // El paso 1 no deja revocar sin escribir el nombre del servidor.
  await expect(page.getByTestId("uninstall-confirm")).toBeDisabled();
  await page.getByTestId("uninstall-confirm-input").fill("server-1");
  await expect(page.getByTestId("uninstall-confirm")).toBeEnabled();
  await page.getByTestId("uninstall-confirm").click();

  // Se revocó de verdad: una petición, y el flujo avanza solo al paso de los comandos.
  await expect(page.getByTestId("uninstall-step")).toContainText("Paso 2 de 3");
  expect(mock.requests.filter((r) => r.path === "/api/connectors/c-1/revoke" && r.method === "POST")).toHaveLength(1);

  // Caso instalador: desinstalación con sudo, sin olvidar que --purge borra la configuración.
  await expect(page.getByTestId("uninstall-command")).toContainText("/install.sh");
  await expect(page.getByTestId("uninstall-command")).toContainText("--uninstall");
  await expect(page.getByTestId("uninstall-command")).toContainText("sudo");

  // Caso a mano, como usuario normal: sin sudo y sin servicio que parar.
  await page.getByTestId("uninstall-mode-manual").check();
  await expect(page.getByTestId("uninstall-command")).toContainText("pkill -f agents-city-connector");
  await expect(page.getByTestId("uninstall-command")).toContainText(".config/agents-city");
  await expect(page.getByTestId("uninstall-command")).not.toContainText("sudo");
  await page.screenshot({ path: `${CAPTURES}/desinstalacion-paso2.png` });

  await page.getByTestId("uninstall-next").click();
  await expect(page.getByTestId("uninstall-step")).toContainText("Paso 3 de 3");
  await expect(page.getByTestId("uninstall-check")).toContainText("sin conector");
  // El comando que se copia es solo el comando: la respuesta esperada va aparte.
  await expect(page.getByTestId("uninstall-verify")).toHaveText("pgrep -f agents-city-connector");
  await page.screenshot({ path: `${CAPTURES}/desinstalacion-paso3.png` });

  await page.getByTestId("uninstall-done").click();
  await expect(page.getByTestId("uninstall-flow")).toHaveCount(0);
  await expect(page.getByTestId("connector-status")).toHaveAttribute("data-status", "revoked");
});

test("desinstalar: si el connector ya está revocado, arranca en los comandos sin volver a revocar", async ({ page }) => {
  const mock = await openPanel(page, "revoked");

  await page.getByTestId("uninstall-connector").click();
  await expect(page.getByTestId("uninstall-flow")).toBeVisible();
  await expect(page.getByTestId("uninstall-step")).toContainText("Paso 2 de 3");
  await expect(page.getByTestId("uninstall-confirm")).toHaveCount(0);
  expect(mock.requests.filter((r) => /\/revoke$/.test(r.path))).toHaveLength(0);

  // Escape cierra el flujo sin dejar nada a medias.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("uninstall-flow")).toHaveCount(0);
});
