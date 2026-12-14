# Cómo construirlo — agents.city

Guía técnica del proyecto. El *qué* está en [`PRD.md`](PRD.md); aquí está el *cómo*.

---

## 1. Stack

| Capa | Tecnología | Motivo |
|------|-----------|--------|
| Frontend | Astro 7 + React (island) + Tailwind v4 | Stack ya dominado; Astro sirve el shell, React solo el canvas |
| Motor visual | Three.js con cámara ortográfica | 2.5D isométrico con pixel art nítido |
| Terminal | xterm.js | Estándar de facto sobre WebSocket |
| Backend | Cloudflare Worker + Hono | Requisito del producto; sin servidor propio |
| Estado en vivo | Durable Objects + WebSocket | Un objeto por mundo, sin polling |
| Persistencia | D1 (SQL) + R2 (assets) | Relaciones en SQL, sprites fuera de la base |
| Connector | Go (binario único) | Sin dependencias en el VPS, multiplataforma |
| Auth | Cloudflare Access (recomendado) o GitHub OAuth | No reinventar autenticación para un panel con SSH |

**Versiones de referencia:** Node 22+, Astro 7.4+, React 19, Three 0.187+, TypeScript 6
(astro check todavía no soporta TS 7).

---

## 2. Estructura del repositorio

```
agents-city/
├── README.md
├── docs/
│   ├── PRD.md
│   ├── IMPLEMENTATION.md
│   └── SPRITE-SPEC.md          # extraído de este documento en la Fase 1
├── src/
│   ├── pages/
│   │   ├── index.astro         # ciudad
│   │   └── debug.astro         # sprite lab (solo desarrollo)
│   ├── components/
│   │   ├── CityView.tsx        # canvas + HUD
│   │   ├── Inspector.tsx       # mundo → servidor → piso → agente
│   │   └── SpriteLab.tsx
│   ├── game/
│   │   ├── scene.ts            # Three.js: cámara, edificios, picking
│   │   └── sprites.ts          # texturas procedurales / cargador de packs
│   ├── data/
│   │   └── demo-world.ts       # mundo simulado
│   ├── lib/
│   │   └── types.ts            # modelo compartido
│   └── styles/
│       └── global.css
├── worker/
│   ├── src/index.ts            # Hono: rutas
│   ├── src/world-do.ts         # Durable Object
│   ├── src/db.ts               # repositorio D1
│   └── wrangler.toml
├── connector/                  # Go
│   ├── main.go
│   ├── metrics.go
│   ├── pty.go
│   └── go.mod
├── sprites/
│   └── core/{pack.json,atlas.png,preview.png}
├── tests/
│   ├── unit/
│   └── e2e/                    # Playwright + capturas
├── docker-compose.yml
└── LICENSE
```

---

## 3. Fases de implementación

Cada fase termina con un **DT (Definition of Done)** verificable. No se pasa a la siguiente
sin cumplirlo.

### Fase 1 — MVP visual con datos demo

**Tareas**

1. `pnpm create astro` con integración React y Tailwind v4 por plugin de Vite.
2. Definir `src/lib/types.ts` (World, Building, Floor, Agent, estados y catálogo de departamentos).
3. `src/data/demo-world.ts` con los entornos reales de Steve (VPS Dokploy, Hermes local, Workers edge).
4. Escena Three.js:
   - cámara ortográfica isométrica y `ResizeObserver`;
   - edificio = losa + pared trasera con ventanas + pared lateral (corte abierto al frente);
   - franja de color por departamento;
   - muebles por tipo de piso (racks, escritorios, barra, bola de disco, plantas);
   - sprites de agentes al borde del piso para que no los tape el forjado superior.
5. Picking con `Raycaster` (pisos y sprites) y cursor.
6. Inspector en React con los 3 niveles.
7. HUD: servidores, agentes, pisos, alertas.
8. Responsive y `prefers-reduced-motion`.
9. QA con Playwright: WebGL activo, picking, navegación, 0 errores de consola.

**DT**
- `astro check` sin errores ni warnings.
- Tres edificios visibles, sin solapamientos, con rótulos completos.
- Click en el canvas selecciona edificio/piso/agente; el inspector lo refleja.
- En móvil la ciudad cabe sobre el panel inferior.
- Capturas guardadas en `tests/e2e/captures/`.

**Lecciones ya aprendidas (no repetir errores)**
- Los sprites se ocultan bajo el forjado del piso superior si la cámara está alta: baja la
  cámara (~19° de elevación) y coloca los agentes cerca del borde frontal.
- `SpriteMaterial` aplica tone mapping: usa `toneMapped: false` para conservar el color del pixel art.
- Un wireframe de 1 px no se lee como selección: añade un chip con el nombre del piso y un
  volumen translúcido.
- En móvil, desplaza el frustum hacia arriba para que el panel inferior no tape la ciudad.

### Fase 2 — Datos reales

1. Worker Hono con `/api/world`, CRUD de edificios, pisos y agentes.
2. D1 con el esquema de la sección 4 y capa de repositorio (para poder cambiar de base).
3. Durable Object `WorldRoom` por mundo:
   - guarda el estado en vivo en memoria;
   - difunde cambios por WebSocket con el protocolo de la sección 5;
   - evalúa reglas de alerta cada 30 s.
4. Ingesta de métricas desde el connector (sección 7).
5. Lector de estado de Hermes (API o archivos de estado, según respuesta de Steve).
6. Alertas: disco > 90 %, RAM > 90 %, agente en error > 15 min, servidor sin heartbeat.
7. Deploy en Workers + D1 + R2.

**DT**
- El mundo demo y el real usan el mismo componente.
- El estado de un agente cambia en la UI en < 2 s tras el evento.
- Ninguna métrica aparece sin `measured_at`.

### Fase 3 — Connector y terminal

1. Binario Go con: registro, heartbeat, métricas, logs y PTY.
2. Protocolo de la sección 7, con token de un solo uso.
3. Cifrado AES-GCM de credenciales; clave en Worker Secrets.
4. Terminal xterm.js con sesión efímera, timeout y auditoría.
5. Revocación desde la UI.
6. Modo solo lectura por defecto; comandos destructivos requieren confirmación.

**DT**
- Instalar el connector en el VPS de Dokploy, ver métricas reales.
- Abrir terminal, ejecutar `uptime`, cerrar.
- Revocar el connector: la conexión muere y no se puede reabrir.
- El log de auditoría registra cada comando con hora.

### Fase 4 — Personalización

1. Editor de skin por edificio.
2. Editor de agente (sprite, paleta, rol, departamento).
3. Mover agentes entre pisos respetando capacidad.
4. Tres packs de sprites + `sprites/registry.json`.
5. Presets de ciudad para demo.

**DT**
- Cambiar un skin sobrevive a recargar.
- Añadir un pack nuevo no requiere recompilar el frontend.

### Fase 5 — Lanzamiento

1. Repo público, CONTRIBUTING y licencia.
2. `docker compose up` con seed demo.
3. Dominio `agents.stevemoya.me` (DNS Cloudflare + Access).
4. GIF/video y caso de estudio en el portafolio.
5. Artículo: "Convertí mi infraestructura en un city builder".

**DT**
- Un tercero clona, levanta y ve la ciudad en < 5 min.
- HTTPS en el dominio propio verificado.
- Panel no indexable y cerrado sin sesión.

---

## 4. Esquema de datos (D1)

