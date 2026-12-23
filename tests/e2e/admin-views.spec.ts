import { expect, test, type Page } from "@playwright/test";
import { defaultBundle, installMockApi, makeBuilding, makeNotification, type MockApi } from "./helpers/mock-api";

// Fase 5: vistas de administración por servidor (Actualizaciones, Seguridad, Procesos, Almacenamiento, Energía) y
// campanita de notificaciones. Todo contra la API simulada; capturas en tests/e2e/captures/.

const CAPTURES = "tests/e2e/captures";
const ONLINE = { id: "c-1", status: "online" as const };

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

async function open(page: Page, opts: { authed?: boolean; connector?: boolean } = {}): Promise<MockApi> {
  const buildings = [1, 2].map((i) => makeBuilding(i, opts.connector === false ? {} : { connector: { ...ONLINE, id: `c-${i}` } }));
  const mock = await installMockApi(page, { authed: opts.authed ?? true, buildings });
  await page.goto("/?source=api");
  await ready(page);
  return mock;
}

async function openAdminView(page: Page, index = 0): Promise<void> {
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").nth(index).click();
  await expect(page.getByTestId("admin-view")).toBeVisible();
  await expect(page.getByTestId("updates-status")).toBeVisible();
}

test("campanita: contador, lista con severidad, marcar leídas, Escape y foco", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE }), makeBuilding(2, { connector: ONLINE })] });
  mock.admin.notifications = [
    makeNotification(1, { id: "n-a", severity: "critical", kind: "security.infected", title: "Archivo infectado", body: "Eicar-Test-Signature en /var/tmp", buildingId: "srv-2", buildingName: "server-2" }),
    makeNotification(2, { id: "n-b", severity: "warn", kind: "server.reboot_required", title: "Reinicio requerido", body: "Tras las últimas actualizaciones" }),
    makeNotification(3, { id: "n-c", readAt: new Date().toISOString() }),
  ];
  await page.goto("/?source=api");
  await ready(page);

  const bell = page.getByTestId("bell-button");
  await expect(bell).toBeVisible();
  await expect(page.getByTestId("bell-count")).toHaveText("2");
  await expect(bell).toHaveAttribute("aria-label", "Notificaciones: 2 sin leer");

  await bell.click();
  const panel = page.getByTestId("bell-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("bell-item")).toHaveCount(3);
  // Severidad: texto y color, no solo color.
  await expect(panel).toContainText("Crítica");
  await expect(panel).toContainText("Aviso");
  await page.screenshot({ path: `${CAPTURES}/20-campanita.png` });

  // Escape cierra y devuelve el foco al botón.
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(bell).toBeFocused();

  // Marcar todas como leídas.
  await bell.click();
  await page.getByTestId("bell-mark-all").click();
  await expect(page.getByTestId("bell-count")).toHaveCount(0);
  expect(mock.requests.some((r) => r.method === "POST" && r.path === "/api/notifications/read" && JSON.stringify(r.body) === JSON.stringify({ all: true }))).toBe(true);
  expect(mock.admin.notifications.every((n) => n.readAt !== null)).toBe(true);
  expect(errors).toEqual([]);
});

test("campanita: la papelera borra las leídas y deja las no leídas", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  mock.admin.notifications = [
    makeNotification(1, { id: "n-a", title: "Sin leer" }),
    makeNotification(2, { id: "n-b", title: "Leída 1", readAt: new Date().toISOString() }),
    makeNotification(3, { id: "n-c", title: "Leída 2", readAt: new Date().toISOString() }),
  ];
  await page.goto("/?source=api");
  await ready(page);

  await page.getByTestId("bell-button").click();
  await expect(page.getByTestId("bell-item")).toHaveCount(3);
  const trash = page.getByTestId("bell-clear-read");
  await expect(trash).toHaveAttribute("aria-label", "Eliminar notificaciones leídas");
  await trash.click();
  await expect(page.getByTestId("bell-item")).toHaveCount(1);
  await expect(page.getByTestId("bell-item")).toContainText("Sin leer");
  await expect(page.getByTestId("bell-count")).toHaveText("1");
  expect(mock.requests.filter((r) => r.method === "POST" && r.path === "/api/notifications/clear-read").map((r) => r.body)).toEqual([{}]);
  expect(mock.admin.notifications.map((n) => n.id)).toEqual(["n-a"]);
  // Sin leídas, la papelera queda deshabilitada.
  await expect(trash).toBeDisabled();
  expect(errors).toEqual([]);
});

