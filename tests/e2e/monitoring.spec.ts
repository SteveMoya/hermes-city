import { expect, test, type Page } from "@playwright/test";
import type { MonitoredMetrics } from "../../src/lib/types";
import { defaultBundle, installMockApi, makeBuilding, type MockApi, type MockBuilding } from "./helpers/mock-api";

// S9: pestaña «Monitoreo» de «Administrar servidor». Indicadores tipo bisel con la última medición del
// latido y, al pulsar uno, una lista corta de los mayores consumidores. Todo contra la API simulada.

const MODERN = { id: "c-1", status: "online" as const, version: "v0.11.0" };
const OLD = { id: "c-1", status: "online" as const, version: "0.4.0" };

function metrics(extra: Partial<MonitoredMetrics> = {}): MonitoredMetrics {
  return { cpu: 42, ram: 63, disk: 81, load: 1.25, uptimeDays: 3, measuredAt: new Date(Date.now() - 10_000).toISOString(), ...extra };
}

const NET = [
  { iface: "eth0", rxBytesPerSec: 1_200_000, txBytesPerSec: 300_000 },
  { iface: "wg0", rxBytesPerSec: 4_000, txBytesPerSec: 2_000 },
];

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("Failed to load resource")) errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));
  return errors;
}

async function openMonitoring(page: Page, building: Partial<MockBuilding>, setup?: (mock: MockApi) => void): Promise<MockApi> {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, building)] });
  setup?.(mock);
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").first().click();
  await expect(page.getByTestId("admin-view")).toBeVisible();
  await page.getByTestId("tab-monitoring").click();
  await expect(page.getByTestId("tab-monitoring")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("monitoring-tab")).toBeVisible();
  return mock;
}

test("los indicadores se dibujan con su cifra en aria-label y la hora de medición", async ({ page }) => {
  const errors = trackErrors(page);
  await openMonitoring(page, { connector: MODERN, metrics: metrics({ net: NET }) });
  const tab = page.getByTestId("monitoring-tab");

  await expect(page.getByTestId("gauge-cpu").getByRole("img")).toHaveAttribute("aria-label", "CPU: 42 % de uso, normal");
  await expect(page.getByTestId("gauge-ram").getByRole("img")).toHaveAttribute("aria-label", "RAM: 63 % de uso, normal");
  await expect(page.getByTestId("gauge-disk").getByRole("img")).toHaveAttribute("aria-label", "Almacenamiento: 81 % de uso, alto");
  await expect(page.getByTestId("gauge-net").getByRole("img")).toHaveAttribute("aria-label", /^Red: bajada 1,2 MB\/s, subida 302 kB\/s$/);
  // El texto también se ve (el color nunca es la única señal).
  await expect(page.getByTestId("gauge-cpu")).toContainText("42 %");
  await expect(page.getByTestId("gauge-net")).toContainText("1,2 MB/s");
  await expect(tab.getByTestId("measured-at").first()).toContainText("Medido");
  // Sin GPU en un connector v0.11.0: el servidor no tiene GPU y el indicador no aparece.
  await expect(page.getByTestId("gauge-gpu")).toHaveCount(0);
  // Nada abierto hasta pulsar.
  await expect(page.getByTestId("monitoring-detail")).toHaveCount(0);
  for (const id of ["cpu", "ram", "disk", "net"]) await expect(page.getByTestId(`gauge-${id}`)).toHaveAttribute("aria-pressed", "false");
  expect(errors).toEqual([]);
});

test("con GPU aparece su indicador y su detalle lista cada GPU", async ({ page }) => {
  await openMonitoring(page, {
    connector: MODERN,
    metrics: metrics({ gpu: [{ name: "Tesla T4", util: 40, memUsedBytes: 2 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3 }, { name: "Tesla T4", util: 91 }], net: NET }),
  });
  await expect(page.getByTestId("gauge-gpu").getByRole("img")).toHaveAttribute("aria-label", "GPU: 91 % de uso, crítico (Máximo de 2 GPU)");
  await page.getByTestId("gauge-gpu").click();
  await expect(page.getByTestId("monitoring-detail")).toBeVisible();
  await expect(page.getByTestId("monitoring-gpu-row")).toHaveCount(2);
  await expect(page.getByTestId("monitoring-gpu-row").first()).toContainText("2.0 GiB / 16.0 GiB");
});

