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
  listar, revocar, eliminar, concederse la terminal completa), habilitar la PTY de un servidor, abrir un
  WebSocket, o seguir usándola después de revocarla o de que caduque;
- con una clave de agente y la terminal: abrir un shell sin las cinco condiciones de abajo, usar la
  sesión de otra clave, ejecutar algo que no quede auditado antes de ejecutarse, o conservar un shell
  abierto después de la revocación.

## Modelo de seguridad (resumen)

- Vista pública = proyección por lista blanca construida en el servidor, con ids opacos.
- Administrador = cookie firmada de 12 h (`HttpOnly`, `Secure`, `SameSite=Strict`), cabecera
  `X-AC-Client` y comprobación de `Origin` en toda mutación; cerrar sesión la invalida en el servidor.
- Límite de 5 intentos de login por IP cada 15 min, reservado de forma atómica.
- Claves de agente (API y MCP) = `Authorization: Bearer`, nunca cookie. El secreto se muestra una vez
  y en la base solo quedan su SHA-256 y un prefijo visible de 14 caracteres (`ack_mcp_`/`ack_api_` + 6
  del secreto) para reconocerla en el panel. Cada clave lleva alcances de una lista cerrada, caducidad
  obligatoria y, si se quiere, una lista de servidores. Solo abre las rutas de una lista blanca (lo
  demás, 403) y nunca puede gestionar claves, connectors o servidores, habilitar la PTY ni abrir un
  WebSocket. Una petición con clave se evalúa solo como clave (no cae a la sesión), se rechaza si
  lleva `Origin` y, si la base no responde, se deniega. Crear y revocar quedan auditados (la auditoría
  de la revocación es de mejor esfuerzo: si falla, la revocación sigue en pie). Eliminar una clave, en cambio,
  audita antes de borrar: sin `AES_KEY` responde 503 y, si la auditoría falla, no se borra nada. Los rechazos se auditan
  con tope (uno por clave y motivo por minuto; diez por minuto en total para secretos desconocidos);
  un Bearer mal formado, un `429` y una base caída no se auditan.
- Escribir y borrar archivos exige el alcance propio `files:write`; `actions` solo ejecuta acciones de
  la lista cerrada y lee contenido. En un servidor con la escritura de ficheros activada, `files:write` equivale a
  ejecutar código como el usuario del servicio: concédelo como concederías un shell. Una clave creada
  antes de existir este alcance no lo gana: pierde la escritura hasta que se emita otra.
- Terminal de solo lectura con clave (alcance `terminal:readonly`; ruta
  `POST /api/buildings/:id/terminal/exec` o herramienta MCP `readonly_exec`): UN comando exacto de la
  lista cerrada. El connector corta el comando a los 10 s o a los 64 KB de salida: un recorte se
  devuelve con `truncated: true` y un tiempo agotado responde 504, nunca como un resultado completo
  (el Worker espera además un máximo de 30 s y 256 KiB). Mismas condiciones que la terminal web de solo lectura
  (connector en línea; no exige la terminal completa habilitada) y misma auditoría,
  con actor `key:<id>`. Un comando fuera de la lista nunca llega al servidor: por REST queda anotado
  como rechazado; por MCP lo corta antes el esquema de la herramienta y no deja fila. Sin `AES_KEY`
  responde 503.
- **Terminal completa con clave: quién puede dar un shell a un agente.** La regla anterior («la PTY
  ejecuta lo que escribe una persona, nunca un LLM») ya no describe el sistema. La nueva es: un agente
  solo tiene un shell donde una persona se lo concedió, servidor a servidor. Para abrir una sesión
  (`POST /api/buildings/:id/terminal/sessions` o `pty_open`) deben cumplirse a la vez, comprobadas en
  el servidor en el momento de abrir:
  1. la clave está vigente y tiene el alcance `terminal:pty`;
  2. un administrador concedió la terminal de ESE servidor a ESA clave (queda auditado);
  3. el servidor está dentro de los servidores de la clave, si los tiene limitados;
  4. el servidor tiene la terminal completa habilitada, igual que para una persona;
  5. el connector está en línea y tiene permitida la terminal completa: en un servidor gestionado la
     activa una persona en la pestaña «Permisos»; con `--locked`, quien opera el host con `--allow-pty`.

  Una clave no puede concederse la terminal, habilitar la del servidor ni aportar un `confirm`: ningún
  campo de la petición suple la concesión (un campo extra es un 400). Cada sesión pertenece a la clave
  que la abrió; otra clave no puede escribirla, leerla ni cerrarla, ni distinguirla de una que no
  existe. Máximo 2 sesiones por clave, 10 min sin entrada, 60 min de duración y 16 KB por mensaje.
- Qué queda auditado de esa terminal (actor `key:<id>`, cifrado AES-GCM): la apertura, cada línea
  tecleada **antes** de reenviarla al shell, lo tecleado sin Enter al cerrar, y el cierre con su motivo.
  Se audita la entrada, **no la salida**. El secreto de la clave nunca aparece.