test("campanita: clic en una notificación la marca leída y abre la vista del servidor", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE }), makeBuilding(2, { connector: ONLINE })] });
  mock.admin.notifications = [makeNotification(1, { id: "n-x", buildingId: "srv-2", buildingName: "server-2", title: "Hay actualizaciones" })];
  await page.goto("/?source=api");
  await ready(page);

  await expect(page.getByTestId("bell-count")).toHaveText("1");
  await page.getByTestId("bell-button").click();
  await page.getByTestId("bell-item").first().click();

  await expect(page.getByTestId("admin-view")).toBeVisible();
  await expect(page.getByTestId("server-manager")).toContainText("server-2");
  expect(mock.admin.notifications[0]?.readAt).not.toBeNull();
  expect(mock.requests.some((r) => r.path === "/api/buildings/srv-2/admin")).toBe(true);
  expect(errors).toEqual([]);
});

test("campanita: una notificación nueva se anuncia en la región aria-live", async ({ page }) => {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  await page.goto("/?source=api");
  await ready(page);
  await expect(page.getByTestId("bell-count")).toHaveCount(0);
  mock.admin.notifications = [makeNotification(1, { id: "n-new", title: "Servidor sin conexión", severity: "critical" })];
  // El sondeo es cada 20 s; un cambio de visibilidad lo adelanta.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByTestId("bell-count")).toHaveText("1");
  await expect(page.getByTestId("bell-live")).toHaveText("1 notificación nueva");
  await expect(page.getByTestId("bell-live")).toHaveAttribute("aria-live", "polite");
});

test("vistas: pestañas accesibles con flechas y datos de cada una (con capturas)", async ({ page }) => {
  const errors = trackErrors(page);
  await open(page);
  await openAdminView(page);

  const tablist = page.getByRole("tablist");
  await expect(tablist.getByRole("tab")).toHaveCount(7);
  await expect(page.getByTestId("tab-updates")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel")).toHaveCount(1);

  // Actualizaciones
  await expect(page.getByTestId("updates-count")).toHaveText("3");
  await expect(page.getByTestId("updates-security")).toHaveText("2");
  await expect(page.getByTestId("updates-reboot")).toHaveText("Requerido");
  await expect(page.getByTestId("updates-packages")).toContainText("openssl");
  await expect(page.getByTestId("updates-packages")).toContainText("3.0.11 → 3.0.13");
  await expect(page.getByTestId("panel-updates")).toContainText("Medido hace");
  await expect(page.getByTestId("action-history")).toContainText("Buscar actualizaciones");
  await page.screenshot({ path: `${CAPTURES}/21-vista-actualizaciones.png` });

  // Flechas de teclado: Monitoreo y luego Seguridad
  await page.getByTestId("tab-updates").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("tab-monitoring")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("tab-security")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("tab-security")).toBeFocused();
  await expect(page.getByTestId("av-last-scan")).toContainText(/48[.,]213/);
  await expect(page.getByTestId("av-findings")).toContainText("/var/tmp/sample/eicar.com");
  await expect(page.getByTestId("av-findings")).toContainText("Eicar-Test-Signature");
  await page.screenshot({ path: `${CAPTURES}/22-vista-seguridad.png` });

  // Procesos
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("tab-processes")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("proc-row")).toHaveCount(4);
  await expect(page.getByTestId("proc-row").first()).toContainText("node");
  await page.screenshot({ path: `${CAPTURES}/23-vista-procesos.png` });

  // Almacenamiento
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("tab-storage")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("storage-panel")).toBeVisible();

  // Energía
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("tab-power")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("btn-reboot")).toBeVisible();
  await expect(page.getByTestId("reboot-needed")).toBeVisible();
  await page.screenshot({ path: `${CAPTURES}/24-vista-energia.png` });

  // Permisos
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("tab-permissions")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("permissions-tab")).toBeVisible();

  // Circular: de Permisos vuelve a Actualizaciones; Home/End.
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("tab-updates")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("End");
  await expect(page.getByTestId("tab-permissions")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Home");
  await expect(page.getByTestId("tab-updates")).toHaveAttribute("aria-selected", "true");
  expect(errors).toEqual([]);
});

