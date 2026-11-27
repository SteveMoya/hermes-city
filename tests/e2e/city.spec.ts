import { expect, test, type Page } from "@playwright/test";

// Prueba E2E de la Fase 1 (PROMPT.md, "Verificación obligatoria").
// Las capturas quedan en tests/e2e/captures y son el artefacto que se revisa a mano.

const CAPTURES = "tests/e2e/captures";

/** Registra errores de consola y de página para fallar si aparece alguno. */
function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));
  return errors;
}

async function openCity(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByTestId("city-canvas")).toBeVisible();
  // La escena marca el contenedor cuando terminó el primer render.
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
}

test("ciudad: WebGL, HUD, inspector, picking y capturas", async ({ page }) => {
  const errors = trackErrors(page);
  await openCity(page);

  // 1. Canvas con contexto WebGL.
  const hasWebGL = await page.getByTestId("city-canvas").evaluate((el) => {
    const canvas = el as HTMLCanvasElement;
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  });
  expect(hasWebGL).toBe(true);

  // 2. Tres servidores en el HUD y tres tarjetas en el inspector.
  await expect(page.getByTestId("hud-servers")).toHaveText("3");
  await expect(page.getByTestId("hud-agents")).toHaveText("13");
  await expect(page.getByTestId("hud-floors")).toHaveText("10");
  await expect(page.getByTestId("building-card")).toHaveCount(3);
  await page.screenshot({ path: `${CAPTURES}/01-ciudad.png` });

  // 3. Click en una tarjeta abre la ficha del servidor con sus pisos.
  await page.getByTestId("building-card").filter({ hasText: "dokploy-01" }).click();
  await expect(page.getByTestId("inspector-title")).toContainText("dokploy-01");
  await expect(page.getByTestId("floor-item")).toHaveCount(5);
  await page.screenshot({ path: `${CAPTURES}/02-edificio.png` });

  // 4. Click en un piso: selección resaltada + chip con el nombre del piso.
  await page.getByTestId("floor-item").filter({ hasText: "Sala de máquinas" }).click();
  const chip = page.getByTestId("floor-chip");
  await expect(chip).toBeVisible();
  await expect(chip).toContainText(/Sala de máquinas/i);
  await expect(page.getByTestId("agent-item")).toHaveCount(2);
  await page.screenshot({ path: `${CAPTURES}/03-piso.png` });

  // 5. Click en un agente abre su ficha.
  await page.getByTestId("agent-item").filter({ hasText: "Disk Watch" }).click();
  const detail = page.getByTestId("agent-detail");
  await expect(detail).toBeVisible();
  await expect(page.getByTestId("inspector-title")).toContainText("Disk Watch");
  await expect(detail).toContainText(/error/i);
  await page.screenshot({ path: `${CAPTURES}/04-agente.png` });

  // 7. Sin errores de consola ni de página.
  expect(errors).toEqual([]);
});

test("click directo sobre el canvas selecciona un edificio, piso o agente", async ({ page }) => {
  const errors = trackErrors(page);
  await openCity(page);
  await expect(page.getByTestId("building-card")).toHaveCount(3);

  const box = await page.getByTestId("city-canvas").boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;

  // 6. Barre una rejilla de puntos hasta que un click saque al inspector del nivel mundo.
  let hit = false;
  for (let row = 2; row <= 8 && !hit; row++) {
    for (let col = 1; col <= 9 && !hit; col++) {
      await page.mouse.click(box.x + (box.width * col) / 10, box.y + (box.height * row) / 10);
      if ((await page.getByTestId("building-card").count()) === 0) hit = true;
    }
  }
  expect(hit).toBe(true);
  await expect(page.getByTestId("inspector-title")).not.toBeEmpty();

  expect(errors).toEqual([]);
});

test("móvil 414×896: hoja inferior sin tapar la ciudad", async ({ page }) => {
  const errors = trackErrors(page);
  await page.setViewportSize({ width: 414, height: 896 });
  await openCity(page);

  const sheet = await page.getByTestId("inspector").boundingBox();
  expect(sheet).not.toBeNull();
  if (sheet) expect(sheet.height).toBeLessThanOrEqual(896 * 0.46 + 1);

  await page.screenshot({ path: `${CAPTURES}/05-movil.png` });
  expect(errors).toEqual([]);
});

test("luz: el selector vive en el navbar (no en el panel), es auto por defecto y se recuerda", async ({ page }) => {
  const errors = trackErrors(page);
  await openCity(page);

  // El panel de cámara ya no lleva controles de ciclo día/noche.
  await expect(page.getByTestId("view-toolbar").getByTestId("daynight-select")).toHaveCount(0);
  await expect(page.getByTestId("view-toolbar").locator("[data-testid^='daynight-']")).toHaveCount(0);

  // El navbar de administración sí, con auto, día y noche (sin «ciclo»).
  const select = page.getByTestId("admin-bar").getByTestId("daynight-select");
  await expect(select).toBeVisible();
  await expect(select).toHaveValue("auto");
  await expect(select.locator("option")).toHaveText(["Auto", "Día", "Noche"]);

  await select.selectOption("night");
  await expect(select).toHaveValue("night");

  await page.reload();
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByTestId("admin-bar").getByTestId("daynight-select")).toHaveValue("night");

  expect(errors).toEqual([]);
});
