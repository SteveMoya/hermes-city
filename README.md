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

### Connector (Fase 3): agentes reales y terminal

El connector es un binario Go que se instala en cada servidor y abre una conexión **saliente**
hacia el Worker (no hay que abrir puertos ni guardar claves SSH en Cloudflare). Envía métricas
reales cada 15 s y el estado en vivo de los agentes de Hermes (`~/.hermes`, solo metadatos).

```bash
cd connector && go build -o ../dist-connector/agents-city-connector .
# Token de un solo uso (10 min) desde la UI (ficha del edificio → "Generar token de instalación")
# o por CLI:  node worker/scripts/mint-connector-token.ts <buildingId> [--local|--remote]
./dist-connector/agents-city-connector register --url https://agents-city.100615052.workers.dev --token <token>
./dist-connector/agents-city-connector run                 # --allow-pty habilita la terminal completa
```

Terminal web: solo lectura por defecto (comandos de `READONLY_COMMANDS`). La terminal completa
exige habilitarla en el edificio, confirmarla en cada sesión y arrancar el connector con
`--allow-pty`. Todo queda auditado (AES-GCM) y se puede revocar el connector al instante.

### Despliegue (Cloudflare)

```bash
pnpm exec wrangler d1 migrations apply agents-city --remote --config worker/wrangler.toml
pnpm cf:deploy   # build con PUBLIC_WORLD_SOURCE=api + wrangler deploy
```

Producción: https://agents-city.100615052.workers.dev (Worker `agents-city`, D1 `agents-city`,
secretos `AES_KEY` y `SESSION_SECRET`).

### Vista pública y administración

- **Público** (sin login): solo la ciudad 3D. El servidor envía una proyección por lista blanca
  (ids opacos, `Servidor N`, en línea / sin conexión, agentes animados); no hay nombres, hosts,
  métricas, tareas ni alertas, y nada es clicable.
- **Administrador** (botón «Acceso»): configuración, terminal, servidores y agentes. Credenciales
  por variables de entorno del Worker (un Worker no lee `.env`; en local van en `worker/.dev.vars`,
  que está en `.gitignore`):

```bash
pnpm worker:hash-password                       # lee la contraseña por stdin y imprime el hash
pnpm exec wrangler secret put ADMIN_USERNAME --config worker/wrangler.toml
pnpm exec wrangler secret put ADMIN_PASSWORD_HASH --config worker/wrangler.toml   # recomendado
pnpm exec wrangler secret put SESSION_SECRET --config worker/wrangler.toml        # ≥ 32 bytes al azar
```

  Sin `ADMIN_*` el login queda desactivado (503) y la vista pública sigue funcionando. Sesión de
  12 h en cookie firmada (`HttpOnly`, `SameSite=Strict`), 5 intentos fallidos por IP cada 15 min.
- **Servidores:** desde la barra de administración, «Nuevo servidor» crea el edificio y genera el
  token de un solo uso (10 min) con el comando para instalar el connector; también se editan y
  eliminan (eliminar revoca el connector y borra sus pisos, agentes y métricas; la auditoría se
  conserva).
- **Cloudflare Access** es opcional: si defines `ACCESS_TEAM_DOMAIN` y `ACCESS_AUD`, un JWT válido
  de Access también concede acceso de administrador (añade una política **Bypass** solo para
  `POST /api/connectors/register` y `GET /ws/connector`).

### Despliegue: pasos y trampas

1. Copia de seguridad antes de migrar: `wrangler d1 export agents-city --remote --output <fuera del repo>`.
2. `wrangler d1 migrations apply agents-city --remote`, y después `pnpm cf:deploy`.
3. **Reinicia los connectors tras desplegar:** un Durable Object con sockets abiertos sigue
   ejecutando el código viejo (`The RPC receiver does not implement the method …`). Al cerrar los
   sockets el objeto se libera y arranca con el código nuevo.

Controles: click para seleccionar edificio, piso o agente (un piso se abre en foco 3D); rueda
(o pellizco) para zoom; arrastrar para mover; botón derecho, Shift+arrastrar, `Q`/`E` o los
botones ↺ ↻ para girar; `Esc` sube un nivel en el inspector. El selector Auto · Ciclo · Día ·
Noche controla el ciclo día/noche.

## Estructura

```
src/pages/index.astro        shell; monta <CityView client:only="react" />
src/pages/debug.astro        sprite lab
src/components/CityView.tsx  canvas + HUD + leyenda + hint
src/components/Inspector.tsx mundo → servidor → piso → agente
src/components/SpriteLab.tsx revisión de texturas
src/game/scene.ts            Three.js: núcleo de la escena (cámara, edificios, picking, foco)
src/game/modules.ts          puntos de extensión (SceneModule / SceneContext / AgentActor)
src/game/city/               módulo ciudad: calles, parque, vehículos, peatones, día/noche
src/game/building/           módulo edificio: recepción, ascensor, comportamiento de agentes
src/game/sprite-catalog.ts   acciones y looks de personajes (lógica pura)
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
worker/src/terminal.ts, audit.ts  terminal (allowlist/PTY) y auditoría cifrada AES-GCM
worker/src/connectors.ts     registro, revocación y protocolo del connector
worker/migrations/           esquema §4 + building_metrics + seed demo + connectors/auditoría
connector/                   connector Go: métricas, lector de Hermes, exec allowlist, PTY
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
- [x] **Fase 2 — Datos reales** (Worker + D1 + Durable Objects)
- [x] **Fase 3 — Connector y terminal** (estado real de Hermes, terminal auditada, revocación) + ciudad viva (calles, parque, semáforos, coches de vóxeles, peatones, día/noche, recepción, ascensor, interiores por departamento y actividades de los agentes)
- [x] Despliegue en Cloudflare (workers.dev). Pendiente: Cloudflare Access y dominio `agents.stevemoya.me`
- [ ] Fase 4 — Personalización
- [ ] Fase 5 — Lanzamiento

Las cifras del modo demo y del seed son datos de demostración. Con el seed, los edificios con
métricas antiguas aparecen `offline` por la regla de heartbeat: es el comportamiento honesto.