test("aplicar actualizaciones pide escribir el nombre del servidor y manda `confirm`", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await open(page);
  await openAdminView(page);

  await page.getByTestId("btn-apply-updates").click();
  const dialog = page.getByTestId("typed-confirm");
  await expect(dialog).toBeVisible();
  const confirm = page.getByTestId("typed-confirm-confirm");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("SERVER-1");
  await expect(confirm).toBeDisabled();
  expect(mock.admin.actionRequests).toHaveLength(0);
  await page.screenshot({ path: `${CAPTURES}/25-confirmar-nombre.png` });

  await page.getByTestId("typed-confirm-input").fill("server-1");
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(mock.admin.actionRequests.map((r) => r.body)).toEqual([{ action: "updates.apply", confirm: "server-1" }]);

  // Termina por sondeo: el estado medido cambia y el historial lo recoge.
  await expect(page.getByTestId("updates-count")).toHaveText("0", { timeout: 20_000 });
  await expect(page.getByTestId("action-history")).toContainText("Aplicar actualizaciones");
  await expect(page.getByTestId("action-history")).toContainText("Correcta");
  expect(errors).toEqual([]);
});

test("liberar caché (apt): explica la orden, pide el nombre y el historial muestra lo liberado", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await open(page);
  await openAdminView(page);

  const section = page.getByTestId("cache-clean");
  await expect(section).toContainText("apt-get clean");
  await expect(section).toContainText("/var/cache/apt/archives");

  await page.getByTestId("btn-clean-cache").click();
  const dialog = page.getByTestId("typed-confirm");
  await expect(dialog).toBeVisible();
  const confirm = page.getByTestId("typed-confirm-confirm");
  await expect(confirm).toBeDisabled();
  expect(mock.admin.actionRequests).toHaveLength(0);

  await page.getByTestId("typed-confirm-input").fill("server-1");
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(mock.admin.actionRequests.map((r) => r.body)).toEqual([{ action: "cache.clean", confirm: "server-1" }]);

  await expect(page.getByTestId("action-history")).toContainText("Liberar caché");
  await expect(page.getByTestId("action-history")).toContainText("Caché de apt liberada: 42 MiB", { timeout: 20_000 });
  expect(errors).toEqual([]);
});

test("liberar caché (pacman, Arch/Omarchy): explica paccache y que conserva dos versiones", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  mock.admin.bundles.set("srv-1", defaultBundle("srv-1", { capabilities: { managed: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: true, packageManager: "pacman", clamav: true } }));
  await page.goto("/?source=api");
  await ready(page);
  await openAdminView(page);

  const section = page.getByTestId("cache-clean");
  await expect(section).toContainText("paccache -r -k 2");
  await expect(section).toContainText("pacman-contrib");
  await expect(section).toContainText("/var/cache/pacman/pkg");

  await page.getByTestId("btn-clean-cache").click();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("typed-confirm-confirm").click();
  expect(mock.admin.actionRequests.map((r) => r.body)).toEqual([{ action: "cache.clean", confirm: "server-1" }]);
  await expect(page.getByTestId("action-history")).toContainText("Caché de pacman liberada: 42 MiB", { timeout: 20_000 });
  expect(errors).toEqual([]);
});