```sql
CREATE TABLE worlds (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE buildings (
  id            TEXT PRIMARY KEY,
  world_id      TEXT NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  host          TEXT,
  provider      TEXT,
  region        TEXT,
  os            TEXT,
  state         TEXT NOT NULL DEFAULT 'healthy'
                CHECK (state IN ('healthy','warning','critical','offline')),
  facade_color  TEXT NOT NULL DEFAULT '#35435F',
  accent_color  TEXT NOT NULL DEFAULT '#38BDF8',
  time_of_day   TEXT NOT NULL DEFAULT 'night' CHECK (time_of_day IN ('day','night')),
  position_x    REAL NOT NULL DEFAULT 0,
  position_z    REAL NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE floors (
  id           TEXT PRIMARY KEY,
  building_id  TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL
               CHECK (kind IN ('infra','management','marketing','workspace','bar','disco','recreation')),
  position     INTEGER NOT NULL,
  capacity     INTEGER NOT NULL DEFAULT 3,
  decoration   TEXT
);

CREATE TABLE agents (
  id             TEXT PRIMARY KEY,
  floor_id       TEXT NOT NULL REFERENCES floors(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  role           TEXT,
  state          TEXT NOT NULL DEFAULT 'idle'
                 CHECK (state IN ('working','thinking','idle','error','offline')),
  model          TEXT,
  task           TEXT,
  sprite_pack    TEXT NOT NULL DEFAULT 'core',
  sprite_palette TEXT NOT NULL DEFAULT 'cobalt',
  tokens_today   INTEGER NOT NULL DEFAULT 0,
  last_seen_at   TEXT
);

CREATE TABLE connectors (
  id             TEXT PRIMARY KEY,
  building_id    TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  token_hash     TEXT NOT NULL,
  version        TEXT,
  last_heartbeat TEXT,
  revoked_at     TEXT
);

CREATE TABLE agent_events (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,          -- state_change | task | token_usage | error
  payload    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE alerts (
  id          TEXT PRIMARY KEY,
  building_id TEXT REFERENCES buildings(id) ON DELETE CASCADE,
  agent_id    TEXT REFERENCES agents(id) ON DELETE CASCADE,
  rule        TEXT NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  message     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

CREATE INDEX idx_floors_building  ON floors(building_id, position);
CREATE INDEX idx_agents_floor     ON agents(floor_id);
CREATE INDEX idx_events_agent     ON agent_events(agent_id, created_at DESC);
CREATE INDEX idx_alerts_open      ON alerts(created_at DESC) WHERE resolved_at IS NULL;
```

---

## 5. API y protocolo en vivo

### REST

| Método | Ruta | Uso |
|--------|------|-----|
| GET | `/api/world` | Mundo completo (edificios, pisos, agentes, métricas) |
| POST | `/api/buildings` | Crear servidor |
| PATCH | `/api/buildings/:id` | Editar skin, nombre, host |
| DELETE | `/api/buildings/:id` | Eliminar servidor |
| POST | `/api/floors` · PATCH · DELETE | Gestión de departamentos |
| POST | `/api/agents` · PATCH · DELETE | Gestión de agentes |
| POST | `/api/agents/:id/move` | Mover a otro piso |
| POST | `/api/connectors/register` | Alta de connector (token de un solo uso) |
| POST | `/api/connectors/:id/revoke` | Revocar |
| GET | `/api/export` | Respaldo JSON |

Todas las rutas exigen sesión válida (`Cf-Access-Jwt-Assertion` o cookie de OAuth).

### WebSocket (`/ws/world`)

Mensajes del servidor:

```jsonc
{ "type": "snapshot", "world": { /* ... */ } }
{ "type": "agent.state", "agentId": "...", "state": "working", "task": "...", "at": "..." }
{ "type": "metrics", "buildingId": "...", "metrics": { "cpu": 38, "ram": 61, "disk": 88 }, "at": "..." }
{ "type": "alert.created", "alert": { "id": "...", "severity": "critical", "message": "..." } }
{ "type": "alert.resolved", "alertId": "..." }
```

Mensajes del cliente: solo `{ "type": "ping" }`. El resto de acciones van por REST para
mantener el flujo de permisos en un único sitio.

### Durable Object `WorldRoom`

- Un objeto por `world_id` (`idFromName(worldId)`).
- Mantiene el estado en vivo y el conjunto de sockets conectados.
- `alarm()` cada 30 s para evaluar reglas y detectar heartbeats vencidos.
- No escribe cada evento en D1: agrupa (batch) cada 10 s o al cerrar sesión.

---

## 6. Sprite packs

```
sprites/core/
├── pack.json
├── atlas.png
└── preview.png
```

`pack.json`:

```json
{
  "name": "core",
  "version": "1.0.0",
  "author": "Steve Moya",
  "license": "MIT",
  "ai_assisted": false,
  "tile": { "width": 16, "height": 24 },
  "anchor": { "x": 8, "y": 24 },
  "atlas": "atlas.png",
  "palettes": {
    "cobalt": { "skin": "#F3C9A5", "hair": "#111827", "shirt": "#2563EB", "accent": "#93C5FD", "pants": "#1E293B", "shoe": "#0B1220" }
  },
  "animations": {
    "idle":     { "row": 0, "frames": 2, "fps": 2 },
    "working":  { "row": 1, "frames": 4, "fps": 6 },
    "thinking": { "row": 2, "frames": 4, "fps": 4 },
    "error":    { "row": 3, "frames": 2, "fps": 6 },
    "offline":  { "row": 4, "frames": 1, "fps": 1 }
  }
}
```

Reglas: 16×24 px por frame, fondo transparente, máximo 8 colores visibles, nearest-neighbor,
estados obligatorios completos. El cargador sustituye a los sprites procedurales sin tocar
la escena.

---

## 7. Protocolo del connector

1. **Alta:** el usuario genera un token de un solo uso en la UI (válido 10 min).
2. **Registro:** el connector llama `POST /api/connectors/register` con token + fingerprint;
   el Worker devuelve un `connector_id` y un secreto de sesión. Solo se guarda el hash.
3. **Conexión:** `WSS /ws/connector` con el secreto. La conexión la inicia el servidor, así
   que no hace falta abrir puertos.
4. **Heartbeat:** cada 30 s `{type:"heartbeat", metrics:{cpu,ram,disk,load,uptime}}`.
5. **Logs:** `{type:"log", stream:"stdout", line:"..."}` bajo demanda.
6. **PTY:** `{type:"pty.open", cols, rows}` → `{type:"pty.data", b64}` en ambos sentidos.
7. **Revocación:** el Worker corta el socket y marca `revoked_at`; el connector reintenta y
   recibe 401.

**Permisos del connector:** usuario no-root, solo lectura de métricas por defecto. El modo
terminal se habilita por servidor y por sesión.

---

## 8. Seguridad

Modelo de amenaza resumido:

| Amenaza | Mitigación |
|---------|------------|
| Robo del token del connector | Token de un solo uso, hash en base, revocación inmediata |
| Worker comprometido | No guarda claves SSH; solo el secreto de sesión |
| Inyección de comandos desde la UI | Allowlist + confirmación + auditoría. La PTY del navegador ejecuta lo que escribe una persona. Un agente (LLM) solo obtiene un shell con una clave de alcance `terminal:pty` a la que una persona concedió ESE servidor, con la terminal completa habilitada en él y el connector arrancado con `--allow-pty`; todo lo que teclea se audita antes de ejecutarse y se corta al revocar (§12, 2026-12-10) |
| Exposición del panel | Cloudflare Access, sesión firmada (`ac_session` + `X-AC-Client`/`Origin`), rate limiting |
| Fuga de una clave de agente | Solo el SHA-256 en base, alcances por lista blanca, caducidad obligatoria, revocación inmediata, límite por clave; nunca gestiona claves, connectors ni servidores, ni abre un WebSocket; la terminal completa exige además concesión humana por servidor y sus sesiones se cierran al revocar (§12, fase 10) |
| Fuga de secretos al repo | `.dev.vars` y `.env` en `.gitignore`; revisión en CI |

Checklist antes de cada deploy:

- [ ] Ningún secreto en el diff (`git diff --stat` + búsqueda de patrones).
- [ ] Rutas nuevas con autenticación.
- [ ] Consultas D1 parametrizadas.
- [ ] Logs sin datos sensibles.
- [ ] CSP sin `unsafe-eval` salvo que sea imprescindible y documentado.

---

## 9. Pruebas

