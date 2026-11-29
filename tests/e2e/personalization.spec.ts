import { expect, test } from "@playwright/test";

// Fase 4: packs de sprites desde registry.json y presets de ciudad en el modo demo.

test("la ciudad descarga el registro de packs y carga el preset metrópolis sin errores", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));

  const registry = page.waitForResponse((r) => r.url().endsWith("/sprites/registry.json"));
  await page.goto("/?preset=metropolis");
  expect((await registry).status()).toBe(200);
  await expect(page.getByTestId("city-canvas")).toBeVisible();
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByTestId("demo-preset")).toHaveValue("metropolis");
  expect(errors).toEqual([]);
});

test("si el registro no carga, la ciudad se dibuja igual con los packs de serie", async ({ page }) => {
  await page.route("**/sprites/registry.json", (route) => route.fulfill({ status: 500, body: "boom" }));
  await page.goto("/");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
});
