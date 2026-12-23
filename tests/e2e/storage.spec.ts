import { expect, test, type Page } from "@playwright/test";
import { installMockApi, makeBuilding, type MockApi } from "./helpers/mock-api";

// Fase 7: pestaña Almacenamiento (auditoría de espacio S4a, explorador S4b y editor rápido S4c).
// Todo contra la API simulada: POST /api/buildings/:id/storage con datos plausibles.

const ONLINE = { id: "c-1", status: "online" as const };

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    // El navegador registra un «error» por cada respuesta 4xx/5xx; el 409 sin --allow-files es
    // deliberado y la prueba lo comprueba por la interfaz. El resto de errores sí cuentan.
    if (msg.text().includes("Failed to load resource")) return;
    errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));
  return errors;
}

async function ready(page: Page): Promise<void> {
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
}

async function openStorage(page: Page, opts: { online?: boolean } = {}): Promise<MockApi> {
  const buildings = [makeBuilding(1, opts.online === false ? {} : { connector: ONLINE })];
  const mock = await installMockApi(page, { authed: true, buildings });
  await page.goto("/?source=api");
  await ready(page);
  await page.getByTestId("admin-servers").click();
  await page.getByTestId("server-admin").first().click();
  await expect(page.getByTestId("admin-view")).toBeVisible();
  await page.getByTestId("tab-storage").click();
  await expect(page.getByTestId("storage-panel")).toBeVisible();
  return mock;
}

const storageRequests = (mock: MockApi): unknown[] =>
  mock.requests.filter((r) => r.method === "POST" && r.path === "/api/buildings/srv-1/storage").map((r) => r.body);

test("auditoría: mide, enseña uso con su hora y los mayores consumidores", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openStorage(page);
  const panel = page.getByTestId("panel-storage");

  // La pestaña existe y se anuncia como tal.
  await expect(page.getByRole("tab")).toHaveCount(6);
  await expect(page.getByTestId("tab-storage")).toHaveAttribute("aria-selected", "true");

  // Estado vacío honesto: nada de cifras sin fecha.
  await expect(page.getByTestId("storage-empty")).toContainText("Aún no se ha medido");
  await expect(page.getByTestId("storage-audit")).toHaveCount(0);

  await page.getByTestId("btn-storage-audit").click();
  await expect(page.getByTestId("storage-audit")).toBeVisible();
  await expect(page.getByTestId("storage-total")).toHaveText("40.0 GiB");
  await expect(page.getByTestId("storage-used")).toHaveText("31.4 GiB");
  await expect(page.getByTestId("storage-free")).toHaveText("8.6 GiB");
  await expect(page.getByTestId("storage-percent")).toContainText("%");
  await expect(panel.getByTestId("measured-at")).toContainText("Medido hace");

  await expect(page.getByTestId("storage-dirs")).toContainText("/var/lib/docker");
  await expect(page.getByTestId("storage-dirs")).toContainText("9.4 GiB");
  await expect(page.getByTestId("storage-top-files")).toContainText("/var/log/syslog.1");

  // La auditoría abre la raíz declarada por el connector.
  await expect(page.getByTestId("storage-path")).toHaveText("/var/www");
  expect(storageRequests(mock)).toEqual([{ op: "audit" }, { op: "list", path: "/var/www" }]);
  expect(errors).toEqual([]);
});

test("S8: apartados con título e índice, anillo usado/libre y una barra por directorio", async ({ page }) => {
  const errors = trackErrors(page);
  await openStorage(page);
  const panel = page.getByTestId("panel-storage");
  const titles = ["Resumen", "Directorios más grandes", "Archivos más grandes", "Explorador", "Editor"];

  // Índice y apartados existen antes de medir; sin datos no hay gráficos.
  for (const title of titles) {
    await expect(panel.getByRole("heading", { level: 3, name: title, exact: true })).toBeVisible();
    await expect(page.getByTestId("storage-index").getByRole("link", { name: title, exact: true })).toBeVisible();
  }
  await expect(page.getByTestId("storage-donut")).toHaveCount(0);
  await expect(page.getByTestId("storage-dir-bar")).toHaveCount(0);

  await page.getByTestId("btn-storage-audit").click();
  await expect(page.getByTestId("storage-audit")).toBeVisible();

  // Anillo: rol img y un aria-label con el porcentaje y las cifras; el centro lo dice en texto.
  const donut = page.getByTestId("storage-donut");
  await expect(donut).toHaveAttribute("role", "img");
  await expect(donut).toHaveAttribute("aria-label", "Uso de /: 79 % usado, 31.4 GiB de 40.0 GiB; 8.6 GiB libres");
  await expect(donut).toContainText("79 %");
  await expect(page.getByTestId("storage-percent")).toHaveText("79 %");

  // Barras: una por directorio, con tamaño y parte del usado en texto; la mayor ocupa todo el ancho.
  const bars = page.getByTestId("storage-dir-bar");
  await expect(bars).toHaveCount(4);
  await expect(bars.first()).toContainText("/var/lib/docker");
  await expect(bars.first()).toContainText("9.4 GiB · 30 %");
  await expect(bars.first().locator("rect").nth(1)).toHaveAttribute("width", "100");
  await expect(page.getByTestId("storage-dirs")).toHaveAttribute("role", "img");
  await expect(page.getByTestId("storage-dirs")).toHaveAttribute("aria-label", /\/var\/log 6\.1 GiB \(19 %\)/);

  // El índice lleva al apartado y le da el foco.
  await page.getByTestId("storage-index").getByRole("link", { name: "Editor", exact: true }).click();
  await expect(panel.getByRole("heading", { level: 3, name: "Editor", exact: true })).toBeFocused();
  expect(errors).toEqual([]);
});

