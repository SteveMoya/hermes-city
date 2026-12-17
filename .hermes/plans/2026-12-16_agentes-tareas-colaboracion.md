# Plan: permisos desde el panel, pestaña «Agentes» y colaboración entre servidores

Fecha: 2026-12-16
Estado: propuesta, sin implementar. Ampliada el 2026-12-17 (permisos desde el panel, OpenCode y Antigravity)
Ramas: `feat/permisos-panel` (parte P), `feat/agentes-tareas` (parte A) y `feat/colaboracion-servidores` (parte B)

## Objetivo

- **P. Permisos desde el panel.** Activar y desactivar lo que puede hacer el connector de cada
  servidor (tareas, acciones, terminal, ficheros) sin volver a instalar con otros flags.
- **A. Pestaña «Agentes».** Elegir un servidor, ver sus agentes (Hermes, OpenCode y Antigravity) y en
  qué trabajan, enviar tareas a los de Hermes y leer el resultado.
- **B. Colaboración entre servidores.** Un agente puede encargar una tarea a un agente de otro
  servidor, para repartir el trabajo programado. Se activa o desactiva por servidor.

Orden: P, A y B. A necesita el permiso de tareas de P, y B usa las tareas de A.

## Punto de partida (comprobado)

| Hecho | Dónde |
|---|---|
| El connector ya informa de cada perfil y subagente de Hermes: estado, modelo, tarea y herramienta | `connector/hermes.go` |
| Solo lee Hermes: ningún otro agente aparece en la ciudad | `odd/briefs/t22-agents-report.md` |
| OpenCode 2.5.1 guarda sus sesiones en `opencode.db`: título, modelo, agente, `time_busy` y `time_idle`. La misma base contiene credenciales | esquema de la tabla `session_v2` |
| La CLI de Antigravity 1.5.32 tiene un índice con título, estado y `not_fully_idle`, pero en la máquina revisada está vacío: no se sabe si refleja el trabajo en vivo | `conversation_summaries.db` |
| Los permisos son flags en la unidad de systemd, propiedad de root; `--allow-actions=false` explícito manda sobre lo guardado | `public/install.sh`, `connector/main.go` |
| Las acciones necesitan además el helper root, su regla de sudoers y una unidad sin `NoNewPrivileges` | `public/install.sh` |
| La regla de sudoers enumera cada subcomando: uno nuevo (`clean-cache`) falla con «password is required» hasta reinstalar | `public/install.sh` |
| No existe ningún camino para enviar trabajo a un agente | `connector/protocol.go`, `src/lib/admin-protocol.ts` |
| Las acciones admiten una sola viva por servidor: una tarea larga bloquearía reinicios y actualizaciones | migración 0007, IMPLEMENTATION §5 |
| Hermes trae un tablero persistente, `hermes kanban`: asigna a un perfil, evita duplicados con `--idempotency-key`, guarda el resultado y limita las tareas simultáneas por máquina | Hermes 1.0.6, `hermes_cli/kanban_db.py` |
| Su despachador corre en el gateway, por defecto cada 60 s; sin gateway la tarea queda en `ready` | `hermes_cli/config_defaults.py`, `hermes_cli/kanban.py` |
| Hermes trae `hermes peer`, que exige que cada gateway sea accesible por red y compartir su `API_SERVER_KEY` | `hermes peer --help` |
| El panel ya tiene un servidor MCP con claves, alcances y auditoría | `worker/src/mcp.ts`, `worker/src/key-scopes.ts` |

## Decisiones

1. **`hermes kanban` ejecuta las tareas.** El connector crea la tarea y sigue su estado. No se
   construye una cola propia en el host ni se lanza `hermes chat` por tarea: habría que rehacer
   reintentos, límites y recuperación.
