# Política de seguridad

agents.city muestra el estado de servidores y agentes y permite abrir una terminal en ellos, así
que la seguridad es parte del producto.

## Cómo reportar una vulnerabilidad

**No abras un issue público.** Usa los avisos de seguridad privados de GitHub
(*Security → Report a vulnerability*) en este repositorio. Incluye los pasos para reproducirlo, la
versión o el commit y el impacto que ves. Responderé lo antes posible y coordinaremos la
publicación del arreglo.

## Alcance

Interesa especialmente lo que permita, sin ser administrador:

- leer datos que no sean la proyección pública (`/api/public/world`, `/ws/public`);
- entrar como administrador, saltarse el límite de intentos o reutilizar una sesión cerrada;
- ejecutar acciones de administración (CSRF, rutas codificadas, cabeceras falsificadas);
- abrir o usar la terminal, o ejecutar comandos sin que queden auditados;
- suplantar o secuestrar un connector;
- con una clave de agente: salirse de sus alcances o de sus servidores, gestionar claves (crear,
  listar, revocar, concederse la terminal completa), habilitar la PTY de un servidor, abrir un
  WebSocket, o seguir usándola después de revocarla o de que caduque.

## Modelo de seguridad (resumen)

- Vista pública = proyección por lista blanca construida en el servidor, con ids opacos.
- Administrador = cookie firmada de 12 h (`HttpOnly`, `Secure`, `SameSite=Strict`), cabecera
  `X-AC-Client` y comprobación de `Origin` en toda mutación; cerrar sesión la invalida en el servidor.
- Límite de 5 intentos de login por IP cada 15 min, reservado de forma atómica.
- Claves de agente (API y MCP) = `Authorization: Bearer`, nunca cookie. El secreto se muestra una vez
  y en la base solo queda su SHA-256. Cada clave lleva alcances de una lista cerrada, caducidad
  obligatoria y, si se quiere, una lista de servidores. Solo abre las rutas de una lista blanca (lo
  demás, 403) y nunca puede gestionar claves, connectors o servidores, habilitar la PTY ni abrir un
  WebSocket. Una petición con clave se evalúa solo como clave (no cae a la sesión), se rechaza si
  lleva `Origin` y, si la base no responde, se deniega. Crear, revocar y rechazar quedan auditados.
- Escribir y borrar archivos exige el alcance propio `files:write`; `actions` solo ejecuta acciones de
  la lista cerrada y lee contenido. En un host con `--allow-files-write`, `files:write` equivale a
  ejecutar código como el usuario del servicio: concédelo como concederías un shell. Una clave creada
  antes de existir este alcance no lo gana: pierde la escritura hasta que se emita otra.
- Terminal de solo lectura con clave (alcance `terminal:readonly`, solo claves de API por ahora):
  `POST /api/buildings/:id/terminal/exec` ejecuta UN comando exacto de la lista cerrada y devuelve su
  salida (30 s y 256 KiB como máximo). Mismas condiciones que la terminal web de solo lectura
  (connector en línea; no exige la terminal completa habilitada ni `--allow-pty`) y misma auditoría,
  con actor `key:<id>`: apertura, comando y cierre; un comando fuera de la lista queda anotado como
  rechazado y nunca llega al servidor. Sin `AES_KEY` responde 503. La terminal completa (PTY) sigue
  sin estar disponible para ninguna clave, y `/ws/terminal` y `/ws/world` siguen cerrados a toda clave.
- Cada tipo de clave vale en una sola superficie: las de API en `/api/…` y las de MCP en `/mcp`
  (`docs/MCP.md`); cruzarlas responde 403. `/mcp` solo acepta `Authorization: Bearer`: ni la cookie de
  sesión, ni el modo de desarrollo, ni Access lo autentican. Las herramientas MCP pasan por la misma
  lista blanca, la misma validación y la misma auditoría que las rutas REST; no añaden permisos.
- El connector solo abre conexiones salientes; cada comando de la terminal se audita (cifrado
  AES-GCM) **antes** de ejecutarse.
- Los secretos solo viven en secretos de Wrangler; ningún valor de cuenta está en el repositorio.

Limitaciones conocidas (documentadas en `docs/IMPLEMENTATION.md`, §12): el límite por IP no frena un
ataque distribuido, `CF-Connecting-IP` solo es fiable detrás de Cloudflare, un comando lanzado con
atajos del shell sin Enter (por ejemplo `Ctrl-X Ctrl-E`) se audita al siguiente Enter, y el límite de
peticiones por clave de agente se cuenta en memoria (por instancia del Worker), así que no es una
cuota exacta.

## Versiones con soporte

Solo la rama principal.
