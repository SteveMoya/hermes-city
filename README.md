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
- [ ] Fase 2 — Datos reales (Worker + D1 + Durable Objects)
- [ ] Fase 3 — Connector y terminal
- [ ] Fase 4 — Personalización
- [ ] Fase 5 — Lanzamiento

Todas las cifras de la Fase 1 son datos de demostración.