| Nivel | Herramienta | Qué cubre |
|-------|-------------|-----------|
| Unitario | Vitest | Reglas de alerta, cálculo de estados, formato de métricas |
| Componentes | Testing Library | Inspector: navegación entre niveles |
| E2E visual | Playwright + Chromium | WebGL activo, picking en canvas, capturas por vista |
| Contract | Vitest | API REST y mensajes del WebSocket |
| Manual | Checklist | Instalación del connector en un VPS real |

Parámetros de Chromium para WebGL en CI (headless):

```
--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader
```

Las capturas de Playwright son el artefacto que se revisa: si la ciudad se ve vacía o los
rótulos se cortan, la prueba falla aunque no haya errores de consola.

---

## 10. Despliegue

### Local

```bash
pnpm install
pnpm dev                      # ciudad demo en http://localhost:4321

# con backend
wrangler d1 migrations apply agents-city --local
wrangler dev
docker compose up             # demo completo sin Cloudflare
```

### Producción

1. `wrangler d1 create agents-city` y aplicar migraciones.
2. `wrangler r2 bucket create agents-city-assets`.
3. Worker con `wrangler deploy` (o Workers Builds conectado al repo).
4. Dominio `agents.stevemoya.me` en Cloudflare, proxy activo.
5. Cloudflare Access: política solo para el correo de Steve.
6. Secrets: `AES_KEY`, `GITHUB_OAUTH_SECRET` (si aplica), `TELEGRAM_BOT_TOKEN` (opcional).

### CI (GitHub Actions)

- `pnpm check` y `pnpm build` en cada PR.
- Playwright con capturas adjuntas al job.
- Bloqueo de merge si falla el build o hay secretos detectados.

---

## 11. Convenciones

