#!/usr/bin/env node
// Genera el material visual de la presentación (Fase 5, S3) en docs/img/:
//   - cuatro capturas a 1440×900: vista pública, administración, editor de agente e inspector;
//   - un GIF de unos 9 s de la ciudad viva (vista pública).
//
// Todo sale de una ciudad FALSA: la build usa PUBLIC_WORLD_SOURCE=demo y el navegador habla con
// una API simulada (ver `installFakeApi`). Nunca se conecta a un connector ni a un servidor real.
//
//   node scripts/captures.mjs
//
// Requisitos: Node ≥ 22, pnpm, ffmpeg en el PATH y los navegadores de Playwright instalados
// (en esta máquina: PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright).
// Variables opcionales: CAPTURES_PORT (por defecto 4190) para el astro preview del script.
// Si una pantalla falla, el script termina con código distinto de 0 y dice cuál.
import { execFile } from "node:child_process";
import { get as httpGet } from "node:http";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "docs", "img");
const PORT = Number(process.env["CAPTURES_PORT"] ?? 4190);
const BASE = `http://127.0.0.1:${PORT}`;

const VIEWPORT = { width: 1440, height: 900 };
const GIF_VIEWPORT = { width: 960, height: 600 };
const GIF_SECONDS = 9;
const GIF_FPS = 8;
const GIF_WIDTH = 640;
const READY_TIMEOUT = 60_000;
const GL_ARGS = ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"];

/** Error con un mensaje listo para mostrar: nombra la pantalla que falló. */
class CaptureError extends Error {}

/** Estado de la ejecución: hora de inicio, ficheros escritos y lo que hay que limpiar al terminar. */
const started = Date.now();
const written = [];
let scratch = "";
let previewStarted = false;
let browser = null;

