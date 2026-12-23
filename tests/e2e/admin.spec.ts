import { expect, test, type Page } from "@playwright/test";
import { installMockApi, makeBuilding, type MockApi } from "./helpers/mock-api";

// Fase 4: vista pública de solo lectura, login, asistente de servidores y borrado.
// Todo contra una API simulada (page.route / routeWebSocket): no hace falta Worker.

const CAPTURES = "tests/e2e/captures";

/**
 * Cambiar de rol (login o sesión caducada) desmonta y vuelve a montar la escena entera, y el armazón
 * de administración no existe hasta que llega el primer mundo (`CityView` muestra «Cargando la
 * ciudad…»). En CI, SwiftShader saturando el hilo principal hace que ese paso tarde decenas de
 * segundos: con 15 s fallaba de forma reproducible bajo carga (medido: pasa con 60 s).
 */
const ROLE_SWITCH_TIMEOUT = 60_000;

/** Tras cambiar de rol hay que esperar a que la escena nueva esté lista: el armazón de
 *  administración y la vista pública dependen del primer mundo, y el montaje es lo caro. */
async function cityReady(page: Page): Promise<void> {
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: ROLE_SWITCH_TIMEOUT });
}

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));
  return errors;
}

async function ready(page: Page): Promise<void> {
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
}

async function openApi(page: Page, api: { authed?: boolean; count?: number }): Promise<MockApi> {
  const buildings = Array.from({ length: api.count ?? 3 }, (_, i) => makeBuilding(i + 1));
  const mock = await installMockApi(page, { authed: api.authed ?? false, buildings });
  await page.goto("/?source=api");
  return mock;
}

test("vista pública: solo 3D, sin UI interactiva ni datos, y solo pide URLs públicas", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openApi(page, {});
  await ready(page);

  await expect(page.getByTestId("public-status")).toHaveText(/En vivo/);
  await expect(page.getByTestId("access-button")).toBeVisible();
  await expect(page.getByTestId("view-toolbar")).toBeVisible();
  // Nada de administración ni de datos.
  for (const id of ["inspector", "building-card", "admin-bar", "hud-servers", "connection-status"]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  const text = (await page.locator("body").innerText()).toLowerCase();
  expect(text).not.toMatch(/server-\d|10\.0\.0|hetzner|secreto|hermes-x/);

  // Clicar el canvas en una rejilla no selecciona nada ni muestra cursor de puntero.
  const box = await page.getByTestId("city-canvas").boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    for (let row = 2; row <= 8; row++) {
      for (let col = 1; col <= 9; col++) {
        await page.mouse.move(box.x + (box.width * col) / 10, box.y + (box.height * row) / 10);
        await page.mouse.click(box.x + (box.width * col) / 10, box.y + (box.height * row) / 10);
      }
    }
  }
  await expect(page.getByTestId("inspector")).toHaveCount(0);
  await expect(page.getByTestId("floor-chip")).toBeHidden();
  expect(await page.getByTestId("city-canvas").evaluate((el) => (el as HTMLCanvasElement).style.cursor || "grab")).not.toBe("pointer");

  // Solo rutas públicas: /api/health, /api/auth/me, /api/public/world y /ws/public.
  const allowed = new Set(["/api/health", "/api/auth/me", "/api/public/world", "/ws/public"]);
  const touched = mock.requests.map((r) => `${r.method} ${r.path}`);
  expect(touched.length).toBeGreaterThan(0);
  for (const r of mock.requests) expect(allowed.has(r.path), `ruta no pública pedida: ${r.method} ${r.path}`).toBe(true);
  expect(touched).toContain("GET /api/public/world");
  expect(touched).toContain("WS /ws/public");

  await page.screenshot({ path: `${CAPTURES}/10-publico.png` });
  expect(errors).toEqual([]);
});

