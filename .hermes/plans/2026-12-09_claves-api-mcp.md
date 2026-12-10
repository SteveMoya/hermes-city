# Plan — Claves de API y de MCP para agentes (fase 10, T24)

Estado: **aprobado e implementado** (2026-12-10, tres entregas). Decisión posterior del usuario: la escritura y el borrado de archivos van en un alcance propio, `files:write`.

## Petición (literal)

> Crear sistema de gestion de API Key y MCP Key, asi hacer que agentes puedan manejar los servidores,
> ver estados de estos, realizar acciones y acceder a las terminales completas de los servidores,

## Estado actual verificado (commit `5162b6c`)

- Solo existe el rol «admin total» por cookie de 12 h (`worker/src/auth.ts:41-56,93-104`). Una cabecera
  `Authorization` no concede nada y un test lo afirma a propósito (`tests/unit/auth-routes.test.ts:345`).
- Las mutaciones exigen `X-AC-Client: web` + Origin propio (`worker/src/auth.ts:125-128`); el único
  limitador es el de login (`worker/src/login-limiter.ts`).
- El patrón de credencial del connector es reutilizable: 32 bytes aleatorios, solo SHA-256 en D1,
  Bearer, `revoked_at` (`worker/src/connectors.ts:153-186`, `worker/src/crypto.ts:35-46`).
- «Terminal completa» hoy es la PTY con triple opt-in: `terminalEnabled` + `confirm:true` +
  `--allow-pty` en el host (`worker/src/terminal.ts:31-35`, `connector/pty.go:98-99`). `confirm` es un
  booleano: no prueba que haya una persona.
- El modelo de amenaza dice «el PTY ejecuta lo que el usuario escribe, nunca el LLM»
  (`docs/IMPLEMENTATION.md:371`, `SECURITY.md:20`). **Dar PTY a una clave de agente lo contradice** y
  obliga a reescribir esa sección con pruebas de ataque.
- Una credencial con rutas de gestión podría habilitarse la PTY ella misma
  (`PATCH /api/buildings/:id/terminal`, `worker/src/index.ts:392`).
- No hay servidor MCP ni SDK en dependencias. El connector no tiene «ejecutar comando arbitrario y
  devolver salida»: solo la lista de 10 comandos o la PTY por flujo (`connector/exec.go:66`).
- `audit_log.kind` es un CHECK cerrado (`worker/migrations/0007_admin_actions.sql:71-75`): tipos de
  auditoría nuevos obligan a reconstruir la tabla.
- Mapa completo con citas: `odd/briefs/t24-api-mcp-keys-map.report.md`.

## Diseño propuesto

**Credencial.** Una sola tabla `agent_keys` (migración `0011`) con `kind` = `api` | `mcp`: mismo guard y
mismo formato, pero se listan y revocan por separado. Se guarda solo el hash SHA-256, un prefijo
visible para identificarla, `scopes`, `building_ids` (opcional), `expires_at`, `revoked_at`,
`last_used_at`, `created_by`. El secreto se muestra una única vez al crearla.

**Alcances por clave** (tabla ruta → alcance, falla cerrado; una ruta sin alcance asignado no es
accesible con clave):

| Alcance | Permite |
|---|---|
| `read` | estado del mundo, administración de un servidor, procesos, notificaciones |
| `actions` | `POST /api/buildings/:id/actions` (las confirmadas siguen exigiendo el nombre del servidor) y almacenamiento |
| `terminal:readonly` | los 10 comandos de la lista, en petición/respuesta |
| `terminal:pty` | terminal completa, solo en servidores donde una persona la activó para esa clave |
| `audit` | leer el registro de auditoría |

**Lo que una clave nunca puede hacer**, tenga los alcances que tenga: crear, editar o revocar claves;
emitir o revocar tokens de connector; activar la PTY de un servidor; crear o borrar servidores. Eso
queda solo para la sesión humana.

