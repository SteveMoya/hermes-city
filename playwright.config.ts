import { defineConfig, devices } from "@playwright/test";

// E2E sobre el build estático servido por `astro preview`.
// Chromium headless con SwiftShader para que WebGL funcione sin GPU (también en CI).
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  // SwiftShader (WebGL por software) bloquea el hilo principal unos segundos al montar la escena.
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:4173",
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 900 },
    launchOptions: {
      args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    },
  },
  webServer: {
    // Puerto propio (no 4321) para no reutilizar por error un `astro dev` abierto.
    command: "PUBLIC_WORLD_SOURCE=demo pnpm build && pnpm preview --port 4173",
    url: "http://localhost:4173",
    timeout: 180_000,
    // Build en modo demo (anula .env.production); `?source=api` activa la API simulada. Reutiliza un `pnpm preview` ya abierto en 4173; si no hay ninguno, construye y lo levanta.
    reuseExistingServer: true,
  },
});