- TypeScript estricto; `any` solo en bordes de Three.js y justificado.
- Comentarios en español, identificadores de API en inglés.
- Commits: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`.
- Un PR = una fase o una parte verificable de ella.
- Toda decisión técnica relevante se anota en este documento (sección 12).

---

## 12. Registro de decisiones

| Fecha | Decisión | Motivo |
|-------|----------|--------|
| 2026-11-24 | Connector Go en vez de SSH desde el Worker | Evita centralizar claves privadas en Cloudflare |
| 2026-11-24 | Demo primero, servidor real después | Permite construir y demostrar sin tocar producción |
| 2026-11-24 | Sprites procedurales en el MVP | El repo no arrastra assets; el spec queda definido igual |
| 2026-11-24 | Astro + React island + Three.js | Stack conocido; el canvas queda aislado del shell |
| 2026-11-24 | D1 + R2 + Durable Objects | Persistencia relacional + assets + estado en vivo sin servidor propio |
| 2026-11-26 | Contrato `CitySceneOptions`/`CitySceneHandle` en `src/lib/types.ts` | La escena no conoce React; la UI y la escena se desarrollan y prueban por separado |
| 2026-11-26 | `PCFShadowMap` + `shadow.radius = 4` en lugar de `PCFSoftShadowMap` | Three r187 retiró `PCFSoftShadowMap` y avisa por consola (rompe la prueba de 0 errores) |
| 2026-11-26 | Tiempo con `performance.now()` en lugar de `THREE.Clock` | `THREE.Clock` está obsoleto en r187 y genera avisos en `astro check` |
| 2026-11-26 | Márgenes del encuadre según el HUD (96/64 px escritorio, 136/84 px ≤860 px) + `setViewportInset` | El rótulo de dokploy-01 quedaba bajo la marca y la ciudad bajo la hoja inferior |
| 2026-11-26 | Chip del piso como elemento HTML proyectado, no textura 3D | Legible a cualquier zoom y comprobable desde Playwright |
| 2026-11-26 | Playwright sobre `astro preview` del build en el puerto 4173; `reuseExistingServer: true` | Prueba lo que se despliega, no choca con `astro dev` (4321) y evita `@types/node` solo por `process.env` |
| 2026-11-26 | Tabla `building_metrics` además del esquema §4 | §4 no tenía dónde guardar métricas y el PRD exige `measured_at` en cada una |
| 2026-11-26 | Alertas: disco > 90 % crítica; RAM > 90 % aviso; agente en error > 15 min aviso; sin métricas > 2 min (si las tuvo) crítica | La RAM alta en Linux suele ser caché; en Fase 2 la última métrica hace de heartbeat hasta que llegue el connector (Fase 3) |
| 2026-11-26 | Estado del edificio derivado de alertas solo si tiene telemetría | Sin telemetría se respeta el estado guardado: nunca se inventa |
| 2026-11-26 | Ingesta: tabla `pending` en el SQLite del DO → memoria → difusión inmediata; volcado a D1 por lotes cada ~10 s | Latencia de WebSocket en ms sin perder eventos si el DO hiberna o se desaloja |
| 2026-11-26 | Una sola `alarm()`: volcado ~10 s si hay pendientes, reglas cada 30 s (y tras cada ingesta/mutación) | Un DO solo tiene una alarma; las alertas no esperan al ciclo |
| 2026-11-26 | Mutaciones REST: vaciar pendientes → D1 → `reloadFromStore()` → `world.changed` | Un lote antiguo no puede pisar un cambio hecho por REST |
| 2026-11-26 | Capacidad y posición de piso con SQL condicional de una sentencia (409) | Sin carreras entre validar y escribir |
| 2026-11-26 | Auth: JWT de Cloudflare Access RS256 verificado con WebCrypto + JWKS cacheado; `DEV_AUTH_BYPASS="true"` solo en local; configuración parcial → 500 | Falla cerrado; sin dependencias nuevas |
| 2026-11-26 | `/api/health` sin auth y solo `{ok:true}`; rutas de connector → 501 | Sonda de salud sin datos; el connector es Fase 3 |
| 2026-11-26 | Capa `worldSource` (demo \| api) con reductor puro `applyServerMessage`; `?source=` > `PUBLIC_WORLD_SOURCE` > demo | Mismo componente para demo y datos reales; reductor testeable en Node |
| 2026-11-26 | `setWorld` de la escena: firma estructural → actualización en sitio o reconstrucción del grupo `city` | Cambios de estado sin reconstruir; la cámara y la selección sobreviven |
| 2026-11-26 | Fuera de la Fase 2 entregada: lector de estado de Hermes y deploy | Dependen de la respuesta de Steve (PRD §16.2) y de autorización para operar en Cloudflare |
| 2026-11-26 | Steve: conexión "por ssh o api" → se mantiene el connector Go (salida WSS) | Cumple "ver qué hacen los agentes en tiempo real" y "terminal a cualquier servidor" sin guardar claves SSH en Cloudflare (PRD §12) |
| 2026-11-26 | Lector de Hermes en el connector: `gateway_state.json` + `state.db` (solo lectura) | Un agente por perfil + subagentes vivos (`sessions.source='subagent'` sin `ended_at`); solo metadatos, nunca cuerpos de mensajes, argumentos de herramientas, `.env`, `auth.json` ni vault |
| 2026-11-26 | Agentes de Hermes en un piso propio "Hermes" (workspace) por edificio | Ids deterministas; los que desaparecen se borran; offline al caer o revocar el connector |
| 2026-11-26 | Terminal: solo lectura (allowlist `READONLY_COMMANDS`, validada en Worker y connector) por defecto; PTY con triple opt-in | `terminalEnabled` en el edificio + `confirm:true` por sesión + `--allow-pty` en el connector |
| 2026-11-26 | Auditoría AES-GCM con IV aleatorio y AAD (id, edificio, tipo, hora); sin `AES_KEY` la terminal responde 503 | Falla cerrado; mover o manipular una fila la vuelve ilegible; se audita antes de reenviar |
| 2026-11-26 | Rutas de máquina sin Access: solo `POST /api/connectors/register` y `GET /ws/connector` | Se autentican con token de un uso / secreto del connector; la app de Access necesita una política Bypass para esas dos rutas |
| 2026-11-26 | Un connector activo por edificio; registrar uno nuevo revoca el anterior (cierre 4001) | Evita dos fuentes de verdad para el mismo servidor |
| 2026-11-26 | Sprites: catálogo puro en `sprite-catalog.ts` (17 acciones, looks, NPC) y huella de píxeles de los sprites antiguos en las pruebas | Se puede probar en Node y se garantiza que el refactor no cambió nada visible |
| 2026-11-26 | Escena modular: `SceneModule`/`SceneContext`/`AgentActor` (`src/game/modules.ts`); entorno y vida del edificio como módulos | El núcleo (cámara, edificios, picking, selección) no crece con cada mejora visual |
| 2026-11-26 | Cámara: giro libre con amortiguación (botones, Q/E de 90°, botón derecho/Shift+arrastrar, giro con dos dedos) manteniendo ~19° | Una cámara más alta esconde a los agentes bajo el forjado; las paredes que miran a la cámara se ocultan según el acimut |
| 2026-11-26 | Foco en piso: encuadre animado, pisos superiores ocultos, otros edificios atenuados | "Ver el contenido de cada piso desde la cámara 3D" sin cambiar de vista |
| 2026-11-26 | Vestíbulo (nivel 0, no es un piso de datos) y hueco de ascensor lateral en cada edificio | Espacio para la recepción y el ascensor sin alterar el modelo World → Floor |
| 2026-11-26 | CSS de xterm cargado como texto (`?inline`) y aplicado en tiempo de ejecución; xterm en chunk diferido | Astro 7 no emite un `.css` importado dinámicamente en una isla `client:only` |
| 2026-11-26 | Ciudad como módulo de escena: calles, aceras, parque, árboles, vehículos y peatones instanciados; manzanas decorativas sin rótulos ni picking | "Modelo de ciudad completo" sin competir con los edificios-servidor |
| 2026-11-26 | Día/noche: `auto` = hora local, `cycle` = día completo en ~120 s, `day`/`night` fijos; sombras recalculadas solo cuando el sol se mueve > 1° | Realismo sin recalcular el mapa de sombras cada frame |
| 2026-11-26 | Vida del edificio: recepcionista que saluda, ascensor con cola y capacidad, agentes que viajan según su estado (error se queda en su mesa, offline baja al banco del vestíbulo) | El estado se sigue leyendo de un vistazo aunque los agentes se muevan |
| 2026-11-26 | Despliegue: un solo Worker `hermes-city` (assets de `dist/` + API + DO) en `hermes-city.<tu-subdominio>.workers.dev`; `run_worker_first` para `/api/*` y `/ws/*` | Mismo origen para web, API y WebSocket; sin tocar DNS hasta que Steve decida el dominio |
| 2026-11-26 | Producción sin datos inventados: tras migrar se borran agentes y métricas de demo y los edificios quedan `offline` hasta que informe su connector | Regla de oro del PRD: la ciudad dice la verdad |
| 2026-11-26 | `AES_KEY` como secreto de Wrangler, generada localmente y nunca impresa; cabeceras `noindex` en `public/_headers` | Auditoría cifrada en producción; panel no indexable |
| 2026-11-26 | El Worker fija el tipo de socket con `X-AC-Route` sobre una petición canónica; el DO nunca mira la URL; se borran `X-AC-*` y credenciales en todo reenvío | B1: Hono enruta con la ruta decodificada y el DO miraba la cruda (`/ws/%63onnector` → mundo) |
| 2026-11-26 | Revocar cierra todo socket ligado al id del connector (etiqueta + adjunto); adjunto desconocido → cerrar | Defensa en profundidad |
| 2026-11-26 | Auditoría de PTY: cada Enter/Ctrl-O se audita; línea no reconstruible o vacía → marca + teclas crudas; trozos de 192 B; escapes terminan en CR/LF y a los 64 B | B2: la completitud la dan las teclas crudas, no el parser |
| 2026-11-26 | Limitación aceptada: `bind … accept-line`/macros de `.inputrc` y `C-x C-e` + editor (`ZZ`) ejecutan sin CR; ↑ registra las teclas, no el comando recuperado. La fila llega en el siguiente Enter | Haría falta historial del lado del servidor |
| 2026-11-26 | `\r\n` solo cuenta como un Enter dentro del mismo mensaje y si el `\r` no va citado (Ctrl-V/ESC) | Recheck: un `\n` suelto en otro mensaje ejecutaba la línea sin fila de auditoría |
| 2026-11-26 | Cámara 140 unidades más lejos sobre su eje (ortográfica: la vista no cambia) | La ciudad se extiende por detrás de la cámara y el plano cercano cortaba edificios al alejar el zoom |
| 2026-11-26 | Interiores en `src/game/interiors/` con el kit de materiales del edificio; puntos de actividad puros en coordenadas locales, en la mitad frontal del piso; muebles altos al fondo | Foco, atenuación y liberación sin código extra; a ~19° el forjado superior tapa lo que está al fondo |
| 2026-11-26 | Colores lisos de los interiores como instancias sobre pocos materiales base | De 51,7 a 60 fps con la ciudad amueblada (Intel UHD) |
| 2026-11-26 | Actividades por piso con su propio flujo aleatorio con semilla; reserva de plazas; parejas (charla, ping-pong, brindis con ≥ 2); la cabina de DJ es primero para los agentes de la discoteca; nada de fiesta en error y sin plazas para offline | Variedad sin romper los viajes existentes ni sus pruebas; el estado sigue leyéndose de un vistazo |
| 2026-11-26 | Semáforos solo en los 20 cruces con pasos de cebra y manzanas en las cuatro esquinas; un poste por esquina (tráfico por la derecha); ciclo x/z con todo-rojo y onda verde | Los cruces lejanos se pierden en la niebla; menos postes, mismo efecto |
| 2026-11-26 | Ámbar: pasa solo si no venía frenando y parar exigiría más del doble de la frenada cómoda; rojo: solo si parar es físicamente imposible | Evita coches que se saltan el ámbar después de empezar a frenar |
| 2026-11-26 | 16 modelos de coche de vóxeles (12 marcas ficticias, sin logotipos reales), un InstancedMesh por modelo; color de carrocería por instancia con atributo `paint` | Variedad sin coste por frame; cristales, ruedas y luces conservan su color |
| 2026-11-26 | El tráfico simula 26 s antes del primer frame; sin halos de semáforo a menos de 3,4 de la manzana de servidores | Colas desde el primer frame (también con movimiento reducido); los halos se confundían con las balizas de salud |
| 2026-11-26 | Fuente rehecha con geometría (agua sin textura, tres tazas, gotas de vóxel); ninguna cara comparte altura | El "molinillo" era z-fighting de dos superficies a y=0,26, no aliasing de textura |
| 2026-11-26 | 13 arquetipos de edificios de fondo por distancia a los servidores; fachadas claras teñidas por color de vértice; modos de noche "soft" (42 %) y "glow" | Nada de siluetas negras de noche ni al alejar el zoom; los servidores siguen siendo el foco |
| 2026-11-26 | Decoración estática fusionada en pocas mallas con color de vértice; reglas de colocación puras (`planDecor`): radio 0,8 libre en esquinas de cruces, pasos de cebra, puertas y recorridos de peatones | Las llamadas de dibujo bajaron de 614 a 528 con 4× triángulos; semáforos y decoración no se pisan |
| 2026-11-26 | Texturas grandes del entorno con mipmaps, filtrado trilineal y anisotropía 4; los sprites siguen con NearestFilter | Sin parpadeo al alejar el zoom sin perder el pixel art |
| 2026-11-26 | `skin.style` opcional (7 estilos); si falta, se elige por hash estable del id, sin repetir entre edificios | Variedad de los edificios-servidor ya, editable en la Fase 4; igual en modo demo y API |
| 2026-11-26 | Connector de esta máquina instalado en `~/.local/bin/agents-city-connector` con configuración en `~/.config/agents-city/connector.json` (0600) | Rutas estándar del connector; el secreto no queda en carpetas temporales |
| 2026-11-27 | Fase 4: dos roles. Público = proyección por lista blanca construida en el servidor (ids opacos HMAC, `Servidor N`, estado working/idle/offline, sin nombres, hosts, métricas, tareas ni alertas); administrador = sesión por cookie firmada de 12 h con credenciales de entorno (`ADMIN_USERNAME` + `ADMIN_PASSWORD_HASH`/`ADMIN_PASSWORD` + `SESSION_SECRET`). Cloudflare Access pasa a ser opcional | La web va a ser pública: lo sensible no debe salir del servidor, no solo ocultarse en la interfaz |
| 2026-11-27 | El Worker decide el rol del socket (`X-AC-Route: public` sobre petición canónica); el DO envía a los públicos solo `public.snapshot` (≤ 1/s, solo si cambió) y `pong`; topes 200 sockets y 10 por IP; los de administrador se atan al `sid` y se cierran al caducar (4002) o al cerrar sesión (4004) | Misma regla que T10: el DO nunca mira la URL cruda |
| 2026-11-27 | Autorización: lista blanca exacta por método y ruta; todo lo demás exige administrador y falla cerrado; las mutaciones con sesión exigen `X-AC-Client: web` + Origin coincidente | Verificado por T18 con 4375 variantes de ruta, 306 combinaciones de cookie inválida y CSRF |
| 2026-11-27 | Límite de intentos de login: el intento se RESERVA con un único `INSERT … ON CONFLICT … RETURNING` antes de mirar la contraseña; el contador se satura en 6 | T18: con "consultar y luego contar", 50 intentos en paralelo dejaban pasar 28 |
| 2026-11-27 | Cerrar sesión anota el `sid` en `revoked_sessions` (migración 0006) hasta su caducidad; el middleware rechaza la cookie y, si no puede comprobarlo, deniega | T18: una cookie robada seguía valiendo 12 h tras el logout |
| 2026-11-27 | `/api/audit` muestra también eventos de sesión (`_auth`) y de servidores ya borrados; solo se excluyen los de servidores de otro mundo | T18: esas filas se guardaban pero no se podían leer |
| 2026-11-27 | `?source=demo` se ignora cuando la build es de API (`PUBLIC_WORLD_SOURCE=api`) | T18: un visitante podía pintar la interfaz de administrador con datos falsos |
| 2026-11-27 | Siete estilos de edificio (`building-styles/`): estilo explícito o hash con semilla 345 sobre ids ordenados, sin repetir hasta 7 edificios; el exterior son pocas mallas instanciadas ordenadas por piso, así que el foco solo cambia `count` (+4 a +12 llamadas de dibujo por edificio, 60 fps); la corona lleva el rótulo por encima y entra en el encuadre; las luces del remate pasan por `roofGlow` para no parecerse a la baliza de salud | Variedad real entre los servidores sin romper corte, desvanecido de paredes, picking ni rendimiento |
| 2026-11-27 | Rótulo público (`Building.publicView`): solo «EN LÍNEA» / «SIN CONEXIÓN» y sin línea de host; la clave de caché incluye el modo | La salud (sano/aviso/crítico) no sale al público |
| 2026-11-27 | Despliegue de Fase 4: copia de seguridad D1 → migraciones 0005 y 0006 en remoto (la fila de auditoría y los 3 edificios se conservan) → `SESSION_SECRET` aleatorio por Wrangler → deploy; el Durable Object con el socket del connector abierto seguía con el código viejo (500 en `getPublicWorld`) hasta cerrar el socket | Tras cada deploy con métodos nuevos del DO hay que reiniciar los connectors |
| 2026-11-27 | Pendiente (T18, avisos menores): crear/editar edificios, pisos y agentes no se audita; el límite por IP no frena un ataque distribuido; `CF-Connecting-IP` solo es fiable detrás de Cloudflare; los campos `autocomplete=off` del login bloquean gestores de contraseñas | Sin impacto de acceso; se revisan antes de publicar |
| 2026-11-26 | AAD v2 (actor, sesión, modo) + columna `aad_version` (0004, DEFAULT 1); filas v1 legibles | Manipular actor/sesión/modo en D1 se detecta |
| 2026-11-26 | La PTY mata la sesión entera (sid en `/proc`), también si el shell sale solo; `setsid`/daemons/`sudo` escapan (limitación aceptada) | `nohup` y trabajos en primer plano ya no sobreviven al cierre |
| 2026-11-26 | El connector nunca sigue redirecciones; solo acepta un nombre de modelo escalar; redacta secretos en títulos/tareas (connector y Worker) | El token de un uso y el Bearer no viajan a otro host; nada de `api_key` en el estado publicado |
| 2026-11-26 | Se quitan controles bidi y de anchura cero en el borde del Worker | Sin suplantación visual de nombres o hosts |
| 2026-11-26 | Pendiente: rate limit en rutas de máquina (A7) y fallos de auditoría de cierre/alta/revocación solo registrados (A8) | Fuera del alcance de la corrección; coste/DoS, no acceso |
| 2026-11-27 | Las métricas ya no se guardan en D1 (migración 0008); latido a 30 s; procesos y latido en memoria; copia local del mundo | Mantenerse siempre en el plan gratuito de Cloudflare (ver docs/FREE-PLAN.md) | Tras reiniciar el objeto, la telemetría tarda hasta un latido en volver |
| 2026-11-27 | SEO/GEO: metadatos, Open Graph, JSON-LD y `<noscript>` con contenido en `src/pages/index.astro`; `robots.txt` y `sitemap.xml` generados en el build; `llms.txt`, favicon, icono de iOS y OG image 1200×630 en `public/`; enlace a GitHub en la vista pública; el `X-Robots-Tag: noindex` de `public/_headers` queda acotado a `/debug` | El panel sigue cerrado sin sesión y la proyección pública no cambia (lista blanca): solo se permite descubrir el producto y que los motores generativos lo entiendan |
| 2026-11-29 | Fase 4: los packs de sprites son datos, no imágenes: `public/sprites/registry.json` (versión 1, ≤16 packs) describe por pack el look (peinado, gorro, ropa) y ajustes de color sobre las 8 paletas; se valida en cliente (`parseRegistry`) y, si falla o no carga, queda solo `core`. Packs de serie: `core`, `bots`, `critters` | Un pack nuevo no exige recompilar el frontend; sin atlas PNG porque el motor de píxeles ya compone los 16×24 y así los packs heredan todas las acciones. Variación por look y color, no por silueta nueva (eso sí requeriría atlas, §6) |
| 2026-11-29 | Fase 4 (seguridad): `PATCH /api/agents/:id` sobre un agente `source = hermes` rechaza con 409 nombre, rol, modelo, estado, tarea y tokens (el connector los reescribe en cada sincronización); solo admite `sprite`, y el piso va por `/move` | Evita ediciones que se pierden en silencio; sprite y piso no los toca el connector (`connector-db.ts`) |
| 2026-11-29 | Fase 4: el editor de aspecto ofrece 7 paletas predefinidas más colores libres `#RRGGBB`; el modo demo tiene presets `?preset=demo\|startup\|metropolis` derivados del mundo demo | Pedido de Steve: paletas predefinidas y también colores libres; los presets son solo del modo demo |
| 2026-12-06 | Fase 6: el connector se actualiza desde el panel (`connector.update` → `agents-city-helper self-update`). El helper descarga solo Releases de este repositorio, exige `SHA256SUMS.sig` válida (clave embebida) y el checksum ANTES de reemplazar binario y helper, y programa el reinicio con `systemd-run --on-active` (reiniciar en el acto mataría a quien pidió la acción). Sudoers suma `self-update *` | Pedido de Steve: no se puede reinstalar a mano en cada servidor con cada Release. Sin firma válida no se toca nada y el connector sigue sin poder escribir en `/usr/local/bin` (lo hace el helper con sudo) | Los connectors anteriores tienen el helper viejo: la primera actualización es manual, una vez por servidor |
| 2026-12-06 | Fase 7 (seguridad): el connector solo toca ficheros dentro de las raíces declaradas con `--allow-files=<dirs>`; escribir exige además `--allow-files-write`. La comprobación vive en el connector (`cleanPath`: absoluta, sin `..`, prefijo con separador y `EvalSymlinks` dentro de la raíz; `--allow-files` rechaza `/`). `--allow-files` implica `--allow-actions` | Escritura arbitraria en servidores desde el navegador es la superficie más peligrosa del panel: se acota en el proceso privilegiado, no en el Worker ni en la interfaz |
| 2026-12-06 | Fase 7: el explorador y el editor viajan por un canal síncrono nuevo (`POST /api/buildings/:id/storage` → DO → `storage.list/read/text/audit/write`), en memoria y sin D1; solo `write` se audita (antes de despachar) y exige escribir el nombre del servidor. Descargas ≤ 4 MB, editor ≤ 256 KB, binarios rechazados, copia `.bak` antes de sobrescribir | Es el mismo patrón que `proc.list`: las lecturas no gastan el plan gratuito de D1 ni dejan basura, y lo que sí modifica algo queda registrado |
| 2026-12-06 | Fase 7: `clamav.install` es una acción más de la lista cerrada; el connector la ejecuta con el helper root (`install-clamav`, sin parámetros, idempotente, apt/dnf/pacman) y al terminar reanuncia sus capacidades por el socket (`type:"capabilities"`) | Instalar el antivirus desde el panel evita el «vuelve a registrar el connector» que pedía el aviso anterior, y el subcomando cerrado mantiene el helper sin shell libre |
| 2026-12-06 | El instalador (`install.sh`) con `--token` VUELVE a registrar y sustituye el registro anterior; el nuevo se escribe en `connector.json.new` y solo reemplaza al bueno si el servidor lo acepta. Sin `--token` se conserva. Además, tras `systemctl enable --now` comprueba `is-active` y no imprime «listo» si el servicio no quedó activo | Reinstalar tras desinstalar sin `--purge` (o tras revocar) dejaba el `connector.json` viejo con un secreto ya invalidado: el panel seguía en «sin connector» y el instalador decía «listo» |
| 2026-12-06 | Migración `0009_connector_update.sql` aplicada en producción (antes: 0008). La tabla `server_actions` tiene la lista de acciones en un CHECK, así que `connector.update` no se podía guardar y el Worker devolvía 500 | Copia previa de D1 y reconstrucción de la tabla sin pérdida (0 acciones guardadas). Cualquier acción nueva exige migración ANTES del deploy, no después |
| 2026-12-06 | Fase 8: `--allow-files-all` es un flag APARTE de `--allow-files` y representa la raíz `/`; los dos son excluyentes. En el connector, `/` solo se conserva si se declaró tal cual: llegar a `/` por un enlace sigue descartándose | Un `--allow-files=/` pegado por descuido no debe abrir el servidor entero, y el comando tiene que decir lo que hace al leerlo | Escribir no cambia: sin root, `/etc` y `/usr` siguen fuera del alcance del usuario del servicio |
| 2026-12-06 | Fase 8: la auditoría de espacio mide el PUNTO DE MONTAJE (`du -x -k -d1` sobre el montaje) y no las carpetas declaradas; el explorador sigue acotado a las raíces | Lo que llena el disco está fuera de las carpetas declaradas: medir solo `/var/www` no responde a la pregunta que motiva la auditoría | es de solo lectura, `-x` no sale del sistema de ficheros, y `du` sale 1 si algo no se pudo leer (se acepta) |
| 2026-12-06 | Fase 8: `storage.read` y `storage.text` se AUDITAN antes de despachar (con su plazo propio), la navegación (`audit`/`list`) no | Descargar contenido es el dato sensible de esta superficie, y con `--allow-files-all` equivale a poder copiar el servidor; navegar se pulsa al recorrer carpetas y gastaría cuota de D1 sin aportar | sin `AES_KEY` la operación falla cerrado (503), igual que la escritura |
| 2026-12-06 | Fase 8: el asistente compone el comando de instalación con los flags elegidos (sin ficheros / carpetas / todo el sistema) y `sanitizeFileDirs` descarta lo que no puede ir en un comando con `sudo`; `--allow-files` y `--allow-files-all` implican `--allow-actions` en el propio comando | El texto acaba en `sudo sh`: la lista se valida en la interfaz y otra vez en `install.sh`, y el comando dice los flags que el instalador va a activar en vez de activarlos por detrás |
| 2026-12-07 | Los errores del almacenamiento dicen qué falló, dónde y por qué (ruta + causa del sistema), y el cliente deja de descartar el mensaje del Worker en 502/503/504 (solo el 500 sigue genérico) | Tres capas ocultaban la causa: `describeHttpError` solo usaba el texto del Worker en 4xx, el connector resumía cualquier fallo de ruta en «No se pudo abrir la ruta» y `summarize` aplicaba la heurística base64 al resumen (una ruta con mayúsculas y dígitos llegaba como «[redactado]»). Los resúmenes de rutas usan `summarizePaths` |
| 2026-12-07 | El connector corre por defecto como el usuario que ejecutó `sudo` (`SUDO_USER`), con `HOME`, `SHELL` y `PATH` declarados en la unidad y `ProtectHome=no`; `--run-as-service` conserva el usuario de sistema `agentscity` (sin shell, home de solo lectura) y `--run-as-current` queda como alias | Con `agentscity` el panel no podía usar `hermes` ni su configuración: no están en su `PATH`, `~/.config` no es legible y la terminal abría bash. Heredar el entorno del dueño de la máquina es el modelo que se quiere administrar; el costo (el panel pasa a ser esa cuenta y el sudoers la nombra a ella) está en DEPLOY.md |
| 2026-12-09 | Fase 10 (seguridad): claves de agente (`agent_keys`, migración 0011) de tipo `api` o `mcp`. El secreto (`ack_api_<secreto>` / `ack_mcp_<secreto>`, 32 bytes aleatorios) se entrega UNA vez al crearla; en D1 solo queda su SHA-256 y un prefijo visible. Caducidad obligatoria (90 días por defecto, máximo 365), revocación inmediata e idempotente, tope de 50 claves vivas | Que un agente opere los servidores sin sesión de navegador y sin compartir la contraseña del administrador; una clave filtrada se apaga sola o se revoca sin tocar nada más |
| 2026-12-09 | Fase 10 (seguridad): quién puede qué. Una clave se autentica SOLO con `Authorization: Bearer` y solo abre las rutas de la lista blanca de `worker/src/key-scopes.ts`: `read` → `GET /api/world`, `GET /api/buildings/:id/admin`, `GET /api/buildings/:id/actions/:actionId`, `GET /api/notifications`, `proc.list` y la navegación de almacenamiento (`audit`, `list`); `actions` → el resto de `POST /api/buildings/:id/actions` (las confirmadas siguen exigiendo el nombre del servidor en `confirm`) y almacenamiento `read`/`text`/`write`/`remove`; `audit` → `GET /api/audit`. Los alcances `terminal:readonly` y `terminal:pty` existen pero todavía no abren ninguna ruta. Con lista de servidores, toda ruta con `:id` de otro servidor responde 403, y `GET /api/audit` exige `buildingId` de uno de sus servidores (ni `_auth`, ni sin filtro); `GET /api/world` y `GET /api/notifications` siguen sin filtrarse | Alcances finos en vez de «clave = administrador»; la tabla es una función pura y una matriz de pruebas generada desde las rutas registradas falla si aparece una ruta sin clasificar |
| 2026-12-09 | Fase 10 (seguridad): lo que una clave NO puede hacer nunca, tenga los alcances que tenga: listar, crear o revocar claves, concederse la terminal completa (`/api/keys…`), crear, editar o borrar servidores, pisos y agentes, exportar, ingerir, emitir o revocar tokens de connector, habilitar la PTY de un servidor, cambiar ajustes, marcar notificaciones y abrir cualquier WebSocket (`/ws/world`, `/ws/terminal`). Eso queda para la sesión humana | Una credencial de agente no puede ampliarse los permisos ni abrirse un shell: la concesión de terminal por (clave, servidor) la hace una persona y queda auditada |
| 2026-12-09 | Fase 10 (seguridad): el guard falla cerrado. Una petición a una ruta de administrador con `Bearer ack_…` se evalúa solo como clave: nunca cae a la cookie, al bypass de desarrollo ni a Access (clave mala + cookie buena = 401). Mal formada, desconocida, caducada o revocada → 401; D1 sin respuesta → 503; con cabecera `Origin` (aunque sea el propio sitio) → 403; ruta fuera de la tabla, alcance ausente o servidor ajeno → 403. Las claves no usan `X-AC-Client`. Cualquier otro `Authorization` se sigue ignorando y las rutas de máquina no cambian | Una clave no es una credencial ambiental del navegador; mezclar mecanismos permitiría que el más débil decidiera |
| 2026-12-09 | Fase 10: límite de 120 peticiones por clave y minuto (429 con `Retry-After`) con un contador de ventana fija en memoria del isolate, no en el Durable Object ni en D1; `last_used_at` se escribe como mucho una vez cada 10 minutos por clave | Contar en el objeto duplicaría las peticiones facturadas y contar en D1 gastaría una escritura por petición (plan gratuito). Límite aceptado: el contador es por isolate y se reinicia al reciclarse, así que frena a un agente en bucle pero no es una cuota exacta |
| 2026-12-09 | Fase 10: auditoría. Actor `key:<id>` en todo lo que ya se auditaba (acciones, almacenamiento) y tipos nuevos `key.create`, `key.revoke`, `key.pty.grant`, `key.pty.revoke` y `key.reject` (reconstrucción del CHECK de `audit_log` en la 0011, sin perder filas). Nunca se guarda el secreto: solo el prefijo visible. Los rechazos se acotan en memoria (uno por clave y motivo cada minuto; diez por minuto en total para secretos desconocidos) y un Bearer mal formado no se audita. La ruta anotada en un rechazo la escribe el solicitante: se guarda sin caracteres invisibles ni de control y recortada a 200. Sin `AES_KEY` no se crea ninguna clave ni se concede terminal (503); revocar y retirar no dependen de la auditoría | Sin el tope, cualquiera sin clave convertiría cada petición en una escritura de D1; sin rastro no se entrega una credencial nueva |
| 2026-12-09 | Pendiente (fase 10, entregas siguientes): `terminal:readonly` y PTY para claves (obligará a reescribir «el PTY ejecuta lo que el usuario escribe, nunca el LLM» del §8); cierre de sockets al revocar una clave (hoy una clave no abre ninguno); con Cloudflare Access delante, las rutas que usen las claves necesitan una política Bypass como las de máquina; `building_ids` guarda ids, así que un servidor recreado con el mismo id vuelve a quedar dentro de la clave | Fuera del alcance de la entrega 1 |
| 2026-12-09 | Fase 10, entrega 2 (seguridad): endpoint MCP `POST /mcp` en el mismo Worker (Streamable HTTP sin estado y con respuesta JSON, revisión 2025-11-25 del protocolo; JSON-RPC a mano, sin dependencias). Métodos `initialize`, `notifications/initialized`, `ping`, `tools/list` y `tools/call`; sin SSE ni `Mcp-Session-Id`; `GET`/`DELETE` → 405; lotes rechazados; cuerpo ≤ 64 KB. Guía de uso en `docs/MCP.md` | Que un agente opere con el protocolo que ya hablan sus clientes, sin desplegar nada más ni guardar sesión en el Worker (plan gratuito) |
| 2026-12-09 | Fase 10, entrega 2 (seguridad): cada tipo de clave vale en UNA superficie. `/mcp` solo autentica `Authorization: Bearer` de una clave `mcp` vigente (sin ella, 401 con `WWW-Authenticate: Bearer`; clave `api` → 403) y las rutas REST rechazan las claves `mcp` con 403. La cookie de sesión, el bypass de desarrollo y Access nunca autentican `/mcp`; con `Origin` → 403. `/mcp` no es ruta pública ni de máquina. El rechazo por tipo se audita como `key.reject` (`motivo=kind`) | Una clave entregada a un cliente MCP no debe servir para llamar a la API a mano, ni al revés; y un navegador con sesión abierta no debe poder hablar MCP (CSRF) |
| 2026-12-09 | Fase 10, entrega 2 (seguridad): una sola fuente de autorización. Las herramientas (`worker/src/mcp-tools.ts`) solo declaran nombre, alcance que las muestra y esquema; `tools/call` construye la petición de la ruta REST equivalente y la despacha por la misma aplicación Hono, de modo que la tabla de `key-scopes.ts`, la restricción por servidor, `validation.ts`, la auditoría (actor `key:<id>`) y el manejador son los de REST. La petición interna se reconoce por IDENTIDAD de objeto (`WeakMap` en `auth.ts`, anotada por el primer middleware), no por cabeceras, y no vuelve a contar en el límite: una llamada MCP gasta una unidad aunque despache dos rutas. `tools/list` solo anuncia lo que los alcances permiten; una herramienta desconocida o fuera de alcance es un error `-32602` sin efecto; los fallos de validación o de la ruta llegan como `isError` con el mensaje de REST | Duplicar reglas en una segunda capa acaba en dos listas blancas que divergen; una cabecera «interna» la puede enviar cualquiera. Consecuencia: por MCP no se alcanza nada que una clave `api` con los mismos alcances no alcance por REST, y `storage_write` queda limitado por el tope de 64 KB de `/mcp` |
| 2026-12-09 | Pendiente (fase 10, entrega 3): herramientas de terminal (`readonly_exec`, PTY) — hoy no existe ninguna, ni a medias; `actions` por MCP incluye escribir y borrar ficheros, que en un host con `--allow-files-write` equivale en la práctica a ejecutar código como el usuario del servicio; con Cloudflare Access delante, `/mcp` necesita una política Bypass | Fuera del alcance de la entrega 2 |
| 2026-12-10 | Fase 10 (seguridad): alcance propio `files:write` («Escribir y borrar archivos»). En `POST /api/buildings/:id/storage`, `write`, `remove` y cualquier operación no reconocida exigen `files:write`; `read` y `text` siguen en `actions`; `audit` y `list`, en `read`. Las herramientas MCP `storage_write` y `storage_remove` pasan a `files:write`. Las claves ya emitidas con `actions` no se migran: pierden la escritura | `actions` incluía escribir ficheros, y en un host con `--allow-files-write` eso equivale a ejecutar código sin la concesión humana que exige la terminal completa; sin migración (los alcances se validan en el Worker, no con un CHECK) |
| 2026-12-10 | Fase 10 (entrega 3, parcial): terminal de solo lectura para claves. `POST /api/buildings/:id/terminal/exec` `{command}` (alcance `terminal:readonly`, con restricción por servidor; cuerpo cerrado: cualquier otro campo, como `confirm` o `mode`, es 400) ejecuta UN comando exacto de `READONLY_COMMANDS` vía el RPC `keyReadonlyExec` del objeto y responde `{command, output, truncated, exitCode}`. Condiciones idénticas a `term.open` de solo lectura + `term.exec` de la terminal web: connector en línea (409 si no) y comando de la lista (422 y fila `command` «RECHAZADO: …» si no); NO exige `terminalEnabled`, concesión de PTY ni `--allow-pty`. Auditoría con actor `key:<id>`: `terminal.open`, `command` (ambas antes de enviar) y `terminal.close`; sin `AES_KEY`, 503. Límites: 30 s (504 y `session.close` al host), 256 KiB de salida (`truncated`), 4 comandos de clave simultáneos por servidor (429). Una sesión humana recibe 403 en esta ruta. Las sesiones PTY, su revocación y las herramientas MCP van en las filas siguientes | Petición/respuesta en vez de WebSocket: una clave no abre sockets; se reutilizan la lista cerrada, la validación exacta y la auditoría de la terminal web |
| 2026-12-10 | Fase 10 (entrega 3) — CAMBIO DEL MODELO DE AMENAZA: la regla «el PTY ejecuta lo que el usuario escribe, nunca el LLM» se sustituye por «un agente solo tiene un shell donde una persona se lo concedió, servidor a servidor». Quién puede darlo: únicamente una sesión humana de administrador, con tres actos separados — crear la clave con el alcance `terminal:pty`, concederle la terminal en un servidor concreto (`PUT /api/keys/:id/pty/:buildingId`, auditado como `key.pty.grant`) y tener habilitada la terminal completa de ese servidor (`PATCH /api/buildings/:id/terminal`) — más el operador del host, que debe arrancar el connector con `--allow-pty`. Una clave no puede hacer ninguno de esos actos. Abrir (`POST /api/buildings/:id/terminal/sessions`) exige las cinco condiciones a la vez, comprobadas en el objeto (`keyPtyOpen`) contra el estado guardado en el momento de abrir: (a) clave vigente con `terminal:pty`; (b) concesión humana para (clave, servidor); (c) servidor dentro de los `buildingIds` de la clave; (d) `terminalEnabled` en el servidor; (e) connector en línea que declaró `--allow-pty` (y el host, al recibir `pty.open`, tiene la última palabra). La concesión sustituye al `confirm: true` del navegador; el cuerpo es cerrado (`{cols?, rows?}`) y `confirm` o cualquier otro campo es 400. Riesgo ACEPTADO: quien tenga una clave con PTY concedida tiene un shell como el usuario del servicio en ese servidor hasta que la clave caduque o se revoque; por eso el formulario recomienda 7 días de caducidad para ese alcance | Decisión 5 del plan aprobado: el usuario pidió que los agentes accedan a las terminales completas. Se hace estrecho (por clave y por servidor), auditado y revocable, sin abrir los WebSocket a las claves |
| 2026-12-10 | Fase 10 (entrega 3): sesiones PTY de clave. Las mantiene el objeto (sin socket de navegador): metadatos en memoria y en su tabla SQLite `key_pty_sessions` (sobreviven a que el objeto se descargue), salida en un búfer en memoria de 256 KiB con cursor absoluto. Rutas, todas con alcance `terminal:pty` y restricción por servidor: abrir, `POST …/sessions/:sessionId/input` `{input}` (≤16 KB en UTF-8, 413 si excede), `GET …/sessions/:sessionId/output?cursor&waitMs` (≤64 KiB por lectura, espera ≤20 s) y `POST …/sessions/:sessionId/close`. Aislamiento: el id es un UUID v4 (122 bits aleatorios) y la sesión solo existe para la clave que la abrió y en su servidor; cualquier otra clave (también la misma recreada, que tiene otro id) recibe el MISMO 404 que con un id inventado; no hay ruta que liste sesiones. Límites: 2 sesiones vivas por clave (409), y los ya existentes — 4 PTY por connector (los aplica el host), 600 s sin ENTRADA, 60 min, 16 KB por mensaje. Auditoría idéntica a la de una persona, con actor `key:<id>`: `terminal.open` antes de enviar `pty.open`, cada línea ANTES de reenviarla (`auditThenForward`, mismo reconstructor de líneas), lo tecleado sin Enter al cerrar, y `terminal.close` con el motivo. Se audita la ENTRADA, no la salida. Sin `AES_KEY`, abrir y escribir responden 503. Escribir vuelve a exigir en D1 clave vigente, alcance y concesión | Se reutilizan `ptyOpenError`, `auditThenForward`, `flushLine`, los límites de `terminal.ts` y el relé por `sessionId`; la terminal web no cambia (pruebas de regresión en `tests/unit/key-terminal-regression.test.ts`) |
| 2026-12-10 | Fase 10 (entrega 3): revocación efectiva. Cierran las sesiones PTY abiertas de una clave — con `session.close` al host, de modo que el shell termina, y `terminal.close` auditado con el motivo —: revocar la clave («clave revocada»), retirar la concesión de ese servidor («concesión de terminal retirada»), deshabilitar la terminal completa del servidor («terminal completa deshabilitada»), la caducidad de la clave («clave caducada», en la alarma del objeto), además de revocar el connector, borrar el servidor, la inactividad y la duración máxima. Si el aviso al objeto fallara, la clave revocada o caducada deja de autenticar (401), cada escritura vuelve a comprobar la concesión en D1 y cierra la sesión si falta, y el host cierra por inactividad a los 10 min | No basta con rechazar la siguiente petición: un shell abierto seguiría ejecutando lo ya lanzado |
| 2026-12-10 | Fase 10 (entrega 3): herramientas MCP `readonly_exec` (`terminal:readonly`) y `pty_open`, `pty_write`, `pty_read`, `pty_close` (`terminal:pty`). Despachan a las rutas REST por el mecanismo delegado: mismas cinco condiciones, mismo aislamiento (la sesión pertenece a la clave MCP que la abrió), misma auditoría. Ningún esquema admite `confirm`. `/ws/terminal` y `/ws/world` siguen cerrados a toda clave | Una sola implementación de las reglas; equivalencia MCP ↔ REST probada en `tests/unit/key-terminal-mcp.test.ts` |
| 2026-12-10 | Límites conocidos (entrega 3): nada de esto se ha probado contra un connector real (solo contra un connector simulado que sigue el protocolo); la salida acumulada de una sesión de clave vive en memoria, así que si el objeto se descarga la sesión sigue pero la salida anterior se pierde (`dropped`); una sesión de clave no puede redimensionarse tras abrirse; la salida de la terminal no se audita (tampoco la de una persona); coste: cada línea tecleada es una escritura de D1 y una escritura de 16 KB sin Enter son unas 85, así que una clave con PTY usada al límite de 120 peticiones/min puede agotar en minutos las 100 000 escrituras diarias del plan gratuito, y sin auditoría el panel responde 503 hasta el día siguiente | Aceptado para esta entrega |
| 2026-12-10 | Fase 10 (entrega 3), carreras cerradas tras la verificación independiente: (1) `keyPtyOpen` vuelve a comprobar las cinco condiciones con la sesión ya reservada y justo antes de enviar `pty.open`, de modo que una revocación completada mientras se esperaba a D1 impide abrir y una posterior encuentra la sesión y la cierra; (2) una escritura cuya auditoría estaba en vuelo cuando la sesión se cerró ya no la vuelve a guardar ni reenvía nada (409); (3) el hueco de un `exec` de solo lectura se reserva antes del primer `await`, así que una ráfaga no supera los 4 simultáneos por servidor | Pruebas en `tests/unit/key-terminal-races.test.ts` (retienen una respuesta de D1 y dejan pasar el otro suceso) |
| 2026-12-14 | Caché de paquetes: `cache.clean` es una acción más de la lista cerrada, sin argumentos. El connector ejecuta la orden fija del gestor presente (`paccache -r -k 2` en Arch, `apt-get clean` en Debian/Ubuntu, `dnf clean all` en Fedora) y solo toca la ruta de caché de ese gestor; sin gestor, sin binario o con el comando fallando, termina `failed` con el motivo. Lo liberado se MIDE con `du -sm` antes y después y va en el resumen; si no se puede medir se dice, no se estima. Exige `confirm` con el nombre del servidor y queda auditada | El disco del escritorio Arch estaba al 93% con 27 GiB en `/var/cache/pacman/pkg`; es lo único universal en la flota (Arch de escritorio + Ubuntu en VPS) y regenerable por definición, así que se libera desde el panel sin shell libre ni rutas que vengan del llamador |
| 2026-12-14 | Se descartó la herramienta MCP `clean_all_caches` (un `tools/call` sobre todos los servidores): necesitaba `GET /api/world` (`read`) y `POST /api/buildings/:id/actions` (`actions`), y la matriz exige que todas las rutas de una herramienta las abra SU alcance, con uno solo por herramienta. La forma correcta sería una ruta REST propia (`POST /api/caches/clean`) con alcance `actions` que reparta dentro del Worker | No se debilita «una sola fuente de autorización» por comodidad; mientras tanto, «todos los servidores» es un bucle del agente sobre `get_world` + `run_action` |