async function main() {
  scratch = await mkdtemp(join(tmpdir(), "agents-city-captures-"));
  try {
    await build();
    await startPreview();
    previewStarted = true;
    browser = await chromium.launch({ args: GL_ARGS });
    await captureScreens(browser);
    await captureGif(browser);
    await report();
  } catch (err) {
    const message = err instanceof CaptureError ? err.message : `Error inesperado: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`✗ ${message}`);
    process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => undefined);
    if (previewStarted) await stopPreview();
    await rm(scratch, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ */
/* Build y servidor                                                     */
/* ------------------------------------------------------------------ */

async function build() {
  await mkdir(OUT, { recursive: true });
  console.log("→ Construyendo en modo demo (PUBLIC_WORLD_SOURCE=demo)…");
  try {
    await execFileAsync("pnpm", ["build"], {
      cwd: ROOT,
      env: { ...process.env, PUBLIC_WORLD_SOURCE: "demo" },
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    const tail = String(err.stderr || err.stdout || err.message).trim().split("\n").slice(-15).join("\n");
    throw new CaptureError(`La build falló; últimas líneas:\n${tail}`);
  }
}

/**
 * Astro 7 deja el preview como demonio: el comando devuelve enseguida y el servidor sigue vivo
 * hasta `astro preview stop`. Solo admite uno por proyecto: si ya hay uno, el arranque falla.
 */
async function startPreview() {
  console.log(`→ Levantando astro preview en ${BASE}…`);
  try {
    await execFileAsync("pnpm", ["exec", "astro", "preview", "--host", "127.0.0.1", "--port", String(PORT)], { cwd: ROOT });
  } catch (err) {
    const output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    const reason = output.includes("already running")
      ? "ya hay un astro preview activo en este proyecto; ciérralo con «pnpm exec astro preview stop» y vuelve a ejecutar"
      : "astro preview no arrancó";
    throw new CaptureError(`${reason}. Salida: ${output.trim().split("\n").slice(-3).join(" | ")}`);
  }
  try {
    await waitForHttp(BASE, 60_000);
  } catch {
    await stopPreview();
    throw new CaptureError(`astro preview arrancó pero ${BASE} no respondió en 60 s`);
  }
}

/**
 * Sondea con `node:http` y no con `fetch`: undici rechaza algunos puertos (4190 entre ellos)
 * con «bad port» aunque el servidor responda.
 */
async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const req = httpGet(url, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on("error", () => resolve(false));
      req.setTimeout(2000, () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("timeout");
}

/** Para el preview que arrancó este script; ignora el error si ya no estaba levantado. */
async function stopPreview() {
  await execFileAsync("pnpm", ["exec", "astro", "preview", "stop"], { cwd: ROOT }).catch(() => undefined);
}

/* ------------------------------------------------------------------ */
/* Pantallas                                                            */
/* ------------------------------------------------------------------ */

async function captureScreens(browser) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  const api = await installFakeApi(context);
  const page = await context.newPage();
  const errors = trackErrors(page);

  await screen("vista pública", async () => {
    await page.goto(`${BASE}/?source=api`);
    await waitReady(page);
    await page.getByTestId("public-status").waitFor({ state: "visible" });
    await settle(page);
    await page.screenshot({ path: out("publica.png") });
    written.push("publica.png");
  });

  await screen("login", async () => {
    await page.getByTestId("access-button").click();
    await page.getByTestId("login-dialog").waitFor({ state: "visible" });
    await page.getByLabel("Usuario").fill(FAKE_CREDENTIALS.username);
    await page.getByLabel("Contraseña").fill(FAKE_CREDENTIALS.password);
    await page.getByTestId("login-submit").click();
    await page.getByTestId("admin-bar").waitFor({ state: "visible", timeout: READY_TIMEOUT });
    await waitReady(page);
    await settle(page);
    if (!api.authed) throw new CaptureError("el login simulado no dejó la sesión abierta");
  });

  await screen("administración", async () => {
    await page.getByTestId("admin-servers").click();
    await page.getByTestId("server-row").first().waitFor({ state: "visible" });
    await page.getByTestId("server-row").nth(2).waitFor({ state: "visible" });
    await settle(page);
    await page.screenshot({ path: out("administracion.png") });
    written.push("administracion.png");
  });

  await screen("editor de agente", async () => {
    await page.getByTestId("server-row").first().getByTestId("server-edit").click();
    await page.getByTestId("edit-server").waitFor({ state: "visible" });
    const agent = page.getByTestId("edit-agent").first();
    await agent.waitFor({ state: "visible" });
    await agent.scrollIntoViewIfNeeded();
    await page.getByTestId("agent-pack").first().waitFor({ state: "visible" });
    await page.getByTestId("agent-palette").first().waitFor({ state: "visible" });
    await settle(page);
    await page.screenshot({ path: out("editor-agente.png") });
    written.push("editor-agente.png");
  });

  await screen("inspector", async () => {
    await page.getByTestId("manager-close").click();
    await page.getByTestId("server-manager").waitFor({ state: "detached" });
    const card = page.getByTestId("building-card").filter({ hasText: FAKE_BUILDING_NAMES[0] });
    await card.click();
    await page.getByTestId("inspector-title").filter({ hasText: FAKE_BUILDING_NAMES[0] }).waitFor({ state: "visible" });
    await settle(page);
    await page.screenshot({ path: out("inspector.png") });
    written.push("inspector.png");
  });

  if (errors.length > 0) throw new CaptureError(`errores de consola durante las capturas:\n  ${errors.join("\n  ")}`);
  await context.close();
}

async function captureGif(browser) {
  console.log(`→ Grabando ${GIF_SECONDS} s de la ciudad viva…`);
  const videoDir = join(scratch, "video");
  await mkdir(videoDir, { recursive: true });
  const context = await browser.newContext({
    viewport: GIF_VIEWPORT,
    recordVideo: { dir: videoDir, size: GIF_VIEWPORT },
  });
  await installFakeApi(context);
  const page = await context.newPage();
  const errors = trackErrors(page);
  const video = page.video();
  const createdAt = Date.now();

  await screen("GIF de la ciudad viva", async () => {
    await page.goto(`${BASE}/?source=api`);
    await waitReady(page);
    const offsetMs = Date.now() - createdAt;
    // Margen: el vídeo empieza antes de `ready` y el recorte necesita GIF_SECONDS completos después.
    await page.waitForTimeout(GIF_SECONDS * 1000 + 3000);
    const offset = Math.max(0, offsetMs / 1000 - 0.3);
    await context.close();
    if (errors.length > 0) throw new CaptureError(`errores de consola en la grabación:\n  ${errors.join("\n  ")}`);
    const webm = await video.path();
    await encodeGif(webm, offset);
    written.push("ciudad-viva.gif");
  });
}

/* ------------------------------------------------------------------ */
/* GIF con ffmpeg (paleta propia para que pese poco)                    */
/* ------------------------------------------------------------------ */

async function encodeGif(webm, offsetSeconds) {
  const gif = out("ciudad-viva.gif");
  const palette = join(scratch, "palette.png");
  const filters = `fps=${GIF_FPS},scale=${GIF_WIDTH}:-1:flags=lanczos`;
  const base = ["-hide_banner", "-loglevel", "error", "-y", "-ss", offsetSeconds.toFixed(2), "-t", String(GIF_SECONDS), "-i", webm];
  try {
    await execFileAsync("ffmpeg", [...base, "-vf", `${filters},palettegen=max_colors=128:stats_mode=diff`, palette]);
    await execFileAsync("ffmpeg", [...base, "-i", palette, "-lavfi", `${filters}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`, "-loop", "0", gif]);
  } catch (err) {
    const detail = String(err.stderr || err.message).trim().split("\n").slice(-5).join(" | ");
    throw new CaptureError(`ffmpeg no pudo generar el GIF (¿está instalado?): ${detail}`);
  }
}

/* ------------------------------------------------------------------ */
/* Utilidades                                                           */
/* ------------------------------------------------------------------ */

function out(name) {
  return join(OUT, name);
}

async function screen(name, fn) {
  console.log(`→ ${name}`);
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CaptureError) throw new CaptureError(`Pantalla «${name}»: ${err.message}`);
    const first = String(err.message ?? err).split("\n")[0];
    throw new CaptureError(`Pantalla «${name}» falló: ${first}`);
  }
}

async function waitReady(page) {
  await page.locator("[data-ready='true']").waitFor({ state: "attached", timeout: READY_TIMEOUT });
}

/** Deja que la escena WebGL pinte unos cuadros tras los cambios de interfaz. */
async function settle(page) {
  await page.waitForTimeout(1500);
}

function trackErrors(page) {
  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`page: ${err.message}`));
  return errors;
}

/* ------------------------------------------------------------------ */
/* API simulada: ciudad falsa, sin datos reales                         */
/* ------------------------------------------------------------------ */

const FAKE_CREDENTIALS = { username: "demo", password: "demo-pw" };
const FAKE_BUILDING_NAMES = ["vps-demo-01", "vps-demo-02", "vps-demo-03"];
const FAKE_SKIN = { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "day" };
const FAKE_AGENTS = [
  { name: "Vigía de discos", role: "ops", pack: "bots", task: "Revisar espacio libre" },
  { name: "Redactor de notas", role: "docs", pack: "core", task: "Resumir cambios" },
];

/** Ciudad de tres servidores ficticios con dominios de ejemplo (example). */
function fakeBuildings() {
  return FAKE_BUILDING_NAMES.map((name, i) => ({
    id: `srv-${i + 1}`,
    name,
    host: `${name}.example`,
    provider: "Demo",
    state: "healthy",
    skin: FAKE_SKIN,
    floors: [
      { id: `srv-${i + 1}-f0`, name: "Sala de máquinas", kind: "infra", position: 0 },
      { id: `srv-${i + 1}-f1`, name: "Taller", kind: "workspace", position: 1 },
    ],
    connector: null,
  }));
}

function fakeAgent(buildingIndex, floorIndex, agentIndex) {
  const spec = FAKE_AGENTS[agentIndex];
  return {
    id: `a-${buildingIndex}-${floorIndex}-${agentIndex}`,
    name: spec.name,
    role: spec.role,
    state: "working",
    model: "demo-model",
    task: spec.task,
    sprite: { pack: spec.pack, palette: "cobalt" },
    tokensToday: 10,
    lastSeenAt: new Date().toISOString(),
    source: "manual",
  };
}

function publicBuilding(b, index) {
  return {
    id: `p-${index}`,
    label: `Servidor ${index + 1}`,
    skin: b.skin,
    online: b.state !== "offline",
    floors: b.floors.map((f, i) => ({
      id: `p-${index}-${i}`,
      kind: f.kind,
      position: f.position,
      capacity: 4,
      agents: [fakeAgent(index + 1, i, i)].map((a) => ({ id: `${a.id}-pub`, sprite: a.sprite, state: a.state })),
    })),
  };
}

function fullBuilding(b, index) {
  return {
    id: b.id,
    name: b.name,
    host: b.host,
    provider: b.provider,
    region: "eu",
    os: "linux",
    state: b.state,
    skin: b.skin,
    position: { x: index * 7, z: 0 },
    metrics: null,
    connector: null,
    floors: b.floors.map((f, i) => ({
      id: f.id,
      name: f.name,
      kind: f.kind,
      position: f.position,
      capacity: 4,
      agents: [fakeAgent(index + 1, i, i)],
    })),
  };
}

function fakeBundle(buildingId) {
  const now = Date.now();
  const at = new Date(now - 120_000).toISOString();
  return {
    buildingId,
    capabilities: { allowActions: true, packageManager: "apt", clamav: true },
    settings: { autoUpdate: false, autoUpdateHour: 4 },
    updates: {
      manager: "apt",
      pending: [
        { name: "openssl", from: "3.0.11", to: "3.0.13" },
        { name: "curl", from: "8.5.0", to: "8.6.0" },
      ],
      count: 2,
      securityCount: 1,
      rebootRequired: false,
      measuredAt: at,
    },
    security: { engine: "clamav", available: true, lastScan: null, measuredAt: at },
    processes: {
      processes: [{ pid: 812, name: "node", user: "app", cpuPercent: 4.5, memBytes: 310 * 1024 * 1024, cmd: "node server.js" }],
      measuredAt: at,
    },
    actions: [],
  };
}

/**
 * Sustituye la API y los WebSockets por una ciudad falsa. Mismas rutas que consume la app
 * (/api/public/world, /api/world, login, administración, /ws/public, /ws/world), pero con datos
 * inventados: nunca hay un connector ni un host real detrás.
 */
async function installFakeApi(context) {
  const api = { authed: false, buildings: fakeBuildings() };

  await context.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;
    const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

    if (path === "/api/health") return json(200, { ok: true });
    if (path === "/api/auth/me") {
      return json(200, api.authed ? { authenticated: true, username: FAKE_CREDENTIALS.username, expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() } : { authenticated: false });
    }
    if (path === "/api/auth/login" && method === "POST") {
      const body = request.postDataJSON();
      if (body?.username === FAKE_CREDENTIALS.username && body?.password === FAKE_CREDENTIALS.password) {
        api.authed = true;
        return json(200, { authenticated: true, username: FAKE_CREDENTIALS.username, expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() });
      }
      return json(401, { error: "Credenciales no válidas" });
    }
    if (path === "/api/auth/logout") {
      api.authed = false;
      return route.fulfill({ status: 204 });
    }
    if (path === "/api/public/world") return json(200, { buildings: api.buildings.map(publicBuilding) });
    if (!api.authed) return json(401, { error: "No autorizado" });

    if (path === "/api/world") {
      return json(200, { id: "demo", name: "Ciudad demo", ownerId: "demo", buildings: api.buildings.map(fullBuilding), alerts: [] });
    }
    const admin = /^\/api\/buildings\/([^/]+)\/admin$/.exec(path);
    if (admin && method === "GET") return json(200, fakeBundle(decodeURIComponent(admin[1] ?? "")));
    if (path === "/api/notifications" && method === "GET") return json(200, { notifications: [], unreadCount: 0 });
    return json(404, { error: "Ruta no simulada en la demo" });
  });

  await context.routeWebSocket(/\/ws\//, (ws) => {
    const path = new URL(ws.url()).pathname;
    if (path === "/ws/public") ws.send(JSON.stringify({ type: "public.snapshot", world: { buildings: api.buildings.map(publicBuilding) } }));
    ws.onMessage((message) => {
      if (typeof message === "string" && message.includes("ping")) ws.send(JSON.stringify({ type: "pong", at: new Date().toISOString() }));
    });
  });

  return api;
}

/* ------------------------------------------------------------------ */
/* Informe final                                                        */
/* ------------------------------------------------------------------ */

async function report() {
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`✓ Listo en ${seconds} s. Ficheros en docs/img/:`);
  for (const name of written) {
    const { size } = await stat(out(name));
    console.log(`  ${name}  ${(size / 1024).toFixed(0)} KB`);
  }
}

await main();