test("login: error, límite de intentos y éxito sin recargar la página", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openApi(page, {});
  await ready(page);
  await page.evaluate(() => {
    (window as unknown as { __noReload: boolean }).__noReload = true;
  });

  await page.getByTestId("access-button").click();
  const dialog = page.getByTestId("login-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByLabel("Contraseña")).toHaveAttribute("type", "password");
  await page.screenshot({ path: `${CAPTURES}/11-login.png` });

  // Escape cierra y devuelve el foco al botón de acceso.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("access-button")).toBeFocused();
  await page.getByTestId("access-button").click();

  // Credenciales incorrectas (Enter envía).
  await page.getByLabel("Usuario").fill("steve");
  await page.getByLabel("Contraseña").fill("mal");
  await page.getByLabel("Contraseña").press("Enter");
  await expect(page.getByTestId("login-error")).toHaveText("Credenciales no válidas");
  await expect(page.getByLabel("Contraseña")).toHaveValue("");

  // Límite de intentos con Retry-After.
  mock.loginOverrides.push({ status: 429, retryAfter: "600" });
  await page.getByLabel("Contraseña").fill("x");
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("login-error")).toHaveText("Demasiados intentos. Prueba de nuevo en 10 minutos");

  // Éxito: pasa a administración sin recargar y con el mundo completo.
  await page.getByLabel("Contraseña").fill("pw-ok");
  await page.getByTestId("login-submit").click();
  await cityReady(page);
  await expect(page.getByTestId("admin-bar")).toBeVisible({ timeout: ROLE_SWITCH_TIMEOUT });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("building-card")).toHaveCount(3);
  await expect(page.getByTestId("admin-user")).toHaveText("steve");
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
  expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toContain("WS /ws/world");
  const login = mock.requests.find((r) => r.path === "/api/auth/login");
  expect(login?.body).toMatchObject({ username: "steve" });

  // Cerrar sesión vuelve a la vista pública.
  await page.getByTestId("admin-logout").click();
  await cityReady(page);
  await expect(page.getByTestId("access-button")).toBeVisible();
  await expect(page.getByTestId("admin-bar")).toHaveCount(0);
  expect(mock.requests.map((r) => r.path)).toContain("/api/auth/logout");
  expect(errors.filter((e) => !e.includes("status of 401") && !e.includes("status of 429"))).toEqual([]);
});

test("sesión caducada: un 401 devuelve a lo público y muestra el login con aviso", async ({ page }) => {
  const mock = await openApi(page, { authed: true });
  await ready(page);
  await expect(page.getByTestId("admin-bar")).toBeVisible({ timeout: ROLE_SWITCH_TIMEOUT });
  await page.getByTestId("admin-servers").click();
  mock.authed = false; // la sesión caduca en el servidor
  await page.getByTestId("new-server").click();
  await page.getByTestId("wizard-name").fill("x");
  await page.getByTestId("wizard-next").click();
  await page.getByTestId("wizard-next").click();
  await page.getByTestId("wizard-create-offline").click();
  await expect(page.getByTestId("login-dialog")).toBeVisible({ timeout: ROLE_SWITCH_TIMEOUT });
  await expect(page.getByTestId("login-feedback")).toContainText("Tu sesión caducó");
  await expect(page.getByTestId("admin-bar")).toHaveCount(0);
});

test("asistente: crea el servidor y los pisos y muestra el comando de instalación", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openApi(page, { authed: true });
  await ready(page);

  await page.getByTestId("admin-servers").click();
  await expect(page.getByTestId("server-row")).toHaveCount(3);
  await page.screenshot({ path: `${CAPTURES}/12-gestion.png` });
  await page.getByTestId("new-server").click();

  // Paso 1: el nombre es obligatorio.
  await page.getByTestId("wizard-next").click();
  await expect(page.getByTestId("admin-error")).toHaveText("Escribe un nombre para el servidor");
  await page.getByTestId("wizard-name").fill("dokploy-02");
  await page.getByTestId("wizard-host").fill("10.9.9.9");
  await page.screenshot({ path: `${CAPTURES}/13-asistente-1.png` });
  await page.getByTestId("wizard-next").click();

  // Paso 2: estilo + colores.
  await page.getByTestId("style-neon").check({ force: true });
  await page.getByTestId("wizard-accent").fill("#FF00AA");
  await page.screenshot({ path: `${CAPTURES}/14-asistente-2.png` });
  await page.getByTestId("wizard-next").click();

  // Paso 3: plantilla de pisos.
  await page.getByTestId("template-full").check({ force: true });
  await page.screenshot({ path: `${CAPTURES}/15-asistente-3.png` });
  await page.getByTestId("wizard-create").click();

  // Paso final: comandos exactos y estado en vivo.
  await expect(page.getByTestId("install-register")).toContainText("agents-city-connector register --url '");
  await expect(page.getByTestId("install-register")).toContainText("--token 'tok_E2E_123'");
  await expect(page.getByTestId("install-run")).toHaveText("agents-city-connector run --managed");
  await expect(page.getByTestId("install-countdown")).toContainText(/Caduca en 9:5\d|Caduca en 10:00/);
  await expect(page.getByTestId("install-status")).toHaveAttribute("data-connected", "false");

  // Los permisos no van en el comando: empiezan apagados y se activan en la pestaña «Permisos».
  await expect(page.getByTestId("install-oneliner")).not.toContainText("--allow-");
  await expect(page.getByTestId("install-permissions-note")).toContainText("«Permisos»");
  await page.screenshot({ path: `${CAPTURES}/16-asistente-instalar.png` });

  const created = mock.requests.find((r) => r.method === "POST" && r.path === "/api/buildings");
  expect(created?.body).toMatchObject({ name: "dokploy-02", host: "10.9.9.9", skin: { style: "neon", accentColor: "#FF00AA" } });
  expect(mock.requests.filter((r) => r.method === "POST" && r.path === "/api/floors")).toHaveLength(7);
  expect(mock.requests.filter((r) => r.path === "/api/connectors/token")).toHaveLength(1);

  // El connector se registra: llega connector.status por el WebSocket de administración.
  // Antes, el edificio nuevo debe haber llegado al mundo (el reductor ignora ids desconocidos).
  await expect(page.getByTestId("install-generate")).toBeEnabled();
  const newId = mock.buildings[mock.buildings.length - 1]?.id ?? "";
  mock.pushToAdminSockets({
    type: "connector.status",
    buildingId: newId,
    connector: { id: "c-1", status: "online", version: "0.4.0", hostname: "dokploy-02", lastHeartbeatAt: "2026-11-26T12:00:00.000Z", terminalEnabled: false },
    at: "2026-11-26T12:00:00.000Z",
  });
  await expect(page.getByTestId("install-status")).toHaveText("Conectado ✓");

  await page.getByTestId("wizard-finish").click();
  await expect(page.getByTestId("server-row")).toHaveCount(4);
  await expect(page.getByTestId("hud-servers")).toHaveText("4");
  expect(errors).toEqual([]);
});

