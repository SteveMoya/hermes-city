import { expect, test, type Page } from "@playwright/test";
import { defaultBundle, installMockApi, makeBuilding, MOCK_PASSWORD, type MockApi } from "./helpers/mock-api";

// Pestaña «Permisos»: abrir algo exige nombre y contraseña; cerrarlo es inmediato; con los permisos
// fijados por el host no hay nada que guardar y se da el comando para pasar a gestionarlos desde aquí.

const CAPTURES = "tests/e2e/captures";
const OFF = { allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, packageManager: "apt" as const, clamav: true };

async function openPermissions(page: Page, managed: boolean, status: "online" | "offline" = "online", allowActions = false, version?: string): Promise<MockApi> {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: { id: "c-1", status, ...(version ? { version } : {}) } })] });
  mock.admin.bundles.set("srv-1", defaultBundle("srv-1", { capabilities: { ...OFF, allowActions, managed } }));
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").first().click();
  await page.getByTestId("tab-permissions").click();
  await expect(page.getByTestId("permissions-tab")).toBeVisible();
  return mock;
}

test("activar pide nombre y contraseña; una contraseña incorrecta no cierra la sesión; desactivar es directo", async ({ page }) => {
  const mock = await openPermissions(page, true);
  await expect(page.getByTestId("readonly-notice")).toBeVisible();
  await expect(page.getByTestId("perm-save")).toHaveAttribute("aria-disabled", "true");

  await page.getByTestId("perm-actions").check();
  await page.getByTestId("perm-files-mode").selectOption("list");
  await page.getByTestId("perm-roots").fill("srv/app");
  await expect(page.getByTestId("perm-save")).toHaveAttribute("aria-disabled", "true");
  await page.getByTestId("perm-roots").fill("/srv/app\n/var/www");
  await page.getByTestId("perm-save").click();

  const confirm = page.getByTestId("typed-confirm-confirm");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("perm-password").fill("otra");
  await page.screenshot({ path: `${CAPTURES}/27-permisos-confirmar.png` });
  await confirm.click();
  await expect(page.getByTestId("typed-confirm")).toContainText("Contraseña incorrecta");

  await page.getByTestId("perm-password").fill(MOCK_PASSWORD);
  await confirm.click();
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0);
  await expect(page.getByTestId("perm-status")).toHaveText("Permisos aplicados en el servidor");
  await expect(page.getByTestId("readonly-notice")).toHaveCount(0);
  expect(mock.admin.permissionRequests.at(-1)?.body).toEqual({
    permissions: { allowActions: true, allowPty: false, allowTasks: false, fileRoots: ["/srv/app", "/var/www"], filesWrite: false },
    confirm: "server-1",
    password: MOCK_PASSWORD,
  });

  await page.getByTestId("perm-actions").uncheck();
  await page.getByTestId("perm-save").click();
  await expect(page.getByTestId("readonly-notice")).toBeVisible();
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0);
  expect(mock.admin.permissionRequests.at(-1)?.body).toEqual({ permissions: { allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false } });
});

test("bloqueado por el host: controles deshabilitados y comando de reinstalación sin token", async ({ page }) => {
  await openPermissions(page, false);
  await expect(page.getByTestId("permissions-locked")).toContainText("Bloqueado por el host");
  await expect(page.getByTestId("permissions-reinstall")).toContainText("/install.sh");
  await expect(page.getByTestId("permissions-reinstall")).not.toContainText("--token");
  await expect(page.getByTestId("perm-actions")).toBeDisabled();
  await expect(page.getByTestId("perm-save")).toHaveCount(0);
  // Con las acciones apagadas no hay helper: solo queda el comando.
  await expect(page.getByTestId("permissions-reinstall-button")).toHaveAttribute("aria-disabled", "true");
});

test("reinstalar desde el panel: actualiza el connector, conserva los permisos y deja cambiarlos", async ({ page }) => {
  test.setTimeout(90_000);
  const mock = await openPermissions(page, false, "online", true);
  await page.getByTestId("permissions-reinstall-button").click();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("reinstall-password").fill("otra");
  await page.getByTestId("typed-confirm-confirm").click();
  await expect(page.getByTestId("typed-confirm")).toContainText("Contraseña incorrecta");
  expect(mock.requests.filter((r) => r.path.endsWith("/actions") && r.method === "POST")).toEqual([]);

  await page.getByTestId("reinstall-password").fill(MOCK_PASSWORD);
  await page.getByTestId("typed-confirm-confirm").click();
  await expect(page.getByTestId("reinstall-step")).not.toBeEmpty();
  await page.screenshot({ path: `${CAPTURES}/28-reinstalar.png` });
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("permissions-locked")).toHaveCount(0);
  await expect(page.getByTestId("perm-actions")).toBeEnabled();
  await expect(page.getByTestId("perm-actions")).toBeChecked();
});

test("sin conexión se ven los últimos permisos confirmados, sin poder cambiarlos", async ({ page }) => {
  await openPermissions(page, true, "offline");
  await expect(page.getByTestId("permissions-offline")).toBeVisible();
  await expect(page.getByTestId("perm-pty")).toBeDisabled();
});

test("«Tareas»: activarlo pide nombre y contraseña; apagarlo es directo", async ({ page }) => {
  const mock = await openPermissions(page, true, "online", false, "v0.10.0");
  const toggle = page.getByTestId("perm-tasks");
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByTestId("permissions-tab")).toContainText("Permite enviar tareas a los agentes de Hermes de este servidor. Equivale a ejecutar código como su usuario.");

  await toggle.check();
  await page.getByTestId("perm-save").click();
  await expect(page.getByTestId("typed-confirm")).toBeVisible();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("perm-password").fill(MOCK_PASSWORD);
  await page.getByTestId("typed-confirm-confirm").click();
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0);
  await expect(page.getByTestId("perm-status")).toHaveText("Permisos aplicados en el servidor");
  expect(mock.admin.permissionRequests.at(-1)?.body).toEqual({
    permissions: { allowActions: false, allowPty: false, allowTasks: true, fileRoots: [], filesWrite: false },
    confirm: "server-1",
    password: MOCK_PASSWORD,
  });

  await toggle.uncheck();
  await page.getByTestId("perm-save").click();
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0);
  expect(mock.admin.permissionRequests.at(-1)?.body).toEqual({ permissions: { allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false } });
});

test("«Tareas» con un connector anterior a v0.10.0: deshabilitado y con el motivo", async ({ page }) => {
  await openPermissions(page, true, "online", false, "v0.9.4");
  await expect(page.getByTestId("perm-tasks")).toBeDisabled();
  await expect(page.getByTestId("permissions-tab")).toContainText("Actualiza el connector a v0.10.0 para usar tareas");
  // Los demás permisos siguen editables.
  await expect(page.getByTestId("perm-actions")).toBeEnabled();
});
