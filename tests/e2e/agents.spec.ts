import { expect, test, type Page } from "@playwright/test";
import { defaultBundle, installMockApi, makeBuilding, type MockAgent, type MockApi } from "./helpers/mock-api";

// Pestaña «Agentes»: agentes descubiertos por servidor con su insignia, detalle de un perfil de Hermes con
// sus tareas agrupadas, «Nueva tarea», «Cancelar» y los motivos por los que no se pueden enviar.
// Se prueba contra la API simulada (tasks-protocol.ts); no hace falta Worker.

const AT = "2026-12-18T10:00:00.000Z";
const ONLINE = { id: "c-1", status: "online" as const, version: "v0.10.0" };
const CAPS = { managed: true, allowActions: false, allowPty: false, allowTasks: true, fileRoots: [], filesWrite: false, packageManager: "apt" as const, clamav: true };

const AGENTS: MockAgent[] = [
  { id: "h-default", name: "default", role: "Hermes agent", runtime: "hermes", state: "working", model: "hermes-4", task: "Revisar los registros" },
  { id: "h-sub", name: "investigador", role: "Hermes subagent", runtime: "hermes", state: "thinking", model: "hermes-4", task: null },
  { id: "oc-1", name: "Arreglar login", role: "OpenCode session", runtime: "opencode", state: "working", model: "claude", task: "Arreglar login" },
  { id: "ag-1", name: "Antigravity", role: "Antigravity", runtime: "antigravity", state: "working", model: "", task: null },
];

async function openAgents(page: Page, opts: { allowTasks?: boolean; second?: boolean } = {}): Promise<MockApi> {
  const buildings = [makeBuilding(1, { connector: { id: "c-0", status: "online" } })];
  buildings.push(makeBuilding(2, { connector: ONLINE, agents: AGENTS }));
  const mock = await installMockApi(page, { authed: true, buildings });
  mock.admin.bundles.set("srv-2", defaultBundle("srv-2", { capabilities: { ...CAPS, allowTasks: opts.allowTasks ?? true } }));
  mock.tasks.set("srv-2", [
    { id: "00000000-0000-4000-8000-000000000001", buildingId: "srv-2", profile: "default", title: "Resumen de ayer", body: "x", status: "done", result: "Todo en orden: 3 avisos revisados.", error: null, kanbanId: "k1", createdAt: AT, updatedAt: AT, finishedAt: AT, originBuildingId: null },
    { id: "00000000-0000-4000-8000-000000000002", buildingId: "srv-2", profile: "default", title: "Borrar caché", body: "x", status: "failed", result: "Empecé pero no pude seguir.", error: "sin permisos", kanbanId: null, createdAt: AT, updatedAt: AT, finishedAt: AT, originBuildingId: null },
    { id: "00000000-0000-4000-8000-000000000003", buildingId: "srv-2", profile: "otro", title: "De otro perfil", body: "x", status: "queued", result: null, error: null, kanbanId: null, createdAt: AT, updatedAt: AT, finishedAt: null, originBuildingId: null },
  ]);
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-agents").click();
  await expect(page.getByTestId("agents-view")).toBeVisible();
  return mock;
}

test("lista los agentes del servidor con su insignia; sin agentes no inventa ninguno", async ({ page }) => {
  await openAgents(page);
  // Se abre en el primer servidor con agentes descubiertos.
  await expect(page.getByTestId("agents-server")).toHaveValue("srv-2");
  const rows = page.getByTestId("agent-row");
  await expect(rows).toHaveCount(4);
  await expect(page.getByTestId("agent-runtime")).toHaveText(["Hermes", "Hermes", "OpenCode", "Antigravity"]);
  await expect(rows.nth(0)).toContainText("Revisar los registros");
  await expect(rows.nth(3).getByTestId("agent-activity")).toHaveText("En ejecución, sin detalle");

  // server-1 solo tiene un agente manual: no se lista ni se inventan agentes de ningún programa.
  await page.getByTestId("agents-server").selectOption("srv-1");
  await expect(page.getByTestId("agent-row")).toHaveCount(0);
  await expect(page.getByTestId("agents-empty")).toBeVisible();
});