2. **Canal propio, separado de las acciones.** Tabla `agent_tasks` y mensajes `task.*`.
3. **El Worker es el intermediario entre servidores.** Se descarta `hermes peer`: abriría puertos y
   repartiría claves entre hosts, y el modelo del proyecto es de conexión solo saliente. Coste: si el
   Worker cae, no hay delegación nueva; lo que ya corre termina.
4. **Permiso nuevo «Tareas», apagado por defecto y gestionado desde el panel.** Enviar una tarea a un
   agente con terminal equivale a ejecutar código como su usuario. No se hereda de «Acciones».
5. **Un interruptor por servidor, apagado por defecto.** «Colaboración» gobierna enviar y recibir;
   origen y destino deben tenerlo activo. Las tareas que envía una persona no dependen de él.
6. **Instrucciones y resultados se guardan cifrados** (AES-GCM, como la auditoría). Sin `AES_KEY`,
   503. Es la primera vez que sale del host el texto de una respuesta: solo el de tareas creadas
   desde el panel y con los secretos redactados.

7. **OpenCode y Antigravity, primero solo visibles.** No tienen una cola equivalente a
   `hermes kanban`. Enviarles tareas (`opencode run`, `agy --print`) exige construirla y decidir cómo
   se aprueban sus permisos: será una entrega posterior.

## Parte P: permisos desde el panel

**Pantalla.** Sección «Permisos» en la administración de cada servidor:

| Permiso | Equivale hoy a |
|---|---|
| Tareas a agentes | nuevo |
| Acciones de administración | `--allow-actions` |
| Terminal completa | `--allow-pty` más el interruptor actual del panel, unidos en uno |
| Ficheros: ninguno, carpetas o todo; con o sin escritura | `--allow-files*` (sigue exigiendo «Acciones») |

**Recorrido**

1. `PUT /api/buildings/:id/permissions`, solo con sesión humana. Audita y envía `permissions.set`.
2. El connector valida, guarda en su `connector.json`, aplica sin reiniciar y reanuncia
   `capabilities`.
3. El panel muestra lo que el connector **confirma**, no lo pedido. Sin conexión responde 409: no
   quedan cambios pendientes que se apliquen más tarde.
4. Desactivar un permiso cierra lo que depende de él: PTY abiertas y tareas no enviadas.

**Modo gestionado, el nuevo valor por defecto del instalador.** Instala el helper, la regla de sudoers
y la unidad necesarios, con todos los permisos apagados. El comando de instalación queda sin flags.
La regla autoriza el helper completo en vez de enumerar subcomandos: el helper ya valida una lista
cerrada y llega firmado, y así una función nueva no obliga a reinstalar.

**Coste de seguridad, aceptado a propósito**

- Hoy el host tiene la última palabra: aunque caiga el panel, no puede darse permisos. En modo
  gestionado, quien controle la cuenta de administrador o el Worker puede activarlos todos.
- El helper queda instalado y accesible para el usuario del connector aunque «Acciones» esté apagado.
- Mitigación: activar exige escribir el nombre del servidor y repetir la contraseña (con el límite de
  intentos del login), se audita y genera una notificación. Una clave de agente nunca puede hacerlo.
- Quien prefiera el modelo actual instala con `--locked`: mandan los flags y el panel los muestra en
  solo lectura.

**Servidores ya instalados.** Necesitan **una última reinstalación** para pasar a modo gestionado: la
unidad y sudoers son de root y actualizar el connector no los toca. No se convierten en silencio;
hasta entonces aparecen como «bloqueado por el host», con el comando listo para copiar.

**Tareas**

