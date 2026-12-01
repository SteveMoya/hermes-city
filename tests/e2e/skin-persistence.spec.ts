import { expect, test, type Page, type Response } from "@playwright/test";
import { installMockApi, makeBuilding } from "./helpers/mock-api";

// Fase 4, DT1: «cambiar un skin sobrevive a recargar». El aspecto guardado con
// PATCH /api/buildings/:id debe volver tras recargar, tanto en el editor como en el mundo que
// recibe la escena 3D. La fuente de verdad de la aserción es el mundo servido, no la petición
// enviada: si el servidor perdiera un campo, el formulario recargado no bastaría para notarlo.

const FACTORY = { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "night" } as const;
const SAVED = { style: "brick", facadeColor: "#123456", accentColor: "#FEDCBA", timeOfDay: "day" } as const;

interface SkinPayload {
  facadeColor?: unknown;
  accentColor?: unknown;
  timeOfDay?: unknown;
  style?: unknown;
}

async function ready(page: Page): Promise<void> {
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
}

/** Abre el editor del servidor por su nombre exacto. */
async function openEditor(page: Page, name: string): Promise<void> {
  await page.getByTestId("admin-servers").click();
  const row = page.getByTestId("server-row").filter({ has: page.getByTestId("server-row-name").filter({ hasText: new RegExp(`^${name}$`) }) });
  await row.getByTestId("server-edit").click();
  await expect(page.getByTestId("edit-server")).toBeVisible();
}

/** Espera la respuesta del mundo que pide la propia app (la que alimenta la escena 3D). */
function worldResponse(page: Page, path: "/api/world" | "/api/public/world"): Promise<Response> {
  return page.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().method() === "GET");
}

async function skinOf(response: Response, id: string): Promise<SkinPayload | undefined> {
  const world = (await response.json()) as { buildings: Array<{ id: string; skin: SkinPayload }> };
  return world.buildings.find((b) => b.id === id)?.skin;
}

test("el aspecto guardado sobrevive a recargar: editor y mundo 3D reciben el estilo y los colores", async ({ page }, testInfo) => {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1), makeBuilding(2)] });
  await page.goto("/?source=api");
  await ready(page);

  // Punto de partida: los valores de fábrica, sin estilo fijado (automático).
  await openEditor(page, "server-1");
  await expect(page.getByTestId("edit-facade")).toHaveValue(FACTORY.facadeColor);
  await expect(page.getByTestId("edit-accent")).toHaveValue(FACTORY.accentColor);
  await expect(page.getByTestId("style-auto")).toBeChecked();

  // Cambiar estilo, colores e iluminación, y guardar.
  await page.getByTestId(`style-${SAVED.style}`).check({ force: true });
  await page.getByTestId("edit-facade").fill(SAVED.facadeColor);
  await page.getByTestId("edit-accent").fill(SAVED.accentColor);
  await page.getByRole("radio", { name: "Fachada de día" }).check({ force: true });
  await page.getByTestId("edit-save-skin").click();
  // «Guardado» solo aparece si el mundo que se vuelve a pedir trae lo enviado (si no, el formulario sigue con cambios).
  await expect(page.getByTestId("edit-server").getByRole("status").filter({ hasText: "Guardado" }), "el mundo devuelto tras guardar no trae el skin").toBeVisible();
  const patch = mock.requests.filter((r) => r.method === "PATCH" && r.path === "/api/buildings/srv-1");
  expect(patch).toHaveLength(1);
  expect(patch[0]?.body).toEqual({ skin: SAVED });

  // Recargar: el mundo que recibe la escena trae el skin guardado, no el de fábrica.
  const adminWorld = worldResponse(page, "/api/world");
  await page.reload();
  await ready(page);
  expect(await skinOf(await adminWorld, "srv-1")).toEqual(SAVED);
  // El otro edificio conserva su aspecto de fábrica: el cambio no se filtra a los vecinos.
  expect(await skinOf(await adminWorld, "srv-2")).toEqual(FACTORY);

  // El editor recién montado vuelve a mostrar lo guardado.
  await openEditor(page, "server-1");
  await expect(page.getByTestId("edit-facade")).toHaveValue(SAVED.facadeColor);
  await expect(page.getByTestId("edit-accent")).toHaveValue(SAVED.accentColor);
  await expect(page.getByTestId(`style-${SAVED.style}`)).toBeChecked();
  await expect(page.getByRole("radio", { name: "Fachada de día" })).toBeChecked();
  await expect(page.getByTestId("edit-save-skin")).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath("editor-recargado.png") });

  // La vista pública también dibuja ese edificio con el skin guardado.
  await page.getByTestId("manager-close").click();
  await expect(page.getByTestId("server-manager")).toHaveCount(0);
  const publicWorld = worldResponse(page, "/api/public/world");
  await page.getByTestId("admin-logout").click();
  await expect(page.getByTestId("access-button")).toBeVisible();
  expect(await skinOf(await publicWorld, "p-0")).toEqual(SAVED);
});
