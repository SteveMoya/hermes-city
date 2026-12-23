import { expect, test, type Page } from "@playwright/test";
import type { AgentKeyInfo } from "../../src/lib/keys-protocol";
import { AGENT_KEY_SECRET_PATTERN } from "../../src/lib/keys-protocol";
import { installKeysMock, makeKey, type KeysMock } from "./helpers/keys-mock";
import { installMockApi, makeBuilding, type MockApi } from "./helpers/mock-api";

// «Claves» es la vista de gestión de las claves de agente (API y MCP): lista corta con búsqueda y
// detalle al pulsar, alta con el secreto mostrado una sola vez, revocación, eliminación y concesión
// de terminal completa por servidor. Se prueba contra la API simulada del contrato
// `keys-protocol.ts`; no hace falta Worker.

const DAY = 86_400_000;
const at = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
/** Ruta de capturas opcional (verificación visual manual): `KEYS_CAPTURES=/ruta pnpm exec playwright test …`. */
const CAPTURES = process.env["KEYS_CAPTURES"];

async function capture(page: Page, name: string): Promise<void> {
  if (!CAPTURES) return;
  const size = page.viewportSize();
  await page.screenshot({ path: `${CAPTURES}/${name}-${size?.width ?? 0}x${size?.height ?? 0}.png` });
}

function fleet() {
  return [makeBuilding(1), makeBuilding(2), makeBuilding(3)];
}

function seededKeys(): AgentKeyInfo[] {
  return [
    makeKey(1, { name: "revocada antigua", status: "revoked", revokedAt: at(-DAY), createdAt: at(-1 * DAY) }),
    makeKey(2, { name: "agente de lectura", scopes: ["read", "audit"], lastUsedAt: at(-3 * 3_600_000), createdAt: at(-20 * DAY) }),
    makeKey(3, { name: "caducada", status: "expired", expiresAt: at(-2 * DAY), createdAt: at(-90 * DAY) }),
    makeKey(4, { name: "operador con terminal", kind: "mcp", scopes: ["read", "actions", "terminal:pty"], buildingIds: ["srv-1", "srv-3"], ptyBuildingIds: ["srv-3"], createdAt: at(-2 * DAY), expiresAt: at(5 * DAY) }),
  ];
}

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));
  return errors;
}

interface Opened {
  api: MockApi;
  keys: KeysMock;
}

async function openCity(page: Page, initial: AgentKeyInfo[] = seededKeys()): Promise<Opened> {
  const api = await installMockApi(page, { authed: true, buildings: fleet() });
  const keys = await installKeysMock(page, api, { keys: initial });
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  return { api, keys };
}

async function openKeys(page: Page, initial: AgentKeyInfo[] = seededKeys()): Promise<Opened> {
  const opened = await openCity(page, initial);
  await page.getByTestId("admin-keys").click();
  await expect(page.getByTestId("keys-view")).toBeVisible();
  return opened;
}

const row = (page: Page, id: string) => page.locator(`[data-testid='key-row'][data-key-id='${id}']`);

/** El secreto no está en ningún sitio del documento: ni texto, ni atributos, ni valores de campo. */
async function secretLeaks(page: Page, secret: string): Promise<string[]> {
  return page.evaluate((needle) => {
    const found: string[] = [];
    if (document.documentElement.outerHTML.includes(needle)) found.push("dom");
    for (const input of Array.from(document.querySelectorAll("input, textarea"))) {
      if ((input as HTMLInputElement).value.includes(needle)) found.push("input");
    }
    for (const store of [window.localStorage, window.sessionStorage]) {
      for (let i = 0; i < store.length; i++) {
        const name = store.key(i) ?? "";
        if (name.includes(needle) || (store.getItem(name) ?? "").includes(needle)) found.push("storage");
      }
    }
    if (window.location.href.includes(needle)) found.push("url");
    if (document.cookie.includes(needle)) found.push("cookie");
    return found;
  }, secret);
}

