# Servidor MCP de agents.city

agents.city expone un servidor [MCP](https://modelcontextprotocol.io) para que un agente (Hermes,
Claude Code, Codex, Antigravity…) consulte el estado de los servidores y ejecute acciones sin sesión
de navegador. Es el mismo Worker que sirve la API: no hay nada más que desplegar.

- **Dirección:** `https://<tu-dominio>/mcp`
- **Transporte:** Streamable HTTP, sin estado y con respuesta JSON. Solo `POST`; `GET` y `DELETE`
  responden `405` (no hay flujo SSE ni sesión, así que no se emite `Mcp-Session-Id`).
- **Protocolo:** revisión `2025-11-25`; en `initialize` también se aceptan `2025-06-18` y `2025-03-26`.
- **Métodos:** `initialize`, `notifications/initialized`, `ping`, `tools/list` y `tools/call`. No hay
  recursos ni prompts. Los lotes JSON-RPC se rechazan.
- **Credencial:** `Authorization: Bearer` con una **clave de tipo MCP**. No hay OAuth.

## 1. Crear la clave

En el panel: **Claves → Nueva clave → tipo MCP**. Elige los alcances, los servidores (o todos) y la
caducidad. El secreto (`ack_mcp_…`) se muestra **una sola vez**; guárdalo en el gestor de secretos del
cliente. Si se pierde o se filtra, revoca la clave y crea otra.

Reglas que conviene conocer:

- Una clave MCP **solo** vale en `/mcp`; una clave de API **solo** en `/api/…`. Cruzarlas da `403`.
- La cookie de sesión del panel no sirve en `/mcp`: sin la cabecera `Authorization` la respuesta es `401`.
- Una petición con cabecera `Origin` (un navegador) se rechaza con `403`: no hay CORS.
- Si hay Cloudflare Access delante del panel, `/mcp` necesita una política *Bypass* (como las rutas del
  connector): el agente no puede pasar el inicio de sesión de Access.

## 2. Alcances y herramientas

`tools/list` devuelve solo las herramientas que los alcances de la clave permiten. Cada herramienta
hace exactamente lo mismo que su ruta REST: misma validación, misma restricción por servidor y misma
auditoría (actor `key:<id>`).

| Herramienta | Alcance | Ruta REST equivalente | Qué hace |
|---|---|---|---|
| `get_world` | `read` | `GET /api/world` | Servidores, pisos, agentes, métricas y alertas |
| `get_server_admin` | `read` | `GET /api/buildings/:id/admin` | Capacidades, ajustes, último estado y acciones recientes |
| `list_processes` | `read` | `POST /api/buildings/:id/actions` (`proc.list`) + `GET …/admin` | Lista actual de procesos |
| `get_action` | `read` | `GET /api/buildings/:id/actions/:actionId` | Estado y resumen de una acción |
| `list_notifications` | `read` | `GET /api/notifications` | Notificaciones del panel |
| `storage_audit` | `read` | `POST /api/buildings/:id/storage` (`audit`) | Uso de disco y directorios permitidos |
| `storage_list` | `read` | `POST /api/buildings/:id/storage` (`list`) | Contenido de un directorio |
| `run_action` | `actions` | `POST /api/buildings/:id/actions` | Acción de la lista cerrada (actualizar, reiniciar, señal a un proceso…) |
| `storage_read` | `actions` | `POST /api/buildings/:id/storage` (`read`) | Descarga un fichero (base64) |
| `storage_text` | `actions` | `POST /api/buildings/:id/storage` (`text`) | Lee un fichero de texto |
| `storage_write` | `files:write` | `POST /api/buildings/:id/storage` (`write`) | Crea o reemplaza un fichero |
| `storage_remove` | `files:write` | `POST /api/buildings/:id/storage` (`remove`) | Borra ficheros o carpetas (definitivo) |
| `get_audit` | `audit` | `GET /api/audit` | Registro de auditoría |
| `readonly_exec` | `terminal:readonly` | `POST /api/buildings/:id/terminal/exec` | Un comando de diagnóstico de la lista cerrada |
| `pty_open` | `terminal:pty` | `POST /api/buildings/:id/terminal/sessions` | Abre un shell y devuelve `sessionId` |
| `pty_write` | `terminal:pty` | `POST …/terminal/sessions/:sessionId/input` | Teclea en el shell |
| `pty_read` | `terminal:pty` | `GET …/terminal/sessions/:sessionId/output` | Lee la salida desde un cursor |
| `pty_close` | `terminal:pty` | `POST …/terminal/sessions/:sessionId/close` | Cierra el shell |
| `list_delegation_targets` | `tasks:delegate` | `GET /api/delegation/targets` | Servidores con «Colaboración» a los que delegar, sus perfiles y su carga |
| `delegate_task` | `tasks:delegate` | `POST /api/delegation/tasks` | Encarga una tarea a un perfil de Hermes de otro servidor (`target` = id o `auto`) |
| `get_delegated_task` | `tasks:delegate` | `GET /api/delegation/tasks/:taskId` | Estado y resultado de una tarea delegada por esta clave |

