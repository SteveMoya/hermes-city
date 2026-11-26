# agents.city

**El IT Manager de tus servidores y agentes de Hermes, con forma de city builder.**

Cada **edificio** es un servidor, cada **piso** es un departamento y cada **agente** es un
sprite que trabaja, piensa o descansa. Si un VPS se queda sin disco o un agente lleva media
hora en error, se ve en la ciudad antes de abrir una tabla.

- Producto: `agents.stevemoya.me`
- Repo: `SteveMoya/agents-city` (privado hasta el lanzamiento)
- Licencia prevista: MIT

## Cómo arrancar

Requisitos: Node 22+ y pnpm.

```bash
pnpm install
pnpm dev            # ciudad demo en http://localhost:4321 (sprite lab en /debug)
pnpm check          # astro check: 0 errores, 0 warnings
pnpm build          # sitio estático en dist/
```

Prueba E2E (Chromium headless con SwiftShader; construye y sirve el build automáticamente):

```bash
pnpm exec playwright install chromium   # solo la primera vez
pnpm test:e2e                           # capturas en tests/e2e/captures/
```

### Con backend (Fase 2, local)

```bash
cp worker/.dev.vars.example worker/.dev.vars   # DEV_AUTH_BYPASS=true solo en local
pnpm worker:migrate                            # esquema + mundo demo en D1 local
pnpm worker:dev                                # API + WebSocket en http://localhost:8787
pnpm dev                                       # abre http://localhost:4321/?source=api
pnpm test:unit                                 # reglas de alerta, validación, JWT, worldSource
node tests/live/ws-latency.mjs                 # cambio de estado por WebSocket < 2 s
```

`PUBLIC_WORLD_SOURCE=api` (ver `.env.example`) hace que la API sea la fuente por defecto.
El chip junto a la marca indica `DEMO`, `EN VIVO`, `RECONECTANDO` o `SIN CONEXIÓN`.

Controles: click para seleccionar edificio, piso o agente; rueda (o pellizco) para zoom;
arrastrar para mover; `Esc` sube un nivel en el inspector.

## Estructura

```
src/pages/index.astro        shell; monta <CityView client:only="react" />
src/pages/debug.astro        sprite lab
src/components/CityView.tsx  canvas + HUD + leyenda + hint
src/components/Inspector.tsx mundo → servidor → piso → agente
src/components/SpriteLab.tsx revisión de texturas
src/game/scene.ts            Three.js: cámara ortográfica, edificios, sprites, picking
src/game/sprites.ts          texturas procedurales (personajes, ventanas, suelo, rótulos)
src/data/demo-world.ts       mundo simulado (3 edificios, 10 pisos, 13 agentes)
src/lib/types.ts             modelo, catálogo de departamentos/estados y contrato UI ↔ escena
src/lib/protocol.ts          mensajes del WebSocket, alertas e ingesta (compartido con el Worker)
src/lib/world-source.ts      fuente de datos demo | api
worker/src/index.ts          Hono: rutas REST, ingesta y /ws/world
worker/src/world-do.ts       Durable Object WorldRoom (estado en vivo, alarmas, lotes a D1)
worker/src/db.ts             repositorio D1 (consultas parametrizadas)
worker/src/rules.ts          reglas de alerta puras
worker/src/auth.ts, jwt.ts   Cloudflare Access (RS256) con bypass solo local
worker/migrations/           esquema §4 + building_metrics + seed demo
tests/unit/                  Vitest
tests/live/                  prueba de latencia contra wrangler dev
tests/e2e/                   Playwright
```

## Documentos

| Documento | Para qué sirve |
|-----------|----------------|
| [`docs/PRD.md`](docs/PRD.md) | Qué se construye, para quién, con qué requisitos y criterios de aceptación |
| [`docs/IMPLEMENTATION.md`](docs/IMPLEMENTATION.md) | Cómo se construye: arquitectura, esquema de datos, fases, seguridad y despliegue |
| [`PROMPT.md`](PROMPT.md) | Prompts por fase para agentes de código |

## Estado

- [x] Concepto, PRD, plan de implementación y prompt de arranque
- [x] **Fase 1 — MVP visual con datos demo** (sin backend, sin SSH)
- [x] **Fase 2 — Datos reales** (Worker + D1 + Durable Objects, en local). Pendiente: lector de estado de Hermes y deploy
- [ ] Fase 3 — Connector y terminal
- [ ] Fase 4 — Personalización
- [ ] Fase 5 — Lanzamiento

Las cifras del modo demo y del seed son datos de demostración. Con el seed, los edificios con
métricas antiguas aparecen `offline` por la regla de heartbeat: es el comportamiento honesto.
