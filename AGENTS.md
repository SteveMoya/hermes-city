# AGENTS.md

agents.city: panel de operaciones con forma de city builder. Cada **edificio** es un servidor, cada
**piso** un departamento y cada **agente** un sprite. Lee antes [CONTRIBUTING.md](CONTRIBUTING.md)
y [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md); abajo solo lo que no se deduce leyendo el código.

## Estructura

Un solo paquete en la raíz (`agents-city`). `pnpm-workspace.yaml` **no** declara paquetes: solo
lleva ajustes de pnpm (`allowBuilds`, `minimumReleaseAgeExclude`).

- `src/` — Astro 7 estático + React 19 (islas `client:only`, sin SSR) + Tailwind v4.
  `src/pages/index.astro` monta `<App client:only="react" />`; `App.tsx` decide rol
  (público | admin) y fuente de datos. `src/pages/debug.astro` monta el sprite lab.
  Escena Three.js en `src/game/scene.ts`; puntos de extensión en `src/game/modules.ts`.
- Contrato **compartido con el Worker** (`include` de `worker/tsconfig.json`): `src/lib/types.ts`
  (modelo UI ↔ escena), `src/lib/protocol.ts` (mensajes WS), `admin-protocol.ts`, `keys-protocol.ts`
  y `key-terminal-protocol.ts` (también en `src/lib/`). Cambiarlos obliga a comprobar ambos lados.
- `worker/` — paquete TypeScript **separado** (tsconfig propio, excluido del `pnpm check` de raíz):
  Hono + Durable Object `WorldRoom` + D1. Entrada `worker/src/index.ts`; servidor MCP en
  `worker/src/mcp.ts` + `mcp-tools.ts` ([docs/MCP.md](docs/MCP.md)).
- `connector/` — módulo Go **independiente** (Go 1.27): binario que abre conexión saliente al
  Worker, latido con métricas cada 30 s y estado de Hermes; exec allowlist + PTY opcional. Lo instala
  `public/install.sh` (verifica firma y checksums de la Release que publica
  `.github/workflows/release.yml`).
- `scripts/` — `check-public-safety.mjs`, `deploy.mjs`, `agents-city-helper.sh` (helper root del
  connector), `demo.sh` y `captures.mjs`. `Dockerfile` + `docker-compose.yml` + `docker/` = demo local
  (no producción). `worker/scripts/` — `hash-password.ts`,
  `mint-connector-token.ts`, `generate-seed.ts` (solo `hash-password` tiene script de pnpm).

## Comandos

Requisitos: Node 22+ (la CI usa 24) y `pnpm@12.23.0` (`corepack enable && pnpm install`).

```bash
pnpm dev                     # Astro :4321; proxy /api y /ws → worker local :8787
pnpm check                   # astro check (usa los tipos .astro generados)
pnpm build                   # dist/ estático; en producción/CI: PUBLIC_WORLD_SOURCE=api
pnpm test:unit               # vitest run (solo tests/unit/**/*.test.ts)
pnpm exec vitest run tests/unit/rules.test.ts        # una prueba
pnpm worker:check            # tsc -p worker/tsconfig.json --noEmit
pnpm worker:migrate          # D1 local; SIEMPRE antes de worker:dev
pnpm worker:dev              # Worker :8787; exige worker/.dev.vars
pnpm test:e2e                # Playwright; construye + preview :4173 por su cuenta
pnpm exec playwright test tests/e2e/city.spec.ts     # una spec
pnpm check:public            # higiene repo público (añade --dist para revisar dist/)
pnpm cf:migrate / pnpm cf:deploy                     # remoto; D1_DATABASE_ID o .env.deploy
(cd connector && go vet ./... && go test -race ./...)
```

Orden de verificación antes de PR (el de la CI, `.github/workflows/ci.yml`): `astro check` →
`worker:check` → `test:unit` → `build` (con `PUBLIC_WORLD_SOURCE=api`) +
`node scripts/check-public-safety.mjs --dist` → e2e. En paralelo, también bloqueantes: Go
(`go vet`, `go test -race -count=1`, `govulncheck ./...`), shell (`sh -n` y `shellcheck` sobre
`public/*.sh` y `scripts/*.sh`) y gitleaks.
`tests/live/*.mjs` no están en ninguna suite: requieren `pnpm worker:dev` (`connector-e2e.mjs`
además necesita el connector).

## Trampas verificadas

- **Añadir un test del Worker exige editar `worker/tsconfig.json`**: su `include` es una lista
  explícita de ficheros, no un glob. Un test nuevo en `tests/unit/` no se comprueba hasta añadirlo.
