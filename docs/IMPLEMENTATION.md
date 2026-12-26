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
| Persistencia | D1 (SQL); la web estática de `dist/` con Workers Assets | Relaciones en SQL; R2 estaba previsto para sprites y no se usa (los packs son datos, §6) |
| Connector | Go (binario único) | Sin dependencias en el VPS, multiplataforma |
| Auth | Sesión propia (cookie `ac_session` firmada con HMAC-SHA256 y `SESSION_SECRET`, 12 h) + claves de agente `Authorization: Bearer ack_…`; Cloudflare Access opcional | Sin dependencias externas y con vista pública sin login (§5, §12 2026-11-27 y fase 10) |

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
│   └── DEPLOY.md, MCP.md, FREE-PLAN.md, ARTICULO.md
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
├── public/
│   ├── sprites/registry.json   # packs de sprites como datos (§6)
│   └── install.sh              # instalador del connector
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

> Las Fases 1-5 de esta sección son el plan original. El trabajo posterior se numeró de otra forma
> en §12 y en el código (Fase 4 = dos roles, Fases 5-10 = administración de servidores, almacenamiento,
> claves de agente…; por ejemplo, la migración 0007 dice «Fase 5» para la administración). Para el
> orden real, la referencia es §12.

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
7. Deploy en Workers + D1 (R2 se descartó: §10).

**DT**
- El mundo demo y el real usan el mismo componente.
- El estado de un agente cambia en la UI en < 2 s tras el evento.
- Ninguna métrica aparece sin `measured_at`.

### Fase 3 — Connector y terminal

1. Binario Go con: registro, heartbeat, métricas y PTY (los logs bajo demanda no se implementaron, §7).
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
4. Tres packs de sprites + `public/sprites/registry.json` (packs como datos, §6).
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

Esquema efectivo tras las migraciones `0001`–`0014` de `worker/migrations/`, que son la fuente de
verdad (`0001_init.sql` copió la primera versión de esta sección). `0002` solo carga el mundo demo,
`0004` añade `audit_log.aad_version` y `0008` elimina `building_metrics`: las métricas viven en
memoria del Durable Object (§12, 2026-11-27).

Núcleo del mundo (0001, con las columnas que añaden 0003 y 0005 al final de cada tabla):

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
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  style         TEXT CHECK (style IS NULL OR style IN
                ('glass','brick','artdeco','datacenter','neon','eco','classic'))           -- 0005
);

CREATE TABLE floors (
  id           TEXT PRIMARY KEY,
  building_id  TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL
               CHECK (kind IN ('infra','management','marketing','workspace','bar','disco','recreation')),
  position     INTEGER NOT NULL,
  capacity     INTEGER NOT NULL DEFAULT 3,
  decoration   TEXT,
  source       TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('demo','manual','hermes'))  -- 0003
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
  last_seen_at   TEXT,
  source         TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('demo','manual','hermes')), -- 0003
  runtime        TEXT NOT NULL DEFAULT 'hermes'
                 CHECK (runtime IN ('hermes','opencode','antigravity','claude','codex'))  -- 0014, ampliado en 0019
);

