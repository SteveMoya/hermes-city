import { expect, test } from "@playwright/test";
import { installMockApi, makeBuilding } from "./helpers/mock-api";

// SEO/GEO del build estático: metadatos, datos estructurados, imagen social, robots/sitemap/llms
// y el enlace al repositorio en la vista pública. Se comprueba el HTML servido, no el código.
const SITE = "https://agents.stevemoya.me";
const REPO = "https://github.com/SteveMoya/hermes-city";

test("SEO: metadatos, Open Graph, datos estructurados y recursos sociales", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveTitle(/Hermes City/);
  const description = await page.locator('meta[name="description"]').getAttribute("content");
  expect(description?.length ?? 0).toBeGreaterThan(80);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /index/);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", `${SITE}/`);
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute("href", "/favicon.svg");
  await expect(page.locator('link[rel="icon"][type="image/x-icon"]')).toHaveAttribute("href", "/favicon.ico");
  // El .ico trae 16, 32 y 48 px (cabecera ICONDIR: 3 imágenes) y el icono de iOS es un PNG de 180x180.
  const ico = await (await page.request.get("/favicon.ico")).body();
  expect(ico.readUInt16LE(2)).toBe(1);
  expect(ico.readUInt16LE(4)).toBe(3);
  const apple = await (await page.request.get("/apple-touch-icon.png")).body();
  expect(apple.readUInt32BE(16)).toBe(180);
  expect(apple.readUInt32BE(20)).toBe(180);

  await expect(page.locator('meta[property="og:type"]')).toHaveAttribute("content", "website");
  await expect(page.locator('meta[property="og:site_name"]')).toHaveAttribute("content", "Hermes City");
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute("content", /Hermes City/);
  await expect(page.locator('meta[property="og:url"]')).toHaveAttribute("content", `${SITE}/`);
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", `${SITE}/og-image.png`);
  await expect(page.locator('meta[property="og:image:width"]')).toHaveAttribute("content", "1200");
  await expect(page.locator('meta[property="og:image:height"]')).toHaveAttribute("content", "630");
  await expect(page.locator('meta[property="og:image:alt"]')).toHaveAttribute("content", /ciudad/i);

  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute("content", "summary_large_image");
  await expect(page.locator('meta[name="twitter:image"]')).toHaveAttribute("content", `${SITE}/og-image.png`);

  // JSON-LD: un solo bloque con @graph y los tipos que describen el producto.
  const blocks = page.locator('script[type="application/ld+json"]');
  await expect(blocks).toHaveCount(1);
  const raw = await blocks.first().textContent();
  const data = JSON.parse(raw ?? "{}") as { "@graph"?: Array<{ "@type": string }> };
  const types = (data["@graph"] ?? []).map((node) => node["@type"]);
  expect(types).toContain("WebSite");
  expect(types).toContain("SoftwareApplication");
  expect(types).toContain("Person");

  // La imagen social es un PNG real de 1200x630 (cabecera IHDR).
  const image = await page.request.get("/og-image.png");
  expect(image.status()).toBe(200);
  expect(image.headers()["content-type"]).toContain("image/png");
  const bytes = await image.body();
  expect(bytes.subarray(1, 4).toString("latin1")).toBe("PNG");
  expect(bytes.readUInt32BE(16)).toBe(1200);
  expect(bytes.readUInt32BE(20)).toBe(630);
});

test("SEO: HTML estático comprensible sin JavaScript y enlace al repositorio", async ({ page }) => {
  // Los rastreadores que no ejecutan JS (la mayoría de los de IA) reciben el <noscript>.
  const html = await (await page.request.get("/")).text();
  expect(html).toMatch(/<noscript>[\s\S]*Hermes City/i);
  expect(html).toMatch(/<noscript>[\s\S]*github\.com\/SteveMoya\/hermes-city/);
  expect(html).toMatch(/<noscript>[\s\S]*city builder/i);
  expect(html).toMatch(/"application\/ld\+json"/);
});

test("SEO: robots.txt, sitemap.xml y llms.txt", async ({ page }) => {
  const robots = await (await page.request.get("/robots.txt")).text();
  expect(robots).toContain(`Sitemap: ${SITE}/sitemap.xml`);
  expect(robots).toMatch(/Disallow: \/debug/);
  expect(robots).not.toMatch(/^Disallow: \/$/m);
  expect(robots).toMatch(/^User-agent: \*$/m);
  expect(robots).toMatch(/^Allow: \/$/m);

  const sitemap = await (await page.request.get("/sitemap.xml")).text();
  expect(sitemap).toContain(`<loc>${SITE}/</loc>`);

  const llms = await (await page.request.get("/llms.txt")).text();
  expect(llms).toContain(REPO);
  expect(llms).toMatch(/city builder/i);
});

test("vista pública: botón de GitHub con logo hacia el repositorio", async ({ page }) => {
  await installMockApi(page, { authed: false, buildings: [makeBuilding(1)] });
  await page.goto("/?source=api");
  await expect(page.getByTestId("public-status")).toHaveText(/En vivo/);

  const link = page.getByTestId("github-link");
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", REPO);
  await expect(link).toHaveAttribute("rel", /noopener/);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAccessibleName(/github/i);
  await expect(link.locator("svg")).toHaveCount(1);
});