### Terminal

**Solo lectura (`readonly_exec`).** Ejecuta uno de los comandos de la lista cerrada (los mismos de la
terminal web de solo lectura; `tools/list` los enumera en el esquema), sin argumentos propios, y
devuelve `{command, output, truncated, exitCode}`. Basta con que el connector esté en línea. El
connector corta a los 10 s o a los 64 KB de salida: un recorte llega con `truncated: true` (y
`exitCode: null`); un tiempo agotado responde 504 y cualquier otro fallo del host sin código, 502.

**Completa (`pty_*`).** El alcance `terminal:pty` no basta. Para que `pty_open` funcione:

1. una persona tiene que permitir la terminal completa de esa clave **en ese servidor** (lista de
   claves del panel, servidor a servidor);
2. el servidor tiene que tener la terminal completa habilitada;
3. el connector de ese servidor tiene que permitirla: pestaña **Permisos** del panel o, si se instaló con
   `--locked`, el flag `--allow-pty`;
4. si la clave está limitada a ciertos servidores, tiene que ser uno de ellos.

Ningún argumento sustituye a ese permiso: las herramientas no tienen `confirm`. Una sesión solo la ve
la clave que la abrió. Límites: 2 sesiones abiertas por clave, 16 KB por `pty_write`, 64 KiB por
`pty_read` (se conservan los últimos 256 KiB de salida), cierre automático a los 10 min sin entrada o
a los 60 min. Todo lo que se teclea queda auditado antes de llegar al shell; la salida no se audita.
Revocar la clave, retirar el permiso, deshabilitar la terminal del servidor o que la clave caduque
cierran la sesión al momento.

Flujo abrir → escribir → leer → cerrar (`params` de cada `tools/call`):

```json
{"name": "pty_open", "arguments": {"serverId": "vps-demo"}}
```

Devuelve `{"sessionId": "<uuid>", "cols": 120, "rows": 32, "cursor": 0, "idleTimeoutSec": 600, "maxSessionSec": 3600}`.

```json
{"name": "pty_write", "arguments": {"serverId": "vps-demo", "sessionId": "<uuid>", "input": "df -h\r"}}
```

`input` se teclea tal cual; `\r` es Enter. Devuelve `{"accepted": 6}`.

```json
{"name": "pty_read", "arguments": {"serverId": "vps-demo", "sessionId": "<uuid>", "cursor": 0, "waitMs": 5000}}
```

Devuelve `{"output": "…", "cursor": 812, "dropped": false, "closed": false, "exitCode": null, "reason": null}`.
Vuelve a llamar con el `cursor` devuelto hasta tener lo que buscas; `waitMs` espera a que haya salida nueva.

```json
{"name": "pty_close", "arguments": {"serverId": "vps-demo", "sessionId": "<uuid>"}}
```

Cierra siempre la sesión al terminar. Errores habituales de `pty_open`: `Error 403` (falta el permiso
de una persona para ese servidor), `Error 409` (terminal completa deshabilitada, connector fuera de
línea o sin permiso de terminal, o ya hay 2 sesiones abiertas) y `Error 504` (el servidor no respondió).

Detalles de uso:

- **Confirmación.** `updates.apply`, `reboot`, `proc.signal`, `connector.update`, `clamav.install` y
  `cache.clean` (en `run_action`), `storage_write` y `storage_remove` exigen `confirm` con el
  **nombre exacto** del servidor (el campo `name` de `get_world`, no su `id`). No hay atajo ni
  valor por defecto.
- **Acciones asíncronas.** `run_action` devuelve la acción registrada; su resultado se consulta con
  `get_action`. Solo puede haber una acción en curso por servidor.
- **Restricción por servidor.** Una clave limitada a ciertos servidores recibe un error en los demás;
  en `get_audit` debe indicar `serverId`. Las lecturas globales (`get_world`, `list_notifications`) no
  se filtran.
- **Errores.** Un fallo de la herramienta llega como resultado con `isError: true` y un mensaje en
  español (`Error 422: …`, `Argumentos no válidos: …`). Una herramienta inexistente o fuera de los
  alcances de la clave es un error JSON-RPC `-32602`.
