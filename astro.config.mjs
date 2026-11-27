// @ts-check
import { defineConfig } from "astro/config";
import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";

// Sitio estático. En desarrollo, /api y /ws se redirigen al Worker local (`pnpm worker:dev`,
// puerto 8787) para que `pnpm dev` funcione con PUBLIC_WORLD_SOURCE=api sin CORS.
const WORKER_DEV_URL = "http://localhost:8787";

export default defineConfig({
  // Dominio canónico del producto (docs/PRD.md). Debe coincidir con SITE_URL en src/lib/site.ts.
  site: "https://agents.stevemoya.me",
  integrations: [react()],
  vite: {
    plugins: [tailwindcss()],
    server: {
      proxy: {
        "/api": { target: WORKER_DEV_URL, changeOrigin: true },
        "/ws": { target: WORKER_DEV_URL, changeOrigin: true, ws: true },
      },
    },
  },
});