test("asistente: 'Crear sin connector' crea el edificio y no pide token", async ({ page }) => {
  const mock = await openApi(page, { authed: true, count: 1 });
  await ready(page);
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("new-server").click();
  await page.getByTestId("wizard-name").fill("manual-01");
  await page.getByTestId("wizard-next").click();
  await page.getByTestId("wizard-next").click();
  await page.getByTestId("template-empty").check({ force: true });
  await page.getByTestId("wizard-create-offline").click();
  await expect(page.getByTestId("server-row")).toHaveCount(2);
  expect(mock.requests.some((r) => r.path === "/api/connectors/token")).toBe(false);
  expect(mock.requests.filter((r) => r.path === "/api/floors")).toHaveLength(0);
});

test("eliminar: exige escribir el nombre exacto y el edificio desaparece", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openApi(page, { authed: true });
  await ready(page);
  await expect(page.getByTestId("hud-servers")).toHaveText("3");
  await page.getByTestId("admin-servers").click();

  await page.getByTestId("server-row").filter({ hasText: "server-2" }).getByTestId("server-delete").click();
  const confirm = page.getByTestId("delete-dialog-confirm");
  await expect(page.getByTestId("delete-dialog")).toBeVisible();
  await expect(confirm).toBeDisabled();
  await page.screenshot({ path: `${CAPTURES}/17-eliminar.png` });
  await page.getByTestId("delete-confirm-input").fill("Server-2");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("delete-confirm-input").fill("server-2");
  await expect(confirm).toBeEnabled();
  expect(mock.requests.some((r) => r.method === "DELETE")).toBe(false);
  await confirm.click();

  await expect(page.getByTestId("delete-dialog")).toHaveCount(0);
  await expect(page.getByTestId("server-row")).toHaveCount(2);
  await expect(page.getByTestId("hud-servers")).toHaveText("2");
  expect(mock.requests.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(["/api/buildings/srv-2"]);
  expect(errors).toEqual([]);
});

for (const count of [0, 1, 7, 12]) {
  test(`ciudad con ${count} edificios (admin y público) sin errores`, async ({ page }) => {
    const errors = trackErrors(page);
    await openApi(page, { authed: true, count });
    await ready(page);
    await expect(page.getByTestId("hud-servers")).toHaveText(String(count));
    if (count === 0) {
      await expect(page.getByTestId("empty-city")).toBeVisible();
      await page.getByTestId("empty-new-server").click();
      await expect(page.getByTestId("wizard")).toBeVisible();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    }
    await page.screenshot({ path: `${CAPTURES}/20-ciudad-${count}.png` });
    expect(errors).toEqual([]);
  });
}

test("móvil 414×896: administración y asistente caben en pantalla", async ({ page }) => {
  await page.setViewportSize({ width: 414, height: 896 });
  const errors = trackErrors(page);
  await openApi(page, { authed: true });
  await ready(page);
  await page.screenshot({ path: `${CAPTURES}/30-movil-admin.png` });
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("new-server").click();
  await page.screenshot({ path: `${CAPTURES}/31-movil-asistente.png` });
  const box = await page.getByTestId("server-manager").boundingBox();
  expect(box && box.width <= 414 && box.height <= 896).toBe(true);
  expect(errors).toEqual([]);
});