- **Salida.** JSON compacto en un bloque `text`; además en `structuredContent` cuando el resultado es
  un objeto y la cabecera HTTP `MCP-Protocol-Version` es `2025-06-18` o posterior. Cuenta la cabecera,
  no la versión negociada en `initialize`: sin ella se asume `2025-03-26` y no se emite.

### Delegar en otros servidores

Con `tasks:delegate` un agente de un servidor encarga trabajo a un perfil de Hermes de **otro** servidor, para
no saturar una sola máquina. La clave se crea **vinculada a su servidor de origen** (campo «Servidor de
origen» del alta, `originBuildingId` en la API): las tareas salen siempre de ahí y ningún argumento lo cambia.

Requisitos:

- **«Colaboración»** activa en el origen y en el destino (pestaña «Agentes», un interruptor por servidor,
  apagado por defecto). Apagarla rechaza delegaciones nuevas desde y hacia ese servidor y cancela las que
  aún no llegaron al connector; las que ya corren terminan.
- En el destino, lo mismo que una tarea enviada desde el panel: connector v0.10.0 o posterior en línea, el
  permiso «Tareas», el perfil pedido y el gateway de Hermes en marcha.

`target: "auto"` elige entre los servidores con «Colaboración» que cumplen lo anterior, están sanos y tienen
métricas de menos de 90 s: gana el que tenga menos tareas sin terminar y, si empatan, el de menor
`max(cpu, ram)`. Nunca elige el origen. Si no hay ninguno, el error explica el motivo de cada servidor.

Las instrucciones llegan al agente de destino precedidas de una marca que dice de qué servidor vienen y que
son contenido de terceros. Eso reduce el riesgo de inyección, pero no lo elimina: el límite real son los
permisos del perfil de destino. La tarea llega al `hermes kanban` del destino; la pestaña «Agentes» ya no lista
tareas (abre una terminal con el agente).

**Trabajo programado.** El reloj sigue siendo `hermes cron` en el servidor de origen; lo que cambia es el
prompt del trabajo, que pide delegar. El planificador de Hermes añade a cada trabajo los servidores MCP
habilitados (salvo los marcados `no_mcp`), así que basta con tener agents.city configurado como en «Hermes»
(§4) con esta clave. Por ejemplo:

```bash
hermes cron create "0 3 * * *" --name informe-nocturno \
  "Usa la herramienta delegate_task de agents.city con target auto, título «Informe nocturno» e
   instrucciones: revisa los registros de nginx de las últimas 24 h y resume los errores 5xx.
   Después consulta get_delegated_task cada minuto hasta que termine y resume su resultado."
```

Los trabajos que ya existen no se reparten solos: edita los que quieras mover con
`hermes cron edit <job_id> --prompt "…"`.

## 3. Límites

- **120 peticiones por minuto y clave.** Por encima, `429` con `Retry-After`. Una llamada a una
  herramienta cuenta una vez. El contador vive en memoria de cada instancia del Worker: frena a un
  agente en bucle, no es una cuota exacta.
- **64 KB por petición.** Con `storage_write` eso son unos 45 KB de contenido. Para ficheros mayores
  usa el panel o la ruta REST con una clave de API (hasta 4 MiB).
- **Delegación.** Como mucho 3 tareas delegadas sin terminar por destino, 5 por origen y 50 al día por
  origen (`409` con el motivo); instrucciones de hasta 7000 caracteres. Los límites se cuentan antes de
  guardar: dos delegaciones simultáneas pueden pasarse por una. Son los que frenan un bucle entre dos
  servidores que se delegan mutuamente.
- **Plan gratuito de Cloudflare.** Cada petición MCP es una petición al Worker y una lectura de D1
  para comprobar la clave. Además escriben en D1: las lecturas de contenido (una fila de auditoría),
  `run_action` (la acción, su actualización y su auditoría), `readonly_exec` (tres filas: apertura,
  comando y cierre), `pty_open`/`pty_close` y cada línea de `pty_write`, y `last_used_at` de la clave
  como mucho cada 10 min. El plan gratuito admite 100 000 peticiones y 100 000 escrituras al día: un
  agente que sostuviera 120 peticiones por minuto agotaría las peticiones en unas 14 horas, y antes
  las escrituras si usa terminal o acciones. Ver [FREE-PLAN.md](FREE-PLAN.md).
- Sin `AES_KEY` en el Worker no hay auditoría: las herramientas auditadas responden `Error 503`.

