import { expect, test, type Route } from "@playwright/test";
import { installMockApi, makeBuilding } from "./helpers/mock-api";

// Fase 4 (DT2): añadir un pack nuevo no requiere recompilar el frontend.
// El pack «e2e-extra» solo existe en la respuesta interceptada de registry.json,
// nunca en el bundle; si la carga volviera al bundle, el editor no lo ofrecería.

const EXTRA_PACK = {
  id: "e2e-extra",
  label: "Pack de prueba",
  look: { hair: "bald", headwear: "none", top: "uniform", bottom: "pants", glasses: false, beard: false },
  base: { skin: "#B0C4DE" },
  palettes: { cobalt: { accent: "#FF00AA" } },
};

test("un pack que solo está en registry.json se ofrece, se elige y sobrevive a recargar", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));

  await installMockApi(page, { authed: true, buildings: [makeBuilding(1)] });

  // El registro real más un pack extra: nada de esto está en el bundle.
  await page.route("**/sprites/registry.json", async (route: Route) => {
    const real = (await (await route.fetch()).json()) as { packs: unknown[] };
    await route.fulfill({ json: { ...real, packs: [...real.packs, EXTRA_PACK] } });
  });

  // El mock no persiste agentes: este manejador (posterior, por tanto prioritario) guarda el sprite
  // elegido y lo devuelve en /api/world, que es lo que hace la recarga. El resto cae al mock.
  const agentId = "srv-1-f0-a0";
  let sprite = { pack: "office-worker", palette: "cobalt" };
  const patches: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/agents/" + agentId && request.method() === "PATCH") {
      const body = request.postDataJSON() as { sprite?: typeof sprite };
      patches.push(body);
      if (body.sprite) sprite = body.sprite;
      return route.fulfill({ status: 200, json: { id: agentId } });
    }
    if (path === "/api/world" && request.method() === "GET") {
      return route.fulfill({
        json: {
          id: "w",
          name: "Mi ciudad",
          ownerId: "o",
          alerts: [],
          buildings: [
            {
              id: "srv-1",
              name: "server-1",
              host: "10.0.0.1",
              provider: "Hetzner",
              region: "eu",
              os: "linux",
              state: "healthy",
              skin: { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "night" },
              position: { x: 0, z: 0 },
              metrics: null,
              connector: null,
              floors: [
                {
                  id: "srv-1-f0",
                  name: "Sala de máquinas",
                  kind: "infra",
                  position: 0,
                  capacity: 4,
                  agents: [
                    { id: agentId, name: "agente-uno", role: "ops", state: "working", model: "hermes-x", task: "revisar discos", sprite, tokensToday: 10, lastSeenAt: "2026-11-26T12:00:00.000Z", source: "manual" },
                  ],
                },
              ],
            },
          ],
        },
      });
    }
    return route.fallback();
  });

  const openEditor = async (): Promise<void> => {
    await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
    await page.getByTestId("admin-servers").click();
    await page.getByTestId("server-edit").click();
    await expect(page.getByTestId("edit-agent")).toHaveCount(1);
  };

  await page.goto("/?source=api");
  await openEditor();

  const pack = page.getByTestId("agent-pack");
  await expect(pack.locator("option")).toContainText(["Núcleo", "Bots", "Mascotas", "Pack de prueba"]);

  await pack.selectOption("e2e-extra");
  await expect(pack).toHaveValue("e2e-extra");
  expect(patches).toEqual([{ sprite: { pack: "e2e-extra", palette: "cobalt" } }]);
  await pack.scrollIntoViewIfNeeded();
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: `${process.env.E2E_SHOT_DIR}/pack-extra-seleccionado.png` });

  // La recarga trae el pack guardado y la ciudad se vuelve a dibujar con él.
  await page.reload();
  await openEditor();
  await expect(page.getByTestId("agent-pack")).toHaveValue("e2e-extra");
  expect(errors).toEqual([]);
});
