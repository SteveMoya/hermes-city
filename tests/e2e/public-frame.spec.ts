import { expect, test, type Page } from "@playwright/test";
import { installMockApi, makeBuilding } from "./helpers/mock-api";

// Marco público (comandos onboard + bolder): landmark, descripción del producto y resumen
// agregado en texto accesible, CTA primaria al repositorio y estado vacío con salida real.
// Sobre el canvas solo se ve una línea que dice qué es el producto; la explicación completa y el
// resumen agregado viven en texto para lectores de pantalla.
const REPO = "https://github.com/SteveMoya/hermes-city";

async function ready(page: Page): Promise<void> {
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
}

test("vista pública: landmark, descripción del producto y resumen agregado", async ({ page }) => {
  await installMockApi(page, {
    authed: false,
    buildings: [makeBuilding(1), makeBuilding(2), makeBuilding(3)],
  });
  await page.goto("/?source=api");
  await ready(page);

  // Un landmark real, no un div suelto.
  const main = page.getByRole("main");
  await expect(main).toHaveCount(1);

  // Quien llega desde un enlace ve qué es el producto sin depender de un lector de pantalla.
  const tagline = page.getByTestId("public-tagline");
  await expect(tagline).toBeVisible();
  await expect(tagline).toContainText(/servidor/i);
  await expect(tagline).toContainText(/agente/i);

  // La metáfora del producto se explica en texto accesible.
  await expect(main).toContainText(/cada edificio es un servidor/i);
  await expect(main).toContainText(/cada piso,? un departamento/i);
  await expect(main).toContainText(/cada sprite,? un agente/i);

  // Resumen agregado: solo conteos que el snapshot público ya expone.
  const summary = page.getByTestId("public-summary");
  await expect(summary).toContainText(/3 servidores/i);
  await expect(summary).toContainText(/6 departamentos/i);
  await expect(summary).toContainText(/3 agentes/i);

  // Nada de hosts, nombres reales ni métricas en la capa pública.
  const accessibleText = await main.innerText();
  expect(accessibleText).not.toMatch(/server-\d|10\.0\.0|hetzner|secreto|hermes-x/i);

  // CTA primaria: nombra la acción y apunta al repositorio.
  const cta = page.getByRole("link", { name: /monta|instala/i });
  await expect(cta).toHaveCount(1);
  await expect(cta).toHaveAttribute("href", REPO);
  await expect(cta).toHaveAttribute("target", "_blank");
  await expect(cta).toHaveAttribute("rel", /noopener/);

  // "Acceso" sigue siendo el disparador del diálogo de login.
  await page.getByTestId("access-button").click();
  await expect(page.getByTestId("login-dialog")).toBeVisible();

  // Capturas de la vista pública en los dos tamaños que importan (tests/e2e/captures es generado).
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: "tests/e2e/captures/06-publico.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "tests/e2e/captures/07-publico-movil.png" });
});

test("estado vacío público: qué aparecerá, por qué importa y salida al repositorio", async ({ page }) => {
  await installMockApi(page, { authed: false, buildings: [] });
  await page.goto("/?source=api");

  const empty = page.getByTestId("empty-city");
  await expect(empty).toBeVisible();

  // Qué aparecerá aquí y por qué importa, sin prometer datos inventados.
  await expect(empty).toContainText(/cada edificio es un servidor/i);
  await expect(empty).toContainText(/de un vistazo|sin abrir una tabla/i);

  // Una salida real: el repositorio.
  const exit = empty.getByRole("link");
  await expect(exit).toHaveCount(1);
  await expect(exit).toHaveAttribute("href", REPO);
  await expect(exit).toHaveAccessibleName(/repositorio|github/i);
});
