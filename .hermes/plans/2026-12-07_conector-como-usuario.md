# El connector como el usuario que instala (heredar su configuración)

## Problema

El connector corre como el usuario de sistema `agentscity` (sin shell, `ProtectHome=read-only`). Eso
hace imposible lo que el panel promete como «administración»: `hermes` no está en su `PATH`, no puede
leer `~/.config`, y la terminal abre bash en vez de zsh porque no hay `SHELL` ni `XDG_RUNTIME_DIR` en
la unidad. Perseguir permisos carpeta por carpeta (grupos, `chmod`) no termina nunca: mañana es
`~/.ssh`, `~/.local/bin`, el socket de Docker o `systemctl --user`.

El instalador ya tiene `--run-as-current`, que usa `${SUDO_USER}`. Nunca se usó, no es el valor por
defecto y, aun pasándolo, el entorno sigue roto: la unidad no exporta `PATH`, ni `SHELL`, ni `HOME`,
y `ProtectHome=read-only` impide que Hermes escriba en `~/.hermes`.

## Decisión

1. **Por defecto, el connector corre como el usuario que ejecutó `sudo`** (`SUDO_USER`). Es lo que el
   usuario espera: el panel administra *su* máquina con *su* configuración.
2. `--run-as-service` conserva el modelo actual (`agentscity`, sin shell, home de solo lectura) para
   quien quiera el connector encerrado.
3. `--run-as-current` se mantiene como alias del comportamiento por defecto (compatibilidad con
   comandos ya escritos).
4. Sin `SUDO_USER` (instalación como root directo) se usa `agentscity`: no se adivina un usuario.

## Cambios

### `public/install.sh`

- Resolver `RUN_USER`: `--run-as-service` → `agentscity`; si no, `SUDO_USER` si existe y es válido;
  si no, `agentscity`.
- Validar el usuario elegido: `getent passwd`, home existente y distinto de `/nonexistent`, shell
  distinta de `nologin`. Si no cumple, abortar con el motivo (nada de caer en silencio a otro modo).
- Unidad systemd, solo en modo usuario:
  - `Environment=HOME=<home>`
  - `Environment=SHELL=<shell del passwd>` (así la terminal abre zsh, no bash)
  - `Environment=PATH=<dirs existentes del usuario>:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`
    donde los dirs son `~/.local/bin`, `~/.local/share/mise/shims`, `~/.cargo/bin`, `~/.bun/bin`,
    `~/go/bin`, `~/bin`, `~/.npm-global/bin` y lo que añada `--path-extra=<dir1,dir2>`.
  - `Environment=XDG_RUNTIME_DIR=/run/user/<uid>` y
    `Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/<uid>/bus` **solo si** ese directorio
    existe (sin sesión abierta no se inventa).
  - `ProtectHome=no`: Hermes y su estado viven en `$HOME` y tienen que poder escribir.
- En modo servicio, todo queda como hoy (`agentscity`, `useradd --system`, `ProtectHome=read-only`).
- `--uninstall` sigue borrando solo el usuario de sistema que creó el instalador; el modo usuario no
  toca la cuenta real (y se comprueba con una prueba).

### `connector/`

- `execEnv()` (connector/exec.go) reenvía también `SHELL`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
  `XDG_CACHE_HOME` y `XDG_STATE_HOME`: hoy solo pasa `HOME`, `USER`, `LOGNAME`, `HERMES_HOME` y los
  dos de sesión, así que un `hermes` que dependa de `XDG_CONFIG_HOME` arranca con otra configuración.
- `defaultShell()` (connector/pty.go) ya respeta `$SHELL`; no cambia, pero ahora la unidad lo define.
- Nada más: el binario sigue siendo el mismo y los permisos de ficheros los decide el sistema.

### Documentación

- `docs/DEPLOY.md` «Modelo de privilegios»: dos modos, qué hereda cada uno y qué concede el sudoers.
- `docs/IMPLEMENTATION.md` §12: nota de seguridad del cambio de modelo.
- `README.md`: la frase que dice que el instalador «crea el usuario `agentscity`» pasa a describir los
  dos modos.

## Riesgos (decirlos antes, no después)

- **El panel pasa a ser tu cuenta.** Con el connector como tu usuario, quien tenga una sesión de
  administración puede leer y escribir lo que puedas tú. Con `--allow-files-all` eso es tu `$HOME`
  entero, incluidas claves de `~/.ssh` que sean legibles.
- **El sudoers deja de ser «solo para el servicio».** La regla `NOPASSWD` nombra a un usuario, no a un
  proceso: tu usuario podrá ejecutar `updates-apply`, `reboot`, `kill`, `self-update` e
  `install-clamav` sin contraseña desde su propia shell. `--run-as-service` evita esto.
- **Es un cambio de comportamiento por defecto**: una reinstalación sin flags migra de `agentscity` a
  tu usuario. Va en las notas de la Release y en el PR.
- No se puede «heredar» zsh sin más: el shell interactivo lee `~/.zshrc`, pero un proceso lanzado por
  systemd no. Por eso el `PATH` y las variables se declaran en la unidad de forma explícita; para lo
  que no esté en esa lista queda `--path-extra`.

## Pruebas (antes del cambio)

- `tests/unit/install-script.test.ts`:
  - por defecto con `SUDO_USER=steve` → `User=steve`, sin `useradd`, `ProtectHome=no`,
    `Environment=PATH=` con `~/.local/bin`, `Environment=SHELL=`, y la regla de sudoers a nombre de
    `steve`;
  - `--run-as-service` → `User=agentscity`, `useradd`, `ProtectHome=read-only` y sin `Environment=`;
  - `SUDO_USER` vacío → `agentscity`;
  - usuario sin home o con `nologin` → el instalador aborta y lo dice;
  - `--uninstall` en modo usuario no ejecuta `userdel steve`.
- Go: `execEnv()` incluye `SHELL` y los `XDG_*` presentes y no inventa los ausentes.
- Regresión: la batería completa (`astro check`, `worker:check`, `test:unit`, `go test -race`,
  `build` + `check:public --dist`, e2e).

## Fuera de alcance

- Ejecutar el connector como root (`--allow-root`) no se toca.
- No se copia ni se enlaza `~/.config`: se hereda por el usuario, no por ficheros.
- No se cambia la ruta de la configuración (`/var/lib/agents-city/connector.json`), que funciona en
  los dos modos.

## Entrega

Release `v0.7.0` (cambia el comportamiento por defecto y el binario). Después de instalarlo, el
usuario reejecuta el instalador una vez con el mismo comando de siempre: sin flags, ya toma su
usuario, su `PATH` y su zsh.
