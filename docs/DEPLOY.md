# Despliegue en Cloudflare

agents.city se despliega como **un solo Worker** (`hermes-city`) que sirve la web estática, la API,
los WebSockets y un Durable Object (`WorldRoom`), con una base D1. Para un uso personal cabe en el
plan gratuito de Cloudflare. El repositorio no contiene ids ni secretos de ninguna cuenta. La única
excepción es el dominio propio del mantenedor, declarado en `routes` de `worker/wrangler.toml`: si
despliegas desde otra cuenta, cámbialo o quítalo antes del primer despliegue (ver
[§6](#6-dominio-propio)).

## Demo local con Docker (sin cuenta de Cloudflare)

Para ver la ciudad demo sin instalar Node ni tener cuenta de Cloudflare basta Docker con Compose v2:

```bash
git clone https://github.com/SteveMoya/hermes-city.git && cd hermes-city
docker compose up --build        # o: scripts/demo.sh  (en segundo plano; espera y dice cuándo está lista)
```

Abre `http://localhost:8787` cuando `docker compose ps` marque el servicio como `healthy` (o cuando
`scripts/demo.sh` diga «Lista»). La primera vez tarda unos minutos: casi todo es la descarga de la
imagen de Node y de las dependencias; los arranques siguientes tardan segundos.

Qué hace (`Dockerfile`, `docker-compose.yml`, `docker/entrypoint.sh`):

- **Construcción** (única fase con red): Node 24.22.3 sobre Debian bookworm, fijado por digest;
  `pnpm install --frozen-lockfile` y `pnpm build` con `PUBLIC_WORLD_SOURCE=api`.
- **Arranque** (sin red ni sesión de Cloudflare): genera la configuración local, aplica las
  migraciones de D1 a una base local (la `0002_seed_demo.sql` es el mundo demo) y lanza
  `wrangler dev --config worker/wrangler.toml` en el puerto 8787. Un solo proceso sirve la web, la
  API, los WebSocket y el Durable Object, igual que en producción.
- **Estado** en el volumen `agents-city_demo-data` (`/data`): base D1 local, Durable Object y una
  `AES_KEY` aleatoria generada en el primer arranque. El contenedor no monta el repositorio: no
  escribe `worker/.dev.vars` ni `worker/.wrangler/`, y `git status` sigue limpio.
- **Administración abierta**: la demo usa `DEV_AUTH_BYPASS=true` (sin login; el Worker lo ignora en
  cuanto existe cualquier `ADMIN_*`). Por eso el puerto se publica **solo en `127.0.0.1`**: no
  cambies a `8787:8787` si la máquina está en una red compartida.

Parar y limpiar:

```bash
docker compose down              # para la demo; conserva la base local para el próximo arranque
docker compose down -v           # además borra el volumen (mundo demo desde cero)
docker image rm agents-city-demo:local   # opcional: borra la imagen construida
```

Si algo falla, el contenedor dice en qué paso (`[agents.city] 1/4` … `4/4`) y qué hacer:

| Síntoma | Causa probable | Qué hacer |
|---------|----------------|-----------|
| `Bind for 127.0.0.1:8787 failed: port is already allocated` | Otro proceso usa el puerto (p. ej. `pnpm worker:dev`) | Páralo, o cambia el primer `8787` de `ports` en `docker-compose.yml` |
| `ERROR: no se pudieron aplicar las migraciones de D1` | Base local a medias o de otra versión | `docker compose down -v && docker compose up --build` |
| `ERROR: falta dist/index.html` | Imagen incompleta | `docker compose build --no-cache` |
| La construcción se queda en `pnpm install` | Red lenta hacia el registro de npm | Espera o reintenta; las capas ya descargadas quedan en caché |

Esta demo no es un despliegue: no hay connector ni servidores reales, solo el mundo demo. Para
conectar servidores de verdad, sigue con el despliegue de abajo.

## Requisitos

- Cuenta de Cloudflare y `wrangler` con sesión iniciada (`pnpm exec wrangler login`).
- Node ≥ 22 y pnpm (`corepack enable`); Go ≥ 1.27 si compilas el connector. `pnpm worker:hash-password`
  ejecuta un `.ts` directamente con `node` y necesita Node ≥ 22.18 (type stripping).

## 1. Base de datos

```bash
pnpm exec wrangler d1 create agents-city      # imprime un database_id
export D1_DATABASE_ID=<ese id>                # o añádelo a .env.deploy (ignorado por git)
```

`worker/wrangler.toml` lleva un marcador (`00000000-…`); `scripts/deploy.mjs` lo sustituye por tu id
en `worker/wrangler.deploy.toml` (ignorado por git) al desplegar.

## 2. Secretos

Un Worker no lee `.env`: los secretos se cargan con Wrangler (en local van en `worker/.dev.vars`,
plantilla en `worker/.dev.vars.example`). Nunca los pegues en un chat ni los subas al repositorio.

```bash
# Clave de cifrado de la auditoría (AES-GCM, 32 bytes en base64)
openssl rand -base64 32 | pnpm exec wrangler secret put AES_KEY --config worker/wrangler.toml
# Firma de las cookies de sesión y de los ids públicos (≥ 32 bytes al azar)
openssl rand -base64 48 | pnpm exec wrangler secret put SESSION_SECRET --config worker/wrangler.toml
# Administrador: usuario y contraseña (recomendado: hash en vez de contraseña en claro)
printf 'admin' | pnpm exec wrangler secret put ADMIN_USERNAME --config worker/wrangler.toml
pnpm worker:hash-password        # lee la contraseña por stdin e imprime pbkdf2-sha256$…
pnpm exec wrangler secret put ADMIN_PASSWORD_HASH --config worker/wrangler.toml
```

En el dashboard de Cloudflare créalas como **Secret** (no como *Text*). `ADMIN_PASSWORD` (en claro) también funciona; si defines `ADMIN_PASSWORD_HASH`, este gana. Sin
`ADMIN_*` o con un `SESSION_SECRET` corto, el login queda desactivado (503) y la vista pública sigue
funcionando: nunca hay una entrada por omisión. `DEV_AUTH_BYPASS=true` solo vale en local y se
apaga en cuanto existe cualquier `ADMIN_*`.

## 3. Migraciones y despliegue

```bash
# Copia de seguridad ANTES de migrar (guárdala fuera del repositorio):
pnpm exec wrangler d1 export agents-city --remote --output ~/backups/agents-city.sql
pnpm cf:migrate     # migraciones D1 en remoto
pnpm cf:deploy      # build con PUBLIC_WORLD_SOURCE=api + wrangler deploy
```

**Si la versión cambia el connector** (como la de permisos desde el panel), publica en este orden: la Release
del connector (§4), `pnpm cf:migrate` y `pnpm cf:deploy`. El Worker sirve `install.sh`, y ese script se niega a
instalar un binario que no admite `--managed`; sin la migración 0013, además, cambiar permisos responde 500.

**Pestaña «Agentes» y tareas (connector v0.10.0, migración 0014):** el mismo orden.

1. Publica la Release `v0.10.0` del connector (§4).
2. Haz la copia de seguridad de D1 (arriba) y aplica la migración 0014 con `pnpm cf:migrate`. Añade la tabla
   `agent_tasks`, las columnas `server_capabilities.allow_tasks` y `agents.runtime`, y reconstruye `audit_log`
   para admitir `task.create`, `task.cancel` y `task.result` (copia las filas tal cual). Sin ella, el Worker
   nuevo falla (500) al leer las capacidades de un servidor, sincronizar sus agentes o guardar tareas.
3. `pnpm cf:deploy`.

Después, en cada servidor existente: **actualiza el connector** a v0.10.0 (no hace falta reinstalar, ver
«Actualizar desde el panel» en §4) y activa **«Tareas»** en su pestaña **Permisos**. Hasta entonces la pestaña
el servidor no recibe tareas delegadas. Un servidor que no esté en modo gestionado (los
permisos los fija el host) no puede activar «Tareas»: pásalo antes con «Reinstalar».

**Apagar desde el panel y Monitoreo con GPU y red (migración 0016, connector v0.11.0):**

1. Copia de seguridad de D1 y `pnpm cf:migrate`: `0016_shutdown_action.sql` reconstruye `server_actions` para aceptar
   `shutdown` (conserva filas e índices). Sin ella, la ruta de acciones responde 500 al insertar la fila.
2. `pnpm cf:deploy`.
3. Publica la Release v0.11.0 del connector y actualiza cada servidor («Actualizaciones → Actualizar el connector»).
   Las instalaciones gestionadas autorizan todo el helper y les basta con actualizar. Las instaladas con `--locked`
   enumeran los subcomandos de sudo: reinstálalas con el `install.sh` de v0.11.0 para que tengan `$HELPER shutdown`;
   si no, sudo pide contraseña y la acción falla. «Apagar» no vuelve a encender el servidor: hay que hacerlo a mano o
   desde el proveedor. Con v0.11.0, «Monitoreo» muestra además GPU y red; la GPU NVIDIA necesita `nvidia-smi` en el
   PATH del usuario del servicio (AMD/Intel van por sysfs).

**Claude Code y Codex (migración 0019, connector v0.12.0):**

1. Copia de seguridad de D1 y `pnpm cf:migrate` antes de desplegar el Worker: `0019_agent_runtimes.sql` amplía el CHECK
   de `agents.runtime` para admitir `claude` y `codex` sin reconstruir la tabla (columna nueva → copia → `DROP COLUMN`
   → `RENAME`), así que no borra agentes ni sus eventos y alertas.
2. Sin la migración, el Worker no podría guardar los agentes `claude`/`codex` que envía el connector v0.12.0.

**CrowdSec (migraciones 0017 y 0018, connector v0.11.0):**

1. Copia de seguridad de D1 y `pnpm cf:migrate` antes de desplegar el Worker: `0017_crowdsec.sql` añade la capacidad
   `crowdsec` y reconstruye el CHECK de `server_actions`; `0018_crowdsec_state.sql` reconstruye el de `server_state`.
2. CrowdSec necesita el connector v0.11.0. Las instalaciones con `--locked` deben volver a ejecutar `install.sh` para que
   sudoers permita `install-crowdsec`, `crowdsec-status` y `crowdsec-enroll`.
3. Instalar añade el repositorio de packagecloud (CrowdSec) al gestor de paquetes del servidor.

**Colaboración entre servidores (migración 0015, sin Release del connector):**

1. Haz la copia de seguridad de D1 y aplica la migración 0015 con `pnpm cf:migrate`. Añade la tabla
   `building_collaboration` y las columnas `agent_keys.origin_building_id`, `agent_tasks.origin_building_id` y
   `agent_tasks.origin_key_id`; no reconstruye ninguna tabla ni toca filas existentes. Sin ella, el Worker nuevo
   falla (500) al listar o crear claves y al leer o guardar tareas.
2. `pnpm cf:deploy`.

Después: activa **«Colaboración»** en la pestaña «Agentes» de cada servidor que deba repartir o recibir trabajo
y crea en «Claves» una clave MCP con «Delegar tareas a otros servidores» y su servidor de origen. Guía del cron
en [MCP.md](MCP.md) («Delegar en otros servidores»).

**Desde otra cuenta:** antes de `pnpm cf:deploy`, cambia o quita el bloque `routes` de
`worker/wrangler.toml` ([§6](#6-dominio-propio)). `scripts/deploy.mjs` solo sustituye `database_id`
y copia el dominio del mantenedor tal cual, así que `wrangler deploy` falla al añadirlo a una cuenta
que no tiene esa zona.

**`pnpm cf:migrate` carga el mundo demo en producción.** Aplica todas las migraciones, incluida
`worker/migrations/0002_seed_demo.sql`: el mundo `demo` y tres edificios inventados (`dokploy-01`,
`hermes-local`, `workers-edge`) con sus pisos, agentes y eventos. Ninguna migración posterior los borra.
Conserva la fila `worlds('demo')`: el Worker la necesita (`WORLD_ID = "demo"` en `worker/wrangler.toml`).
Lo más limpio es borrar los edificios justo después de migrar y **antes** de `pnpm cf:deploy`, con copia
previa (el fichero de configuración lo genera `pnpm cf:migrate`):

```bash
pnpm exec wrangler d1 export agents-city --remote --config worker/wrangler.deploy.toml --output ~/backups/agents-city-antes-de-limpiar.sql
pnpm exec wrangler d1 execute agents-city --remote --config worker/wrangler.deploy.toml \
  --command "DELETE FROM buildings WHERE world_id = 'demo' AND id IN ('dokploy-01', 'hermes-local', 'workers-edge');"
```

Basta con borrar los edificios: pisos, agentes, eventos, alertas, tokens de connector y el resto de tablas
que cuelgan de `buildings` tienen `ON DELETE CASCADE`, y D1 aplica las claves foráneas (la interfaz borra
un edificio con esa misma sentencia). La auditoría no referencia `buildings` y se conserva. Si el Worker ya
estaba desplegado, borra esos edificios desde la interfaz en vez de con SQL: el Durable Object guarda el
mundo en memoria y no se entera de un cambio hecho directamente en D1.

**Reinicia los connectors después de desplegar.** Un Durable Object con sockets abiertos sigue
ejecutando el código anterior (`The RPC receiver does not implement the method …`); al cerrar sus
sockets se libera y arranca con el código nuevo.

## 4. Connector (uno por servidor)

Flujo para N servidores: **nuevo servidor** en la interfaz de administración → el asistente genera un
token de un solo uso (10 min) y muestra una línea → **cópiala y pégala en el servidor** → el edificio
se enciende en la ciudad. Repite por cada servidor (un token distinto cada vez).

```bash
curl -fsSL https://hermes-city.<tu-subdominio>.workers.dev/install.sh | sudo sh -s -- \
  --url https://hermes-city.<tu-subdominio>.workers.dev --token <token> [--with-clamav]
```

(Con dominio propio, usa ese host en las dos URL.)

**Revisa el script antes de ejecutarlo** (`https://hermes-city.<tu-subdominio>.workers.dev/install.sh`): corre como root.
Opciones: `--version vX.Y.Z` (por defecto la última Release), `--locked` (permisos fijados en el host, ver
«Permisos»), `--allow-*` (estado inicial de los permisos), `--with-clamav` (instala ClamAV con apt, dnf o pacman),
`--run-as-service` (usuario de sistema dedicado `agentscity` en vez del usuario que ejecutó `sudo`),
`--no-docker-group` (solo con el usuario de sistema: no lo añade al grupo docker y retira una pertenencia
anterior). `--run-as-current` se acepta como alias del modo por defecto (gana el último de los dos que
se pase).

**Permisos.** Se gestionan desde el panel, en la pestaña **Permisos** del servidor, y empiezan todos
**apagados**: acciones de administración, terminal completa, carpetas del almacenamiento y escritura. Se aplican
sin reinstalar ni reiniciar.

- **Activar** exige una sesión humana, el nombre del servidor y tu contraseña (con Cloudflare Access, que la
  custodia Access, solo el nombre). **Desactivar** es inmediato, y quitar la terminal corta las sesiones abiertas.
- El servidor tiene que estar en línea, y el panel solo muestra lo que el connector confirmó. Cada cambio se
  audita antes de enviarse y genera una notificación.
- Una clave de agente no puede cambiar permisos, tenga el alcance que tenga.
- Los flags `--allow-pty`, `--allow-actions`, `--allow-files=<dirs>`, `--allow-files-all` y `--allow-files-write`
  siguen existiendo: en este modo son solo el **estado inicial**, y el que no se pasa queda apagado.
- **«Tareas»** (que los perfiles de Hermes reciban tareas, p. ej. delegadas por otro servidor) exige connector v0.10.0 o
  posterior y **no tiene flag**: solo se activa desde el panel. Con `--locked` queda siempre apagado. Equivale a
  ejecutar código como el usuario del servicio: actívalo solo donde haga falta.
- Las tareas las reparte el despachador de `hermes kanban`, que corre en el **gateway de Hermes**: si el gateway
  no está en marcha en el servidor, la tarea se crea pero se queda «En cola».
- **«Colaboración»** (que otros servidores le encarguen tareas por MCP y que los suyos deleguen) es un interruptor
  del Worker en la pestaña «Agentes», apagado por defecto. No toca el connector: recibir exige además «Tareas».

**Coste de seguridad, léelo antes de instalar:** para poder activar acciones más tarde, la instalación deja siempre
el helper de root y su regla de sudoers, y la unidad corre sin `NoNewPrivileges` ni `ProtectSystem`, aunque todo
esté apagado. Quien controle el panel y tu contraseña puede abrir una terminal en el servidor. Si ese servidor no
debe depender del panel, instálalo con **`--locked`**: el connector rechaza cualquier cambio remoto, mandan los
`--allow-*` del comando y, sin `--allow-actions`, no hay helper ni sudoers y la unidad conserva su aislamiento.
El modo lo fija `--managed` en la unidad de systemd, que es de root: ni el panel ni el usuario del connector
pueden pasar un servidor de `--locked` a gestionado.

**Reinstalar desde el panel (connector v0.9.0 o posterior).** Un servidor instalado antes de los permisos
gestionados, en línea y con las acciones activadas, se pasa a gestionado con **Reinstalar** (pestaña «Permisos», o
«Conectores» para varios). Pide la contraseña, actualiza antes el connector si hace falta y conserva el registro, el
usuario y los permisos que tenía. El helper de root cambia solo la línea `ExecStart` de la unidad y la regla de
sudoers; si alguna no tiene la forma que escribe el instalador, no toca nada. Si el servicio no se mantiene en pie 12
segundos, vuelve a la configuración anterior. Un servidor instalado con `--locked` **desde v0.9.0** lo rechaza siempre;
con v0.8.0 o anterior no existe esa marca: reinstálalo con `--locked` para que la tenga.

**Servidores instalados antes de este modo, a mano:** siguen funcionando con sus flags y el panel los muestra como
fijados por el host. Para gestionarlos, reinstala una vez con la línea de arriba **sin `--token`**. No heredan
permisos en silencio: quedan apagados salvo los que pases como flags. Un servidor ya gestionado que se reinstala
sin flags conserva lo fijado en el panel.

**Firma de las Releases.** El instalador exige `SHA256SUMS.sig` (firma `ssh-keygen -Y`, espacio de nombres
`agents-city-release`) y la verifica con la clave pública embebida en `install.sh`; sin firma válida, o sin
`ssh-keygen` (OpenSSH 8.0+), no instala nada. La clave privada solo existe como secreto `RELEASE_SIGNING_KEY`
del repositorio y en una copia de seguridad fuera del repo; el workflow `release.yml` firma al publicar un tag.

**Usuario y grupos.** Por defecto el servicio corre como el usuario que ejecutó `sudo` (`SUDO_USER`) y el
instalador **no toca grupos**: el servicio tiene los de ese usuario, y si ya está en `docker` el connector
hereda ese poder. En este modo `--no-docker-group` no tiene efecto. Solo cuando el servicio corre como el
usuario de sistema `agentscity` (con `--run-as-service`, o si no hay `SUDO_USER` porque se ejecutó como root
directamente) el instalador gestiona sus grupos:

- **docker**: si existe el grupo, lo añade para que `docker ps` y `docker stats` funcionen en la terminal de
  solo lectura. **Implicación de seguridad:** quien está en el grupo `docker` puede obtener root en la
  máquina, así que el connector queda con ese poder. Para evitarlo: `--no-docker-group` (también retira una
  pertenencia anterior al reinstalar).
- **clamav**: si existe el grupo, lo añade para que pueda leer la base de firmas que escribe `freshclam`;
  es lectura de firmas, no privilegio de root.

El token (un solo uso, caduca a los 10 min) sí aparece en la línea de comandos del propio instalador mientras
corre; el registro interno lo recibe por stdin. Sudoers solo permite al servicio ejecutar
`agents-city-helper`, cuya lista de subcomandos es cerrada (`updates-apply`, `reboot`, `shutdown`, `kill <pid> <señal>`,
`self-update [latest|vX.Y.Z|managed]`, `install-clamav` y `clean-cache`) y valida sus argumentos. Con `--locked
--allow-actions` la regla enumera además esos subcomandos.

**ClamAV desde el panel.** Con las acciones activadas, la pestaña **Seguridad** ofrece **Instalar ClamAV** si el
servidor no lo tiene (antes solo avisaba de que no se podía escanear). Ejecuta el subcomando cerrado
`install-clamav` del helper: instala el paquete con el gestor del sistema (apt/dnf/pacman), intenta `freshclam`
sin fallar si no hay red y, al terminar, el connector reanuncia sus capacidades para que «Escanear» se habilite
sin reinstalar nada.

Qué hace: detecta la arquitectura (amd64/arm64), descarga de la Release de GitHub el binario, `SHA256SUMS`,
`SHA256SUMS.sig` y el helper (salvo con `--locked` sin `--allow-actions`); **verifica la firma y los checksums antes de
instalar nada** (si algo no coincide, aborta sin tocar el sistema), registra el connector con el token
(`register` lo recibe por stdin con `--token-stdin`; nunca se imprime ni queda en la unidad) y arranca el servicio systemd `agents-city-connector`. Por defecto el servicio corre **como el
usuario que ejecutó `sudo`**; con `--run-as-service` crea en su lugar el usuario de sistema `agentscity`. La
configuración queda en `/var/lib/agents-city/connector.json` (0600). Al final
comprueba que el servicio quedó activo: si no, muestra el `journalctl` del fallo y termina con error en vez de
decir «listo». Reejecutarlo con `--token` vuelve a registrar (sustituye el anterior) y sin `--token` conserva el
registro, que es la vía para actualizar el binario.

**Almacenamiento y editor de ficheros.** La pestaña **Almacenamiento** solo funciona si en **Permisos** hay
carpetas (rutas absolutas) o todo el sistema; con `--locked`, se declaran con `--allow-files=/var/www,/srv/app`
(separadas por comas; `/` no se acepta) o `--allow-files-all`. Eso habilita
explorar, descargar y el editor rápido dentro de esas carpetas; subir ficheros y guardar cambios exige además
el permiso de escritura (`--allow-files-write`). El almacenamiento es una acción de administración: sin las
acciones activadas no se puede abrir.
Los límites están en el connector, no en el navegador: descarga ≤ 4 MB, editor ≤ 256 KB (binarios rechazados) y
copia `<fichero>.bak-<AAAAMMDDhhmmss>` antes de sobrescribir. Cada escritura se audita y pide escribir el nombre
del servidor.

**Límites conocidos del editor** (leerlos antes de usarlo con ficheros del sistema):

- Guardar **reemplaza el fichero** (temporal + `rename`): se conservan los permisos, incluidos setuid/setgid/sticky,
  pero el dueño pasa a ser el usuario del connector y se pierden ACL/xattr. Si el servicio dueño necesita seguir
  siendo dueño del fichero, edítalo por SSH, no desde el panel.
- Solo se escriben ficheros **regulares**: un FIFO o un dispositivo se rechaza.
- Solo se navega dentro de las raíces declaradas; una raíz que resuelva a `/` se descarta aunque llegue como enlace.
- **Descargar y abrir en el editor se audita** (`read`/`text`), no así la navegación (`audit`/`list`): con
  todo el sistema abierto, leer equivale a poder copiar el servidor, y sin rastro no habría forma de saber qué se sacó.
  La navegación se queda sin auditar porque se pulsa al recorrer carpetas y gastaría la cuota de D1 sin aportar.
- «Todo el sistema» y las carpetas concretas son excluyentes, también como flags. Se eligió un flag aparte en vez de aceptar
  `--allow-files=/` para que un slash pegado por descuido no abra el servidor entero, y para que el comando lo diga.
- Con todo el sistema abierto **escribir sigue limitado por el usuario del servicio**: leer todo funciona, pero sin root no
  se escribe en `/etc`, `/usr` ni en una unidad de systemd, y el panel muestra el error real del sistema.
- El almacenamiento exige las acciones activadas (`--allow-files` activa `--allow-actions`): no es un permiso «solo ficheros».

**Modelo de privilegios.** Por defecto el servicio corre **como el usuario que ejecutó `sudo`**
(`SUDO_USER`), porque el panel administra esa máquina y necesita su entorno: la unidad declara su `HOME`,
su `SHELL` y un `PATH` con sus directorios reales (`~/.local/bin`, shims de mise, `~/.cargo/bin`, `~/.bun/bin`, `~/go/bin`,
`~/bin`, `~/.npm-global/bin` y los de `--path-extra`), y lleva `ProtectHome=no`. Sin eso, `hermes` no existe
dentro del panel, la terminal abre bash en vez de zsh y Hermes no puede escribir su estado. Salvo
con `--locked` sin `--allow-actions`, se instala `/usr/local/libexec/agents-city-helper` (root:root 0755) y
`/etc/sudoers.d/agents-city` (0440, validado con `visudo -cf`) que permite a ese usuario ejecutar **solo ese
helper** con sudo; la regla nombra a un **usuario**, no a un proceso, así que también puede lanzarlo sin
contraseña desde su propia shell. En ese caso la unidad no puede llevar `NoNewPrivileges` (sudo lo
necesita). Con `--locked` sin `--allow-actions` no hay helper ni sudoers, y la unidad sí lleva `NoNewPrivileges=yes`.

`--run-as-service` mantiene el modelo encerrado: crea (si falta) el usuario de sistema `agentscity`, sin
shell y sin home propio, con `ProtectHome=read-only`, y lo añade a los grupos `docker` y `clamav` si
existen. Es lo indicado cuando el panel no debe poder tocar la cuenta de una persona; a cambio, `hermes`, la
configuración del usuario y todo lo que viva en su `PATH` quedan fuera del alcance del panel.

**Si el panel dice «permiso denegado»** al abrir una carpeta o un fichero, no es el connector: es el sistema
operativo. Se lee lo que puede leer el usuario con el que corre el servicio. Compruébalo antes de tocar nada:
`sudo -u <usuario-del-servicio> test -rx <ruta> && echo LEGIBLE || echo SIN-PERMISO`.

**Actualizar desde el panel (recomendado):** en la administración del servidor, pestaña
**Actualizaciones → Connector → «Actualizar el connector»**. Pide escribir el nombre del servidor y lanza
`agents-city-helper self-update`, que descarga la última Release, **verifica la firma de `SHA256SUMS` y los
checksums**, reemplaza el binario y el helper, y programa el reinicio del servicio (unos segundos). El panel
pierde la conexión mientras reinicia y vuelve solo. Requiere las acciones activadas en **Permisos** (sin helper no hay forma de
escribir en `/usr/local/bin`).

> **Primera actualización, una sola vez por servidor:** los connectors instalados antes de que existiera
> `self-update` tienen un helper que no conoce el subcomando. Hay que reinstalar a mano una vez (la línea de
> arriba); a partir de ahí, las actualizaciones del binario y del helper se hacen desde el panel.
>
> **Excepción: reglas nuevas de sudoers** (solo instalaciones con `--locked` o anteriores a los permisos
> gestionados, que enumeran los subcomandos). `self-update` reemplaza el binario y el helper, pero **no
> reescribe** `/etc/sudoers.d/agents-city`. Si una versión añade un subcomando privilegiado al helper,
> el servidor actualizado desde el panel lo tiene pero no puede ejecutarlo, y la acción falla con
> `sudo: a password is required`. Pasó con `clean-cache` («Liberar caché»). La salida es reinstalar a
> mano una vez: la misma línea **sin `--token`**. Con `--locked`, repite los mismos flags e incluye
> `--allow-actions`, porque reinstalar sin él retira la regla de sudoers.

**Actualizar a mano:** vuelve a ejecutar la misma línea **sin `--token`** (con `--version` si quieres fijar una):
se sustituye el binario y se conserva el registro existente. Con `--token` se vuelve a registrar y el registro
anterior se reemplaza —es la salida cuando el connector había quedado revocado—, y si el registro falla
(token caducado o ya usado) el anterior queda intacto y el instalador termina con error. Al final comprueba que
el servicio quedó activo: si no, no dice «listo» y muestra el `journalctl` del fallo. **Desinstalar**, en orden:

1. En la ficha del servidor, **Conector → Desinstalar…**: el flujo revoca el connector (corta la
   conexión en el acto), te da el comando exacto según cómo lo instalaste y termina comprobando que el
   edificio queda «sin conector». Es el camino recomendado porque no deja el connector vivo contra un
   token ya revocado.
2. En la máquina:

```bash
curl -fsSL https://hermes-city.<tu-subdominio>.workers.dev/install.sh | sudo sh -s -- --uninstall          # conserva /var/lib/agents-city
curl -fsSL https://hermes-city.<tu-subdominio>.workers.dev/install.sh | sudo sh -s -- --uninstall --purge  # borra también config y usuario
```

Si lo instalaste a mano como tu usuario (`register` + `run`, sin servicio), no hay nada que
desinstalar: `pkill -f agents-city-connector` y `rm -rf ~/.config/agents-city`.

Elimina además el edificio en la interfaz si quieres borrar sus pisos, agentes y métricas (la
auditoría se conserva).

**Publicar una Release** (lo hace el mantenedor): `git tag vX.Y.Z && git push origin vX.Y.Z`; el workflow
`release.yml` compila `linux/amd64` y `linux/arm64` (`CGO_ENABLED=0`, `-trimpath`), genera `SHA256SUMS`
(binarios + `scripts/agents-city-helper.sh`) y crea la Release.

**Instalación manual** (sin script ni servicio):

```bash
cd connector && go build -o ../dist-connector/agents-city-connector .
./dist-connector/agents-city-connector register --url https://hermes-city.<tu-subdominio>.workers.dev --token <token>
./dist-connector/agents-city-connector run      # --managed, o los flags --allow-* que necesites
```

El connector abre una conexión **saliente** (no hace falta abrir puertos) y la mantiene con
ping/pong; si se corta, reconecta solo.

## 5. Cloudflare Access (opcional)

Si defines `ACCESS_TEAM_DOMAIN` y `ACCESS_AUD` en `worker/wrangler.toml`, un JWT válido de Access
también concede acceso de administrador. Access corta antes del Worker cualquier petición sin su inicio
de sesión, así que la aplicación necesita una política **Bypass** para todo lo que llega sin navegador y
trae credenciales propias o ninguna:

- `POST /api/connectors/register` y `GET /ws/connector`: rutas de máquina del connector (token de un solo
  uso o secreto Bearer).
- `/install.sh`: lo descarga `curl` para instalar, reinstalar o desinstalar el connector.
- Si usas claves de agente: `/mcp` (claves de tipo `mcp`) y las rutas REST que admiten claves de tipo
  `api` (`Authorization: Bearer ack_…`; la lista blanca está en `worker/src/key-scopes.ts`, p. ej.
  `/api/world` o `/api/buildings/*`). Una política Bypass va por ruta y no distingue la cabecera: esas
  rutas quedan protegidas solo por la autenticación del Worker (sesión de administrador o clave).

## 6. Dominio propio

`worker/wrangler.toml` trae declarado como dominio personalizado **el del mantenedor**. Al desplegar,
Cloudflare crea el registro DNS y emite el certificado, sin tocar nada a mano. Si despliegas desde
otra cuenta, cambia `pattern` por un host de una zona de tu cuenta, o quita el bloque `routes` y
quédate solo con `<tu-subdominio>.workers.dev` (deja `workers_dev = true`):

```toml
routes = [
  { pattern = "agents.example.com", custom_domain = true }   # un host de TU zona
]
workers_dev = true   # sin esto, desplegar con rutas apaga <tu-subdominio>.workers.dev
```

Requisitos y trampas, comprobados en el despliegue del 2026-12-01:

- La zona tiene que estar en la **misma cuenta** que despliega, si no wrangler falla al añadir el
  dominio.
- La primera vez tarda un par de minutos: hasta que Cloudflare no propaga el host, `curl` devuelve
  **522** (no es un fallo del Worker).
- Si quitas `workers_dev = true`, el despliegue desactiva `<tu-subdominio>.workers.dev` y esa URL
  pasa a **404** aunque el dominio propio siga bien.
- Cloudflare Access **no** hace falta: el panel ya exige sesión de administrador.

## Comprobaciones tras desplegar

```bash
URL=https://hermes-city.<tu-subdominio>.workers.dev
curl -s -o /dev/null -w '%{http_code}\n' $URL/api/health         # 200
curl -s -o /dev/null -w '%{http_code}\n' $URL/api/public/world   # 200 (solo la proyección pública)
curl -s -o /dev/null -w '%{http_code}\n' $URL/api/world          # 401 sin sesión
curl -s -o /dev/null -w '%{http_code}\n' $URL/ws/terminal        # 401 sin sesión
```