| ID | Entrega | Superficie principal |
|---|---|---|
| P1 | Contrato, migración 0013 (`managed` y `allow_tasks` en capacidades, `permission.update` en auditoría) | `src/lib/admin-protocol.ts`, `worker/migrations/` |
| P2 | Connector: permisos en caliente y guardado atómico | `connector/permissions.go`, `main.go`, `client.go` |
| P3 | Instalador: modo gestionado, `--locked` y sudoers | `public/install.sh`, `scripts/agents-city-helper.sh` |
| P4 | Ruta, repetición de contraseña y notificación | `worker/src/permissions.ts`, `index.ts`, `world-do.ts` |
| P5 | Sección «Permisos» y asistente de instalación sin flags | `src/components/admin/` |
| P6 | Verificación independiente, docs y despliegue | `docs/`, `SECURITY.md` |

## Parte A: pestaña «Agentes»

**OpenCode y Antigravity**

- Una ficha por herramienta instalada y una por sesión activa (máximo 8), con su propia insignia.
- **OpenCode:** estado, título de la sesión y modelo, leídos de `session_v2` en solo lectura. Nunca se
  consultan las tablas de credenciales ni las de mensajes.
- **Antigravity:** se muestra si está instalado y si hay un proceso vivo. El trabajo en curso solo se
  muestra si A0 confirma que su índice es fiable; si no, «En ejecución, sin detalle».
- Instalado pero en un directorio que el servicio no ve aparece como «no detectado», no como ausente.
- El contrato lleva un campo `runtime`, validado en el Worker: añadir otro agente no exige rehacerlo.

**Pantalla**

- Selector de servidor y lista de sus agentes: estado, modelo, tarea en vivo y última actividad.
- Detalle del agente: qué hace ahora, tareas en cola, en curso y terminadas, con su resultado.
- Formulario «Nueva tarea»: título e instrucciones. Botón «Cancelar» en las tareas vivas.
- Solo los perfiles de Hermes reciben tareas. OpenCode, Antigravity, los subagentes y los agentes
  manuales y de demo se muestran sin formulario y con el motivo.
- Si falta el permiso «Tareas» se ofrece activarlo ahí mismo. Si el connector está caído o el gateway está parado,
  se dice cuál es.

**Estados**

| Panel | Kanban |
|---|---|
| Enviando | aún sin confirmar por el connector |
| En cola | `triage`, `todo`, `scheduled`, `ready` |
| En curso | `running` |
| Necesita atención | `blocked`, `review` |
| Terminada | `done` |
| Cancelada | `archived` |
| Fallida | el connector no pudo crearla |

**Recorrido**

1. `POST /api/buildings/:id/tasks` valida, audita `task.create` y guarda la fila.
2. El Worker envía `task.create {taskId, profile, title, body}`.
3. El connector comprueba que el perfil existe y ejecuta, sin shell,
   `hermes kanban create --json --assignee <perfil> --idempotency-key <taskId> --body-file - -- <título>`.
   Las instrucciones van por stdin.
4. El connector lee `kanban.db` en solo lectura y envía `task.update` solo cuando algo cambia.
5. Al reconectar, el Worker reenvía lo no confirmado; la clave de idempotencia evita duplicados.

**Tareas**

| ID | Entrega | Superficie principal |
|---|---|---|
| A0 | Prueba de viabilidad en un host desechable (ver «Por comprobar») | ninguna; resultados en este plan |
| A1 | Contrato `task.*` y `runtime`, migración 0014 y reglas puras de estado | `src/lib/tasks-protocol.ts`, `worker/migrations/`, `worker/src/` |
| A2 | Connector: crear, cancelar y seguir tareas | `connector/tasks.go` |
| A2b | Connector: lectores de OpenCode y Antigravity | `connector/opencode.go`, `connector/antigravity.go` |
| A3 | Worker: rutas, envío, reenvío, auditoría y retención | `worker/src/tasks*.ts`, `index.ts`, `world-do.ts` |
| A4 | Pestaña «Agentes», con la barra ajustada a 414 px | `src/components/admin/AgentsView.tsx`, `AdminBar.tsx`, `CityView.tsx` |
| A5 | Verificación independiente, docs y despliegue | `docs/`, `SECURITY.md`, `README.md` |