test("OpenCode, Antigravity y los subagentes se ven sin formulario y con su motivo", async ({ page }) => {
  await openAgents(page);
  await page.getByTestId("agent-row").nth(2).click();
  await expect(page.getByTestId("agent-no-tasks")).toContainText("solo visible por ahora");
  await expect(page.getByTestId("task-form")).toHaveCount(0);
  await page.getByTestId("agent-row").nth(3).click();
  await expect(page.getByTestId("agent-now")).toHaveText("En ejecución, sin detalle");
  await expect(page.getByTestId("agent-no-tasks")).toContainText("solo visible por ahora");
  await page.getByTestId("agent-row").nth(1).click();
  await expect(page.getByTestId("agent-no-tasks")).toContainText("subagente");
  await expect(page.getByTestId("task-form")).toHaveCount(0);
});

test("perfil de Hermes: tareas agrupadas con su resultado; crear y cancelar", async ({ page }) => {
  const mock = await openAgents(page);
  await page.getByTestId("agent-row").first().click();
  const detail = page.getByTestId("agent-detail");
  await expect(detail.getByTestId("agent-now")).toHaveText("Revisar los registros");

  // Terminadas: el resultado se ve siempre, también el de la fallida. La de otro perfil no aparece.
  const finished = page.getByTestId("task-group-finished");
  await expect(finished.getByTestId("task-item")).toHaveCount(2);
  await expect(finished.getByTestId("task-status")).toHaveText(["Terminada", "Fallida"]);
  await expect(finished.getByTestId("task-result").first()).toHaveText("Todo en orden: 3 avisos revisados.");
  await expect(finished.getByTestId("task-result").nth(1)).toHaveText("Empecé pero no pude seguir.");
  await expect(finished.getByTestId("task-error")).toHaveText("sin permisos");
  await expect(detail).not.toContainText("De otro perfil");

  // Validación en el cliente: sin instrucciones no se envía nada.
  await page.getByTestId("task-title-input").fill("Revisar discos");
  await page.getByTestId("task-submit").click();
  await expect(page.getByTestId("task-form").getByTestId("admin-error")).toContainText("instrucciones son obligatorias");
  expect(mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/tasks"))).toEqual([]);

  await page.getByTestId("task-body-input").fill("Mira el uso de disco y dime qué sobra.");
  await page.getByTestId("task-submit").click();
  const queued = page.getByTestId("task-group-queued");
  await expect(queued.getByTestId("task-item")).toHaveCount(1);
  await expect(queued.getByTestId("task-title")).toHaveText("Revisar discos");
  await expect(queued.getByTestId("task-status")).toHaveText(/Enviando|En cola/);
  await expect(queued.getByTestId("task-status")).toHaveText("En cola", { timeout: 10_000 });
  expect(mock.requests.find((r) => r.method === "POST" && r.path === "/api/buildings/srv-2/tasks")?.body).toEqual({
    profile: "default",
    title: "Revisar discos",
    body: "Mira el uso de disco y dime qué sobra.",
  });
  await expect(page.getByTestId("task-title-input")).toHaveValue("");

  await queued.getByTestId("task-cancel").click();
  const running = page.getByTestId("task-group-running");
  await expect(running.getByTestId("task-status")).toHaveText("Cancelando…");
  await expect(running.getByTestId("task-cancel")).toHaveCount(0);
  await expect(finished.getByTestId("task-status")).toHaveText(["Cancelada", "Terminada", "Fallida"], { timeout: 10_000 });
  await expect(finished.getByTestId("task-result").first()).toHaveText("Sin resultado.");
});

test("sondea cada 4 s mientras el detalle está abierto y deja de hacerlo al cerrarlo", async ({ page }) => {
  const mock = await openAgents(page);
  const polls = () => mock.requests.filter((r) => r.method === "GET" && r.path === "/api/buildings/srv-2/tasks").length;
  await page.getByTestId("agent-row").first().click();
  await expect.poll(polls, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
  await page.getByTestId("manager-close").click();
  const after = polls();
  await page.waitForTimeout(5_000);
  expect(polls()).toBe(after);
});

test("sin el permiso «Tareas» se explica y el botón lleva a «Permisos» del servidor", async ({ page }) => {
  await openAgents(page, { allowTasks: false });
  await page.getByTestId("agent-row").first().click();
  const block = page.getByTestId("task-send-block");
  await expect(block).toHaveAttribute("data-code", "permission");
  await expect(block).toContainText("«Tareas» está apagado");
  await expect(page.getByTestId("task-form")).toHaveCount(0);
  await page.getByTestId("open-permissions").click();
  await expect(page.getByTestId("permissions-tab")).toBeVisible();
  await expect(page.getByTestId("tab-permissions")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("perm-tasks")).toBeEnabled();
  // «Volver» regresa a «Agentes».
  await page.getByTestId("manager-back").click();
  await expect(page.getByTestId("agents-view")).toBeVisible();
});

test("connector antiguo o caído: se dice cuál es el motivo", async ({ page }) => {
  const mock = await installMockApi(page, {
    authed: true,
    buildings: [makeBuilding(1, { connector: { id: "c-1", status: "online", version: "v0.9.0" }, agents: AGENTS.slice(0, 1) }), makeBuilding(2, { connector: { id: "c-2", status: "offline", version: "v0.10.0" }, agents: AGENTS.slice(0, 1) })],
  });
  mock.admin.bundles.set("srv-1", defaultBundle("srv-1", { capabilities: CAPS }));
  mock.admin.bundles.set("srv-2", defaultBundle("srv-2", { capabilities: CAPS }));
  await page.goto("/?source=api");
  await expect(page.locator("[data-ready='true']")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("admin-agents").click();
  await page.getByTestId("agent-row").first().click();
  await expect(page.getByTestId("task-send-block")).toContainText("actualiza el connector");
  await expect(page.getByTestId("open-permissions")).toHaveCount(0);
  // El botón lleva a «Actualizaciones» de ese servidor, donde se actualiza sin reinstalar.
  await page.getByTestId("open-connector-update").click();
  await expect(page.getByTestId("tab-updates")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("btn-connector-update")).toBeVisible();
  await page.getByTestId("manager-back").click();
  await expect(page.getByTestId("agents-view")).toBeVisible();
  await page.getByTestId("agents-server").selectOption("srv-2");
  await page.getByTestId("agent-row").first().click();
  await expect(page.getByTestId("task-send-block")).toHaveAttribute("data-code", "offline");
  await expect(page.getByTestId("task-form")).toHaveCount(0);
});

test.describe("móvil 414×896", () => {
  test.use({ viewport: { width: 414, height: 896 } });

  test("la barra con «Agentes» cabe sin desplazarse y la pestaña no desborda", async ({ page }) => {
    await openAgents(page);
    const bar = await page.getByTestId("admin-bar").evaluate((el) => ({ inner: el.scrollWidth, outer: el.clientWidth }));
    expect(bar.inner).toBeLessThanOrEqual(bar.outer);
    // Abreviados a la vista, con el nombre completo para lectores de pantalla.
    await expect(page.getByRole("button", { name: "Servidores" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Auditoría" })).toBeVisible();
    for (const id of ["admin-servers", "admin-agents", "admin-logout"]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= 414).toBe(true);
    }
    await page.getByTestId("agent-row").first().click();
    await expect(page.getByTestId("task-form")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const dialog = await page.getByTestId("server-manager").evaluate((el) => {
      const scroller = el.querySelector(".overflow-y-auto");
      return scroller ? scroller.scrollWidth <= scroller.clientWidth : false;
    });
    expect(dialog).toBe(true);
  });
});

test("«Colaboración»: apagada por defecto, se enciende y apaga; una tarea delegada muestra su origen", async ({ page }) => {
  const mock = await openAgents(page);
  const toggle = page.getByTestId("collaboration-toggle");
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(mock.collaboration.get("srv-2")).toBe(true);
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  expect(mock.collaboration.get("srv-2")).toBe(false);
  expect(mock.requests.filter((r) => r.path === "/api/buildings/srv-2/collaboration" && r.method === "PUT").map((r) => r.body)).toEqual([{ enabled: true }, { enabled: false }]);

  mock.tasks.get("srv-2")?.unshift({ id: "00000000-0000-4000-8000-000000000009", buildingId: "srv-2", profile: "default", title: "Informe delegado", body: "x", status: "running", result: null, error: null, kanbanId: "k9", createdAt: AT, updatedAt: AT, finishedAt: null, originBuildingId: "srv-1" });
  await page.getByTestId("agent-row").nth(0).click();
  const delegated = page.locator("[data-task-id='00000000-0000-4000-8000-000000000009']");
  await expect(delegated.getByTestId("task-origin")).toHaveText("Delegada por server-1");
  await expect(page.locator("[data-task-id='00000000-0000-4000-8000-000000000001']").getByTestId("task-origin")).toHaveCount(0);
});