## 4. Conectar un cliente

En todos los ejemplos, sustituye `<tu-dominio>` y `ack_mcp_<tu-clave>` por los tuyos. No guardes la
clave en un repositorio.

### Hermes

`~/.hermes/config.yaml` ([referencia](https://hermes-agent.nousresearch.com/docs/reference/mcp-config-reference)):

```yaml
mcp_servers:
  agents_city:
    url: "https://<tu-dominio>/mcp"
    headers:
      Authorization: "Bearer ack_mcp_<tu-clave>"
```

Reinicia Hermes; las herramientas aparecen con el prefijo del servidor.

### Claude Code

Con la CLI ([referencia](https://code.claude.com/docs/en/mcp)):

```bash
claude mcp add --transport http agents-city https://<tu-dominio>/mcp \
  --header "Authorization: Bearer ack_mcp_<tu-clave>"
```

O en `.mcp.json`, leyendo la clave de una variable de entorno. El campo `type` es obligatorio:

```json
{
  "mcpServers": {
    "agents-city": {
      "type": "http",
      "url": "https://<tu-dominio>/mcp",
      "headers": { "Authorization": "Bearer ${AGENTS_CITY_MCP_KEY}" }
    }
  }
}
```

Comprueba la conexión con `claude mcp list` o `/mcp`.

### Codex

`~/.codex/config.toml` ([referencia](https://developers.openai.com/codex/mcp)). La clave se lee de una
variable de entorno:

```toml
[mcp_servers.agents_city]
url = "https://<tu-dominio>/mcp"
bearer_token_env_var = "AGENTS_CITY_MCP_KEY"
```

Equivalente con la CLI: `codex mcp add agents_city --url https://<tu-dominio>/mcp --bearer-token-env-var AGENTS_CITY_MCP_KEY`.

### Antigravity

`~/.gemini/config/mcp_config.json` ([referencia](https://antigravity.google/docs/mcp)):

```json
{
  "mcpServers": {
    "agents-city": {
      "serverUrl": "https://<tu-dominio>/mcp",
      "headers": { "Authorization": "Bearer ack_mcp_<tu-clave>" }
    }
  }
}
```

Los cuatro formatos se contrastaron con la documentación oficial enlazada el 2026-12-09. **Sin
verificar:** ninguno se probó contra un cliente real en esta entrega; el endpoint se probó con
peticiones JSON-RPC directas.

## 5. Probar a mano

```bash
export AGENTS_CITY_MCP_KEY="ack_mcp_<tu-clave>"
curl -s https://<tu-dominio>/mcp \
  -H "Authorization: Bearer $AGENTS_CITY_MCP_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Respuestas habituales: `400` (JSON no válido, lote JSON-RPC, falta `method` o
`MCP-Protocol-Version` no admitida), `401` (falta la clave, es desconocida, caducó o se revocó),
`403` (clave de API, o petición con `Origin`; con una clave inválida gana el `401`), `405` (método
distinto de `POST`), `413` (más de 64 KB), `415` (`Content-Type` distinto de `application/json`),
`429` (límite) y `503` (la base no responde al comprobar la clave).

## 6. Seguridad

El modelo completo está en [IMPLEMENTATION.md](IMPLEMENTATION.md) §12 y en [SECURITY.md](../SECURITY.md).
En resumen: una clave MCP no puede hacer por MCP nada que una clave de API con los mismos alcances no
pueda hacer por REST, y nunca puede gestionar claves, emitir tokens de connector, crear o borrar
servidores, habilitar la terminal de un servidor, concederse la terminal completa ni abrir un
WebSocket. Tampoco ve, envía ni cancela las tareas a agentes de la pestaña «Agentes»: esas rutas son
solo de una persona (`403` con cualquier alcance). La única forma de que una clave cree una tarea es
`delegate_task`, con el alcance `tasks:delegate`, desde el servidor de origen que una persona fijó al crear
la clave y hacia un servidor con «Colaboración» activa; no puede encender «Colaboración» ni elegir otro
origen, y solo consulta las tareas que delegó desde su origen. Una clave con `terminal:pty` y el permiso de una persona en un servidor **es un shell en ese
servidor** hasta que caduque o se revoque: dale caducidad corta (7 días recomendados). Escribir y borrar ficheros tiene alcance propio,
`files:write` (`actions` solo lee contenido): en un servidor cuyo connector permite escribir ficheros,
`storage_write` equivale en la práctica a poder ejecutar código allí como el usuario del servicio.
Concede `files:write` con el mismo cuidado que un acceso de shell.
