import { expect, test, type Page } from "@playwright/test";
import { defaultBundle, installMockApi, makeBuilding, sampleCrowdSec, type MockApi, type MockBuilding } from "./helpers/mock-api";

// S6: sección «CrowdSec» en la pestaña «Seguridad» de «Administrar servidor». Instalar (con confirmación
// escrita), actualizar alertas y decisiones, buscar, inscribir en la Console sin que la clave se vuelva a
// ver, «Todos los servidores» y el bloqueo por versión del connector. Todo contra la API simulada.

const MODERN = { id: "c-1", status: "online" as const, version: "v0.11.0" };
const OLD = { id: "c-1", status: "online" as const, version: "v0.10.2" };
// Forma de las claves de la Console; valor inventado.
const ENROLL_KEY = "cl5r8zvzs000009l8bkf4e1fs";

async function openSecurity(page: Page, buildings: Array<Partial<MockBuilding>>, setup?: (mock: MockApi) => void): Promise<MockApi> {
  const mock = await installMockApi(page, { authed: true, buildings: buildings.map((b, i) => makeBuilding(i + 1, b)) });
  setup?.(mock);
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").first().click();
  await expect(page.getByTestId("admin-view")).toBeVisible();
  await page.getByTestId("tab-security").click();
  await expect(page.getByTestId("crowdsec-section")).toBeVisible();
  return mock;
}

const bodies = (mock: MockApi) => mock.admin.actionRequests.map((r) => r.body as { action: string; args?: { key?: string }; confirm?: string });

test("sin CrowdSec: «Instalar CrowdSec» pide escribir el nombre y, al terminar, aparecen alertas y decisiones", async ({ page }) => {
  const mock = await openSecurity(page, [{ name: "Dokploy Producción", connector: MODERN }]);
  const section = page.getByTestId("crowdsec-section");
  await expect(section.getByTestId("crowdsec-unavailable")).toBeVisible();
  await expect(section).toContainText("repositorio oficial firmado");

  await section.getByTestId("crowdsec-install").click();
  const dialog = page.getByTestId("typed-confirm");
  await expect(dialog).toContainText("Instalar CrowdSec");
  await dialog.getByTestId("typed-confirm-input").fill("otro nombre");
  await expect(dialog.getByRole("button", { name: "Instalar CrowdSec" })).toBeDisabled();
  await dialog.getByTestId("typed-confirm-input").fill("Dokploy Producción");
  await dialog.getByRole("button", { name: "Instalar CrowdSec" }).click();

  await expect(section.getByTestId("crowdsec-alerts")).toBeVisible();
  expect(bodies(mock)).toContainEqual({ action: "crowdsec.install", confirm: "Dokploy Producción" });
  await expect(section.getByTestId("crowdsec-version")).toContainText("v1.6.4");
  await expect(section.getByTestId("crowdsec-counts")).toContainText("2 alertas · 2 decisiones activas");
  await expect(section.getByTestId("crowdsec-counts")).toContainText("ban: 1, captcha: 1");
  await expect(section.getByTestId("crowdsec-alert-row")).toHaveCount(2);
  await expect(section.getByTestId("crowdsec-alerts")).toContainText("crowdsecurity/ssh-bf");
  await expect(section.getByTestId("crowdsec-alerts")).toContainText("192.0.2.10");
  await expect(section.getByTestId("crowdsec-decisions")).toContainText("198.51.100.0/24");
  await expect(section.getByTestId("crowdsec-decisions")).toContainText("23h00m00s");
});

test("instalado: «Actualizar» pide crowdsec.refresh sin confirmación y la búsqueda filtra alertas y decisiones", async ({ page }) => {
  const mock = await openSecurity(page, [{ connector: MODERN }], (m) => {
    m.admin.bundles.set("srv-1", defaultBundle("srv-1", { capabilities: { ...defaultBundle("srv-1").capabilities, crowdsec: true }, crowdsec: sampleCrowdSec() }));
  });
  const section = page.getByTestId("crowdsec-section");
  await section.getByTestId("crowdsec-refresh").click();
  await expect.poll(() => bodies(mock)).toContainEqual({ action: "crowdsec.refresh" });
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0);

  await section.getByTestId("crowdsec-search").fill("probing");
  await expect(section.getByTestId("crowdsec-alert-row")).toHaveCount(1);
  await expect(section.getByTestId("crowdsec-decision-row")).toHaveCount(0);
  await expect(section.getByTestId("crowdsec-search-count")).toContainText("1 de 4");
  await section.getByTestId("crowdsec-search").fill("captcha");
  await expect(section.getByTestId("crowdsec-alert-row")).toHaveCount(0);
  await expect(section.getByTestId("crowdsec-decision-row")).toHaveCount(1);
  await section.getByTestId("crowdsec-search").fill("nada-que-coincida");
  await expect(section.getByTestId("crowdsec-search-count")).toHaveText("Sin resultados para esa búsqueda.");
});

