// Vitest: solo pruebas unitarias. tests/e2e es de Playwright y tests/live necesita wrangler dev.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
  },
});