test("buscar actualizaciones y escanear no piden confirmación; errores 429 se muestran", async ({ page }) => {
  const mock = await open(page);
  mock.admin.runningPolls = 3;
  await openAdminView(page);
  await page.getByTestId("btn-check-updates").click();
  await expect(page.getByTestId("action-running")).toBeVisible();
  expect(mock.admin.actionRequests.map((r) => r.body)).toEqual([{ action: "updates.check" }]);
  // Con una acción en curso los botones quedan inactivos y no mandan nada.
  await expect(page.getByTestId("btn-check-updates")).toHaveAttribute("aria-disabled", "true");
  // Playwright espera a que un aria-disabled se habilite: se fuerza para probar que el clic no hace nada.
  await page.getByTestId("btn-check-updates").click({ force: true });
  expect(mock.admin.actionRequests).toHaveLength(1);
  await expect(page.getByTestId("action-running")).toBeHidden({ timeout: 25_000 });
});

test("actualización automática: interruptor y hora se guardan por PUT", async ({ page }) => {
  const mock = await open(page);
  await openAdminView(page);
  const sw = page.getByTestId("auto-update-switch");
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await sw.click();
  await expect(sw).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("auto-update-hour").selectOption("3");
  await expect.poll(() => mock.admin.settingsSaved.length).toBe(2);
  expect(mock.admin.settingsSaved[1]).toEqual({ buildingId: "srv-1", settings: { autoUpdate: true, autoUpdateHour: 3 } });
  expect(mock.requests.some((r) => r.method === "PUT" && r.path === "/api/buildings/srv-1/settings")).toBe(true);
});

test("seguridad: sin ClamAV se dice y no se simula resultado", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  mock.admin.bundles.set(
    "srv-1",
    defaultBundle("srv-1", {
      capabilities: { managed: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: true, packageManager: "apt", clamav: false },
      security: { engine: "clamav", available: false, lastScan: null, measuredAt: new Date().toISOString() },
    }),
  );
  await page.goto("/?source=api");
  await ready(page);
  await openAdminView(page);
  await page.getByTestId("tab-security").click();
  await expect(page.getByTestId("av-unavailable")).toContainText("ClamAV no instalado en este servidor");
  await expect(page.getByTestId("btn-av-scan")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("av-last-scan")).toHaveCount(0);
  await page.screenshot({ path: `${CAPTURES}/26-seguridad-sin-clamav.png` });
  expect(errors).toEqual([]);
});

test("escaneo de virus: se pide sin confirmación y el historial lo recoge", async ({ page }) => {
  const mock = await open(page);
  await openAdminView(page);
  await page.getByTestId("tab-security").click();
  await page.getByTestId("btn-av-scan").click();
  await expect(page.getByTestId("action-history")).toContainText("Escanear en busca de virus");
  await expect(page.getByTestId("action-history")).toContainText("Escaneo terminado", { timeout: 20_000 });
  expect(mock.admin.actionRequests.map((r) => r.body)).toEqual([{ action: "av.scan" }]);
});