test("modo limitado: el aviso solo aparece si el servidor sirve la copia local", async ({ page }) => {
  const mock = await openApi(page, { authed: true });
  await ready(page);
  await expect(page.getByTestId("admin-bar")).toBeVisible();
  await expect(page.getByTestId("storage-limited")).toHaveCount(0);
  mock.storageLimited = true;
  await page.reload();
  await ready(page);
  await expect(page.getByTestId("storage-limited")).toContainText("modo limitado");
});

test("«Servidores»: la búsqueda filtra por nombre, host, proveedor y estado, y avisa sin resultados", async ({ page }) => {
  const mock = await installMockApi(page, {
    authed: true,
    buildings: [makeBuilding(1, { connector: { id: "c-1", status: "online" } }), makeBuilding(2, { provider: "OVH" }), makeBuilding(3, { state: "offline" })],
  });
  await page.goto("/?source=api");
  await ready(page);
  void mock;
  await page.getByTestId("admin-servers").click();
  const search = page.getByTestId("servers-search");
  const names = page.getByTestId("server-row-name");

  await search.fill("server-2");
  await expect(names).toHaveText(["server-2"]);
  await expect(page.getByTestId("servers-search-count")).toHaveText("1 de 3");
  await search.fill("ovh");
  await expect(names).toHaveText(["server-2"]);
  await search.fill("10.0.0.3");
  await expect(names).toHaveText(["server-3"]);
  // Estado del connector tal y como se ve en la fila, sin tildes.
  await search.fill("en linea");
  await expect(names).toHaveText(["server-1"]);
  await search.fill("sin connector");
  await expect(names).toHaveText(["server-2", "server-3"]);

  await search.fill("no-existe");
  await expect(page.getByTestId("server-row")).toHaveCount(0);
  await expect(page.getByTestId("servers-search-count")).toHaveText("Sin resultados para esa búsqueda.");
  await search.fill("");
  await expect(page.getByTestId("server-row")).toHaveCount(3);
});

test("«Auditoría» del panel lateral abre la vista del gestor en ese servidor, con búsqueda", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, {
    authed: true,
    buildings: [makeBuilding(1, { connector: { id: "c-1", status: "online" } }), makeBuilding(2, { connector: { id: "c-2", status: "online" } })],
  });
  const base = { mode: null, detail: null, sessionId: null } as const;
  mock.auditEntries = [
    { ...base, id: "a1", buildingId: "srv-1", actor: "uno@example.com", kind: "connector.register", createdAt: "2026-11-26T10:00:00.000Z" },
    { ...base, id: "a2", buildingId: "srv-2", actor: "ops@example.com", kind: "terminal.open", mode: "pty", sessionId: "sess-42", createdAt: "2026-11-26T11:00:00.000Z" },
    { ...base, id: "a3", buildingId: "srv-2", actor: "ops@example.com", kind: "command", mode: "pty", sessionId: "sess-42", detail: "uptime", createdAt: "2026-11-26T11:01:00.000Z" },
  ];
  await page.goto("/?source=api");
  await ready(page);

  await page.getByTestId("building-card").nth(1).click();
  await expect(page.getByTestId("connector-panel")).toBeVisible();
  // La lista ya no se despliega dentro del panel lateral.
  await expect(page.getByTestId("audit-toggle")).toHaveCount(0);
  await page.getByTestId("open-audit").click();

  const manager = page.getByTestId("server-manager");
  await expect(manager.getByRole("heading", { level: 2 })).toHaveText("Auditoría");
  await expect(page.getByTestId("audit-list")).toHaveCount(0);
  await expect(page.getByTestId("audit-building")).toHaveValue("srv-2");
  // Más reciente primero, con el tipo en español y el crudo a mano en el title.
  const kinds = page.getByTestId("audit-row-kind");
  await expect(kinds).toHaveText(["Comando", "Terminal abierta"]);
  await expect(kinds.first()).toHaveAttribute("title", "command");

  const search = page.getByTestId("audit-search");
  await search.fill("terminal abierta");
  await expect(kinds).toHaveText(["Terminal abierta"]);
  await search.fill("uptime");
  await expect(kinds).toHaveText(["Comando"]);
  await search.fill("sess-42");
  await expect(page.getByTestId("audit-row")).toHaveCount(2);
  await search.fill("nada-que-ver");
  await expect(page.getByTestId("audit-row")).toHaveCount(0);
  await expect(page.getByTestId("audit-search-count")).toHaveText("Sin resultados para esa búsqueda.");

  // El selector sigue disponible para cambiar de servidor.
  await page.getByTestId("audit-building").selectOption("srv-1");
  await search.fill("");
  await expect(kinds).toHaveText(["Connector registrado"]);
  expect(mock.requests.filter((r) => r.path === "/api/audit").length).toBeGreaterThanOrEqual(2);
  expect(errors).toEqual([]);
});
