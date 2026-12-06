# Fase 6 — Administración del servidor, segunda tanda (plan para aprobación)

Origen: reporte de Steve del 2026-12-06 con seis puntos (cuatro defectos y dos features). Mapa del
código levantado con dos exploradores de solo lectura; todo lo que sigue cita el código real.

## Lo que ya sé del código (hechos, no supuestos)

- **Franja de tabs**: `src/components/admin/views/ServerAdminView.tsx:183` es `overflow-x-auto` y los
  botones llevan `-mb-px` (`:196`). Con `overflow-x:auto` el eje Y computa `auto`, así que ese 1 px de
  solape produce la barrita vertical y la franja «más alta».
- **Procesos**: `proc.list` no crea registro pendiente (`worker/src/index.ts:444-455` devuelve un
  registro ya `ok`), por eso nunca hay banner de progreso; `ProcessesTab` no tiene estado de carga
  (`:86-89`). La tabla es `min-w-[640px]` con layout automático y `max-w-56 truncate` en el comando
  (`:94`, `:123`), que en auto-layout no acota: la tabla crece y desborda el modal.
- **ClamAV**: se detecta con `lookPath("clamscan")` (`connector/actions.go:271-274`) y **solo viaja en
  el `hello`** (`connector/client.go:154-155`). El helper privilegiado admite únicamente
  `updates-apply`, `reboot`, `kill` (`scripts/agents-city-helper.sh:136-151`) y el sudoers solo esos.
  La lista de acciones está cerrada en **cuatro** sitios: Go (`actions.go:56`), `src/lib/admin-protocol.ts:10`,
  `worker/src/validation.ts:493` y el CHECK de `worker/migrations/0007_admin_actions.sql:19`.
- **Inspector**: `CityView` ya tiene `onOpenServerAdmin` y `ManagerView{kind:"admin"}` (`:503`, `:211`);
  falta cablearlo al panel del connector (`src/components/Inspector.tsx:345-353`).
- **Disco y archivos**: no existe nada. Solo el porcentaje del volumen raíz (`connector/metrics.go:41`).
  No hay listado, lectura, escritura, subida ni descarga.
- **Límites que condicionan el explorador de archivos**: 64 KB por petición `/api/*`
  (`worker/src/index.ts:101`), 1 MiB por mensaje del WebSocket (`worker/src/connector-protocol.ts:96`)
  y **una sola acción viva por servidor** (`worker/src/index.ts:465-469`).
- **Sandbox**: con `--allow-actions` la unidad lleva `ProtectSystem=strict` y
  `ReadWritePaths=/var/lib/agents-city` (`public/install.sh:241-248`). Es decir: **hoy el connector no
  puede escribir en ninguna ruta real**; leer sí.

## Specs

- S1 La franja de tabs no muestra scroll vertical en ningún ancho y su altura no excede la del
  contenedor.
- S2 Mientras se pide la lista de procesos, la tab muestra un estado de carga visible (filas de
  esqueleto), y distingue «cargando» de «sin datos».
- S3 La tabla de procesos nunca desborda su contenedor: sin scroll horizontal del modal; el scroll,
  si hace falta, es interno a la tabla y la cabecera queda fija.
- S4 El panel lateral del inspector ofrece **Administrar**, que abre la vista de administración de ese
  servidor.
- S5 Si el servidor no tiene ClamAV, la tab Seguridad ofrece instalarlo; al terminar, el panel refleja
  la nueva capacidad **sin reinstalar el connector**, y un fallo se cuenta con el mensaje real.
- S6 La tab Almacenamiento muestra, medido, qué ocupa el disco (por montaje y por directorio de primer
  nivel) y qué se puede liberar, sin inventar cifras.
- S7 El explorador de archivos lista, navega y busca dentro de las rutas permitidas, y permite
  **descargar** archivos.
- S8 Subir y editar archivos exige habilitación explícita, está acotado a rutas declaradas y queda
  auditado; sin esa habilitación el explorador es de solo lectura.