test("pulsar CPU muestra los procesos que más CPU usan; volver a pulsar lo cierra", async ({ page }) => {
  await openMonitoring(page, { connector: MODERN, metrics: metrics({ net: NET }) });
  await page.getByTestId("gauge-cpu").click();
  await expect(page.getByTestId("gauge-cpu")).toHaveAttribute("aria-pressed", "true");
  const detail = page.getByTestId("monitoring-detail");
  await expect(detail).toBeVisible();
  await expect(detail.getByTestId("monitoring-proc-row")).toHaveCount(4);
  await expect(detail.getByTestId("monitoring-proc-row").first()).toContainText("node");
  await expect(detail.getByTestId("monitoring-proc-row").first()).toContainText("42,5 %");

  // RAM ordena por memoria.
  await page.getByTestId("gauge-ram").click();
  await expect(page.getByTestId("gauge-cpu")).toHaveAttribute("aria-pressed", "false");
  await expect(detail.getByTestId("monitoring-proc-row").first()).toContainText("postgres");

  await page.getByTestId("gauge-ram").click();
  await expect(page.getByTestId("monitoring-detail")).toHaveCount(0);
});

test("sin lista de procesos, el detalle de CPU la pide con la acción proc.list", async ({ page }) => {
  const mock = await openMonitoring(page, { connector: MODERN, metrics: metrics() }, (m) => m.admin.bundles.set("srv-1", defaultBundle("srv-1", { processes: null })));
  await page.getByTestId("gauge-cpu").click();
  await expect(page.getByTestId("monitoring-detail")).toContainText("Aún no hay lista de procesos");
  await page.getByTestId("btn-monitoring-procs").click();
  await expect(page.getByTestId("monitoring-proc-row").first()).toBeVisible({ timeout: 30_000 });
  expect(mock.admin.actionRequests.some((r) => (r.body as { action?: string }).action === "proc.list")).toBe(true);
});

test("pulsar Red muestra cada interfaz con bajada y subida", async ({ page }) => {
  await openMonitoring(page, { connector: MODERN, metrics: metrics({ net: NET }) });
  await page.getByTestId("gauge-net").click();
  const rows = page.getByTestId("monitoring-net-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("eth0");
  await expect(rows.first()).toContainText("↓ 1,2 MB/s ↑ 300 kB/s");
  await expect(rows.nth(1)).toContainText("wg0");
});

test("Almacenamiento mide con la auditoría existente y lista los directorios más grandes", async ({ page }) => {
  const mock = await openMonitoring(page, { connector: MODERN, metrics: metrics({ net: NET }) });
  await page.getByTestId("gauge-disk").click();
  await page.getByTestId("btn-monitoring-disk-audit").click();
  await expect(page.getByTestId("monitoring-dir-row").first()).toBeVisible();
  expect(await page.getByTestId("monitoring-dir-row").count()).toBeLessThanOrEqual(5);
  const audits = mock.requests.filter((r) => r.method === "POST" && r.path === "/api/buildings/srv-1/storage").map((r) => r.body as { op?: string });
  expect(audits.map((b) => b.op)).toEqual(["audit"]);
});

test("connector antiguo: GPU y Red dicen «Sin datos» y por qué; CPU sigue con su cifra", async ({ page }) => {
  await openMonitoring(page, { connector: OLD, metrics: metrics() });
  for (const id of ["gpu", "net"]) {
    const gauge = page.getByTestId(`gauge-${id}`);
    await expect(gauge).toContainText("Sin datos");
    await expect(gauge).toContainText("Necesita connector v0.11.0");
  }
  await expect(page.getByTestId("gauge-net").getByRole("img")).toHaveAttribute("aria-label", "Red: sin datos. Necesita connector v0.11.0");
  await expect(page.getByTestId("gauge-cpu")).toContainText("42 %");
  await page.getByTestId("gauge-net").click();
  await expect(page.getByTestId("monitoring-detail")).toContainText("Necesita connector v0.11.0");
});

test("sin métricas: todo «Sin datos», nada inventado", async ({ page }) => {
  await openMonitoring(page, { connector: MODERN, metrics: null });
  for (const id of ["cpu", "ram", "disk", "net"]) await expect(page.getByTestId(`gauge-${id}`)).toContainText("Sin datos");
  await expect(page.getByTestId("gauge-cpu")).toContainText("El connector no ha enviado métricas");
});

test.describe("móvil 414×896", () => {
  test.use({ viewport: { width: 414, height: 896 } });

  test("los indicadores y el detalle caben sin scroll horizontal", async ({ page }) => {
    await openMonitoring(page, { connector: MODERN, metrics: metrics({ gpu: [{ name: "NVIDIA GeForce RTX 4090 Laptop GPU con nombre largo", util: 55 }], net: NET }) });
    await page.getByTestId("gauge-net").click();
    await expect(page.getByTestId("monitoring-detail")).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const tab = await page.getByTestId("monitoring-tab").evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    expect(tab.scroll).toBeLessThanOrEqual(tab.client);
  });
});