test("explorador: navega carpetas, sube un nivel y descarga un fichero", async ({ page }) => {
  const errors = trackErrors(page);
  await openStorage(page);
  await page.getByTestId("btn-storage-audit").click();

  // En la raíz declarada no se puede subir más.
  await expect(page.getByTestId("btn-storage-up")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("storage-entry")).toHaveCount(4);

  await page.getByTestId("btn-storage-open-logs").click();
  await expect(page.getByTestId("storage-path")).toHaveText("/var/www/logs");
  await expect(page.getByTestId("storage-entry")).toHaveCount(2);
  await expect(page.getByTestId("storage-listing")).toContainText("error.log");

  await page.getByTestId("btn-storage-up").click();
  await expect(page.getByTestId("storage-path")).toHaveText("/var/www");
  await expect(page.getByTestId("btn-storage-up")).toHaveAttribute("aria-disabled", "true");

  // Descargar: el blob llega en base64 y se guarda con el nombre del fichero.
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("btn-storage-download-config.yml").click()]);
  expect(download.suggestedFilename()).toBe("config.yml");
  expect(errors).toEqual([]);
});

test("editor: abre texto, avisa de binarios, guarda con el nombre y deja copia .bak", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openStorage(page);
  await page.getByTestId("btn-storage-audit").click();

  await page.getByTestId("btn-storage-edit-config.yml").click();
  await expect(page.getByTestId("storage-editor")).toBeVisible();
  await expect(page.getByTestId("storage-editor-path")).toHaveText("/var/www/config.yml");
  await expect(page.getByTestId("storage-textarea")).toHaveValue("port: 8080\nworkers: 4\n");
  await expect(page.getByTestId("storage-bytes")).not.toHaveText("");

  await page.getByTestId("storage-textarea").fill("port: 9090\nworkers: 8\n");
  await page.getByTestId("btn-storage-save").click();

  // Guardar exige el nombre exacto del servidor.
  await expect(page.getByTestId("typed-confirm")).toContainText("/var/www/config.yml");
  const confirm = page.getByTestId("typed-confirm-confirm");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await expect(confirm).toBeEnabled();
  await confirm.click();

  await expect(page.getByTestId("storage-saved")).toBeVisible();
  await expect(page.getByTestId("storage-backup")).toHaveText("/var/www/config.yml.bak");
  expect(mock.storage.writes).toHaveLength(1);
  expect(mock.storage.writes[0]).toMatchObject({ path: "/var/www/config.yml", confirm: "server-1" });
  const writes = storageRequests(mock).filter((b) => (b as { op?: string }).op === "write");
  expect(writes).toHaveLength(1);
  const body = writes[0] as { op: string; path: string; backup?: boolean; confirm?: string; base64: string };
  expect(body).toMatchObject({ op: "write", path: "/var/www/config.yml", backup: true, confirm: "server-1" });
  expect(atob(body.base64)).toBe("port: 9090\nworkers: 8\n");

  // Binario: se dice y no se ofrece editar.
  await page.getByTestId("btn-storage-open-static").click();
  await page.getByTestId("btn-storage-edit-logo.png").click();
  await expect(page.getByTestId("storage-editor-binary")).toContainText("binario");
  await expect(page.getByTestId("storage-textarea")).toHaveCount(0);
  await expect(page.getByTestId("btn-storage-save")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("subida: lee el fichero, avisa del límite y pide confirmación antes de escribir", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openStorage(page);
  await page.getByTestId("btn-storage-audit").click();
  await expect(page.getByTestId("storage-path")).toHaveText("/var/www");
  await expect(page.getByTestId("storage-upload-limit")).toContainText("4.0 MiB");

  await page.getByTestId("storage-upload").setInputFiles({ name: "notas.txt", mimeType: "text/plain", buffer: Buffer.from("hola servidor\n") });
  await expect(page.getByTestId("typed-confirm")).toContainText("/var/www/notas.txt");
  const confirm = page.getByTestId("typed-confirm-confirm");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await confirm.click();

  await expect(page.getByTestId("storage-upload-ok")).toContainText("/var/www/notas.txt");
  expect(mock.storage.writes.at(-1)).toMatchObject({ path: "/var/www/notas.txt", confirm: "server-1" });
  await expect(page.getByTestId("storage-entry").filter({ hasText: "notas.txt" })).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("sin carpetas abiertas: muestra el mensaje del backend y dónde se abren", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openStorage(page);
  mock.storage.filesDisabled = true;

  await page.getByTestId("btn-storage-audit").click();
  const hint = page.getByTestId("storage-needs-files");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("No hay carpetas abiertas");
  await expect(hint).toContainText("pestaña «Permisos»");

  // No se inventa medición ni listado.
  await expect(page.getByTestId("storage-audit")).toHaveCount(0);
  await expect(page.getByTestId("storage-empty")).toContainText("Aún no se ha medido");
  await expect(page.getByTestId("storage-browser-empty")).toBeVisible();
  await expect(page.getByTestId("btn-storage-up")).toHaveAttribute("aria-disabled", "true");
  expect(errors).toEqual([]);
});

test("rejilla tipo Drive: selección múltiple y borrado definitivo confirmando el nombre", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openStorage(page);
  await page.getByTestId("btn-storage-audit").click();

  // Tarjetas, no tabla: nombre, tipo/tamaño, fecha y casilla.
  await expect(page.getByTestId("storage-grid")).toBeVisible();
  await expect(page.getByTestId("storage-entry")).toHaveCount(4);
  await expect(page.getByTestId("storage-selected-count")).toHaveText("Nada seleccionado");
  await expect(page.getByTestId("btn-storage-remove")).toHaveAttribute("aria-disabled", "true");

  // La casilla selecciona SIN navegar: la ruta sigue siendo la misma.
  await page.getByTestId("storage-select-config.yml").check();
  await page.getByTestId("storage-select-app.log").check();
  await expect(page.getByTestId("storage-selected-count")).toHaveText("2 seleccionados");
  await expect(page.getByTestId("storage-path")).toHaveText("/var/www");
  await expect(page.getByTestId("storage-entry").filter({ hasText: "config.yml" })).toHaveAttribute("data-selected", "true");

  // «Seleccionar todo» y volver a vaciar.
  await page.getByTestId("storage-select-all").check();
  await expect(page.getByTestId("storage-selected-count")).toHaveText("4 seleccionados");
  await page.getByTestId("storage-select-all").uncheck();
  await expect(page.getByTestId("storage-selected-count")).toHaveText("Nada seleccionado");
  await page.getByTestId("storage-select-config.yml").check();
  await page.getByTestId("storage-select-app.log").check();

  // Borrar: diálogo con lo que se va a eliminar y aviso de que una carpeta se lleva su contenido.
  await page.getByTestId("btn-storage-remove").click();
  const dialog = page.getByTestId("typed-confirm");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("TODO su contenido");
  await expect(page.getByTestId("storage-remove-list")).toContainText("/var/www/config.yml");
  await expect(page.getByTestId("storage-remove-list")).toContainText("/var/www/app.log");
  // Sin el nombre exacto del servidor no se confirma.
  await expect(page.getByTestId("typed-confirm-confirm")).toBeDisabled();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("typed-confirm-confirm").click();

  // Los dos ficheros desaparecen de la rejilla y el connector recibió las rutas.
  await expect(page.getByTestId("storage-entry")).toHaveCount(2);
  await expect(page.getByTestId("btn-storage-open-file-config.yml")).toHaveCount(0);
  await expect(page.getByTestId("btn-storage-open-file-app.log")).toHaveCount(0);
  expect(mock.storage.removes).toEqual(["/var/www/config.yml", "/var/www/app.log"]);
  expect(storageRequests(mock)).toContainEqual({ op: "remove", paths: ["/var/www/config.yml", "/var/www/app.log"], confirm: "server-1" });
  await expect(page.getByTestId("storage-notice")).toContainText("2 elementos eliminados");
  expect(errors).toEqual([]);
});

test("rejilla: una carpeta se borra con su contenido", async ({ page }) => {
  const errors = trackErrors(page);
  const mock = await openStorage(page);
  await page.getByTestId("btn-storage-audit").click();

  await page.getByTestId("storage-select-logs").check();
  await page.getByTestId("btn-storage-remove").click();
  await page.getByTestId("typed-confirm-input").fill("server-1");
  await page.getByTestId("typed-confirm-confirm").click();

  await expect(page.getByTestId("storage-entry")).toHaveCount(3);
  expect(mock.storage.removes).toEqual(["/var/www/logs"]);
  // Entrar en la carpeta borrada ya no es posible desde la rejilla.
  await expect(page.getByTestId("btn-storage-open-logs")).toHaveCount(0);
  expect(errors).toEqual([]);
});