La migración 0014 crea `agent_tasks`, añade `runtime` a `agents` y reconstruye `audit_log` con `task.create`, `task.cancel` y `task.result`. Retención: 200 tareas terminadas por
servidor.

## Parte B: colaboración entre servidores

**Recorrido**

1. La persona activa «Colaboración» en los dos servidores y crea una clave MCP **vinculada al
   servidor de origen**, con el alcance nuevo `tasks:delegate`.
2. El agente de origen usa tres herramientas MCP:
   - `list_delegation_targets`: servidores disponibles, sus perfiles y su carga medida.
   - `delegate_task`: destino concreto o `auto`.
   - `get_delegated_task`: estado y resultado.
3. El Worker comprueba clave, interruptores y límites, y entra por el mismo camino que la parte A.
4. La pestaña «Agentes» muestra el origen: «Delegada por Servidor X».

**Elección automática (`auto`)**

- Candidatos: colaboración activa, connector en línea con `allowTasks`, estado `healthy`, métricas de
  menos de 90 s y el perfil pedido (por defecto, `default`).
- Gana el que tenga menos tareas vivas; empate, el menor valor de `max(cpu, ram)`.
- Nunca elige el origen. Sin candidatos responde 409 con el motivo y el agente decide.

**Trabajo programado**

El reloj sigue siendo `hermes cron` en el servidor de origen. El prompt del cron pide delegar con
`auto`, y el trabajo pesado corre en otra máquina. Los cron existentes no se mueven solos: hay que
editar los que se quieran repartir.

**Apagar el interruptor**

Rechaza delegaciones nuevas desde y hacia ese servidor y cancela las no enviadas. Las que ya corren
terminan; se pueden cancelar a mano.

**Límites**

- 3 tareas delegadas vivas por destino y 5 por origen; 50 al día por origen. Son valores iniciales.
- El Worker no puede demostrar que quien delega no está resolviendo a su vez una tarea delegada: los
  límites, y no una comprobación de profundidad, frenan un bucle entre dos servidores.

**Tareas**

| ID | Entrega | Superficie principal |
|---|---|---|
| B1 | Migración 0015: interruptor y `origin_building_id` en las claves | `worker/migrations/`, `agent-keys*.ts` |
| B2 | `PATCH /api/buildings/:id/collaboration`, elección de destino y límites | `worker/src/delegation.ts`, `index.ts` |
| B3 | Alcance `tasks:delegate` y las tres herramientas MCP | `key-scopes.ts`, `mcp-tools.ts`, `keys-protocol.ts` |
| B4 | Interruptor, origen de cada tarea y alta de la clave vinculada | `AgentsView.tsx`, `KeysView.tsx` |
| B5 | Verificación independiente, guía del cron en `docs/MCP.md` y despliegue | `docs/` |

**No entra:** chat libre entre agentes, adjuntos, mover una tarea en curso a otra máquina y devolver
el resultado por iniciativa del Worker (el origen lo consulta).

## Seguridad: casos que deben tener prueba

- Sin el permiso «Tareas», el connector rechaza aunque el Worker lo pida.
- Una clave de agente recibe 403 al cambiar permisos; sin nombre y contraseña correctos, no se activa.
- Con `--locked`, el connector rechaza `permissions.set` aunque venga del Worker.
- El helper rechaza cualquier subcomando fuera de su lista con la regla de sudoers nueva.
- Los lectores de OpenCode y Antigravity no exponen credenciales ni mensajes, y redactan los títulos.
- Título o perfil con forma de opción (`--yolo`, `-z`) no se interpreta como opción.
- Una clave sin `tasks:delegate` recibe 403; una clave no puede activar la colaboración.
- El origen sale de la clave, nunca del cuerpo de la petición.
- Con el interruptor apagado en cualquiera de los dos lados, 409.
- Las instrucciones de otro agente llegan marcadas como contenido de terceros. Esto reduce, pero no
  elimina, el riesgo de inyección: el límite real son los permisos del perfil de destino.