## Tareas

| ID | Spec | Qué | Riesgo | Superficie |
|----|------|-----|--------|-----------|
| T1 | S1 | `overflow-y-hidden` en la franja y quitar el solape de 1 px | bajo | `ServerAdminView.tsx` |
| T2 | S2 | Estado de carga en Procesos: `refresh` devuelve promesa, esqueleto con `aria-busy` | bajo | `ProcessesTab.tsx`, `ServerAdminView.tsx` |
| T3 | S3 | Tabla `table-fixed` + `<colgroup>` con anchos, comando con `truncate` real y `title` | bajo | `ProcessesTab.tsx` |
| T4 | S4 | Botón «Administrar» en el panel del connector, cableado al `onOpenServerAdmin` existente | bajo | `ConnectorPanel.tsx`, `Inspector.tsx`, `CityView.tsx` |
| T5 | S5 | Acción `av.install` de punta a punta: helper `install-clamav` (cerrado, sin nombres de paquete arbitrarios), sudoers, acción en Go, Worker, validación, CHECK, UI, y refresco de capacidades sin reconectar | **alto** (root) | `scripts/agents-city-helper.sh`, `public/install.sh`, `connector/actions.go`, `worker/src/*`, `src/lib/admin-protocol.ts`, `SecurityTab.tsx` |
| T6 | S6 | Acción `disk.audit`: `df` por montaje y `du` de primer nivel con timeout, más propuestas de liberación calculadas a partir de lo medido | medio | `connector/*.go`, `worker/src/*`, `src/components/admin/views/StorageTab.tsx` |
| T7 | S7 | Explorador de archivos de solo lectura: `file.list`, `file.read` y descarga por trozos | **alto** (rutas, transferencia) | `connector/files.go`, `worker/src/*`, `StorageTab.tsx` |
| T8 | S8 | Escritura: `file.write` y `file.upload` tras habilitación explícita | **alto** (escritura remota) | helper/sandbox, `connector/files.go`, `worker/src/*`, `StorageTab.tsx` |

Orden: T1–T4 primero (una sesión, sin decisiones pendientes). T5 después. T6–T8 con las decisiones
de abajo resueltas.

## Decisiones que necesito de ti

1. **ClamAV**: instalar exige root. Propongo un subcomando **cerrado** del helper
   (`install-clamav`, sin parámetros: solo ese paquete, el gestor que ya se detecta) y su línea en el
   sudoers. No un instalador genérico de paquetes: eso sería un `apt install` como root desde el
   navegador. El refresco de capacidad se resuelve reenviando el `hello` tras la instalación.
2. **Escritura de archivos**: hoy el sandbox impide escribir fuera de `/var/lib/agents-city`. Para que
   subir y editar funcionen hay que declarar directorios escribibles al instalar
   (`--allow-files-write=/srv/datos,/etc/nginx`, por ejemplo) y añadirlos a `ReadWritePaths`.
   Propongo: **lectura y descarga para todo lo que el usuario del connector pueda leer; escritura solo
   en los directorios declarados**, y sin flag el explorador es de solo lectura. Si prefieres que la
   escritura cubra todo el sistema vía helper root, dímelo, pero no lo recomiendo.
3. **Editor**: propongo limitarlo a texto de hasta 256 KB, rechazar binarios, y guardar una copia
   `.bak` con marca de tiempo antes de escribir.

## Verificación

- Pruebas primero en cada tarea (e2e para S1–S5 y S7–S8 contra la API simulada; unitarias para el
  modelo de disco y los comandos del helper).
- El helper y las acciones nuevas llevan prueba de que **rechazan** lo que no está permitido
  (`connector/helper_script_test.go`, `worker/tsconfig.json` incluye explícitamente cada test nuevo).
- Batería completa antes de cada push: `pnpm check`, `worker:check`, `test:unit`, build +
  `check:public --dist`, `test:e2e`.