- Vitest solo recoge `tests/unit/**/*.test.ts`. Los e2e son Playwright (puerto 4173 propio para no
  reutilizar un `astro dev`; `workers=1`; WebGL por software con
  `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`). `admin.spec.ts` y las
  specs de vista pública **no** necesitan Worker ni D1: simulan la API con
  `tests/e2e/helpers/mock-api.ts` y `?source=api`. El build e2e fija `PUBLIC_WORLD_SOURCE=demo`
  (anula `.env.production`).
- **`check:public` escanea también `.hermes/plans/`**: un subdominio real de Workers, una IP o un
  correo en las notas de un plan tumban el job «Web y Worker». Escribe el destino como
  `<tu-subdominio>.workers.dev` en cualquier documento versionado.
- **Astro 7 admite un solo `astro preview` por proyecto**: un segundo arranque muere con «Another
  astro preview server is already running» y Playwright lo reporta como «Process from
  config.webServer was not able to start». `E2E_PORT` cambia el puerto pero no levanta dos servidores
  del mismo proyecto: antes de otra corrida hay que `pnpm exec astro preview stop` (o esperar a que
  la anterior termine). Un preview huérfano en 4173 hace además que `reuseExistingServer` sirva un
  build viejo.
- `worker/wrangler.toml` es plantilla versionada: `database_id` debe seguir siendo
  `00000000-0000-0000-0000-000000000000`; `scripts/deploy.mjs` genera `worker/wrangler.deploy.toml`
  (ignorado) sustituyéndolo. `migrations_dir` es relativo al fichero de config.
- **`[vars]` de `worker/wrangler.toml` se commitea**: nunca metas ahí `ADMIN_*`, `SESSION_SECRET`
  ni `AES_KEY` (van con `wrangler secret put`). `check:public` no escanea esos valores: revisa el
  diff a mano antes de commitear.
- Invariantes de seguridad (no romper): vista pública = proyección por lista blanca;
  `DEV_AUTH_BYPASS` solo local y se ignora en cuanto existe cualquier `ADMIN_*`; sin admin válido +
  `SESSION_SECRET` el login responde 503 y la vista pública sigue; cookie 12 h `SameSite=Strict`;
  5 intentos/IP/15 min; terminal de solo lectura salvo permiso de PTY en el connector
  (pestaña «Permisos» si corre con `--managed`, `--allow-pty` si no); una clave de agente solo abre
  una PTY con alcance `terminal:pty` + concesión humana por servidor + `terminalEnabled` +
  ese permiso, y nunca abre un WebSocket ni cambia permisos; auditoría AES-GCM y 503 sin `AES_KEY`. Cualquier cambio
  de seguridad lleva nota en `docs/IMPLEMENTATION.md` §12 y una prueba que cubra el caso de ataque.
- Nada de métricas inventadas: todo dato lleva `measuredAt`. Con el seed, un edificio con métricas
  viejas aparece `offline` a propósito (regla de heartbeat): no es un bug.
- `astro.config.mjs` (`site`) y `SITE_URL` en `src/lib/site.ts` duplican el dominio: mantenlos
  iguales.

## Convenciones

- **Pruebas primero:** una corrección o regla nueva lleva una prueba que falle antes del cambio.
- TypeScript estricto (raíz: `astro/tsconfigs/strictest`; worker: strict + `exactOptionalPropertyTypes`,
  `noUncheckedIndexedAccess`, `verbatimModuleSyntax`…). Sin `any` ni `console.log`.
- Comentarios y textos de interfaz en **español**; identificadores en **inglés**.
- Conventional Commits, sin atribución de IA. Dependencias nuevas se justifican en el PR.
- Higiene de repo público: sin IPs públicas, correos no de ejemplo, rutas locales ni subdominios de
  cuenta reales (usa `example.com`, `vps-demo.example`, `<tu-subdominio>`); gitleaks solo permite
  fixtures de `tests/` y `connector/*_test.go`.
- No tocar generados: `dist/`, `.astro/`, `worker/.wrangler/`, `worker/wrangler.deploy.toml`,
  `test-results/`, `tests/e2e/captures/*.png`.
- ODD: feature docs en `odd/tasks/<feature>.md`, briefs en `odd/briefs/`; registry de skills en
  `.atl/skill-registry.md`.

## Referencias

CONTRIBUTING.md · SECURITY.md · docs/{PRD,IMPLEMENTATION,DEPLOY}.md ·
`worker/wrangler.toml` (comentarios de seguridad) · `.github/workflows/ci.yml` · `.gitleaks.toml`