- La vista pública no cambia.
- Cada regla lleva nota en `docs/IMPLEMENTATION.md` §12.

## Por comprobar en A0

1. Si `hermes kanban archive` detiene al worker en marcha o hace falta otro paso para cancelar.
2. Cómo responde un worker de kanban ante una orden que pide aprobación humana.
3. Si una sesión de `hermes cron` ve las herramientas MCP (condiciona la parte B).
4. Versión mínima de Hermes con las columnas usadas, y qué versión tiene cada servidor.
5. Que el connector pueda escribir en el tablero con la unidad de systemd actual. Con
   `--run-as-service` no se espera que funcione: `ProtectHome=read-only`.
6. OpenCode: que `time_busy` y `time_idle` distingan trabajando de en espera, también tras un cierre
   brusco, y qué versiones tienen `session_v2`.
7. Antigravity: si su índice se actualiza durante una sesión real de la CLI y qué deja el IDE.

Si falla 1, la primera versión sale sin cancelar tareas en curso. Si falla 3, se replantea el
trabajo programado antes de empezar B.

### Resultados de A0 (2026-12-17)

Con Hermes 1.0.6 y OpenCode 2.5.1 en directorios temporales y un modelo falso local, sin credenciales.

1. **Cancelar funciona.** `kanban archive` sobre una tarea en marcha mata a su worker (comprobado con el
   proceso) y la deja en `archived`. Tarda unos 7 s: el panel debe mostrar «Cancelando».
2. **Aprobaciones.** Nadie queda esperando: la orden peligrosa se bloquea (`BLOCKED`), no se ejecuta y el
   agente sigue. Puede terminar como `done` sin haberla hecho, así que el resultado se muestra siempre.
3. **Cron y MCP.** El planificador añade los servidores MCP habilitados a cada trabajo, salvo `no_mcp`. Leído en
   su código, sin ejecutar un cron: se confirma al empezar B.
4. **Versiones.** Las columnas usadas existen en 1.0.6; `user_version` es 0, así que el connector comprueba
   las columnas y no la versión. Falta saber qué versión tiene cada servidor.
5. **Permisos de systemd.** Sin probar. La unidad gestionada lleva `ProtectHome=no`; con `--run-as-service`
   la pestaña dirá que no se pueden enviar tareas.
6. **OpenCode.** `time_busy` sin un `time_idle` posterior es «trabajando». Un cierre brusco deja ese estado
   para siempre: solo cuenta si hay un proceso `opencode` vivo iniciado antes de `time_busy`. El título puede ser nulo.
7. **Antigravity.** Su índice sigue vacío: se muestra instalado y en ejecución, sin detalle.

También comprobado: la clave de idempotencia devuelve la misma tarea y un título que empieza por `--` es
seguro detrás de `--`.

## Despliegue

Por cada parte: migración remota y Worker. En P y A, además, Release del connector. La reinstalación
única por servidor ocurre en P; A llega con la actualización normal del connector y el permiso se
activa en el panel. Un connector antiguo sigue funcionando y muestra lo nuevo como no disponible.

## Criterios de aceptación

- P: instalar un servidor con el comando sin flags y activar y desactivar cada permiso desde el panel,
  sin tocar el host ni reiniciar el servicio; el cambio sobrevive a un reinicio.
- A: una sesión de OpenCode en marcha aparece como trabajando y pasa a en espera al terminar.
- A: enviar una tarea a un agente real, verla pasar a «En curso» y leer su resultado en el panel;
  reiniciar el connector a mitad no la duplica ni la pierde.
- B: un cron del servidor 1 delega con `auto`, la tarea corre en el servidor 2 y el origen lee el
  resultado; con el interruptor apagado en el servidor 2, se rechaza con el motivo.
- CI completa en verde en las tres partes.