CREATE TABLE connectors (
  id               TEXT PRIMARY KEY,
  building_id      TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  token_hash       TEXT NOT NULL,          -- hash del token de instalación con el que se registró
  version          TEXT,
  last_heartbeat   TEXT,
  revoked_at       TEXT,
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','online','offline','revoked')),             -- 0003
  hostname         TEXT,                                                                   -- 0003
  fingerprint      TEXT,                   -- JSON del hello {hostname, os, arch, version, allowPty…}
  secret_hash      TEXT,                   -- SHA-256 del secreto Bearer (único)
  terminal_enabled INTEGER NOT NULL DEFAULT 0 CHECK (terminal_enabled IN (0, 1)),          -- 0003
  created_at       TEXT                                                                    -- 0003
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
CREATE UNIQUE INDEX idx_connectors_secret ON connectors(secret_hash) WHERE secret_hash IS NOT NULL;
CREATE INDEX idx_connectors_building      ON connectors(building_id, created_at DESC);
```

Resto de tablas (columnas en el orden de la migración; todas las que apuntan a `buildings` llevan
`ON DELETE CASCADE`, salvo `audit_log`):

| Tabla | Migración | Columnas y restricciones |
|-------|-----------|--------------------------|
| `connector_tokens` | 0003 | `token_hash` PK, `building_id`, `expires_at`, `used_at`, `created_at`, `created_by`. Token de instalación de un uso (10 min), consumido con `UPDATE … RETURNING` |
| `audit_log` | 0003; reconstruida en 0005, 0007, 0011, 0013 y 0014 | `id`, `building_id` (sin FK: sobrevive al borrado; `_auth` para sesiones y claves), `session_id`, `actor`, `kind`, `mode` (`readonly`\|`pty`\|NULL), `detail_ciphertext`, `detail_iv` (AES-GCM), `created_at`, `aad_version` (0004, DEFAULT 1). `kind` es un CHECK cerrado: `terminal.open`, `terminal.close`, `command`, `connector.register`, `connector.revoke`, `terminal.toggle`, `auth.login`, `auth.fail`, `auth.logout`, `auth.lockout`, `building.delete`, `action.request`, `action.result`, `settings.update`, `key.create`, `key.revoke`, `key.pty.grant`, `key.pty.revoke`, `key.reject`, `permission.update`, `task.create`, `task.cancel`, `task.result` (0014). Índice `idx_audit_building` |
| `login_attempts` | 0005 | `ip_hash` PK (HMAC de la IP, nunca la IP), `window_start` (ms), `failures` ≥ 0 |
| `revoked_sessions` | 0006 | `sid` PK, `exp` (s Unix). Cookies cerradas hasta su caducidad |
| `server_state` | 0007 | PK (`building_id`, `kind`); `kind` ∈ `updates`, `security`, `processes`; `data` (JSON validado), `measured_at`. Hoy solo se escriben `updates` y `security`: los procesos viven en memoria del objeto |
| `server_actions` | 0007; reconstruida en 0009, 0010 y 0012 | `id` PK, `building_id`, `action`, `args` (JSON o NULL), `status` ∈ `pending`, `running`, `ok`, `failed`, `timeout`, `rejected`; `requested_at`, `finished_at`, `summary` (≤ 300). `action` es un CHECK cerrado: `updates.check`, `updates.apply`, `av.scan`, `reboot`, `proc.list`, `proc.signal`, `connector.update` (0009), `clamav.install` (0010), `cache.clean` (0012). Índices `idx_server_actions_building` y `idx_server_actions_live` (parcial, `pending`/`running`: una acción viva por servidor) |
| `server_settings` | 0007 | `building_id` PK, `auto_update` 0\|1 (DEFAULT 0), `auto_update_hour` 0–23 (DEFAULT 4). Sin fila = valores por defecto |
| `server_capabilities` | 0007; ampliada en 0013 y 0014 | `building_id` PK, `allow_actions` 0\|1, `package_manager` (`apt`\|`dnf`\|`pacman`\|NULL), `clamav` 0\|1, `updated_at`, `managed` 0\|1, `allow_pty` 0\|1, `file_roots` (array JSON de rutas; `["/"]` = todo el sistema), `files_write` 0\|1, `allow_tasks` 0\|1 (0014, DEFAULT 0). Es lo último que anunció el connector; el panel nunca escribe aquí directamente |
| `notifications` | 0007; reconstruida en 0013 | `id` PK, `building_id`, `kind` (CHECK con `NOTIFICATION_KINDS`, ver «Administración de servidores» en §5), `severity` ∈ `info`, `warn`, `critical`; `title`, `body`, `created_at`, `read_at`. Índices por lectura, fecha y servidor |
| `agent_keys` | 0011 | `id` PK, `world_id` (FK a `worlds`), `name`, `kind` ∈ `api`, `mcp`; `secret_hash` (SHA-256, único), `prefix`, `scopes` (JSON), `building_ids` (JSON o NULL = todos), `created_by`, `created_at`, `expires_at`, `revoked_at`, `last_used_at`, `origin_building_id` (0015; FK a `buildings` con `ON DELETE SET NULL`: servidor desde el que delega una clave con `tasks:delegate`) |
| `agent_key_pty_grants` | 0011 | PK (`key_id`, `building_id`), `granted_by`, `granted_at`. Concesión humana de la PTY por (clave, servidor) |
| `agent_tasks` | 0014 | `id` PK (UUID; también la clave de idempotencia de kanban), `building_id` (FK), `profile`, `status` ∈ `sending`, `queued`, `running`, `attention`, `done`, `cancelling`, `cancelled`, `failed`; `kanban_id`, `spec_ciphertext`, `spec_iv` (JSON `{title, body}` cifrado), `result_ciphertext`, `result_iv` (JSON `{result, error}` cifrado), `created_by`, `created_at`, `updated_at`, `finished_at`. Cifrado AES-GCM con AAD `agents-city/task/v1\|<columna>\|<id>\|<buildingId>` (`spec` o `result`). Índices `idx_agent_tasks_building` y `idx_agent_tasks_status`. Se conservan las 200 terminadas más recientes por servidor (`TASK_LIMITS.keepFinished`). 0015: `origin_building_id` y `origin_key_id` (sin FK: la tarea conserva de dónde vino aunque se borren) cuando la delegó un agente de otro servidor; índice `idx_agent_tasks_origin` |
| `building_collaboration` | 0015 | `building_id` PK (FK a `buildings`, `ON DELETE CASCADE`), `enabled` 0\|1, `updated_by`, `updated_at`. Interruptor «Colaboración»; sin fila = apagado. Tabla propia porque la ingesta y el seed reescriben `buildings` |

**Los CHECK cerrados obligan a migrar.** SQLite no altera un CHECK: añadir una acción a
`server_actions`, un tipo a `audit_log` o una notificación nueva exige una migración que reconstruya
la tabla copiando las filas (como 0009, 0010, 0012, 0013 y 0014) y aplicarla en D1 ANTES del deploy; si no, el
Worker responde 500 al guardar (§12, 2026-12-06 y 2026-12-14).

Fuera de D1, el SQLite propio del Durable Object guarda `pending` (ingesta por volcar),
`world_cache` (copia local del mundo) y `key_pty_sessions` (metadatos de las PTY de clave).

---

## 5. API y protocolo en vivo

### Autenticación

`authorize()` (`worker/src/auth.ts`) clasifica cada petición por método y ruta exactos y falla cerrado:

- **Pública** (lista blanca exacta): `GET` `/api/health`, `/api/auth/me`, `/api/public/world` y
  `/ws/public`; `POST` `/api/auth/login` y `/api/auth/logout`.
- **Máquina** (credencial propia en el manejador): `POST /api/connectors/register` (token de un uso)
  y `GET /ws/connector` (`Authorization: Bearer <secreto del connector>`).
- **`/mcp`:** solo `Authorization: Bearer` de una clave `mcp` vigente; nunca cookie, Access ni bypass.
- **Administrador:** todo lo demás. `Authorization: Bearer ack_…` se evalúa SOLO como clave `api`
  (alcances de `worker/src/key-scopes.ts`; con `Origin` → 403; 120 peticiones/min por clave). Sin
  clave, por orden: cookie `ac_session` (payload firmado con HMAC-SHA256 y `SESSION_SECRET`, 12 h,
  `HttpOnly; SameSite=Strict`, revocable en `revoked_sessions`), JWT de Cloudflare Access si
  `ACCESS_TEAM_DOMAIN` y `ACCESS_AUD` están definidos (opcional), o `DEV_AUTH_BYPASS="true"` solo sin
  ningún `ADMIN_*`. Las mutaciones con cookie exigen además `X-AC-Client: web` y `Origin` propio.

No existe OAuth. Sin `ADMIN_*` y `SESSION_SECRET` válidos el login responde 503 y la vista pública
sigue funcionando.

### REST

Acceso: **Pub** = pública, **Máq** = máquina, **Adm** = sesión de administrador (o Access/bypass),
**Clave** = clave `api` con el alcance indicado. «Solo humano» = sesión de administrador; una clave
recibe 403. Contratos de cuerpo y respuesta en `src/lib/protocol.ts`, `src/lib/admin-protocol.ts`,
`src/lib/keys-protocol.ts` y `src/lib/tasks-protocol.ts`.

| Método y ruta | Acceso | Uso |
|---------------|--------|-----|
| `GET /api/health` | Pub | `{ok:true}`, sin datos |
| `POST /api/auth/login` · `POST /api/auth/logout` · `GET /api/auth/me` | Pub | Sesión de administrador (5 fallos por IP cada 15 min) |
| `GET /api/public/world` | Pub | Proyección pública por lista blanca (`PublicWorld`) |
| `GET /api/world` | Adm · Clave `read` | Mundo completo con alertas abiertas (`WorldSnapshot`) |
| `GET /api/export` | Adm | Respaldo JSON |
| `POST /api/buildings` · `PATCH`/`DELETE /api/buildings/:id` | Adm | Servidores (nombre, host, skin) |
| `POST /api/floors` · `PATCH`/`DELETE /api/floors/:id` | Adm | Departamentos |
| `POST /api/agents` · `PATCH`/`DELETE /api/agents/:id` · `POST /api/agents/:id/move` | Adm | Agentes y cambio de piso |
| `POST /api/ingest/metrics` · `POST /api/ingest/agent-state` | Adm | Ingesta manual: difusión inmediata y volcado por lotes (202) |
| `POST /api/connectors/token` | Adm | Token de instalación de un uso (10 min) y comando de instalación |
| `POST /api/connectors/register` | Máq | `{token, fingerprint:{hostname, os, arch, version}}` → `{connectorId, secret, buildingId}` (401 token desconocido, 410 usado o caducado) |
| `POST /api/connectors/:id/revoke` | Adm | Revocación inmediata del connector |
| `PATCH /api/buildings/:id/terminal` | Adm | `{enabled}`: terminal completa del servidor (auditado; 503 sin `AES_KEY`). En un servidor gestionado, `enabled: true` es 409: se activa en `/permissions` |
| `PUT /api/buildings/:id/permissions` | Solo humano | `{permissions: {allowActions, allowPty, allowTasks, fileRoots, filesWrite}, confirm?, password?}` → `{capabilities}` (ver «Permisos del connector») |
| `GET /api/buildings/:id/admin` | Adm · Clave `read` | `ServerAdminBundle`: capacidades, ajustes, estado medido y últimas 20 acciones |
| `POST /api/buildings/:id/actions` | Adm · Clave `read` (`proc.list`) o `actions` (resto) | Acción de la lista cerrada → 202 (ver «Administración de servidores») |
| `GET /api/buildings/:id/actions/:actionId` | Adm · Clave `read` | Estado de una acción |
| `POST /api/buildings/:id/storage` | Adm · Clave `read` (`audit`, `list`), `actions` (`read`, `text`) o `files:write` (`write`, `remove`) | Canal síncrono de almacenamiento (cuerpo ≤ 6 MB) |
| `PUT /api/buildings/:id/settings` | Adm | `{autoUpdate, autoUpdateHour}` |
| `GET /api/buildings/:id/tasks` · `POST /api/buildings/:id/tasks` · `POST …/tasks/:taskId/cancel` | Solo humano | Tareas a los perfiles de Hermes: `{tasks}` (las 50 más recientes, descifradas), `{profile, title, body}` → 201 `{task}`, cancelar → `{task}` (ver «Tareas a agentes») |
| `GET /api/notifications?unread=1&limit=50` | Adm · Clave `read` | Campana: `{notifications, unreadCount}` |
| `POST /api/notifications/read` | Adm | `{ids}` o `{all:true}` |
| `POST /api/notifications/clear-read` | Adm | `{}`: borra las leídas del mundo (papelera de la campanita); las claves de agente reciben 403 |
| `GET /api/audit?buildingId=…&limit=…` | Adm · Clave `audit` | Auditoría descifrada, más reciente primero |
| `GET`/`POST /api/keys` · `POST /api/keys/:id/revoke` · `DELETE /api/keys/:id` · `PUT /api/keys/:id/pty/:buildingId` | Solo humano | Claves de agente (eliminar borra la fila y sus concesiones, con auditoría previa) y concesión de la PTY por servidor |
| `GET`/`PUT /api/buildings/:id/collaboration` | Solo humano | Interruptor «Colaboración»: `{serverId, enabled}`; `PUT {enabled}` (auditado `permission.update`, `colaboración=sí\|no`) |
| `GET /api/delegation/targets` · `POST /api/delegation/tasks` · `GET /api/delegation/tasks/:taskId` | Solo clave con `tasks:delegate` | Delegar en otros servidores (ver «Colaboración entre servidores»); una sesión humana recibe 403 |
| `POST /api/buildings/:id/terminal/exec` | Solo Clave `terminal:readonly` | Un comando de `READONLY_COMMANDS` → `{command, output, truncated, exitCode}` |
| `POST /api/buildings/:id/terminal/sessions` · `POST …/sessions/:sessionId/input` · `GET …/sessions/:sessionId/output?cursor&waitMs` · `POST …/sessions/:sessionId/close` | Solo Clave `terminal:pty` | PTY de clave (§12, 2026-12-10) |
| `POST /mcp` | Clave `mcp` | JSON-RPC MCP sin estado; otro método → 405 (`docs/MCP.md`) |

Con lista de servidores en la clave, toda ruta con `:id` de otro servidor responde 403.

### WebSocket

| Ruta | Acceso | Mensajes |
|------|--------|----------|
| `/ws/world` | Adm (nunca clave) | Servidor → cliente: tabla siguiente. Cliente → servidor: solo `{type:"ping"}`; el resto de acciones va por REST. Socket atado al `sid`: se cierra al caducar (4002) o al cerrar sesión (4004) |
| `/ws/public` | Pub | Solo `public.snapshot` (mundo público entero, ≤ 1/s y solo si cambió) y `pong`. Topes: 200 sockets y 10 por IP |
| `/ws/terminal?buildingId=…` | Adm (nunca clave) | Cliente: `term.open {mode, cols, rows, confirm?}`, `term.exec {command}` (solo lectura), `term.input {b64}` (PTY), `term.resize`, `term.close`. Servidor: `term.ready {sessionId, mode, allowlist, idleTimeoutSec}`, `term.output {b64}`, `term.exit {code, reason}`, `term.error {message}` |
| `/ws/connector` | Máq | §7 |

Mensajes de `/ws/world` (`ServerMessage` en `src/lib/protocol.ts`):

```jsonc
{ "type": "snapshot", "world": { /* WorldSnapshot */ } }
{ "type": "agent.state", "agentId": "...", "state": "working", "task": "...", "at": "..." }
{ "type": "metrics", "buildingId": "...", "metrics": { "cpu": 38, "ram": 61, "disk": 88, "load": 0.4, "uptimeDays": 12.5, "measuredAt": "..." }, "at": "..." }
{ "type": "building.state", "buildingId": "...", "state": "warning", "at": "..." }
{ "type": "alert.created", "alert": { "id": "...", "rule": "disk_high", "severity": "critical", "message": "..." } }
{ "type": "alert.resolved", "alertId": "..." }
{ "type": "world.changed", "at": "..." }          // cambio estructural por REST: pedir snapshot
{ "type": "connector.status", "buildingId": "...", "connector": { /* ConnectorInfo */ }, "at": "..." }
{ "type": "pong", "at": "..." }
```

### Durable Object `WorldRoom`

- Un objeto por `world_id` (`idFromName(worldId)`).
- Mantiene el estado en vivo y el conjunto de sockets conectados.
- `alarm()` cada 30 s para evaluar reglas y detectar heartbeats vencidos.
- No escribe cada evento en D1: agrupa (batch) cada 10 s o al cerrar sesión.

### Administración de servidores

Fase 5 (migración 0007) y ampliaciones posteriores. Contrato en `src/lib/admin-protocol.ts`; rutas en
`worker/src/index.ts`, estado, resultados y notificaciones en `worker/src/world-do.ts`, ejecución en
`connector/actions.go`. Nada de esto llega a la vista pública.

- **Acciones (lista cerrada, sin shell libre).** `SERVER_ACTIONS`: `updates.check`, `updates.apply`,
  `av.scan` (`paths` opcional dentro de `/home`, `/tmp`, `/var/tmp` y `/srv`), `reboot`, `proc.list`,
  `proc.signal` (`pid` > 1 y `TERM`\|`KILL`\|`HUP`), `connector.update`, `clamav.install` y
  `cache.clean`. Las de `CONFIRMED_ACTIONS` (todas salvo `updates.check`, `av.scan` y `proc.list`)
  exigen `confirm` igual al nombre del servidor.
- **Flujo de `POST /api/buildings/:id/actions`:** forma (400) → servidor (404) → argumentos y
  `confirm` (422) → `AES_KEY` (503) → connector en línea y con las acciones activadas (409) → una sola
  acción viva por servidor (429) → auditoría `action.request` (si falla, la acción queda `rejected` y
  no se despacha) → mensaje `action` al connector → 202 con el `ActionRecord`. El connector contesta
  `action.result`; el objeto cierra la fila, la audita (`action.result`, actor `connector:<id>`) y
  genera notificaciones. Sin respuesta dentro de `ACTION_TIMEOUT_MS` (15 s en `proc.*`, hasta 30 min
  en `updates.apply` y `av.scan`) la acción pasa a `timeout`. `proc.list` es efímera: va por el
  objeto sin fila en D1 ni auditoría.
- **Privilegios en el host.** Sin las acciones activadas el connector no ejecuta ninguna acción. Lo que
  necesita root pasa por `sudo -n agents-city-helper <subcomando>` con subcomandos cerrados
  (`updates-apply`, `reboot`, `kill`, `install-clamav`, `clean-cache`, `self-update`) y la regla de
  sudoers que escribe `public/install.sh`. `updates.check`, `av.scan` (`clamscan`) y `proc.list`
  corren sin root; `proc.signal` señala directamente los procesos propios y usa el helper para el
  resto. Con `--locked` (y en instalaciones anteriores) la
  regla enumera los subcomandos y uno nuevo exige reinstalar (§12, 2026-12-14); en modo gestionado autoriza
  el helper entero (§12, 2026-12-17).
- **Estado medido.** El connector envía `state` (`updates`, `security`, `processes`) con
  `measuredAt`; `updates` y `security` se guardan en `server_state` (solo el último; uno desordenado
  se ignora) y `processes` solo en memoria del objeto. Con las acciones activadas lanza `updates.check` a
  los 30 s de arrancar y después cada 6 h.
- **Capacidades.** `hello` y `capabilities` declaran `allowActions`, `packageManager` (`apt`\|`dnf`\|
  `pacman`), `clamav`, `managed`, `allowPty`, `fileRoots`, `filesWrite` y, desde v0.10.0, `allowTasks`; se guardan en `server_capabilities`. Tras `clamav.install` el connector se
  reanuncia sin reconectar.
- **Permisos del connector.** `PUT /api/buildings/:id/permissions` (`worker/src/permissions-route.ts`) recibe el
  estado completo, sin campos opcionales. Orden: clave de agente (403) → forma (400) → servidor (404) →
  `AES_KEY` (503) → en línea y gestionado (409) → si el cambio abre algo, `confirm` (422) y contraseña
  (403, o 429 con el mismo contador que el login) → auditoría `permission.update` → `permissions.set`. Una
  carpeta nueva cuenta como apertura aunque esté dentro de otra ya abierta: podría ser un enlace hacia fuera.
  Con Cloudflare Access no hay contraseña que comprobar. `WorldRoom.applyPermissions` admite un cambio a la
  vez por servidor (429), vuelve a comprobar si el cambio abre algo con el estado vigente (409 si la ruta
  decidió con uno viejo), espera 15 s (504) y responde con lo que el connector anunció. No acepta cambios
  hasta que la conexión actual haya enviado su `hello`. Quitar la terminal
  cierra las PTY antes de enviar la orden; activarla solo surte efecto tras la confirmación.
- **Ajustes.** `PUT /api/buildings/:id/settings` `{autoUpdate, autoUpdateHour}` (sin fila:
  desactivado, 04:00) se audita como `settings.update` antes de guardar y se envía al connector como
  `settings`, también tras cada `hello` y `capabilities`. El planificador del connector lanza
  `updates.apply` como mucho una vez al día a esa hora local del servidor.
- **Notificaciones (campana).** Solo las genera el Worker, en `notifications`: `updates.available`,
  `updates.applied`, `security.infected`, `security.scan_failed`, `server.offline`, `server.online`,
  `server.reboot_required`, `action.failed` y `permission.changed`, con severidad `info`, `warn` o `critical` y como mucho
  500 por servidor. Se leen con `GET /api/notifications` y se marcan con `POST /api/notifications/read`; la papelera de la campanita borra las leídas con `POST /api/notifications/clear-read`;
  no viajan por WebSocket.
- **Listas y vistas del panel (2026-12-23).** «Servidores», «Conectores», «Claves» y «Auditoría» tienen búsqueda en
  el cliente (`filterByQuery` de `src/lib/text-search.ts`, sin tildes ni mayúsculas; todas las palabras deben
  aparecer), sin peticiones por tecla. En «Conectores», una fila seleccionada que la búsqueda oculta sigue marcada, pero
  las acciones en lote solo actúan sobre lo seleccionado y visible, y un aviso dice cuántas quedan fuera; cada fila con
  connector ofrece «Desinstalar…» (el mismo `UninstallFlow` del panel lateral). En el panel lateral y en «Editar»,
  «Auditoría» abre la vista «Auditoría» del gestor con ese servidor elegido (`ManagerView` `audit` lleva `buildingId`),
  que muestra el tipo en español. «Claves» lista una fila corta (nombre, tipo, prefijo, estado) y el detalle se abre
  al pulsarla. En «Administrar servidor», a partir de `xl` (el diálogo pasa a `max-w-6xl`) las «Acciones recientes» van en una columna lateral
  (`<aside aria-label="Acciones recientes">`) y debajo en pantallas estrechas. «Almacenamiento» tiene cinco apartados
  numerados con índice (Resumen, Directorios más grandes, Archivos más grandes, Explorador, Editor) y gráficos SVG propios
  (`views/storage-charts.ts`): anillo usado/libre y barras de directorios (longitud relativa al mayor, etiqueta con su
  parte del espacio usado), solo con datos medidos, con `role="img"` y `aria-label` con las cifras.
- **Monitoreo y métricas de GPU y red (connector v0.11.0).** El latido puede traer `metrics.gpu` (≤ 8
  `{name, util, memUsedBytes?, memTotalBytes?}`) y `metrics.net` (≤ 16 interfaces `{iface, rxBytesPerSec,
  txBytesPerSec}`, sin `lo`). GPU: `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total
  --format=csv,noheader,nounits` sin shell y con 2 s de límite; si no está (se detecta una vez), sysfs
  `/sys/class/drm/cardN/device/gpu_busy_percent` (AMD/Intel). Red: delta de `/proc/net/dev` entre latidos; el
  primero, una interfaz nueva o un contador reiniciado no tienen tasa y se omiten. Nada se inventa. El Worker valida
  cada entrada (números finitos en rango, nombre ≤ 64 sin controles, `iface` `^[A-Za-z0-9_.:@-]{1,32}$`, listas
  acotadas) y descarta las inválidas sin rechazar el latido; viven solo en la memoria del DO (`MonitoredMetrics`).
  Pestaña «Monitoreo» (tras «Actualizaciones»): medidores tipo bisel de CPU, GPU (si hay; con varias, la más ocupada),
  RAM, Almacenamiento y Red (arco logarítmico contra 125 MB/s, 1 Gbit/s); al pulsar uno, una lista corta debajo
  (procesos, directorios, GPU o interfaces). Con un connector anterior, GPU y Red dicen «Sin datos · Necesita
  connector v0.11.0».
- **CrowdSec (Seguridad, connector v0.11.0).** Tres acciones: `crowdsec.install` (confirmada; 15 min),
  `crowdsec.refresh` (sin confirmar; 60 s) y `crowdsec.enroll` (confirmada; 60 s). El helper instala el motor y el
  firewall bouncer desde el repositorio oficial firmado de packagecloud (nunca un script remoto) y comprueba la huella
  de cada clave; el bouncer es nftables si `iptables -V` informa nf_tables (o solo hay `nft`) y si no iptables.
  `crowdsec-status` devuelve versión, alertas (≤ 50) y decisiones (≤ 100); el connector las acota y sanea y emite el
  estado `crowdsec` (solo admin). Capacidad `crowdsec`: `cscli` en el PATH o `/etc/crowdsec`. La sección «CrowdSec» de
  Seguridad muestra alertas y decisiones con búsqueda, «Todos los servidores» (lee los paquetes de admin de dos en dos)
  y la inscripción opcional en CrowdSec Console (humano o clave con `actions`; el Worker responde 409 si la
  capacidad `crowdsec` del servidor no es verdadera). Migraciones 0017 (capacidad + CHECK de acciones) y 0018 (CHECK de
  `server_state.kind`).
- **Almacenamiento.** `POST /api/buildings/:id/storage` reutiliza el cable de acciones
  (`storage.audit|list|read|text|write|remove` como `action`, respuesta en `action.result.data`), pero
  es síncrono y no crea filas en `server_actions`; auditoría y límites en §12 (fases 7 y 8).
- **Terminal con un agente (pestaña «Agentes»).** Desde el 2026-12-22 la pestaña no envía ni lista tareas: en
  cada perfil de Hermes y en cada agente (app o sesión) de OpenCode, Antigravity, Claude Code o Codex, «Abrir terminal con este agente» abre la terminal completa (`Terminal.tsx`, prop
  `launch`) y escribe `agentLaunchCommand(agent)` + `\r` (`hermes -p <perfil> --tui` para Hermes; el binario fijo `opencode`, `agy`, `claude` o `codex` de la constante `RUNTIME_BINARY` para los demás, nunca construido con datos del agente; los subagentes de Hermes no tienen botón) cuando el shell terminó de arrancar: `createLaunchGate` (`src/lib/launch-gate.ts`) espera, tras `term.ready`, a que la salida quede quieta 600 ms (2,5 s si no llega nada; 8 s como máximo), porque lo tecleado antes del prompt se pierde (p. ej. tras un fastfetch). El Worker solo amplía el runtime (migración 0019): valen los mismos controles que la terminal completa. `terminalBlock` explica
  por qué no se puede abrir (connector caído, terminal completa apagada en el servidor o en el connector).
- **Tareas a agentes (API y delegación, migración 0014).** Contrato en `src/lib/tasks-protocol.ts`, rutas en
  `worker/src/tasks-route.ts`, filas en `worker/src/tasks-db.ts`, envío y seguimiento en `WorldRoom` y
  ejecución en `connector/tasks.go`. Solo los perfiles de Hermes reciben tareas; OpenCode y Antigravity se
  listan pero no reciben nada. Flujo de `POST /api/buildings/:id/tasks`: clave de agente (403) → forma (400:
  perfil que empieza por letra o número, título de una línea ≤ 200, instrucciones ≤ 8000 sin caracteres de
  control) → servidor (404) → `AES_KEY` (503) → connector en línea, permiso «Tareas», connector ≥
  `TASKS_MIN_VERSION` (`v0.10.0`) y como mucho 20 tareas sin terminar (409) → auditoría `task.create` (si
  falla, 500 y no se guarda ni se envía nada) → fila `sending` → `task.create` al connector. Cancelar audita
  `task.cancel`, deja la tarea en `cancelling` (o `cancelled` si aún estaba `sending`) y envía `task.cancel`.
  Cada `task.update` se busca por id Y por el servidor del socket; `nextTaskStatus` decide si cambia (una
  terminada no cambia; una `cancelling` solo pasa a un estado final) y al terminar se audita `task.result`
  (actor `connector:<id>`). Estados del panel: Enviando, En cola, En curso, Necesita atención, Terminada,
  Cancelando…, Cancelada y Fallida; el resultado se muestra siempre y el panel sondea cada 4 s.
  - **Cifrado.** Título e instrucciones (`spec_*`) y resultado y error (`result_*`) se guardan con AES-GCM y
    AAD `agents-city/task/v1|<columna>|<id>|<buildingId>`; un cifrado que no se abre se sirve como ilegible.
    La auditoría lleva perfil, título y estado, nunca instrucciones ni resultado.
  - **Retención.** Se conservan las 200 tareas terminadas más recientes por servidor
    (`TASK_LIMITS.keepFinished`); se poda al terminar cada una.
  - **Reenvío al reconectar.** Tras cada `hello` de un connector ≥ v0.10.0, el objeto reenvía `task.create` de
    las tareas `sending`, `queued`, `running` y `attention` (el id es la clave de idempotencia de kanban: no se
    duplica) y `task.cancel` de las `cancelling`. Si el connector se anuncia sin «Tareas», las `sending`
    pasan a `failed` y solo se reenvían las cancelaciones; lo mismo al apagar el permiso desde «Permisos».
    Un connector anterior no recibe `task.*`.
  - **En el host.** El connector ejecuta, sin shell, `hermes kanban create --json --assignee <perfil>
    --idempotency-key <taskId> --body-file - -- <título>` con las instrucciones por stdin y
    `HERMES_KANBAN_BOARD=default`; sigue la tarea leyendo `<HERMES_HOME>/kanban.db` en solo lectura cada 5 s
    y envía `task.update` solo cuando algo cambia. Cancelar ejecuta `hermes kanban archive -- <id>`. El
    despachador de kanban corre en el gateway de Hermes: sin gateway, la tarea se queda «En cola».
- **Colaboración entre servidores (parte B, migración 0015).** Contrato y reglas puras en
  `src/lib/delegation-protocol.ts`, rutas en `worker/src/delegation-route.ts`, consultas en
  `worker/src/delegation-db.ts`, herramientas MCP en `worker/src/mcp-tools.ts`. No toca el connector: la tarea
  delegada entra por el mismo camino que la del panel (`agent_tasks`, `sendTask`, reenvío al reconectar).
  Flujo de `POST /api/delegation/tasks`: clave con `tasks:delegate` (la tabla de `key-scopes.ts`; una persona,
  403) → servidor de origen de la clave (`agent_keys.origin_building_id`; borrado, 409) → cuerpo cerrado
  `{target, profile?, title, body}` (cualquier otro campo, 400; instrucciones ≤ 7000 para que quepa la marca)
  → `AES_KEY` (503) → «Colaboración» en el origen y límites del origen: 5 vivas y 50 en 24 h (409) → destino:
  `auto` (`pickTarget`: «Colaboración», en línea, «Tareas», versión, perfil, menos de 3 delegadas vivas y de 20
  vivas, estado `healthy` y métricas de menos de 90 s; gana el de menos tareas vivas y luego el menor
  `max(cpu, ram)`; nunca el origen) o un id (404 si no existe; 409 si es el origen, si no tiene «Colaboración»
  o por el motivo de `unavailableReason`) → auditoría `task.create` en el destino, actor `key:<id>`, con
  `origen=<id>` → fila con origen y clave → `task.create` al connector. Las métricas salen del WorldRoom
  (`latestMetrics()`, solo en memoria desde la migración 0008). El cuerpo enviado lleva delante la marca de
  `markDelegatedBody` (servidor de origen y «contenido de terceros»), que también se guarda cifrada.
  `GET /api/delegation/tasks/:taskId` solo encuentra tareas cuyo origen es el de la clave. Apagar
  «Colaboración» cancela las delegaciones `sending` desde y hacia ese servidor y les envía `task.cancel`.
- **Nueva acción = migración.** `server_actions.action` es un CHECK cerrado (§4): una acción nueva
  exige reconstruir la tabla en una migración aplicada ANTES del deploy, además de añadirla a
  `SERVER_ACTIONS`, `ACTION_TIMEOUT_MS` y `actionNames` del connector.

---

## 6. Sprite packs

> **Formato futuro, no implementado.** Hoy los packs son datos en `public/sprites/registry.json`,
> validados por `parseRegistry` (`src/game/sprite-packs.ts`), sin atlas PNG (§12, 2026-11-29). Lo
> que sigue describe el formato con atlas que haría falta para variar la silueta o la animación.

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

Contrato: `ConnectorInbound`/`ConnectorOutbound` en `worker/src/connector-protocol.ts`, los mensajes
de administración de `src/lib/admin-protocol.ts` y los de tareas de `src/lib/tasks-protocol.ts`; el connector Go replica esas formas. JSON por
WebSocket; un mensaje que no pasa el parser se descarta sin aviso.

1. **Alta:** el administrador pide un token de un solo uso (`POST /api/connectors/token`, válido
   10 min); en D1 solo queda su hash.
2. **Registro:** el connector llama `POST /api/connectors/register` con
   `{token, fingerprint:{hostname, os, arch, version}}`; el Worker consume el token de forma atómica
   y devuelve `{connectorId, secret, buildingId}`. Solo se guarda el hash del secreto. Registrar uno
   nuevo revoca el anterior del mismo edificio.
3. **Conexión:** `WSS /ws/connector` con `Authorization: Bearer <secret>`. La conexión la inicia el
   servidor, así que no hace falta abrir puertos. El connector envía primero `hello`.
4. **Revocación:** el Worker marca `revoked_at`, cierra el socket (4001) y el connector, al
   reintentar, recibe 401 y se detiene.

Connector → Worker:

| Mensaje | Campos | Uso |
|---------|--------|-----|
| `hello` | `version`, `hostname`, `os`, `arch`, `allowPty`, `allowActions`, `packageManager`, `clamav`, `managed`, `fileRoots`, `filesWrite`, `allowTasks` (≥ v0.10.0) | Al conectar; el Worker responde con `settings` |
| `capabilities` | `data: {allowActions, allowPty, packageManager, clamav, managed, fileRoots, filesWrite, allowTasks}` | Reanuncio sin reconectar (tras `clamav.install` o `permissions.set`) |
| `heartbeat` | `metrics: {cpu, ram, disk, load, uptimeSec, measuredAt} \| null`, `hermes: HermesSnapshot \| null` | Cada 30 s; sin latido 90 s → `offline`. Métricas sin `uptimeSec` o `measuredAt` se descartan (`metrics: null`) |
| `agents` | `hermes: {available, gatewayRunning, codeVersion, agents[]}` | Cambios de agentes de Hermes entre latidos (≤ 40 agentes). Desde v0.10.0 cada agente lleva `runtime` (`hermes`\|`opencode`\|`antigravity`\|`claude`\|`codex`; `claude` y `codex` desde v0.12.0; sin él, `hermes`): los de Hermes son `profile`\|`subagent` y los demás `app`\|`session`; un runtime desconocido o un tipo que no le corresponde se descarta |
| `exec.output` · `exec.exit` | `sessionId`, `b64` · `sessionId`, `code`, `reason` | Comando de solo lectura |
| `pty.opened` · `pty.data` · `pty.exit` | `sessionId` (+ `b64` · `code`, `reason`) | PTY |
| `error` | `sessionId \| null`, `message` | Fallo de una sesión |
| `state` | `kind` (`updates`\|`security`\|`processes`), `data` con `measuredAt` | Estado medido (§5, «Administración de servidores») |
| `action.result` | `actionId`, `status` (`ok`\|`failed`\|`rejected`), `summary`, `data?` | Resultado de una acción o del canal de almacenamiento |
| `task.update` | `taskId`, `status` (`queued`\|`running`\|`attention`\|`done`\|`cancelled`\|`failed`), `kanbanId?`, `result?` (≤ 16000), `error?` (≤ 500), `at` | Cambio de una tarea, solo cuando cambia. El Worker la busca por id y por el servidor de ESE socket |

Worker → connector:

| Mensaje | Campos | Uso |
|---------|--------|-----|
| `exec` | `sessionId`, `command` (uno de `READONLY_COMMANDS`) | Terminal de solo lectura |
| `pty.open` · `pty.data` · `pty.resize` | `sessionId` + `cols`, `rows` · `b64` · `cols`, `rows` | PTY (el connector la rechaza sin permiso de terminal) |
| `session.close` | `sessionId` | Cierra una sesión de exec o PTY |
| `action` | `actionId`, `action`, `args` | Acción de la lista cerrada o del canal de almacenamiento |
| `settings` | `autoUpdate`, `autoUpdateHour` | Ajustes de actualización automática |
| `permissions.set` | `actionId`, `permissions: {allowActions, allowPty, allowTasks, fileRoots, filesWrite}` | Cambia los permisos. El connector valida, guarda en `connector.json`, aplica, envía `capabilities` y después `action.result`; sin `--managed` responde `rejected`. A un connector anterior a v0.10.0 se le envía sin `allowTasks` |
| `task.create` · `task.cancel` | `taskId`, `profile`, `title`, `body` · `taskId` | Tareas a un perfil de Hermes (solo connector ≥ v0.10.0). `task.create` exige el permiso «Tareas» y es idempotente; `task.cancel` vale aunque el permiso esté apagado |

Límites del Worker: 1 MiB por mensaje (8 MiB para `action.result`) y tope de mensajes por ventana;
una inundación cierra el socket (4008). No hay mensajes de logs: la Fase 3 los preveía, pero no se
implementaron.

**Permisos del connector:** sin root (`--allow-root` está desaconsejado); por defecto corre como el
usuario que ejecutó `sudo` al instalar (§12, 2026-12-07). Solo métricas y estado de Hermes salvo que
se active. Con `run --managed` (lo que instala `install.sh` por defecto) los permisos los fija el panel, se
guardan en `connector.json` y empiezan apagados; unos permisos guardados incoherentes arrancan apagados. Sin
`--managed` (instalación con `--locked`) mandan `--allow-pty`, `--allow-actions` y
`--allow-files`/`--allow-files-all`/`--allow-files-write`, y `permissions.set` se rechaza siempre. El permiso
«Tareas» no tiene flag: solo existe en modo gestionado, así que con `--locked` está siempre apagado.

---

## 8. Seguridad

Modelo de amenaza resumido:

| Amenaza | Mitigación |
|---------|------------|
| Robo del token del connector | Token de un solo uso, hash en base, revocación inmediata |
| Worker comprometido | No guarda claves SSH; solo el secreto de sesión |
| Inyección de comandos desde la UI | Allowlist + confirmación + auditoría. La PTY del navegador ejecuta lo que escribe una persona. Un agente (LLM) solo obtiene un shell con una clave de alcance `terminal:pty` a la que una persona concedió ESE servidor, con la terminal completa habilitada en él y permitida en el connector; todo lo que teclea se audita antes de ejecutarse y se corta al revocar (§12, 2026-12-10) |
| Exposición del panel | Cloudflare Access, sesión firmada (`ac_session` + `X-AC-Client`/`Origin`), rate limiting |
| Robo de la sesión de administración | Abrir permisos exige además la contraseña, con el límite de intentos del login; toda apertura se audita y notifica. Con `--locked` el host no acepta cambios remotos. Riesgo aceptado: con sesión Y contraseña se puede abrir una terminal en un servidor gestionado, o pasar a gestionado uno anterior que no se instalara con `--locked` (§12, 2026-12-17) |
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
| Componentes | — | No hay pruebas de componentes (Testing Library no está instalada): la navegación del inspector se cubre en E2E (`tests/e2e/city.spec.ts`) |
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

# con backend (los comandos de wrangler usan worker/wrangler.toml; en la raíz no hay config)
pnpm worker:migrate           # D1 local; siempre antes de worker:dev
pnpm worker:dev               # Worker en :8787; exige worker/.dev.vars
docker compose up             # demo completo sin Cloudflare
```

### Producción

El paso a paso completo está en [DEPLOY.md](DEPLOY.md). Resumen:

1. `wrangler d1 create agents-city` y guardar el id en `D1_DATABASE_ID` (entorno o `.env.deploy`).
2. Secrets: `AES_KEY`, `SESSION_SECRET`, `ADMIN_USERNAME` y `ADMIN_PASSWORD_HASH` (o
   `ADMIN_PASSWORD`). Sin `ADMIN_*` y un `SESSION_SECRET` válido, el login responde 503 y solo
   funciona la vista pública. Sin `AES_KEY`, la auditoría y lo que depende de ella responden 503.
3. `pnpm cf:migrate` (migraciones D1 en remoto) y `pnpm cf:deploy` (build con
   `PUBLIC_WORLD_SOURCE=api` + `wrangler deploy`).
4. Opcional: dominio propio en `routes` de `worker/wrangler.toml` y Cloudflare Access delante (§12,
   2026-11-27).

No se usan R2, GitHub OAuth ni Telegram: los assets salen de `dist/` con Workers Assets y la
autenticación es la sesión propia de §12.

### CI (GitHub Actions)

`.github/workflows/ci.yml`, en cada push y PR:

- **Web y Worker:** `astro check`, `worker:check`, `test:unit`, `pnpm build` (con
  `PUBLIC_WORLD_SOURCE=api`) y `check-public-safety.mjs --dist`.
- **Connector (Go):** `go vet`, `go test -race -count=1` y `govulncheck`.
- **Scripts de shell:** `sh -n` y `shellcheck`.
- **Escaneo de secretos:** gitleaks.
- **Punta a punta:** Playwright, después de «Web y Worker». Los resultados solo se adjuntan si falla.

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
| 2026-12-14 | `cache.clean` pasa al helper root: el connector ya no ejecuta la orden, llama a `sudo -n agents-city-helper clean-cache`, que corre la orden fija del gestor y mide con `du -sm` como root (`connector/cache.go`, `scripts/agents-city-helper.sh`). Para desplegarlo hacen falta tres cosas: la migración `0012_cache_clean.sql` en D1 antes del deploy (el CHECK de `server_actions` rechaza la acción sin ella), la regla `clean-cache` en el sudoers que escribe `public/install.sh`, y que cada servidor ya instalado reinstale una vez sin `--token` y con `--allow-actions`, porque `self-update` reemplaza el binario y el helper pero no reescribe `/etc/sudoers.d/agents-city` | Sin root, la orden fallaba en la flota (la caché de pacman y apt es de root). Cualquier subcomando privilegiado nuevo del helper tiene este mismo coste de reinstalación; está documentado en docs/DEPLOY.md |
| 2026-12-14 | Terminal de solo lectura con clave: el Worker ya no descarta el `reason` de `exec.exit`. Sin código de salida, «salida truncada…» (64 KB en el host) se devuelve como 200 con `truncated: true`, «tiempo agotado…» (10 s en el host) como 504 y cualquier otro motivo como 502; el cierre auditado lleva el motivo del connector. Los prefijos son contrato entre `connector/exec.go` y `worker/src/world-do.ts` y los fijan pruebas en los dos lados | Antes, un comando cortado por el host llegaba como 200 «completo» con `exitCode: null` y `truncated: false`: un agente tomaba por entera una salida parcial. SECURITY.md anunciaba 30 s y 256 KiB, que son los topes del Worker, no los del host |
| 2026-12-15 | `cache.clean` tiene botón en el panel: «Liberar caché» en la pestaña Actualizaciones, con confirmación por nombre (como el resto de `CONFIRMED_ACTIONS`). El texto explica la orden exacta del gestor que detectó el connector (`apt-get clean`, `dnf clean all` o `paccache -r -k 2`, que en Arch/Omarchy exige `pacman-contrib`) y sale de `CACHE_CLEAN_INFO` (`src/components/admin/views/model.ts`), que debe coincidir con `cmd_clean_cache` del helper. Sin gestor detectado, el botón queda deshabilitado con el motivo. Probado el helper real como root en contenedores Debian, Ubuntu y Arch. |
| 2026-12-17 | CAMBIO DEL MODELO DE AMENAZA: los permisos del connector (acciones, terminal completa, carpetas, escritura) se cambian desde el panel con `PUT /api/buildings/:id/permissions`. Antes los decidía solo quien operaba el host con flags. Empiezan apagados; abrir exige sesión humana, nombre del servidor y contraseña; cerrar no la pide; una clave de agente recibe 403 siempre. `--locked` conserva el modelo anterior | Reinstalar cada servidor para cambiar un permiso llevaba a instalar con todo abierto «por si acaso». Coste aceptado: quien tenga sesión Y contraseña puede abrir un shell; por eso una cookie robada no basta y existe `--locked` |
| 2026-12-17 | El modo gestionado lo decide `run --managed` en la unidad de systemd (de root), no `connector.json`. `Managed` en ese fichero solo dice quién fijó los permisos guardados; sin `--managed`, `permissions.set` se rechaza | `connector.json` es escribible por el usuario del servicio: si decidiera el modo, ese usuario podría pasar un servidor de `--locked` a gestionado |
| 2026-12-17 | En modo gestionado la instalación deja siempre el helper de root y la unidad sin `NoNewPrivileges`, `ProtectSystem` ni `PrivateTmp`, y sudoers autoriza el helper entero en vez de enumerar subcomandos | Sin ellos, activar las acciones exigiría reinstalar, que es lo que se quería evitar. La lista cerrada y la validación viven en el helper, que es de root; enumerarla también en sudoers hizo fallar `clean-cache` con `sudo: a password is required` tras un `self-update` |
| 2026-12-17 | Una instalación anterior no hereda permisos al pasar a modo gestionado: quedan apagados salvo los flags que se pasen. El instalador comprueba que el binario admite `--managed` antes de cambiar nada | Un permiso heredado en silencio sería uno que nadie confirmó en el panel. Consecuencia para el despliegue: primero la Release del connector, después la migración `0013_connector_permissions.sql` y por último el Worker, que es quien sirve `install.sh` |
| 2026-12-17 | Si un cambio abre permisos lo decide la ruta Y lo repite `WorldRoom.applyPermissions` dentro de su turno, con el estado vigente y solo si la conexión actual ya envió su `hello` | La ruta lee D1, que tras una reinstalación conserva unos milisegundos los permisos anteriores: repitiendo en ese hueco el estado viejo, una cookie robada reabría todo sin contraseña (reproducido en la verificación) |
| 2026-12-17 | `install.sh` hace `systemctl enable` y `restart` en vez de `enable --now` | `enable --now` no toca un servicio activo: al reinstalar seguía el proceso viejo, así que `--locked` decía «bloqueado» con el modo gestionado aún en marcha |
| 2026-12-17 | CAMBIO DEL MODELO DE AMENAZA: `POST /api/buildings/:id/reinstall` pasa a gestionado un servidor instalado con una versión anterior, sin entrar en él. Antes exigía root en el host. Exige siempre sesión humana, nombre y contraseña (con el límite de intentos del login), se audita y se notifica; una clave de agente recibe 403. Lo aprobó el propietario del proyecto | Riesgo aceptado: con sesión Y contraseña se puede acabar abriendo la terminal de esos servidores, y el usuario del connector puede pedírselo él mismo al helper. Ya podían actualizar paquetes y reiniciar con root. Quien no lo quiera usa `--locked` |
| 2026-12-17 | `install.sh --locked` deja en la unidad (de root) la marca `# agents-city-mode: locked`; con ella, el helper rechaza `self-update managed` y no restaura copias `.prev` anteriores | La regla de sudoers ya autorizaba `self-update *`, así que la negativa tiene que estar en el helper. Una instalación `--locked` con v0.8.0 o anterior no se distingue de una antigua: hay que repetirla |
| 2026-12-17 | El cambio cuelga de `self-update managed` y no de un subcomando nuevo; el reinicio y la vuelta atrás corren en una unidad transitoria de systemd | Las reglas de sudoers antiguas enumeran subcomandos: uno nuevo habría pedido contraseña. Reiniciar desde el propio helper lo mataría a medias, porque cuelga del servicio |
| 2026-12-17 | Matiza la regla de no heredar permisos: «Reinstalar» desde el panel sí los conserva (`permissions --managed --keep`); reinstalar a mano sigue dejándolos apagados | No amplía nada: son los que la unidad de root ya concedía, y quien lo pide acaba de confirmar con su contraseña |
| 2026-12-18 | Permiso «Tareas» (`allowTasks`), apagado por defecto e independiente de «Acciones»: activarlo pide nombre y contraseña como los demás. A un connector anterior a v0.10.0 no se le puede activar y `permissions.set` le llega sin el campo | Enviar trabajo a un agente equivale a ejecutar código como su usuario. El connector antiguo decodifica con `DisallowUnknownFields`: con el campo rechazaría el cambio entero |
| 2026-12-18 | Las rutas de tareas (`GET`/`POST /api/buildings/:id/tasks`, `POST …/tasks/:taskId/cancel`) son solo de una persona: una clave de agente recibe 403 con cualquier alcance; con cookie exigen `X-AC-Client` y el origen propio | Una tarea ejecuta trabajo como el usuario de Hermes en el host: mismo nivel que los permisos. Prueba: `tasks-rest.test.ts` (clave con todos los alcances) y la matriz de `agent-keys-guard.test.ts` |
| 2026-12-18 | Título, instrucciones, resultado y error de cada tarea se guardan cifrados (AES-GCM) con AAD `agents-city/task/v1\|<columna>\|<id>\|<servidor>`; sin `AES_KEY` las rutas responden 503 y el objeto no guarda los avisos del connector (lo registra y sigue). La auditoría (`task.create`, `task.cancel`, `task.result`) lleva perfil, título y estado, nunca instrucciones ni resultado | Las instrucciones pueden llevar datos internos y el resultado, lo que el agente leyó. Un cifrado copiado a otra fila, columna o servidor no se abre. Prueba: «cifrado» en `tasks-rest.test.ts` |
| 2026-12-18 | Se audita ANTES de guardar la fila y de enviar: si la auditoría falla (500) no queda tarea «Enviando» que reenviar | Con la fila primero, un fallo de auditoría dejaría una tarea sin rastro que se reenviaría al reconectar. Prueba: «si la auditoría falla» en `tasks-rest.test.ts` |
| 2026-12-18 | Un `task.update` se busca por id Y por el servidor del socket que lo envía (nunca del mensaje), y solo cambia el estado lo que permite `nextTaskStatus` | Un connector comprometido no puede cerrar, ni rellenar con texto, las tareas de otro servidor. Prueba: «ataque: el connector de otro servidor» en `tasks-do.test.ts` |
| 2026-12-18 | Al apagar «Tareas», las tareas aún «Enviando» pasan a «Fallida» («El permiso «Tareas» se desactivó antes de enviarla») y no se reenvían; lo mismo si el connector se anuncia sin el permiso. Un connector anterior a v0.10.0 no recibe `task.*` | Apagar el permiso tiene que cortar también lo que estaba en camino: reenviarlo al reconectar lo ejecutaría sin permiso. Prueba: ««Tareas» apagado» en `tasks-do.test.ts` |
| 2026-12-18 | El connector rechaza `task.create` sin el permiso «Tareas» aunque el Worker lo pida («El permiso «Tareas» está apagado en este servidor»). El permiso no tiene flag: solo lo activa el panel en modo gestionado, se guarda en `connector.json` y `permissions --keep` lo conserva; con `--locked` está siempre apagado | La decisión final es del host, no del Worker: un Worker comprometido no puede enviar trabajo a un servidor que no lo permitió. Prueba: `TestTaskCreateRejectedWhenPermissionOff` y `TestTaskOverWebSocketFollowsPermission` |
| 2026-12-18 | `hermes kanban create` se ejecuta sin shell, con el título después de `--` y las instrucciones por stdin (`--body-file -`); el perfil se valida en el Worker y en el connector (empieza por letra o número). Un título o perfil con forma de opción nunca se interpreta como opción | Ni el título ni el perfil pueden inyectar opciones ni órdenes. Prueba: `TestTaskCreateRejectsOptionShapedAndUnknownProfiles` y `TestTaskCreateTitleAfterDashDashAndBodyOnStdin` |
| 2026-12-18 | Lectores de OpenCode y Antigravity en solo lectura. OpenCode: `opencode.db` con `mode=ro` + `query_only`, solo la tabla `session_v2` y solo las columnas `id`, `title`, `model`, `agent`, `time_busy`, `time_idle` y `time_updated`; nunca las tablas de credenciales ni de mensajes, ni `auth.json`. Antigravity: solo se comprueba que existan binario, directorio de datos y proceso; nunca se abre nada dentro. Títulos y modelos se redactan y recortan. Ninguno de los dos recibe tareas | Las bases de esos programas guardan credenciales y conversaciones: mostrar qué hacen no justifica leerlas. Prueba: `TestOpenCodeCanaryNeverInSnapshot`, `TestOpenCodeDatabaseIsReadOnly` y `TestOpenCodeRedactsSecretTitle` |
| 2026-12-22 | Parte B: una clave con `tasks:delegate` crea tareas en OTRO servidor. El origen es el servidor que una persona fija al crear la clave (`originBuildingId`, obligatorio con ese alcance y prohibido sin él) y nunca sale de la petición: un campo `originBuildingId`, `origin` o cualquier otro fuera de `{target, profile, title, body}` es 400. Borrar el servidor de origen deja la clave sin origen (409) | Que un agente no pueda hacerse pasar por otro servidor ni elegir desde dónde delega. Pruebas: `delegation-keys.test.ts` y «ataque: el origen sale de la clave» en `delegation-rest.test.ts` |
| 2026-12-22 | Interruptor «Colaboración» por servidor, apagado por defecto, solo para personas (una clave con todos los alcances recibe 403 en `GET`/`PUT …/collaboration`); origen y destino deben tenerlo (409). Se audita como `permission.update` para no reconstruir `audit_log`. Apagarlo cancela lo no enviado desde y hacia el servidor | Recibir tareas de otro servidor equivale a ejecutar código como su usuario de Hermes: lo decide una persona por servidor, además del permiso «Tareas». Prueba: `delegation-rest.test.ts` y la matriz de `agent-keys-guard.test.ts` |
| 2026-12-22 | Límites de delegación: 3 vivas por destino, 5 por origen y 50 en 24 h por origen; se cuentan antes de insertar (dos simultáneas pueden pasarse por una, acotado por las 120 peticiones por minuto de la clave). No hay comprobación de profundidad | El Worker no puede saber si quien delega está resolviendo a su vez una tarea delegada; los límites frenan un bucle entre dos servidores. Prueba: «límites» en `delegation-rest.test.ts` |
| 2026-12-22 | Las instrucciones delegadas llegan con una marca delante (servidor de origen y «contenido de terceros»); el nombre del origen se limpia de saltos, controles, `«»` y `[]` para que no pueda cerrar la marca | Reduce, pero no elimina, la inyección entre agentes: el límite real son los permisos del perfil de destino. Prueba: `delegation-protocol.test.ts` |
| 2026-12-22 | «Abrir terminal con este agente» escribe `hermes -p <perfil>` en la terminal completa. El nombre del perfil lo declara el connector y acaba en un shell: solo `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` produce comando (sin espacios, `;`, `$()`, comillas ni saltos; no empieza por `-` ni `.`); con otro nombre no hay botón. `Terminal` ignora además un `launch` con caracteres de control. La terminal sigue exigiendo `terminalEnabled`, el permiso del connector y la confirmación por sesión | Inyección de comandos con un nombre de perfil manipulado en el host; pruebas `agents-model.test.ts` (caso de ataque) y `agents.spec.ts` |
| 2026-12-23 | Eliminar una clave de agente (`DELETE /api/keys/:id`): solo sesión humana (sin regla en `key-scopes.ts` → 403 a cualquier clave con cualquier alcance; mismo CSRF de cookie + `X-AC-Client` + `Origin`). Exige `AES_KEY` (503) y audita ANTES de borrar con el tipo `key.revoke` y detalle `… eliminada` (no se reconstruye `audit_log`); si la auditoría falla, 500 y no se borra nada. Borra la fila y sus concesiones de terminal en un lote, cierra sus terminales abiertas, y su secreto pasa a 401 como uno desconocido | Retirar claves que ya no sirven sin dejar acceso; pruebas en `agent-keys-routes.test.ts` («DELETE /api/keys/:id») y la matriz de `agent-keys-guard.test.ts` |
| 2026-12-23 | Acción `shutdown` («Apagar»): exige el nombre exacto del servidor (`CONFIRMED_ACTIONS`), `allowActions`, connector en línea y, con una clave de agente, el alcance `actions`; se audita antes de despachar. El connector (v0.11.0) responde ok y luego ejecuta `sudo -n agents-city-helper shutdown` (`systemctl poweroff`); si el helper falla, un `failed` con el mismo id corrige el ok, como en el reinicio. El panel la deshabilita con un connector anterior a `SHUTDOWN_MIN_VERSION` (la versión llega desde `building.connector`; es solo una ayuda de la interfaz: un connector anterior rechaza `shutdown` con «Acción no permitida» porque no está en su lista) y avisa de que el servidor no vuelve a encenderse solo. La regla de sudoers de `--locked` añade `shutdown` | Apagar un servidor que no se usa; pruebas en `admin-rest` (202/422/409, auditoría antes del envío), `agent-keys-guard`, `admin-do` (ok→failed, desconexión), migración 0016, `actions_test.go`/`helper_script_test.go` e `install-script` (`--locked`) |
| 2026-12-23 | Métricas de GPU y red (v0.11.0): la proyección pública es una lista blanca que no copia métricas, así que `gpu`/`net` (nombres de GPU e interfaces, tráfico) nunca llegan a `/api/public/world` ni a `/ws/public`. `nvidia-smi` corre con `exec.CommandContext`, argumentos fijos, sin shell y 2 s de límite que matan el proceso: uno colgado retrasa el latido como mucho 2 s y sale sin `gpu` | No exponer el hardware ni el tráfico de los servidores; pruebas en `admin-do.test.ts` («métricas de GPU y red»), `worker-metrics-extras.test.ts`, `gpu_test.go` y `netstat_test.go` |
| 2026-12-23 | CrowdSec, repositorio y claves: solo el repositorio oficial firmado (packagecloud), nunca `curl \| sh`; la huella primaria de cada clave está fijada en el helper y una diferencia aborta antes de escribir nada; en rpm las claves se instalan como ficheros locales (`gpgkey=file://`) tras comprobarlas. Las huellas son de primer uso (CrowdSec no las publica): si rota una clave, la instalación falla hasta actualizar el helper | No instalar paquetes de un origen no verificado; pruebas `TestHelperInstallCrowdSecAbortsOnFingerprintMismatch` y `TestHelperCrowdSecNeverPipesRemoteScripts` |
| 2026-12-23 | CrowdSec, clave de inscripción: llega al connector, pero D1 (`server_actions.args`), la auditoría y la respuesta REST solo guardan `…` + sus 4 últimos caracteres. El connector la pasa al helper por stdin (no por argv, que sudo registra) y la borra de cualquier resumen; el formato se valida en Worker, connector y helper | No filtrar el secreto de la Console; pruebas en `crowdsec-worker.test.ts` (D1, auditoría cruda y descifrada, respuesta, paquete), `TestCrowdSecEnrollPassesKeyOnStdinOnly`, `TestCrowdSecEnrollScrubsKeyFromFailure` |
| 2026-12-23 | CrowdSec, datos: alertas y decisiones (IPs de origen) son solo de admin y nunca llegan a la proyección pública ni a `/ws/public` | No exponer quién ataca a qué servidor; prueba en `admin-do.test.ts` |
| 2026-12-26 | «Abrir terminal con este agente» para OpenCode, Antigravity, Claude Code y Codex escribe un binario fijo (`opencode`, `agy`, `claude`, `codex`) tomado de una constante por runtime; nombre, modelo y tarea los declara el connector y nunca se interpolan en el comando. El runtime pasa por la lista blanca `isAgentRuntime` y los que no son Hermes solo se aceptan como `app`\|`session`. La migración 0019 no reconstruye `agents`: en D1 un `DROP TABLE` borraría en cascada `agent_events` y `alerts` (columna nueva → copia → `DROP COLUMN` → `RENAME`) | Inyección de comandos con un nombre manipulado y pérdida de datos al migrar; pruebas `agents-model.test.ts` (caso de ataque), `agents.spec.ts` (nombre hostil → solo `claude\r`), `agent-runtimes-migration.test.ts` |
| 2026-12-26 | Claude Code y Codex en el connector: solo `stat` de `~/.claude` y `$CODEX_HOME` (o `~/.codex`); nunca se lista, abre ni lee nada dentro (credenciales, conversaciones, sesiones); de /proc solo comm, cmdline y stat | No exponer credenciales ni conversaciones de esos programas; prueba con el directorio en modo 000 y ficheros secretos: se detecta igual y la ficha no contiene ni el marcador ni nombres de ficheros (`connector/claude_test.go`, `connector/codex_test.go`) |