test("inscribir en la Console: valida el formato, confirma con el nombre y la clave no vuelve a verse", async ({ page }) => {
  const mock = await openSecurity(page, [{ name: "web-01", connector: MODERN }], (m) => {
    m.admin.bundles.set("srv-1", defaultBundle("srv-1", { capabilities: { ...defaultBundle("srv-1").capabilities, crowdsec: true }, crowdsec: sampleCrowdSec() }));
  });
  const enroll = page.getByTestId("crowdsec-enroll");
  const key = enroll.getByTestId("crowdsec-enroll-key");
  await expect(key).toHaveAttribute("type", "password");
  await expect(enroll).toContainText("aceptar la instancia");

  await key.fill("-mal formada");
  await key.blur();
  await expect(enroll.getByTestId("crowdsec-enroll-error")).toContainText("formato");
  await expect(enroll.getByTestId("crowdsec-enroll-submit")).toHaveAttribute("aria-disabled", "true");

  await key.fill(ENROLL_KEY);
  await enroll.getByTestId("crowdsec-enroll-submit").click();
  const dialog = page.getByTestId("typed-confirm");
  await dialog.getByTestId("typed-confirm-input").fill("web-01");
  await dialog.getByRole("button", { name: "Inscribir" }).click();

  await expect(enroll.getByTestId("crowdsec-enroll-sent")).toBeVisible();
  expect(bodies(mock)).toContainEqual({ action: "crowdsec.enroll", args: { key: ENROLL_KEY }, confirm: "web-01" });
  await expect(key).toHaveValue("");
  // El historial muestra solo la forma redactada y la página no contiene la clave en ningún sitio.
  await expect(page.getByTestId("admin-view")).toContainText("…e1fs");
  expect(await page.content()).not.toContain(ENROLL_KEY);
});

test("«Todos los servidores» suma por servidor y mezcla las alertas por hora", async ({ page }) => {
  await openSecurity(page, [{ name: "Alfa", connector: MODERN }, { name: "Beta", connector: MODERN }, { name: "Gamma", connector: null }], (m) => {
    const caps = { ...defaultBundle("srv-1").capabilities, crowdsec: true };
    m.admin.bundles.set("srv-1", defaultBundle("srv-1", { capabilities: caps, crowdsec: sampleCrowdSec() }));
    m.admin.bundles.set(
      "srv-2",
      defaultBundle("srv-2", {
        capabilities: caps,
        crowdsec: sampleCrowdSec({
          alerts: [{ id: 1, scenario: "crowdsecurity/http-bad-user-agent", sourceIp: "198.51.100.77", sourceCountry: "ES", createdAt: new Date(Date.now() - 60_000).toISOString(), eventsCount: 2 }],
          decisions: [],
        }),
      }),
    );
  });
  const section = page.getByTestId("crowdsec-section");
  await section.getByTestId("crowdsec-all").click();
  await expect(section.getByTestId("crowdsec-all")).toHaveAttribute("aria-pressed", "true");
  await expect(section.getByTestId("crowdsec-all-server-row")).toHaveCount(3);
  await expect(section.getByTestId("crowdsec-all-totals")).toContainText("3 alertas · 2 decisiones activas en 3 servidores");
  const rows = section.getByTestId("crowdsec-alert-row");
  await expect(rows).toHaveCount(3);
  // La más reciente (Beta, hace 1 min) va primero.
  await expect(rows.first()).toContainText("Beta");
  await expect(rows.first()).toContainText("198.51.100.77");
  await section.getByTestId("crowdsec-search").fill("ssh");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Alfa");
});

test("con un connector anterior a v0.11.0 la sección lo dice y no deja instalar", async ({ page }) => {
  const mock = await openSecurity(page, [{ connector: OLD }]);
  const section = page.getByTestId("crowdsec-section");
  await expect(section.getByTestId("crowdsec-version-block")).toHaveText("Actualiza el connector a v0.11.0 para usar CrowdSec desde el panel");
  await expect(section.getByTestId("crowdsec-install")).toHaveAttribute("aria-disabled", "true");
  await section.getByTestId("crowdsec-install").click({ force: true });
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0);
  expect(bodies(mock).some((b) => b.action.startsWith("crowdsec."))).toBe(false);
});