**Límites.** Caducidad obligatoria (90 días por defecto, máximo 365) y revocación inmediata que
cierra sus sockets. Restricción opcional por servidor, aplicada a acciones y terminal (las lecturas
globales no se filtran en v1). Límite de peticiones por clave en memoria del Durable Object (sin
gastar escrituras de D1). Las claves no usan `X-AC-Client`/Origin: se autentican solo por Bearer y
una petición con Bearer y `Origin` de navegador se rechaza.

**Auditoría.** Actor `key:<id>` en todo lo que ya se audita, más alta, revocación y Bearer fallido
como tipos nuevos (reconstruye el CHECK en la `0011`). Sin `AES_KEY`, las rutas auditadas siguen
respondiendo 503.

**MCP.** `POST /mcp` en el mismo Worker (Streamable HTTP, JSON sin SSE, sin estado, JSON-RPC a mano:
sin dependencia nueva). Herramientas: `get_world`, `get_server_admin`, `list_processes`, `run_action`,
`get_action`, `storage_*`, `list_notifications`, `get_audit`, `readonly_exec`, y para la terminal
completa `pty_open` / `pty_write` / `pty_read` / `pty_close` sobre una sesión que el Durable Object
mantiene y cuya salida acumula. Así no hay que cambiar ni republicar el connector.

**Interfaz.** Botón «Claves» en la barra de administración y vista nueva en `ServerManager`: lista
(tipo, prefijo, alcances, servidores, caduca, último uso), crear, revocar, y por servidor el
interruptor «permitir terminal completa a esta clave».

## Entregas

1. **Claves + REST** (alto riesgo: seguridad). Migración, repositorio, guard Bearer con alcances,
   límite de peticiones, auditoría, vista de gestión. Pruebas: matriz ruta × alcance × credencial,
   clave caducada/revocada, intento de escalada (clave que crea claves o activa PTY), Bearer + Origin.
2. **MCP: lectura y acciones.** Endpoint y herramientas sin terminal; documentación de conexión para
   Hermes, Claude Code, Codex y Antigravity.
3. **Terminal para claves** (alto riesgo: seguridad). `readonly_exec` y PTY por herramientas;
   reescritura del modelo de amenaza en `docs/IMPLEMENTATION.md §12` y `SECURITY.md`; pruebas de
   ataque (PTY sin activación humana, clave de otro servidor, sesión tras revocar).

Cada entrega lleva verificador independiente antes de integrarse. Estimación: ~1.500–2.000 líneas en
total, pruebas incluidas.

## Decisiones tomadas por defecto (di si cambias alguna)

1. Un mecanismo, dos tipos visibles (`api` / `mcp`).
2. Alcances finos en vez de «clave = admin total».
3. Restricción por servidor solo para acciones y terminal.
4. Caducidad obligatoria.
5. **PTY para claves: sí**, con alcance propio, activación humana por servidor y `--allow-pty` en el
   host. Es lo que pides con «terminales completas», y es el punto que cambia el modelo de amenaza:
   quien obtenga esa clave tiene un shell en ese servidor hasta que caduque o se revoque.
6. Sin primitiva nueva en el connector; la PTY por MCP va con sesión en el Durable Object.
7. Límite de peticiones en memoria.
8. Auditoría completa de la gestión de claves.

## Riesgos

- Una clave con `terminal:pty` filtrada equivale a acceso de shell. Mitigación: caducidad corta
  recomendada para ese alcance (7 días), activación por servidor, revocación con cierre de sesión.
- Plan gratuito: cada llamada es 1 petición + 1 lectura de D1; cada Enter auditado es 1 escritura
  (`docs/FREE-PLAN.md`). Un agente en bucle puede agotar la cuota diaria; el límite por clave lo acota.
- La entrega 1 toca `AdminBar.tsx`, `ServerManager.tsx` y `CityView.tsx`, que la fase 10 acaba de
  cambiar: se hace después de integrar esas ramas.