test("«Claves» va tras «Conectores» en la barra y abre una vista de primer nivel", async ({ page }) => {
  const { keys } = await openCity(page);

  // Orden de los botones de gestión de la barra.
  const order = await page.getByTestId("admin-bar").locator("button[data-testid^='admin-']").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid")));
  expect(order.slice(0, 4)).toEqual(["admin-servers", "admin-connectors", "admin-keys", "admin-audit"]);
  await expect(page.getByTestId("admin-keys")).toHaveText("Claves");
  // Abrir la ciudad no pide claves: solo al entrar en la vista.
  expect(keys.requests).toEqual([]);

  await page.getByTestId("admin-keys").click();
  const manager = page.getByTestId("server-manager");
  await expect(manager.getByRole("heading", { level: 2 })).toHaveText("Claves");
  await expect(page.getByTestId("keys-view")).toBeVisible();
  await expect(page.getByTestId("server-list")).toHaveCount(0);
  await expect(page.getByTestId("connectors-view")).toHaveCount(0);
  // Vista de primer nivel: sin «volver», y Escape cierra el panel.
  await expect(page.getByTestId("manager-back")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(manager).toHaveCount(0);

  // «Servidores» y «Conectores» siguen abriendo lo suyo.
  await page.getByTestId("admin-servers").click();
  await expect(manager.getByRole("heading", { level: 2 })).toHaveText("Servidores");
  await expect(page.getByTestId("keys-view")).toHaveCount(0);
  await page.getByTestId("manager-close").click();
  await page.getByTestId("admin-connectors").click();
  await expect(manager.getByRole("heading", { level: 2 })).toHaveText("Conectores");
  await expect(page.getByTestId("manager-back")).toHaveCount(0);
});

test("lista corta: nombre, tipo, prefijo y estado; pulsar una fila abre su detalle (una a la vez)", async ({ page }) => {
  const errors = trackErrors(page);
  const { keys } = await openKeys(page);

  await expect(page.getByTestId("key-row")).toHaveCount(4);
  await expect(page.getByTestId("key-row-name")).toHaveText(["operador con terminal", "agente de lectura", "caducada", "revocada antigua"]);
  await expect(page.getByTestId("keys-count")).toHaveText("2 claves activas de 50 · 4 en total");
  // Vista corta: ningún detalle abierto, ni alcances, ni caducidad, ni acciones.
  await expect(page.getByTestId("key-detail")).toHaveCount(0);
  await expect(page.getByTestId("key-row-scopes")).toHaveCount(0);
  await expect(page.getByTestId("key-row-revoke")).toHaveCount(0);
  await expect(page.getByTestId("key-row-toggle")).toHaveCount(4);
  for (const toggle of await page.getByTestId("key-row-toggle").all()) await expect(toggle).toHaveAttribute("aria-expanded", "false");

  const reader = row(page, "key-2");
  await expect(reader).toHaveAttribute("data-status", "active");
  await expect(reader.getByTestId("key-row-kind")).toContainText("API");
  await expect(reader.getByTestId("key-row-prefix")).toHaveText("ack_api_AAAAAA…");
  await expect(reader.getByTestId("key-row-status")).toContainText("Activa");
  await reader.getByTestId("key-row-toggle").click();
  await expect(reader.getByTestId("key-row-toggle")).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("key-detail")).toHaveCount(1);
  await expect(reader.getByTestId("key-detail")).toBeVisible();
  const detailId = await reader.getByTestId("key-detail").getAttribute("id");
  await expect(reader.getByTestId("key-row-toggle")).toHaveAttribute("aria-controls", detailId ?? "");
  await expect(reader.getByTestId("key-row-scopes").locator("li")).toHaveText(["Leer estado", "Leer auditoría"]);
  await expect(reader.getByTestId("key-row-servers")).toHaveText("Todos");
  await expect(reader.getByTestId("key-row-status")).toContainText("Activa");
  await expect(reader.getByTestId("key-row-expires")).toContainText(/en (59|60) días/);
  await expect(reader.getByTestId("key-row-expires").locator("time")).toHaveAttribute("datetime", keys.keys[1]?.expiresAt ?? "");
  await expect(reader.getByTestId("key-row-last-used")).toHaveText("hace 3 h");
  await expect(reader.getByTestId("key-row-created")).toContainText("steve");
  await expect(reader.getByTestId("key-row-revoke")).toBeVisible();
  await expect(reader.getByTestId("key-row-delete")).toBeVisible();
  // Sin `terminal:pty` no hay sección de terminal completa.
  await expect(reader.getByTestId("key-pty")).toHaveCount(0);

  const operator = row(page, "key-4");
  await expect(operator.getByTestId("key-row-kind")).toContainText("MCP");
  await expect(operator.getByTestId("key-row-prefix")).toHaveText("ack_mcp_AAAAAA…");
  // Abrir otra fila cierra la anterior: solo un detalle a la vez.
  await operator.getByTestId("key-row-toggle").click();
  await expect(page.getByTestId("key-detail")).toHaveCount(1);
  await expect(reader.getByTestId("key-detail")).toHaveCount(0);
  await expect(reader.getByTestId("key-row-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(operator.getByTestId("key-row-scopes").locator("li")).toHaveText(["Leer estado", "Ejecutar acciones", "Terminal completa"]);
  await expect(operator.getByTestId("key-row-servers").locator("li")).toHaveText(["server-1", "server-3"]);
  await expect(operator.getByTestId("key-row-last-used")).toHaveText("Nunca");

  // Caducada y revocada: estado con texto (no solo color) y sin las acciones que ya no proceden.
  const expired = row(page, "key-3");
  await expect(expired).toHaveAttribute("data-status", "expired");
  await expect(expired.getByTestId("key-row-status")).toContainText("Caducada");
  await expired.getByTestId("key-row-toggle").click();
  await expect(expired.getByTestId("key-row-expires")).toContainText("hace 2 días");
  const revoked = row(page, "key-1");
  await expect(revoked).toHaveAttribute("data-status", "revoked");
  await expect(revoked.getByTestId("key-row-status")).toContainText("Revocada");
  await revoked.getByTestId("key-row-toggle").click();
  await expect(revoked.getByTestId("key-row-revoke")).toHaveCount(0);
  await expect(revoked.getByTestId("key-row-delete")).toBeVisible();
  // Pulsar la fila abierta la cierra.
  await revoked.getByTestId("key-row-toggle").click();
  await expect(page.getByTestId("key-detail")).toHaveCount(0);
  // Atenuadas: el nombre pierde la tinta principal, pero no el contraste (sin opacidad).
  const tone = (id: string) => row(page, id).getByTestId("key-row-name").evaluate((node) => getComputedStyle(node).color);
  expect(await tone("key-1")).toBe(await tone("key-3"));
  expect(await tone("key-1")).not.toBe(await tone("key-2"));

  // Ninguna respuesta trae secretos y la vista no pinta nada con forma de secreto.
  expect(await page.getByTestId("keys-view").innerText()).not.toMatch(/ack_(api|mcp)_[A-Za-z0-9_-]{43}/);
  expect(keys.requests).toEqual([{ method: "GET", path: "/api/keys", body: null }]);
  expect(errors).toEqual([]);
  await capture(page, "lista");
});

test("estados de la lista: cargando, error con reintento y vacío", async ({ page }) => {
  const api = await installMockApi(page, { authed: true, buildings: fleet() });
  const keys = await installKeysMock(page, api, { keys: [] });
  keys.listFailures.push(500);
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-keys").click();

  const error = page.getByTestId("keys-error");
  await expect(error.getByRole("alert")).toContainText("No se pudieron cargar las claves");
  // Sin lista no se ofrece crear: no se sabe cuántas claves vivas hay.
  await expect(page.getByTestId("keys-new")).toBeDisabled();
  await expect(page.getByTestId("keys-empty")).toHaveCount(0);

  await page.getByTestId("keys-retry").click();
  await expect(page.getByTestId("keys-empty")).toContainText("Aún no hay claves");
  await expect(error).toHaveCount(0);
  await expect(page.getByTestId("keys-loading")).toHaveCount(0);
  await expect(page.getByTestId("keys-count")).toHaveText("0 claves activas de 50 · 0 en total");
  await expect(page.getByTestId("keys-new")).toBeEnabled();
  expect(keys.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /api/keys", "GET /api/keys"]);
});

test("la lista muestra «Cargando claves…» mientras el Worker no responde", async ({ page }) => {
  const api = await installMockApi(page, { authed: true, buildings: fleet() });
  await installKeysMock(page, api, { keys: seededKeys() });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Registrada la última: retiene la lista hasta que la prueba la suelta.
  await page.route("**/api/keys", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await gate;
    return route.fallback();
  });
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-keys").click();

  await expect(page.getByTestId("keys-loading")).toHaveText("Cargando claves…");
  await expect(page.getByTestId("keys-new")).toBeDisabled();
  release();
  await expect(page.getByTestId("key-row")).toHaveCount(4);
  await expect(page.getByTestId("keys-loading")).toHaveCount(0);
});

test("validaciones del alta: nada se envía hasta que el formulario cumple el contrato", async ({ page }) => {
  const { keys } = await openKeys(page);
  await page.getByTestId("keys-new").click();
  await expect(page.getByTestId("key-form")).toBeVisible();
  await expect(page.getByTestId("key-name")).toBeFocused();
  // Valores por defecto: API, todos los servidores, 90 días, ningún alcance.
  await expect(page.getByTestId("key-kind-api")).toBeChecked();
  await expect(page.getByTestId("key-servers-all")).toBeChecked();
  await expect(page.getByTestId("key-expiry")).toHaveValue("90");
  await expect(page.getByTestId("key-pty-warning")).toHaveCount(0);

  await page.getByTestId("key-expiry").fill("400");
  await page.getByTestId("key-servers-some").check();
  await page.getByTestId("key-submit").click();
  await expect(page.getByTestId("key-error-name")).toHaveText("Escribe un nombre para reconocer la clave.");
  await expect(page.getByTestId("key-error-scopes")).toHaveText("Marca al menos un alcance.");
  await expect(page.getByTestId("key-error-servers")).toHaveText("Selecciona al menos un servidor o elige «Todos».");
  await expect(page.getByTestId("key-error-expiry")).toHaveText("Indica un número entero de días entre 1 y 365.");
  await expect(page.getByTestId("key-name")).toHaveAttribute("aria-invalid", "true");

  // Cada error desaparece al corregir su campo.
  await page.getByTestId("key-name").fill("x".repeat(61));
  await expect(page.getByTestId("key-error-name")).toHaveText("El nombre admite como máximo 60 caracteres.");
  await page.getByTestId("key-name").fill("agente de pruebas");
  await expect(page.getByTestId("key-error-name")).toHaveCount(0);
  await page.getByTestId("key-scope-read").check();
  await expect(page.getByTestId("key-error-scopes")).toHaveCount(0);
  await page.getByTestId("key-server-srv-2").check();
  await expect(page.getByTestId("key-error-servers")).toHaveCount(0);
  await page.getByTestId("key-expiry").fill("1.5");
  await expect(page.getByTestId("key-error-expiry")).toBeVisible();
  await page.getByTestId("key-expiry").fill("365");
  await expect(page.getByTestId("key-error-expiry")).toHaveCount(0);

  // Hasta aquí no salió ninguna petición de alta.
  expect(keys.requests.filter((r) => r.method === "POST")).toEqual([]);

  // Cancelar vuelve a la lista sin crear nada.
  await page.getByTestId("key-cancel").click();
  await expect(page.getByTestId("key-form")).toHaveCount(0);
  await expect(page.getByTestId("key-row")).toHaveCount(4);
  expect(keys.requests.filter((r) => r.method === "POST")).toEqual([]);
});

test("crear una clave de API: aviso de terminal completa, secreto visible una sola vez y ausente tras volver", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const errors = trackErrors(page);
  const { keys } = await openKeys(page);
  await page.getByTestId("keys-new").click();

  await page.getByTestId("key-name").fill("  agente de despliegue  ");
  await page.getByTestId("key-scope-read").check();
  await page.getByTestId("key-scope-terminal:pty").check();
  // Aviso: equivale a un shell, hay que permitirla por servidor y se sugiere caducidad corta.
  const warning = page.getByTestId("key-pty-warning");
  await expect(warning).toContainText("Equivale a un shell en el servidor");
  await expect(warning).toContainText("servidor a servidor");
  await expect(warning).toContainText("Caducidad recomendada con este alcance: 7 días");
  await capture(page, "alta");
  await page.getByTestId("key-pty-use-recommended").click();
  await expect(page.getByTestId("key-expiry")).toHaveValue("7");
  await expect(page.getByTestId("key-pty-use-recommended")).toHaveCount(0);
  await page.getByTestId("key-servers-some").check();
  await page.getByTestId("key-server-srv-3").check();
  await page.getByTestId("key-server-srv-1").check();
  await page.getByTestId("key-submit").click();

  const panel = page.getByTestId("key-secret-panel");
  await expect(panel).toBeVisible();
  const secret = keys.secrets[0] ?? "";
  expect(secret).toMatch(AGENT_KEY_SECRET_PATTERN);
  // Cuerpo del contrato: nombre recortado, alcances y servidores en orden, días como entero.
  expect(keys.requests.filter((r) => r.method === "POST")).toEqual([
    { method: "POST", path: "/api/keys", body: { name: "agente de despliegue", kind: "api", scopes: ["read", "terminal:pty"], buildingIds: ["srv-1", "srv-3"], expiresInDays: 7 } },
  ]);

  await expect(page.getByTestId("key-secret")).toHaveText(secret);
  await expect(page.getByTestId("key-secret-warning")).toContainText("No volverás a verlo");
  // El secreto aparece una única vez en el documento: el ejemplo usa una variable, no lo repite.
  expect((await page.content()).split(secret).length - 1).toBe(1);
  const usage = page.getByTestId("key-usage");
  await expect(usage).toContainText('curl -H "Authorization: Bearer $AGENTS_CITY_KEY"');
  await expect(usage).toContainText("/api/world");
  await expect(page.getByTestId("key-usage-note")).toHaveCount(0);
  await expect(page.getByTestId("key-secret-pty-next")).toContainText("servidor a servidor");
  // Ni almacenamiento ni URL lo guardan mientras se muestra.
  expect((await secretLeaks(page, secret)).filter((where) => where !== "dom")).toEqual([]);

  await page.getByTestId("key-secret-copy").click();
  await expect(page.getByTestId("key-secret-copy-status")).toHaveText("Copiado");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
  await capture(page, "secreto");

  // Volver a la lista: el secreto desaparece del DOM y la clave nueva ya está, sin recargar.
  await page.getByTestId("key-secret-done").click();
  await expect(panel).toHaveCount(0);
  expect(await secretLeaks(page, secret)).toEqual([]);
  await expect(page.getByTestId("key-row")).toHaveCount(5);
  const created = row(page, keys.keys[4]?.id ?? "");
  await expect(created.getByTestId("key-row-name")).toHaveText("agente de despliegue");
  await expect(created.getByTestId("key-row-prefix")).toHaveText(`${secret.slice(0, 14)}…`);
  await created.getByTestId("key-row-toggle").click();
  await expect(created.getByTestId("key-row-expires")).toContainText(/en (6|7) días/);
  await expect(page.getByTestId("key-row-name").first()).toHaveText("agente de despliegue");
  expect(keys.requests.filter((r) => r.method === "GET")).toHaveLength(1);

  // Reabrir el alta no recupera nada del secreto anterior.
  await page.getByTestId("keys-new").click();
  await expect(page.getByTestId("key-name")).toHaveValue("");
  expect(await secretLeaks(page, secret)).toEqual([]);
  expect(errors).toEqual([]);
});

test("el secreto desaparece también al cerrar el panel, y reabrirlo no lo muestra", async ({ page }) => {
  const { keys } = await openKeys(page);
  await page.getByTestId("keys-new").click();
  await page.getByTestId("key-name").fill("efímera");
  await page.getByTestId("key-scope-read").check();
  await page.getByTestId("key-submit").click();
  await expect(page.getByTestId("key-secret")).toBeVisible();
  const secret = keys.secrets[0] ?? "";
  expect(secret).not.toBe("");

  await page.getByTestId("manager-close").click();
  await expect(page.getByTestId("server-manager")).toHaveCount(0);
  expect(await secretLeaks(page, secret)).toEqual([]);

  await page.getByTestId("admin-keys").click();
  await expect(page.getByTestId("key-row")).toHaveCount(5);
  await expect(page.getByTestId("key-secret-panel")).toHaveCount(0);
  expect(await secretLeaks(page, secret)).toEqual([]);
});

test("crear una clave MCP muestra la configuración real: URL /mcp, transporte HTTP y cabecera Bearer", async ({ page }) => {
  const { keys } = await openKeys(page, []);
  await page.getByTestId("keys-new").click();
  await page.getByTestId("key-name").fill("cliente mcp");
  await page.getByTestId("key-kind-mcp").check();
  await page.getByTestId("key-scope-actions").check();
  await page.getByTestId("key-submit").click();

  const secret = keys.secrets[0] ?? "";
  expect(secret.startsWith("ack_mcp_")).toBe(true);
  await expect(page.getByTestId("key-secret")).toHaveText(secret);
  const config = JSON.parse((await page.getByTestId("key-usage").textContent()) ?? "") as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
  const server = config.mcpServers["agents-city"];
  expect(server?.url).toBe(`${new URL(page.url()).origin}/mcp`);
  expect(server?.headers["Authorization"]).toBe("Bearer <pega aquí la clave>");
  await expect(page.getByTestId("key-usage-note")).toContainText("Transporte HTTP");
  await expect(page.getByTestId("key-usage-note")).toContainText("Authorization: Bearer");
  await expect(page.getByTestId("key-usage-note")).not.toContainText("siguiente entrega");
  expect(keys.requests.find((r) => r.method === "POST")?.body).toEqual({ name: "cliente mcp", kind: "mcp", scopes: ["actions"], buildingIds: null, expiresInDays: 90 });
  // Sin terminal completa no hay recordatorio de concesiones.
  await expect(page.getByTestId("key-secret-pty-next")).toHaveCount(0);
});

test("un fallo del Worker al crear deja el formulario con su mensaje y sin secreto", async ({ page }) => {
  await openKeys(page, []);
  await page.route("**/api/keys", (route) =>
    route.request().method() === "POST" ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Límite de 50 claves activas alcanzado" }) }) : route.fallback(),
  );
  await page.getByTestId("keys-new").click();
  await page.getByTestId("key-name").fill("una más");
  await page.getByTestId("key-scope-read").check();
  await page.getByTestId("key-submit").click();

  await expect(page.getByTestId("key-form").getByTestId("admin-error")).toHaveText("Límite de 50 claves activas alcanzado");
  await expect(page.getByTestId("key-secret-panel")).toHaveCount(0);
  await expect(page.getByTestId("key-name")).toHaveValue("una más");
  await expect(page.getByTestId("key-submit")).toBeEnabled();
});

test("revocar pide confirmación con el nombre y la fila pasa a «revocada» sin recargar", async ({ page }) => {
  const { keys } = await openKeys(page);
  const target = row(page, "key-2");
  await target.getByTestId("key-row-toggle").click();
  await target.getByTestId("key-row-revoke").click();

  const dialog = page.getByTestId("key-revoke-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("key-revoke-name")).toHaveText("agente de lectura");
  await expect(dialog).toContainText("ack_api_AAAAAA…");
  // Cancelar no revoca.
  await dialog.getByRole("button", { name: "Cancelar" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(target).toHaveAttribute("data-status", "active");
  expect(keys.requests.filter((r) => r.method === "POST")).toEqual([]);

  await target.getByTestId("key-row-revoke").click();
  await capture(page, "revocar");
  await page.getByTestId("key-revoke-dialog-confirm").click();
  await expect(dialog).toHaveCount(0);
  await expect(target).toHaveAttribute("data-status", "revoked");
  await expect(target.getByTestId("key-row-status")).toContainText("Revocada");
  await expect(target.getByTestId("key-row-revoke")).toHaveCount(0);
  await expect(target.getByTestId("key-row-revoked")).toBeVisible();
  // Baja al final de la lista, con las demás revocadas, y el contador se actualiza.
  await expect(page.getByTestId("key-row-name")).toHaveText(["operador con terminal", "caducada", "revocada antigua", "agente de lectura"]);
  await expect(page.getByTestId("keys-count")).toHaveText("1 clave activa de 50 · 4 en total");
  expect(keys.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /api/keys", "POST /api/keys/key-2/revoke"]);
});

test("terminal completa por servidor: activar exige confirmación, desactivar es inmediato", async ({ page }) => {
  const { keys } = await openKeys(page);
  const operator = row(page, "key-4");
  // Sin `terminal:pty` el detalle no tiene la sección.
  await row(page, "key-2").getByTestId("key-row-toggle").click();
  await expect(row(page, "key-2").getByTestId("key-detail")).toBeVisible();
  await expect(page.getByTestId("key-pty")).toHaveCount(0);
  await operator.getByTestId("key-row-toggle").click();
  const section = operator.getByTestId("key-pty");
  await expect(section.getByTestId("key-pty-summary")).toHaveText("permitida en 1 de 2 servidores");
  await expect(page.getByTestId("key-pty")).toHaveCount(1);

  await section.getByTestId("key-pty-open").click();
  // Solo los servidores de la clave (srv-2 no está en su restricción).
  const grant = (id: string) => section.locator(`[data-testid='key-pty-row'][data-building-id='${id}']`).getByTestId("key-pty-toggle");
  await expect(section.getByTestId("key-pty-row")).toHaveCount(2);
  await expect(grant("srv-1")).toHaveAttribute("aria-checked", "false");
  await expect(grant("srv-1")).toHaveText("No permitida");
  await expect(grant("srv-3")).toHaveAttribute("aria-checked", "true");
  await expect(grant("srv-3")).toHaveText("Permitida");
  await capture(page, "pty");

  // Activar: confirmación con la clave y el servidor; cancelar no envía nada.
  await grant("srv-1").click();
  const dialog = page.getByTestId("key-pty-dialog");
  await expect(dialog.getByTestId("key-pty-dialog-key")).toHaveText("operador con terminal");
  await expect(dialog.getByTestId("key-pty-dialog-server")).toHaveText("server-1");
  await expect(dialog).toContainText("shell");
  await capture(page, "pty-confirmar");
  await dialog.getByRole("button", { name: "Cancelar" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(grant("srv-1")).toHaveAttribute("aria-checked", "false");
  expect(keys.requests.filter((r) => r.method === "PUT")).toEqual([]);

  await grant("srv-1").click();
  await page.getByTestId("key-pty-dialog-confirm").click();
  await expect(dialog).toHaveCount(0);
  await expect(grant("srv-1")).toHaveAttribute("aria-checked", "true");
  await expect(section.getByTestId("key-pty-summary")).toHaveText("permitida en 2 de 2 servidores");

  // Desactivar: sin confirmación.
  await grant("srv-3").click();
  await expect(dialog).toHaveCount(0);
  await expect(grant("srv-3")).toHaveAttribute("aria-checked", "false");
  await expect(section.getByTestId("key-pty-summary")).toHaveText("permitida en 1 de 2 servidores");

  expect(keys.requests.filter((r) => r.method === "PUT")).toEqual([
    { method: "PUT", path: "/api/keys/key-4/pty/srv-1", body: { enabled: true } },
    { method: "PUT", path: "/api/keys/key-4/pty/srv-3", body: { enabled: false } },
  ]);
  expect(keys.keys.find((k) => k.id === "key-4")?.ptyBuildingIds).toEqual(["srv-1"]);
});

test("si el Worker rechaza la concesión, el interruptor no cambia y se ve el motivo", async ({ page }) => {
  await openKeys(page);
  await page.route(/\/api\/keys\/[^/]+\/pty\//, (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Auditoría no disponible: falta AES_KEY" }) }));
  await row(page, "key-4").getByTestId("key-row-toggle").click();
  const section = row(page, "key-4").getByTestId("key-pty");
  await section.getByTestId("key-pty-open").click();
  const toggle = section.locator("[data-building-id='srv-1']").getByTestId("key-pty-toggle");
  await toggle.click();
  await page.getByTestId("key-pty-dialog-confirm").click();

  const dialog = page.getByTestId("key-pty-dialog");
  await expect(dialog.getByRole("alert")).toHaveText("Auditoría no disponible: falta AES_KEY");
  await dialog.getByRole("button", { name: "Cancelar" }).click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
});

test("modo demo: explica que las claves requieren el Worker y no ofrece crear", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/keys")) requests.push(request.url());
  });
  await page.goto("/");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-keys").click();

  await expect(page.getByTestId("server-manager").getByRole("heading", { level: 2 })).toHaveText("Claves");
  await expect(page.getByTestId("keys-demo-note")).toContainText("Las claves requieren el Worker");
  await expect(page.getByTestId("keys-new")).toHaveCount(0);
  await expect(page.getByTestId("key-row")).toHaveCount(0);
  await expect(page.getByTestId("keys-loading")).toHaveCount(0);
  expect(requests).toEqual([]);
});

for (const width of [360, 390, 430]) {
  test(`móvil ${width} px: lista, alta y secreto sin desbordamiento y con objetivos táctiles de 40 px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openKeys(page);

    const overflow = () =>
      page.evaluate(() => {
        const scroller = document.querySelector("[data-testid='keys-view']")?.parentElement;
        return {
          page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          panel: scroller ? scroller.scrollWidth - scroller.clientWidth : -1,
        };
      });
    /** Controles visibles de la vista con menos de 40 px de alto (los de texto corrido no cuentan). */
    const smallTargets = () =>
      page.evaluate(() => {
        const view = document.querySelector("[data-testid='keys-view']");
        if (!view) return ["sin vista"];
        const small: string[] = [];
        for (const node of Array.from(view.querySelectorAll("button, input[type='text'], label:has(input)"))) {
          const rect = node.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (rect.height < 40) small.push(`${node.getAttribute("data-testid") ?? node.textContent?.trim().slice(0, 30) ?? node.tagName}: ${Math.round(rect.height)}`);
        }
        return small;
      });

    const box = await page.getByTestId("server-manager").boundingBox();
    expect(box && box.width <= width).toBe(true);
    expect(await overflow()).toEqual({ page: 0, panel: 0 });
    // Tarjetas, no tabla, y cada una dentro del ancho de la pantalla.
    await expect(page.getByTestId("keys-view").locator("table")).toHaveCount(0);
    for (const item of await page.getByTestId("key-row").all()) {
      const rect = await item.boundingBox();
      expect(rect && rect.x >= 0 && rect.x + rect.width <= width).toBe(true);
    }
    await row(page, "key-4").getByTestId("key-row-toggle").click();
    await row(page, "key-4").getByTestId("key-pty-open").click();
    expect(await overflow()).toEqual({ page: 0, panel: 0 });
    expect(await smallTargets()).toEqual([]);
    await capture(page, "lista");
    await capture(page, "pty");

    await page.getByTestId("keys-new").click();
    await page.getByTestId("key-name").fill("clave con un nombre bastante largo para el ancho de un móvil");
    await page.getByTestId("key-scope-terminal:pty").check();
    await page.getByTestId("key-servers-some").check();
    expect(await overflow()).toEqual({ page: 0, panel: 0 });
    expect(await smallTargets()).toEqual([]);
    await capture(page, "alta");
    await page.getByTestId("key-server-srv-1").check();
    await page.getByTestId("key-submit").click();

    await expect(page.getByTestId("key-secret")).toBeVisible();
    expect(await overflow()).toEqual({ page: 0, panel: 0 });
    expect(await smallTargets()).toEqual([]);
    const secretBox = await page.getByTestId("key-secret").boundingBox();
    expect(secretBox && secretBox.x >= 0 && secretBox.x + secretBox.width <= width).toBe(true);
    await capture(page, "secreto");
  });
}

test("delegar tareas exige elegir el servidor de origen; la fila lo muestra", async ({ page }) => {
  const { keys } = await openKeys(page, []);
  await page.getByTestId("keys-new").click();
  await page.getByTestId("key-name").fill("cron de informes");
  await page.getByTestId("key-kind-mcp").check();
  await expect(page.getByTestId("key-origin")).toHaveCount(0);
  await page.getByTestId("key-scope-tasks:delegate").check();
  await page.getByTestId("key-submit").click();
  await expect(page.getByTestId("key-error-origin")).toHaveText("Elige el servidor desde el que delega la clave.");
  expect(keys.requests.filter((r) => r.method === "POST")).toEqual([]);

  await page.getByTestId("key-origin").selectOption("srv-2");
  await page.getByTestId("key-submit").click();
  await expect(page.getByTestId("key-secret")).toBeVisible();
  expect(keys.requests.find((r) => r.method === "POST")?.body).toEqual({ name: "cron de informes", kind: "mcp", scopes: ["tasks:delegate"], buildingIds: null, originBuildingId: "srv-2", expiresInDays: 90 });
  await page.getByTestId("key-secret-done").click();
  await page.getByTestId("key-row-toggle").click();
  await expect(page.getByTestId("key-row-origin")).toContainText("server-2");
});

test("buscar filtra la lista en el cliente sin pedir nada al Worker; sin coincidencias lo dice", async ({ page }) => {
  const { keys } = await openKeys(page);
  const search = page.getByTestId("keys-search");
  await expect(search).toBeVisible();
  await expect(page.getByTestId("keys-search-count")).toHaveText("");

  // Por tipo.
  await search.fill("mcp");
  await expect(page.getByTestId("key-row-name")).toHaveText(["operador con terminal"]);
  await expect(page.getByTestId("keys-search-count")).toHaveText("1 de 4");
  // Por alcance (sin tildes ni mayúsculas) y por servidor.
  await search.fill("LEER AUDITORIA");
  await expect(page.getByTestId("key-row-name")).toHaveText(["agente de lectura"]);
  await search.fill("server-3");
  await expect(page.getByTestId("key-row-name")).toHaveText(["operador con terminal"]);
  // Por estado efectivo y por prefijo.
  await search.fill("caducada");
  await expect(page.getByTestId("key-row-name")).toHaveText(["caducada"]);
  await search.fill("ack_api");
  await expect(page.getByTestId("key-row")).toHaveCount(3);

  await search.fill("no-existe-nada");
  await expect(page.getByTestId("key-row")).toHaveCount(0);
  await expect(page.getByTestId("keys-search-count")).toHaveText("Sin resultados para esa búsqueda.");

  await search.fill("");
  await expect(page.getByTestId("key-row")).toHaveCount(4);
  expect(keys.requests).toEqual([{ method: "GET", path: "/api/keys", body: null }]);
});

test("eliminar exige escribir el nombre de la clave y la quita de la lista sin recargar", async ({ page }) => {
  const errors = trackErrors(page);
  const { keys } = await openKeys(page);
  const target = row(page, "key-2");
  await target.getByTestId("key-row-toggle").click();
  await target.getByTestId("key-row-delete").click();

  const dialog = page.getByTestId("key-delete-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("key-delete-name")).toHaveText("agente de lectura");
  await expect(dialog).toContainText("ack_api_AAAAAA…");
  const confirm = page.getByTestId("key-delete-dialog-confirm");
  await expect(confirm).toBeDisabled();
  await dialog.getByTestId("key-delete-input").fill("agente de");
  await expect(confirm).toBeDisabled();
  // Cancelar no elimina.
  await dialog.getByRole("button", { name: "Cancelar" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("key-row")).toHaveCount(4);
  expect(keys.requests.filter((r) => r.method === "DELETE")).toEqual([]);

  await target.getByTestId("key-row-delete").click();
  await dialog.getByTestId("key-delete-input").fill("agente de lectura");
  await expect(confirm).toBeEnabled();
  await capture(page, "eliminar");
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(target).toHaveCount(0);
  await expect(page.getByTestId("key-detail")).toHaveCount(0);
  await expect(page.getByTestId("key-row-name")).toHaveText(["operador con terminal", "caducada", "revocada antigua"]);
  await expect(page.getByTestId("keys-count")).toHaveText("1 clave activa de 50 · 3 en total");
  expect(keys.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /api/keys", "DELETE /api/keys/key-2"]);
  expect(errors).toEqual([]);
});

test("si el Worker rechaza el borrado, el diálogo muestra el motivo y la clave sigue", async ({ page }) => {
  await openKeys(page);
  await page.route(/\/api\/keys\/key-1$/, (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Auditoría no disponible: falta AES_KEY" }) }));
  await row(page, "key-1").getByTestId("key-row-toggle").click();
  await row(page, "key-1").getByTestId("key-row-delete").click();
  await page.getByTestId("key-delete-input").fill("revocada antigua");
  await page.getByTestId("key-delete-dialog-confirm").click();
  const dialog = page.getByTestId("key-delete-dialog");
  await expect(dialog.getByRole("alert")).toHaveText("Auditoría no disponible: falta AES_KEY");
  await dialog.getByRole("button", { name: "Cancelar" }).click();
  await expect(page.getByTestId("key-row")).toHaveCount(4);
});
