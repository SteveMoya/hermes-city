# agents.city

**El IT Manager de tus servidores y agentes de Hermes, con forma de city builder.**

Cada **edificio** es un servidor, cada **piso** es un departamento y cada **agente** es un
sprite que trabaja, piensa o descansa. Si un VPS se queda sin disco o un agente lleva media
hora en error, se ve en la ciudad antes de abrir una tabla.

![La ciudad en vivo](docs/img/ciudad-viva.gif)

*Vista pública: la ciudad se mueve con el estado de cada servidor y cada agente. Es el modo demo,
así que los datos son de mentira; con el connector son reales.*

- Producto: `agents.stevemoya.me`
- Repo: `SteveMoya/hermes-city`
- Licencia: MIT ([LICENSE](LICENSE))

## Cómo arrancar

### En 5 minutos, solo con Docker

```bash
docker compose up --build       # o scripts/demo.sh, que espera y avisa cuando está lista
```

Abre `http://localhost:8787`: la ciudad demo con su API, sin Node ni cuenta de Cloudflare. La
administración está abierta (solo local, publicada en `127.0.0.1`). `docker compose down -v` la
borra. Detalles y problemas frecuentes en [docs/DEPLOY.md](docs/DEPLOY.md#demo-local-con-docker-sin-cuenta-de-cloudflare).

### Desarrollo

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
reales cada 30 s y el estado en vivo de los agentes de Hermes (`~/.hermes`, solo metadatos).

Instalación recomendada (un comando por servidor): en «Nuevo servidor» el asistente muestra la línea con
tu token; pégala en el servidor y el edificio se enciende. Para quitarlo, la ficha del servidor tiene
**Conector → Desinstalar…**: un flujo de tres pasos que revoca el acceso, da el comando exacto para la
máquina (servicio con `sudo` o ejecución manual como tu usuario) y comprueba que no queda ninguno.

```bash
curl -fsSL https://<tu-subdominio>.workers.dev/install.sh | sudo sh -s -- \
  --url https://<tu-subdominio>.workers.dev --token <token>
# Actualizar: repite la línea.  Desinstalar: ... | sudo sh -s -- --uninstall [--purge]
```

Revisa el script antes de ejecutarlo. Verifica la firma de `SHA256SUMS` (exige `ssh-keygen`, OpenSSH 8.0+)
y los checksums de la Release, registra el connector y deja un
servicio systemd que corre, por defecto, como el usuario que ejecutó `sudo` (así hereda su `HOME`, su `PATH`
y su shell: `hermes` y su configuración funcionan dentro del panel); `--run-as-service` crea en su lugar el
usuario de sistema `agentscity`, encerrado.

Los permisos (acciones, terminal completa y ficheros) empiezan **apagados** y se activan por servidor en la
pestaña **Permisos** del panel, sin reinstalar. Para poder hacerlo, el instalador deja un helper de root y su
regla de sudoers; con `--locked` el host no acepta cambios desde el panel y mandan los flags del comando
(detalle en [docs/DEPLOY.md](docs/DEPLOY.md) §4). Manual:

```bash
cd connector && go build -o ../dist-connector/agents-city-connector .
# Token de un solo uso (10 min) desde la UI (ficha del edificio → "Generar token de instalación")
# o por CLI:  node worker/scripts/mint-connector-token.ts <buildingId> [--local|--remote]
./dist-connector/agents-city-connector register --url https://hermes-city.<tu-subdominio>.workers.dev --token <token>
./dist-connector/agents-city-connector run                 # --managed: permisos desde el panel; sin él, flags --allow-*
```

Terminal web: solo lectura por defecto (comandos de `READONLY_COMMANDS`). La terminal completa
exige activarla en la pestaña **Permisos** (o, con `--locked`, instalar con `--allow-pty` y habilitarla en el
edificio) y confirmarla en cada sesión. Todo queda auditado (AES-GCM) y se puede revocar el connector al instante.

### Vista pública y administración

| Administración | Inspector de un servidor |
|---|---|
| ![Lista de servidores](docs/img/administracion.png) | ![Inspector](docs/img/inspector.png) |

![Editor de agente: pack y paleta](docs/img/editor-agente.png)

*Capturas generadas con `node scripts/captures.mjs` sobre la ciudad demo.*

- **Público** (sin login): solo la ciudad 3D. El servidor envía una proyección por lista blanca
  (ids opacos, `Servidor N`, en línea / sin conexión, agentes animados); no hay nombres, hosts,
  métricas, tareas ni alertas, y nada es clicable.
- **Administrador** (botón «Acceso»): configuración, terminal, servidores y agentes, con
  credenciales por variables de entorno del Worker (`ADMIN_USERNAME` y `ADMIN_PASSWORD_HASH` o
  `ADMIN_PASSWORD`, más `SESSION_SECRET`). Sin ellas el login queda desactivado (503) y la vista
  pública sigue funcionando. Sesión de 12 h en cookie firmada, 5 intentos fallidos por IP cada 15 min.
- **Agentes:** la pestaña «Agentes» muestra, por servidor, los agentes que descubre el connector
  (perfiles y subagentes de Hermes, OpenCode y Antigravity) y qué hacen ahora. Cada perfil de Hermes
  tiene «Abrir terminal con este agente»: abre la terminal completa del servidor y ejecuta
  `hermes -p <perfil>`; exige la terminal completa activa en la pestaña «Permisos». OpenCode y
  Antigravity solo se muestran.
- **Colaboración entre servidores:** con el interruptor «Colaboración» activo en dos servidores, un agente
  de uno encarga tareas a un perfil de Hermes del otro por MCP (`delegate_task`, con destino concreto o
  `auto`), por ejemplo desde un `hermes cron`, para no saturar una sola máquina. Ver
  [docs/MCP.md](docs/MCP.md) («Delegar en otros servidores»).
- **Servidores:** desde la barra de administración, «Nuevo servidor» crea el edificio y genera el
  token de un solo uso (10 min) con el comando para instalar el connector; también se editan y
  eliminan (eliminar revoca el connector y borra sus pisos, agentes y métricas; la auditoría se
  conserva).

### Despliegue (Cloudflare)

El repositorio no contiene identificadores de ninguna cuenta: usas los tuyos.

```bash
pnpm exec wrangler d1 create agents-city   # copia el database_id que imprime
export D1_DATABASE_ID=<ese id>             # o ponlo en .env.deploy (ignorado por git)
pnpm cf:migrate                            # migraciones D1 en remoto
pnpm cf:deploy                             # compila contra la API y despliega el Worker
```

La guía completa (secretos, administrador, copias de seguridad, Cloudflare Access opcional y las
trampas conocidas, como reiniciar los connectors tras desplegar) está en
[docs/DEPLOY.md](docs/DEPLOY.md).

## Contribuir y seguridad

- Guía de contribución: [CONTRIBUTING.md](CONTRIBUTING.md).
- Para reportar una vulnerabilidad, **no abras un issue público**: sigue [SECURITY.md](SECURITY.md).
- `pnpm check:public` comprueba que no se cuelen IPs, correos, rutas locales ni identificadores de
  cuenta (también lo ejecuta la CI sobre el código y sobre el compilado).

Controles: click para seleccionar edificio, piso o agente (un piso se abre en foco 3D); rueda
(o pellizco) para zoom; arrastrar para mover; botón derecho, Shift+arrastrar, `Q`/`E` o los
botones ↺ ↻ para girar; `Esc` sube un nivel en el inspector. El selector Auto · Día · Noche
controla el ciclo día/noche.

## Estructura

```
src/pages/index.astro        shell; monta <App client:only="react" />
src/pages/debug.astro        sprite lab
src/components/App.tsx       raíz: decide rol (público | admin) y fuente de datos
src/components/CityView.tsx  canvas + HUD + leyenda + hint
src/components/Inspector.tsx mundo → servidor → piso → agente
src/components/SpriteLab.tsx revisión de texturas
src/components/admin/        panel de administración: servidores, connectors, claves, asistente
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
worker/src/auth.ts, jwt.ts   autorización: cookie de admin, claves de agente, Access opcional (JWT RS256), bypass solo local
worker/src/terminal.ts, audit.ts  terminal (allowlist/PTY) y auditoría cifrada AES-GCM
worker/src/connectors.ts     registro, revocación y protocolo del connector
worker/src/mcp.ts, mcp-tools.ts   servidor MCP para claves de agente
worker/src/agent-keys*.ts    claves de agente (API y MCP): emisión, alcances, almacenamiento
worker/migrations/           0001-0013: esquema, seed demo, connectors, auditoría, administración, claves, permisos
public/install.sh            instalador del connector (firma + checksums, systemd)
scripts/                     despliegue, higiene pública, helper root del connector, demo y capturas
Dockerfile, docker-compose.yml, docker/  demo local sin cuenta de Cloudflare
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
| [`docs/DEPLOY.md`](docs/DEPLOY.md) | Despliegue en Cloudflare, connector por servidor, dominio propio y demo con Docker |
| [`docs/FREE-PLAN.md`](docs/FREE-PLAN.md) | Presupuesto del plan gratuito: qué se guarda, dónde y con qué frecuencia |
| [`docs/MCP.md`](docs/MCP.md) | Servidor MCP para agentes: claves, alcances y herramientas, límites y cómo conectar Hermes, Claude Code, Codex y Antigravity |
| [`docs/ARTICULO.md`](docs/ARTICULO.md) | El relato del proyecto: decisiones, lo que salió mal y lo que aprendí |

## Estado

**v0.7 — en uso real**, con servidores propios conectados en
[agents.stevemoya.me](https://agents.stevemoya.me). Lo que funciona hoy:

- **Ciudad viva:** edificios por pisos, agentes con estado real de Hermes, calles, tráfico, peatones
  y ciclo día/noche.
- **Datos reales:** Worker + Durable Objects + D1, connector en Go con métricas medidas y su hora.
- **Operación:** terminal auditada (solo lectura por defecto), administración por servidor,
  notificaciones, revocación de connectors y autoactualización desde el panel.
- **Agentes como clientes:** API y servidor MCP con claves de alcance limitado ([docs/MCP.md](docs/MCP.md)).
- **Personalización:** packs de sprites por datos, editor de agente y de edificio, presets de ciudad.
- **Para probarlo:** demo con Docker en 5 minutos y vista pública sin datos sensibles.

Lo pendiente y lo que queda fuera de alcance está en [docs/PRD.md](docs/PRD.md). Las versiones
publicadas están en [Releases](https://github.com/SteveMoya/hermes-city/releases).

Las cifras del modo demo y del seed son datos de demostración. Con el seed, los edificios con
métricas antiguas aparecen `offline` por la regla de heartbeat: es el comportamiento honesto.