test("procesos: búsqueda, orden, terminar con nombre y refresco automático", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await open(page);
  await openAdminView(page);
  await page.getByTestId("tab-processes").click();
  await expect(page.getByTestId("proc-row")).toHaveCount(4);

  await page.getByTestId("proc-search").fill("postgres");
  await expect(page.getByTestId("proc-row")).toHaveCount(1);
  await page.getByTestId("proc-search").fill("");

  await page.getByTestId("proc-sort-pid").click();
  await expect(page.getByTestId("proc-row").first()).toContainText("1204");
  await expect(page.locator("th[aria-sort='descending']")).toHaveCount(1);
  await page.getByTestId("proc-sort-pid").click();
  await expect(page.getByTestId("proc-row").first()).toContainText("95");
  await expect(page.locator("th[aria-sort='ascending']")).toHaveCount(1);

  // Terminar (TERM) pide el nombre.
  await page.getByTestId("proc-term-812").click();
  await expect(page.getByTestId("typed-confirm")).toContainText("TERM");
  await expect(page.getByTestId("typed-confirm-confirm")).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("typed-confirm-confirm").click();
  await expect(page.getByTestId("typed-confirm")).toBeHidden();
  expect(mock.admin.actionRequests.at(-1)?.body).toEqual({ action: "proc.signal", args: { pid: 812, signal: "TERM" }, confirm: "server-1" });
  await expect(page.getByTestId("action-history")).toContainText("Señal TERM enviada al PID 812", { timeout: 20_000 });

  // Forzar (KILL).
  await page.getByTestId("proc-kill-301").click();
  await expect(page.getByTestId("typed-confirm")).toContainText("KILL");
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("typed-confirm-confirm").click();
  expect(mock.admin.actionRequests.at(-1)?.body).toEqual({ action: "proc.signal", args: { pid: 301, signal: "KILL" }, confirm: "server-1" });
  await expect(page.getByTestId("action-history")).toContainText("Señal KILL enviada al PID 301", { timeout: 20_000 });

  // Refresco automático cada 10 s: pide proc.list sin intervención.
  await expect.poll(() => mock.admin.actionRequests.filter((r) => JSON.stringify(r.body) === JSON.stringify({ action: "proc.list" })).length, { timeout: 25_000 }).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

test("energía: reiniciar pide el nombre, muestra «Reiniciando…» y vuelve al reconectar", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await open(page);
  await openAdminView(page);
  await page.getByTestId("tab-power").click();

  await page.getByTestId("btn-reboot").click();
  await expect(page.getByTestId("typed-confirm-confirm")).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("typed-confirm-confirm").click();
  expect(mock.admin.actionRequests.at(-1)?.body).toEqual({ action: "reboot", confirm: "server-1" });

  await expect(page.getByTestId("rebooting")).toContainText("Reiniciando…");
  await expect(page.getByTestId("btn-reboot")).toHaveAttribute("aria-disabled", "true");
  await page.screenshot({ path: `${CAPTURES}/27-reiniciando.png` });

  // El connector se cae y vuelve: la vista recupera el estado normal.
  const at = new Date().toISOString();
  const info = { id: "c-1", version: "0.4.0", hostname: "vps-demo.example", lastHeartbeatAt: at, terminalEnabled: false };
  mock.pushToAdminSockets({ type: "connector.status", buildingId: "srv-1", connector: { ...info, status: "offline" }, at });
  await expect(page.getByTestId("rebooting")).toContainText("vuelva a conectarse");
  mock.pushToAdminSockets({ type: "connector.status", buildingId: "srv-1", connector: { ...info, status: "online" }, at: new Date().toISOString() });
  await expect(page.getByTestId("rebooting")).toHaveCount(0);
  await expect(page.getByTestId("btn-reboot")).not.toHaveAttribute("aria-disabled", "true");
  expect(errors).toEqual([]);
});

test("energía: apagar lleva icono, pide el nombre, avisa de que no vuelve solo y muestra «Apagando…»", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: { ...ONLINE, version: "v0.11.0" } })] });
  await page.goto("/?source=api");
  await ready(page);
  await openAdminView(page);
  await page.getByTestId("tab-power").click();

  const button = page.getByTestId("btn-shutdown");
  await expect(button).toContainText("Apagar");
  await expect(button.locator("svg")).toHaveCount(1);
  await expect(page.getByTestId("shutdown-version-note")).toHaveCount(0);
  await button.click();
  await expect(page.getByTestId("typed-confirm")).toContainText("NO volverá a encenderse solo");
  await expect(page.getByTestId("typed-confirm-confirm")).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-");
  await expect(page.getByTestId("typed-confirm-confirm")).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("typed-confirm-confirm").click();
  expect(mock.admin.actionRequests.at(-1)?.body).toEqual({ action: "shutdown", confirm: "server-1" });

  await expect(page.getByTestId("shutting-down")).toContainText("Apagando…");
  await expect(page.getByTestId("shutting-down")).toContainText("fuera de línea");
  await expect(page.getByTestId("btn-shutdown")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("btn-reboot")).toHaveAttribute("aria-disabled", "true");
  expect(errors).toEqual([]);
});

