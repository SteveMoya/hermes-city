import { defineConfig, devices } from "@playwright/test";

// E2E sobre el build estático servido por `astro preview`.
// Chromium headless con SwiftShader para que WebGL funcione sin GPU (también en CI).
//
// Puerto configurable con `E2E_PORT`. Ojo: Astro 7 admite un solo `astro preview` por proyecto, así
// que cambiar el puerto NO permite dos corridas a la vez del mismo checkout (ver AGENTS.md).
const PORT = Number(process.env["E2E_PORT"] ?? 4173);
const BASE_URL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "tests/e2e",
  // 60 s bastaban con GPU, pero en CI la captura de la escena con SwiftShader supera el minuto:
  // los cinco tests con capturas agotaban el presupuesto mientras `page.screenshot` estaba en
  // curso (no era un fallo funcional). El presupuesto se sube y las aserciones conservan el suyo.
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: BASE_URL,
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 900 },
    launchOptions: {
      args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    },
  },
  webServer: {
    // Puerto propio (no 4321) para no reutilizar por error un `astro dev` abierto.
    command: `PUBLIC_WORLD_SOURCE=demo pnpm build && pnpm preview --port ${PORT}`,
    url: BASE_URL,
    timeout: 180_000,
    // Build en modo demo (anula .env.production); `?source=api` activa la API simulada. Reutiliza un `pnpm preview` ya abierto en el puerto; si no hay ninguno, construye y lo levanta.
    reuseExistingServer: true,
  },
});