- Cómo se revoca: revocar la clave, retirar la concesión de ese servidor, deshabilitar la terminal
  completa del servidor o la caducidad de la clave **cierran las sesiones abiertas** (el shell termina en
  el host), además de impedir abrir otras. El cierre es de mejor esfuerzo: si el aviso al objeto falla,
  la clave ya no autentica, cada escritura vuelve a comprobar la concesión y el host cierra el shell a
  los 10 min sin entrada.
- Riesgo aceptado: quien obtenga una clave con la terminal concedida tiene un shell en ese servidor,
  como el usuario del servicio, hasta que la clave caduque o se revoque. Trátala como una credencial de
  acceso remoto: caducidad corta (se recomiendan 7 días), limitada a los servidores imprescindibles, y
  revócala en cuanto deje de hacer falta. `/ws/terminal` y `/ws/world` siguen cerrados a toda clave.
- Cada tipo de clave vale en una sola superficie: las de API en `/api/…` y las de MCP en `/mcp`
  (`docs/MCP.md`); cruzarlas responde 403. `/mcp` solo acepta `Authorization: Bearer`: ni la cookie de
  sesión, ni el modo de desarrollo, ni Access lo autentican. Las herramientas MCP pasan por la misma
  lista blanca, la misma validación y la misma auditoría que las rutas REST; no añaden permisos.
- **Terminal con un agente (pestaña «Agentes»).** «Abrir terminal con este agente» es la terminal completa
  de siempre (terminal completa activa en el servidor y en el connector, más la confirmación de cada
  sesión) que, al abrirse, escribe `hermes -p <perfil>`. El nombre del perfil lo declara el connector: solo
  uno de letras ASCII, dígitos, `_`, `.` y `-` (sin empezar por `-` ni `.`, hasta 64) produce el comando;
  cualquier otro no ofrece el botón, y la terminal ignora un comando con caracteres de control.
- **Tareas a agentes (API y delegación).** Enviar una tarea a un perfil de Hermes equivale a ejecutar
  código como el usuario del servicio: el agente actúa en el host con sus herramientas. Por eso exige el
  permiso «Tareas» del connector, apagado por defecto, que solo una persona activa en la pestaña
  «Permisos» con el nombre del servidor y su contraseña; no tiene flag de instalación y con `--locked`
  queda siempre apagado. El connector rechaza la tarea sin ese permiso aunque el Worker la envíe. Las
  rutas de tareas son solo de una persona: una clave de agente recibe 403 con cualquier alcance.
  Título, instrucciones y resultado se guardan cifrados (AES-GCM; sin `AES_KEY`, 503) y la auditoría
  (`task.create`, `task.cancel`, `task.result`) no lleva instrucciones ni resultado. Un connector solo
  puede actualizar las tareas de su propio servidor. OpenCode y Antigravity solo se muestran: sus datos
  se leen en solo lectura y nunca se abren sus credenciales ni sus conversaciones.
- **Colaboración entre servidores.** Una clave con `tasks:delegate` crea tareas en otro servidor, así que
  equivale a ejecutar código allí como el usuario del servicio del destino. Por eso: el origen es el
  servidor que una persona fijó al crear la clave (nunca un campo de la petición); origen y destino
  necesitan el interruptor «Colaboración», apagado por defecto y que solo una persona cambia; el destino
  necesita además el permiso «Tareas». Las instrucciones llegan marcadas como contenido de terceros, lo
  que reduce pero no elimina la inyección: el límite real son los permisos del perfil de destino. Límites
  de 3 delegaciones vivas por destino, 5 por origen y 50 al día por origen frenan un bucle entre dos
  servidores. Cada delegación queda auditada en el destino (`task.create`, actor `key:<id>`, con el origen).
- El connector solo abre conexiones salientes; cada comando de la terminal se audita (cifrado
  AES-GCM) **antes** de ejecutarse.
- Los secretos solo viven en secretos de Wrangler; ningún valor de cuenta está en el repositorio.
- Instalar CrowdSec añade un repositorio de terceros (packagecloud/CrowdSec) cuyas huellas de clave están
  fijadas en el helper. Inscribirse en CrowdSec Console es opcional y envía alertas y metadatos a CrowdSec; la
  clave de inscripción nunca se guarda en claro.

Limitaciones conocidas (documentadas en `docs/IMPLEMENTATION.md`, §12): el límite por IP no frena un
ataque distribuido, `CF-Connecting-IP` solo es fiable detrás de Cloudflare, un comando lanzado con
atajos del shell sin Enter (por ejemplo `Ctrl-X Ctrl-E`) se audita al siguiente Enter, y el límite de
peticiones por clave de agente se cuenta en memoria (por instancia del Worker), así que no es una
cuota exacta.

## Versiones con soporte

Solo la rama principal.