test("energía: con un connector anterior a v0.11.0, «Apagar» queda deshabilitado con el motivo", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: { ...ONLINE, version: "v0.10.0" } })] });
  await page.goto("/?source=api");
  await ready(page);
  await openAdminView(page);
  await page.getByTestId("tab-power").click();

  await expect(page.getByTestId("btn-shutdown")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("btn-shutdown")).toHaveAttribute("title", "Actualiza el connector a v0.11.0 para apagar desde el panel");
  await expect(page.getByTestId("shutdown-version-note")).toContainText("v0.11.0");
  // Reiniciar no depende de la versión.
  await expect(page.getByTestId("btn-reboot")).not.toHaveAttribute("aria-disabled", "true");
  await page.getByTestId("btn-shutdown").click({ force: true });
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0);
  expect(mock.admin.actionRequests).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("sin allowActions: solo lectura con la explicación y botones con aria-disabled", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
  mock.admin.bundles.set("srv-1", defaultBundle("srv-1", { capabilities: { managed: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: false, packageManager: "apt", clamav: true } }));
  await page.goto("/?source=api");
  await ready(page);
  await openAdminView(page);

  await expect(page.getByTestId("readonly-notice")).toContainText("«Permisos»");
  // Los datos medidos siguen visibles.
  await expect(page.getByTestId("updates-count")).toHaveText("3");
  for (const id of ["btn-check-updates", "btn-apply-updates", "btn-clean-cache", "auto-update-switch"]) {
    await expect(page.getByTestId(id)).toHaveAttribute("aria-disabled", "true");
  }
  await page.getByTestId("btn-check-updates").click({ force: true });
  await page.getByTestId("tab-processes").click();
  await expect(page.getByTestId("proc-term-812")).toHaveAttribute("aria-disabled", "true");
  await page.getByTestId("proc-term-812").click({ force: true });
  await expect(page.getByTestId("typed-confirm")).toHaveCount(0);
  await page.getByTestId("tab-power").click();
  await expect(page.getByTestId("btn-reboot")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("btn-shutdown")).toHaveAttribute("aria-disabled", "true");
  await page.screenshot({ path: `${CAPTURES}/28-solo-lectura.png` });
  expect(mock.admin.actionRequests).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("connector sin conexión: solo lectura y motivo", async ({ page }) => {
  const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: { id: "c-1", status: "offline" } })] });
  await page.goto("/?source=api");
  await ready(page);
  await openAdminView(page);
  await expect(page.getByTestId("readonly-notice")).toContainText("connector no está en línea");
  await expect(page.getByTestId("btn-check-updates")).toHaveAttribute("aria-disabled", "true");
  expect(mock.admin.actionRequests).toHaveLength(0);
});

test("la vista pública NO tiene campanita ni vistas de administración ni pide sus rutas", async ({ page }) => {
  const mock = await installMockApi(page, { authed: false, buildings: [makeBuilding(1, { connector: ONLINE })] });
  mock.admin.notifications = [makeNotification(1)];
  await page.goto("/?source=api");
  await ready(page);
  for (const id of ["bell-button", "bell-panel", "admin-bar", "admin-view", "server-manager"]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  const text = (await page.locator("body").innerText()).toLowerCase();
  expect(text).not.toMatch(/notificaciones|administrar|reiniciar|allow-actions/);
  await page.waitForTimeout(500);
  expect(mock.requests.filter((r) => /notifications|\/admin|\/actions|\/settings/.test(r.path))).toEqual([]);
});

test("S7: «Acciones recientes» va en una columna lateral en pantalla ancha", async ({ page }) => {
  const errors = trackErrors(page);
  await open(page);
  await openAdminView(page);
  const aside = page.getByRole("complementary", { name: "Acciones recientes" });
  await expect(aside).toHaveAttribute("data-testid", "actions-aside");
  await expect(aside.getByTestId("action-history")).toBeVisible();

  const main = await page.getByTestId("admin-main").boundingBox();
  const side = await aside.boundingBox();
  const tablist = await page.getByRole("tablist").boundingBox();
  expect(main && side && tablist).toBeTruthy();
  if (!main || !side || !tablist) return;
  // A la derecha del panel, más estrecha que él, y empieza a la altura de las pestañas (no debajo).
  expect(side.x).toBeGreaterThanOrEqual(main.x + main.width);
  expect(side.width).toBeLessThan(main.width);
  expect(side.y).toBeLessThan(tablist.y + tablist.height);
  // Columna con scroll propio.
  expect(await aside.evaluate((el) => getComputedStyle(el).overflowY)).toBe("auto");
  expect(errors).toEqual([]);
});

test.describe("móvil 414×896", () => {
  test.use({ viewport: { width: 414, height: 896 } });

  test("barra, campanita y vistas caben; las tablas hacen scroll interno", async ({ page }) => {
    const errors = trackErrors(page);
    const mock = await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
    mock.admin.notifications = [makeNotification(1, { severity: "critical", title: "Archivo infectado en un servidor con nombre largo", body: "Eicar-Test-Signature en /var/tmp/sample/eicar.com" }), makeNotification(2)];
    await page.goto("/?source=api");
    await ready(page);

    const noPageScroll = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await noPageScroll();
    await expect(page.getByTestId("bell-button")).toBeVisible();
    const bellBox = await page.getByTestId("bell-button").boundingBox();
    expect(bellBox && bellBox.x + bellBox.width <= 414).toBe(true);
    // Toda la barra cabe: el último botón (Cerrar sesión) queda dentro de la pantalla.
    const logoutBox = await page.getByTestId("admin-logout").boundingBox();
    expect(logoutBox && logoutBox.x >= 0 && logoutBox.x + logoutBox.width <= 414).toBe(true);
    await expect(page.getByRole("button", { name: "Cerrar sesión" })).toBeVisible();

    await page.getByTestId("bell-button").click();
    const panelBox = await page.getByTestId("bell-panel").boundingBox();
    expect(panelBox && panelBox.x >= 0 && panelBox.x + panelBox.width <= 414).toBe(true);
    await page.screenshot({ path: `${CAPTURES}/29-movil-campanita.png` });
    await page.keyboard.press("Escape");

    await openAdminView(page);
    await noPageScroll();
    await page.screenshot({ path: `${CAPTURES}/30-movil-actualizaciones.png` });
    await page.getByTestId("tab-processes").click();
    await expect(page.getByTestId("proc-row")).toHaveCount(4);
    const scrolls = await page.getByTestId("proc-table-wrap").evaluate((el) => ({ inner: el.scrollWidth, outer: el.clientWidth }));
    expect(scrolls.inner).toBeGreaterThan(scrolls.outer);
    await noPageScroll();
    await page.screenshot({ path: `${CAPTURES}/31-movil-procesos.png` });
    await page.getByTestId("tab-security").click();
    await noPageScroll();
    await page.getByTestId("tab-power").click();
    await noPageScroll();
    expect(errors).toEqual([]);
  });

  test("S7: «Acciones recientes» queda debajo del panel y sin scroll horizontal", async ({ page }) => {
    const errors = trackErrors(page);
    await installMockApi(page, { authed: true, buildings: [makeBuilding(1, { connector: ONLINE })] });
    await page.goto("/?source=api");
    await ready(page);
    await openAdminView(page);

    const aside = page.getByRole("complementary", { name: "Acciones recientes" });
    await expect(aside.getByTestId("action-history")).toBeAttached();
    const main = await page.getByTestId("admin-main").boundingBox();
    const side = await aside.boundingBox();
    expect(main && side).toBeTruthy();
    if (!main || !side) return;
    expect(side.y).toBeGreaterThanOrEqual(main.y + main.height);
    expect(side.x + side.width).toBeLessThanOrEqual(414);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
});
