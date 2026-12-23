#!/bin/sh
# Instalador del connector de Agents City (POSIX sh). Revisa este script antes de ejecutarlo.
#
#   curl -fsSL https://<worker>/install.sh | sudo sh -s -- --url https://<worker> --token <token> \
#     [--allow-pty] [--allow-actions] [--allow-files=<dir1,dir2> | --allow-files-all] \
#     [--allow-files-write] [--path-extra=<dir1,dir2>] \
#     [--version vX.Y.Z] [--with-clamav] [--run-as-service] [--no-docker-group] [--locked]
#   curl -fsSL https://<worker>/install.sh | sudo sh -s -- --uninstall [--purge]
#
# Permisos: por defecto los fija el panel de administración (pestaña «Permisos» del servidor), empiezan todos
# APAGADOS y los --allow-* solo son el estado inicial. Para poder activarlos sin reinstalar, este modo deja
# instalados el helper de root y su regla de sudoers. Con --locked el host no acepta cambios desde el panel:
# mandan los --allow-* de este comando y, sin --allow-actions, no se instala ni helper ni sudoers.
#
# Qué hace: descarga el binario (y el helper, salvo con --locked sin --allow-actions) de la Release de GitHub, VERIFICA la firma
# de SHA256SUMS y los checksums antes de instalar nada, registra el connector con el token de un solo uso y lo
# deja como servicio systemd. Por defecto el servicio corre como el usuario que ejecutó `sudo` (así hereda su
# HOME, su PATH y su shell: `hermes` y su configuración existen dentro del panel); `--run-as-service` crea en
# su lugar el usuario de sistema «agentscity», sin shell y con el home de solo lectura. El token llega a
# `register` por stdin (`--token-stdin`): no se imprime ni se guarda en la unidad.
# Variables de prueba: INSTALL_ROOT (prefijo de todas las rutas).
set -eu

REPO="SteveMoya/hermes-city"
# Clave PÚBLICA con la que se firman las Releases (ssh-keygen -Y sign, espacio de nombres agents-city-release).
# La privada vive solo como secreto del workflow de release. Para las pruebas, AGENTS_CITY_SIGNING_PUBKEY
# la sustituye ÚNICAMENTE si INSTALL_ROOT está definido (modo de pruebas): una instalación real la ignora.
SIGNING_PUBKEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGKDKKrjbp4PapiwK/NAlSswcvoBFNUOauloI4yrPPJW"
if [ -n "${INSTALL_ROOT:-}" ] && [ -n "${AGENTS_CITY_SIGNING_PUBKEY:-}" ]; then SIGNING_PUBKEY="$AGENTS_CITY_SIGNING_PUBKEY"; fi
SERVICE_USER="agentscity"
ROOT="${INSTALL_ROOT:-}"
BIN="$ROOT/usr/local/bin/agents-city-connector"
HELPER="$ROOT/usr/local/libexec/agents-city-helper"
SUDOERS="$ROOT/etc/sudoers.d/agents-city"
UNIT="$ROOT/etc/systemd/system/agents-city-connector.service"
STATE="$ROOT/var/lib/agents-city"
CONFIG="$STATE/connector.json"
UNIT_NAME="agents-city-connector.service"

URL=""
TOKEN=""
VERSION="latest"
ALLOW_PTY=0
ALLOW_ACTIONS=0
ALLOW_FILES=""
ALLOW_FILES_SET=0
ALLOW_FILES_WRITE=0
ALLOW_FILES_ALL=0
WITH_CLAMAV=0
# Por defecto, la cuenta que ejecutó sudo (heredar su configuración); --run-as-service lo desactiva.
RUN_AS_SERVICE=0
PATH_EXTRA=""
DOCKER_GROUP=1
LOCKED=0
UNINSTALL=0
PURGE=0
TMP=""

log() { printf '%s\n' "agents-city: $*"; }
die() { printf '%s\n' "agents-city: error: $*" >&2; exit 1; }

cleanup() {
  if [ -n "$TMP" ] && [ -d "$TMP" ]; then rm -rf "$TMP" "$BIN.new"; fi
}
trap cleanup EXIT INT TERM

need_value() { [ "$1" -ge 2 ] || die "la opción $2 necesita un valor"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --url) need_value "$#" "$1"; URL="$2"; shift 2 ;;
    --token) need_value "$#" "$1"; TOKEN="$2"; shift 2 ;;
    --version) need_value "$#" "$1"; VERSION="$2"; shift 2 ;;
    --allow-pty) ALLOW_PTY=1; shift ;;
    --allow-actions) ALLOW_ACTIONS=1; shift ;;
    --allow-files=*) ALLOW_FILES="${1#--allow-files=}"; ALLOW_FILES_SET=1; shift ;;
    --allow-files) need_value "$#" "$1"; ALLOW_FILES="$2"; ALLOW_FILES_SET=1; shift 2 ;;
    --allow-files-all) ALLOW_FILES_ALL=1; shift ;;
    --allow-files-write) ALLOW_FILES_WRITE=1; shift ;;
    --with-clamav) WITH_CLAMAV=1; shift ;;
    # --run-as-current se mantiene como alias del modo por defecto (gana el último flag que se pase).
    --run-as-current) RUN_AS_SERVICE=0; shift ;;
    --run-as-service) RUN_AS_SERVICE=1; shift ;;
    --path-extra=*) PATH_EXTRA="${1#--path-extra=}"; shift ;;
    --path-extra) need_value "$#" "$1"; PATH_EXTRA="$2"; shift 2 ;;
    --no-docker-group) DOCKER_GROUP=0; shift ;;
    --locked) LOCKED=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h|--help) log "uso: ... | sudo sh -s -- --url https://<worker> --token <token> [--allow-pty] [--allow-actions] [--allow-files=<dir1,dir2> | --allow-files-all] [--allow-files-write] [--path-extra=<dir1,dir2>] [--version vX.Y.Z] [--with-clamav] [--run-as-service] [--no-docker-group] [--locked] | --uninstall [--purge]"; exit 0 ;;
    *) die "opción desconocida: $1" ;;
  esac
done

# --- Validación estricta: nada de lo que llegue se interpreta como shell ---------------------------
case "$VERSION" in
  latest) ;;
  v[0-9]*) case "$VERSION" in *[!A-Za-z0-9._-]*) die "--version no es válida" ;; esac ;;
  *) die "--version debe ser latest o vX.Y.Z" ;;
esac
if [ "$UNINSTALL" -eq 0 ]; then
  [ -n "$URL" ] || die "falta --url (https://<worker>)"
  case "$URL" in https://?*) ;; *) die "--url debe empezar por https://" ;; esac
  case "$URL" in *[!A-Za-z0-9._:/-]*) die "--url contiene caracteres no permitidos" ;; esac
fi
if [ -n "$TOKEN" ]; then
  case "$TOKEN" in -*) die "--token no es válido" ;; esac
  case "$TOKEN" in *[!A-Za-z0-9._~+=-]*) die "--token contiene caracteres no permitidos" ;; esac
fi

# --- Almacenamiento (--allow-files) ----------------------------------------------------------------
# El almacenamiento es una acción de administración: --allow-files implica --allow-actions, así que el
# instalador ACTIVA --allow-actions en vez de fallar (el flag solo quedaría inútil sin él). Los
# directorios se validan aquí aunque el connector los revalidará: absolutos, sin «..» y separados por comas.
if [ "$ALLOW_FILES_WRITE" -eq 1 ] && [ "$ALLOW_FILES_SET" -eq 0 ] && [ "$ALLOW_FILES_ALL" -eq 0 ]; then
  die "--allow-files-write exige --allow-files=<dir1,dir2> o --allow-files-all"
fi
# Todo el sistema es un flag APARTE de --allow-files: un `/` pegado por descuido no debe abrirlo, y así
# el comando dice en voz alta lo que hace.
if [ "$ALLOW_FILES_ALL" -eq 1 ] && [ "$ALLOW_FILES_SET" -eq 1 ]; then
  die "--allow-files-all y --allow-files=<dir1,dir2> no se combinan: elige uno"
fi
if [ "$ALLOW_FILES_ALL" -eq 1 ]; then
  log "aviso: --allow-files-all abre TODO el sistema de ficheros al panel (lectura; escritura solo donde pueda el usuario con el que corre el connector)"
  if [ "$ALLOW_ACTIONS" -eq 0 ]; then
    ALLOW_ACTIONS=1
    log "aviso: --allow-files-all activa --allow-actions (el almacenamiento es una acción de administración)"
  fi
fi
if [ "$ALLOW_FILES_SET" -eq 1 ]; then
  [ -n "$ALLOW_FILES" ] || die "--allow-files necesita al menos un directorio (p. ej. --allow-files=/srv/app)"
  case "$ALLOW_FILES" in *[!A-Za-z0-9._/:,-]*) die "--allow-files contiene caracteres no permitidos" ;; esac
  rest="$ALLOW_FILES"
  while [ -n "$rest" ]; do
    case "$rest" in
      *,*) DIRS_ITEM="${rest%%,*}"; rest="${rest#*,}" ;;
      *) DIRS_ITEM="$rest"; rest="" ;;
    esac
    [ -n "$DIRS_ITEM" ] || die "--allow-files tiene un directorio vacío: separa las rutas con comas"
    case "$DIRS_ITEM" in
      /) die "--allow-files no acepta «/»: declara los directorios concretos" ;;
      /*) ;;
      *) die "--allow-files exige rutas absolutas: $DIRS_ITEM" ;;
    esac
    case "/$DIRS_ITEM/" in */../*) die "--allow-files no admite «..»: $DIRS_ITEM" ;; esac
  done
  if [ "$ALLOW_ACTIONS" -eq 0 ]; then
    ALLOW_ACTIONS=1
    log "aviso: --allow-files activa --allow-actions (el almacenamiento es una acción de administración)"
  fi
fi

# El helper de root hace falta si hay acciones ahora o si el panel puede activarlas después.
if [ "$LOCKED" -eq 0 ] || [ "$ALLOW_ACTIONS" -eq 1 ]; then USE_HELPER=1; else USE_HELPER=0; fi

[ "$(id -u)" = "0" ] || die "este instalador necesita root (usa: ... | sudo sh -s -- ...)"

# --- Directorios extra del PATH (--path-extra) ------------------------------------------------------
# Se declaran en la unidad: systemd no lee .zshrc, así que lo que no esté en el PATH del servicio no
# existe para el panel. Comas, rutas absolutas, sin «..», sin «/» y sin espacios (un PATH no los admite).
if [ -n "$PATH_EXTRA" ]; then
  REST="$PATH_EXTRA"
  while [ -n "$REST" ]; do
    case "$REST" in
      *,*) EXTRA_DIR="${REST%%,*}"; REST="${REST#*,}" ;;
      *) EXTRA_DIR="$REST"; REST="" ;;
    esac
    [ -n "$EXTRA_DIR" ] || die "--path-extra tiene un directorio vacío: separa las rutas con comas"
    case "$EXTRA_DIR" in *[!A-Za-z0-9._/-]*) die "--path-extra contiene caracteres no permitidos: $EXTRA_DIR" ;; esac
    case "$EXTRA_DIR" in
      /) die "--path-extra no acepta «/»: declara los directorios concretos" ;;
      /*) ;;
      *) die "--path-extra exige rutas absolutas: $EXTRA_DIR" ;;
    esac
    case "/$EXTRA_DIR/" in */../*) die "--path-extra no admite «..»: $EXTRA_DIR" ;; esac
  done
fi

# --- Desinstalación --------------------------------------------------------------------------------
if [ "$UNINSTALL" -eq 1 ]; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now "$UNIT_NAME" >/dev/null 2>&1 || true
  fi
  rm -f "$UNIT" "$BIN" "$HELPER" "$SUDOERS" "$CONFIG.new" "$UNIT.prev" "$SUDOERS.prev"
  if command -v systemctl >/dev/null 2>&1; then systemctl daemon-reload >/dev/null 2>&1 || true; fi
  if [ "$PURGE" -eq 1 ]; then
    rm -rf "$STATE"
    if id "$SERVICE_USER" >/dev/null 2>&1; then userdel "$SERVICE_USER" >/dev/null 2>&1 || true; fi
    log "desinstalado por completo (configuración y usuario incluidos)"
  else
    log "desinstalado; se conserva $STATE (usa --purge para borrarlo junto con el usuario)"
  fi
  exit 0
fi

[ -n "$URL" ] || die "falta --url"
if [ ! -f "$CONFIG" ] && [ -z "$TOKEN" ]; then die "falta --token (genéralo en «Nuevo servidor»)"; fi

# --- Arquitectura ----------------------------------------------------------------------------------
machine="$(uname -m)"
case "$machine" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) die "arquitectura no soportada: $machine (solo x86_64 y aarch64)" ;;
esac
ASSET="agents-city-connector-linux-$ARCH"
HELPER_ASSET="agents-city-helper.sh"
if [ "$USE_HELPER" -eq 1 ]; then
  command -v visudo >/dev/null 2>&1 || die "visudo no está disponible: no se puede validar sudoers (instala sudo, o usa --locked para un connector sin acciones)"
fi

# --- Descarga y verificación (si algo falla, aborta sin tocar el sistema) --------------------------
if [ "$VERSION" = "latest" ]; then
  BASE="https://github.com/$REPO/releases/latest/download"
else
  BASE="https://github.com/$REPO/releases/download/$VERSION"
fi
TMP="$(mktemp -d)"
log "descargando $ASSET ($VERSION)"
curl -fsSL -o "$TMP/$ASSET" "$BASE/$ASSET" || die "no se pudo descargar $ASSET"
curl -fsSL -o "$TMP/SHA256SUMS" "$BASE/SHA256SUMS" || die "no se pudo descargar SHA256SUMS"
curl -fsSL -o "$TMP/SHA256SUMS.sig" "$BASE/SHA256SUMS.sig" || die "no se pudo descargar SHA256SUMS.sig (¿Release sin firmar? no se instala nada)"
# Firma: demuestra que SHA256SUMS lo publicó quien tiene la clave de releases, aunque alguien controlase el
# origen de la descarga. Si no se puede comprobar, se aborta (nunca se instala sin verificar).
command -v ssh-keygen >/dev/null 2>&1 || die "falta ssh-keygen (OpenSSH 8.0 o posterior) para verificar la firma de la Release"
printf 'agents-city-release %s\n' "$SIGNING_PUBKEY" > "$TMP/allowed_signers"
ssh-keygen -Y verify -f "$TMP/allowed_signers" -I agents-city-release -n agents-city-release -s "$TMP/SHA256SUMS.sig" < "$TMP/SHA256SUMS" >/dev/null 2>&1 \
  || die "la firma de SHA256SUMS no es válida: no se instala nada"
log "firma verificada"
WANTED="$ASSET"
if [ "$USE_HELPER" -eq 1 ]; then
  curl -fsSL -o "$TMP/$HELPER_ASSET" "$BASE/$HELPER_ASSET" || die "no se pudo descargar $HELPER_ASSET"
  WANTED="$ASSET $HELPER_ASSET"
fi
: > "$TMP/wanted.sums"
for name in $WANTED; do
  line="$(grep -E "^[0-9a-f]{64} [ *]?(\./)?$name\$" "$TMP/SHA256SUMS" | head -n 1 || true)"
  [ -n "$line" ] || die "checksum ausente en SHA256SUMS para $name"
  printf '%s\n' "$line" >> "$TMP/wanted.sums"
done
(cd "$TMP" && sha256sum -c wanted.sums >/dev/null 2>&1) || die "el checksum no coincide: no se instala nada"
log "checksum verificado"

# --- ¿Entiende este binario los permisos gestionados? -----------------------------------------------
# Una Release anterior moriría al arrancar con `run --managed`: se comprueba antes de cambiar nada. Se
# ejecuta desde el directorio de destino porque /tmp puede estar montado con noexec.
mkdir -p "$(dirname "$BIN")"
cp "$TMP/$ASSET" "$BIN.new"
chmod 0755 "$BIN.new"
if "$BIN.new" help 2>/dev/null | grep -q -e '--managed'; then MANAGED_SUPPORT=1; else MANAGED_SUPPORT=0; fi
if [ "$LOCKED" -eq 0 ] && [ "$MANAGED_SUPPORT" -eq 0 ]; then
  die "esta versión del connector ($VERSION) no admite permisos desde el panel: usa una más reciente, o --locked con los --allow-* que necesites"
fi

# --- Usuario del servicio --------------------------------------------------------------------------
# Por defecto el connector corre como la cuenta que ejecutó `sudo`: hereda su HOME, su PATH y su shell,
# que es lo que hace que `hermes` y su configuración existan dentro del panel. `--run-as-service` crea
# en su lugar el usuario de sistema encerrado (sin shell, sin home propio y con ProtectHome read-only).
# Sin SUDO_USER (instalación como root a secas) no se adivina una cuenta: se usa el usuario de sistema.
RUN_HOME=""
RUN_SHELL=""
if [ "$RUN_AS_SERVICE" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER:-}" != "root" ]; then
  RUN_USER="$SUDO_USER"
  command -v getent >/dev/null 2>&1 || die "falta getent para resolver el usuario $RUN_USER: usa --run-as-service"
  PASSWD_LINE="$(getent passwd "$RUN_USER" 2>/dev/null || true)"
  [ -n "$PASSWD_LINE" ] || die "el usuario $RUN_USER (el que ejecutó sudo) no existe en este sistema: usa --run-as-service para el usuario de sistema"
  RUN_HOME="$(printf '%s\n' "$PASSWD_LINE" | cut -d: -f6)"
  RUN_SHELL="$(printf '%s\n' "$PASSWD_LINE" | cut -d: -f7)"
  case "$RUN_HOME" in
    ""|/|/nonexistent) die "el usuario $RUN_USER no tiene un home utilizable («$RUN_HOME»): usa --run-as-service" ;;
  esac
  [ -d "$RUN_HOME" ] || die "el home de $RUN_USER no existe ($RUN_HOME): usa --run-as-service"
  case "$RUN_SHELL" in
    ""|*/nologin|*/false) die "el usuario $RUN_USER no tiene shell ($RUN_SHELL); la terminal del panel no podría abrirse: usa --run-as-service" ;;
  esac
  log "el connector correrá como $RUN_USER (home $RUN_HOME, shell $RUN_SHELL)"
else
  RUN_USER="$SERVICE_USER"
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    NOLOGIN="/usr/sbin/nologin"
    [ -x "$NOLOGIN" ] || NOLOGIN="/bin/false"
    useradd --system --home-dir /var/lib/agents-city --no-create-home --shell "$NOLOGIN" "$SERVICE_USER"
    log "usuario de sistema $SERVICE_USER creado"
  fi
  # Grupo docker: permite `docker ps` / `docker stats` en la terminal de solo lectura. OJO: quien pertenece al
  # grupo docker puede obtener root en la máquina (montando / en un contenedor), así que el servicio queda con
  # ese poder. Solo si Docker está instalado; --no-docker-group lo evita y retira una pertenencia anterior.
  if command -v getent >/dev/null 2>&1 && getent group docker >/dev/null 2>&1; then
    if [ "$DOCKER_GROUP" -eq 1 ]; then
      usermod -aG docker "$SERVICE_USER"
      log "AVISO: $SERVICE_USER pertenece al grupo docker (equivale a root en esta máquina); usa --no-docker-group para evitarlo"
    else
      gpasswd -d "$SERVICE_USER" docker >/dev/null 2>&1 || true
    fi
  fi
  # Grupo clamav: permite al servicio LEER la base de firmas (freshclam la escribe como root). Sin esta
  # pertenencia, `clamscan` sale con código 2 «Failed to load database» y el panel no puede escanear nada.
  # Es lectura de firmas, no privilegio de root: solo se añade si el grupo existe.
  if command -v getent >/dev/null 2>&1 && getent group clamav >/dev/null 2>&1; then
    usermod -aG clamav "$SERVICE_USER" || true
    log "usuario $SERVICE_USER añadido al grupo clamav (lectura de la base de firmas)"
  fi
fi

# --- PATH del servicio ------------------------------------------------------------------------------
# systemd no lee .zshrc ni .zprofile: lo que no esté en este PATH no existe para el connector (ni para
# `hermes` ni para los shims de mise). Se declaran solo los directorios del usuario que existen de
# verdad, más los de --path-extra. En modo servicio se queda el PATH estándar del sistema.
SERVICE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
if [ -n "$RUN_HOME" ]; then
  USER_PATH=""
  add_user_dir() {
    [ -d "$1" ] || return 0
    case ":$USER_PATH:" in *":$1:"*) return 0 ;; esac
    USER_PATH="${USER_PATH:+$USER_PATH:}$1"
  }
  add_user_dir "$RUN_HOME/.local/bin"
  add_user_dir "$RUN_HOME/.local/share/mise/shims"
  add_user_dir "$RUN_HOME/.cargo/bin"
  add_user_dir "$RUN_HOME/.bun/bin"
  add_user_dir "$RUN_HOME/go/bin"
  add_user_dir "$RUN_HOME/bin"
  add_user_dir "$RUN_HOME/.npm-global/bin"
  if [ -n "$PATH_EXTRA" ]; then
    for EXTRA_DIR in $(printf '%s' "$PATH_EXTRA" | tr ',' ' '); do
      if [ -d "$EXTRA_DIR" ]; then
        add_user_dir "$EXTRA_DIR"
      else
        log "aviso: --path-extra $EXTRA_DIR no existe y se omite"
      fi
    done
  fi
  if [ -n "$USER_PATH" ]; then SERVICE_PATH="$USER_PATH:$SERVICE_PATH"; fi
fi

# --- Instalación de ficheros -----------------------------------------------------------------------
mkdir -p "$STATE" "$(dirname "$UNIT")"
mv -f "$BIN.new" "$BIN"
chmod 0750 "$STATE"
chown "$RUN_USER" "$STATE"
# El connector reescribe connector.json al cambiar permisos, y la cuenta puede no ser la de la instalación
# anterior. Con -h y sin seguir enlaces: el directorio es del usuario del servicio, que podría haber puesto
# ahí un enlace a un fichero de root.
if [ -f "$CONFIG" ] && [ ! -L "$CONFIG" ]; then chown -h "$RUN_USER" "$CONFIG"; fi

if [ "$USE_HELPER" -eq 1 ]; then
  mkdir -p "$(dirname "$HELPER")"
  cp "$TMP/$HELPER_ASSET" "$HELPER.new"
  chown root:root "$HELPER.new"
  chmod 0755 "$HELPER.new"
  mv -f "$HELPER.new" "$HELPER"
  mkdir -p "$(dirname "$SUDOERS")"
  HELPER_PATH="/usr/local/libexec/agents-city-helper"
  # `Defaults!<helper> !requiretty` solo lo entiende el sudo clásico (sudo-rs, el de Ubuntu reciente, no
  # implementa `requiretty` y lo rechaza como «unknown setting»). Primero se prueba la regla completa
  # (sudo clásico, donde en algunas distros requiretty viene activo) y, si visudo la rechaza, se repite
  # sin esa línea: así sirve a ambos sin adivinar qué sudo hay. Ninguna regla contiene el token.
  write_sudoers() {
    rm -f "$SUDOERS.new"
    {
      printf '%s\n' "# Agents City: el usuario del servicio solo puede ejecutar el helper (nada más)."
      [ "$1" = "with-requiretty" ] && printf '%s\n' "Defaults!$HELPER_PATH !requiretty"
      # --locked enumera los subcomandos. En modo gestionado se autoriza el helper entero: su lista de
      # subcomandos es cerrada, valida cada argumento y es de root, y así un subcomando nuevo no exige
      # reinstalar para que sudo deje de pedir contraseña.
      if [ "$LOCKED" -eq 0 ]; then
        printf '%s\n' "$RUN_USER ALL=(root) NOPASSWD: $HELPER_PATH"
      else
        printf '%s\n' "$RUN_USER ALL=(root) NOPASSWD: $HELPER_PATH updates-apply, $HELPER_PATH reboot, $HELPER_PATH kill *, $HELPER_PATH self-update *, $HELPER_PATH install-clamav, $HELPER_PATH clean-cache, $HELPER_PATH shutdown, $HELPER_PATH install-crowdsec, $HELPER_PATH crowdsec-status, $HELPER_PATH crowdsec-enroll"
      fi
    } > "$SUDOERS.new"
    chmod 0440 "$SUDOERS.new"
  }
  write_sudoers with-requiretty
  if ! VISUDO_OUT="$(visudo -cf "$SUDOERS.new" 2>&1)"; then
    write_sudoers plain
    if ! VISUDO_OUT="$(visudo -cf "$SUDOERS.new" 2>&1)"; then
      printf '%s\n' "agents-city: regla de sudoers generada:" >&2
      sed 's/^/  | /' "$SUDOERS.new" >&2
      printf '%s\n' "agents-city: salida de visudo:" >&2
      printf '%s\n' "$VISUDO_OUT" | sed 's/^/  | /' >&2
      rm -f "$SUDOERS.new" "$SUDOERS"
      die "visudo rechazó la regla de sudoers: abortado (el binario y el helper ya instalados no están en uso; usa --uninstall para quitarlos)"
    fi
  fi
  mv -f "$SUDOERS.new" "$SUDOERS"
  if [ -n "$RUN_HOME" ]; then
    log "AVISO: sudoers permite a $RUN_USER ejecutar el helper sin contraseña (updates-apply, reboot, kill, self-update, install-clamav, clean-cache, shutdown, install-crowdsec, crowdsec-status, crowdsec-enroll)"
  fi
else
  # Reinstalar sin acciones retira cualquier permiso anterior.
  rm -f "$SUDOERS" "$HELPER"
fi

# --- ClamAV opcional -------------------------------------------------------------------------------
# Antes del registro: puede tardar minutos, y entre guardar los permisos y reiniciar no debe pasar tiempo.
if [ "$WITH_CLAMAV" -eq 1 ]; then
  if command -v apt-get >/dev/null 2>&1; then apt-get install -y clamav >/dev/null
  elif command -v dnf >/dev/null 2>&1; then dnf install -y clamav clamav-update >/dev/null
  elif command -v pacman >/dev/null 2>&1; then pacman -S --noconfirm clamav >/dev/null
  else log "aviso: gestor de paquetes desconocido, ClamAV no se instaló"; fi
fi

# --- Registro --------------------------------------------------------------------------------------
# Un `--token` significa «regístrame ahora»: sustituye el registro guardado. Conservarlo era el fallo
# que dejaba un servidor muerto tras desinstalar sin --purge (o tras revocar): el servicio arrancaba con
# un secreto ya invalidado, el panel seguía en «sin connector» y el instalador decía «listo».
# El registro nuevo se escribe aparte y solo sustituye al bueno si el servidor lo acepta.
FLAGS=""
if [ "$ALLOW_ACTIONS" -eq 1 ]; then FLAGS="$FLAGS --allow-actions"; fi
# El almacenamiento se persiste en connector.json: la unidad no necesita estos flags. Sin espacios en
# la lista (validada arriba), la expansión sin comillas de abajo sigue dando un solo argumento.
if [ "$ALLOW_FILES_SET" -eq 1 ]; then FLAGS="$FLAGS --allow-files $ALLOW_FILES"; fi
if [ "$ALLOW_FILES_ALL" -eq 1 ]; then FLAGS="$FLAGS --allow-files-all"; fi
if [ "$ALLOW_FILES_WRITE" -eq 1 ]; then FLAGS="$FLAGS --allow-files-write"; fi
if [ "$RUN_USER" = "root" ]; then ROOT_FLAG=" --allow-root"; else ROOT_FLAG=""; fi
# Los permisos se fijan después, con `permissions`. Solo una Release sin ese comando los recibe al registrar.
if [ "$MANAGED_SUPPORT" -eq 1 ]; then REGISTER_FLAGS=""; else REGISTER_FLAGS="$FLAGS"; fi
command -v runuser >/dev/null 2>&1 || die "falta runuser para ejecutar el connector como $RUN_USER"
if [ -z "$TOKEN" ]; then
  log "sin --token: se conserva el registro existente en $CONFIG"
else
  NEW_CONFIG="$CONFIG.new"
  rm -f "$NEW_CONFIG"
  # shellcheck disable=SC2086
  # El token entra por stdin: en argv se vería en `ps` mientras corre el registro.
  if ! printf '%s\n' "$TOKEN" | runuser -u "$RUN_USER" -- "$BIN" register --url "$URL" --token-stdin --config "$NEW_CONFIG"$ROOT_FLAG$REGISTER_FLAGS >/dev/null; then
    rm -f "$NEW_CONFIG"
    if [ -f "$CONFIG" ]; then
      die "el registro falló (¿token caducado o ya usado?): genera un token nuevo y repite el comando. Se conserva el registro anterior en $CONFIG, que puede estar revocado"
    fi
    die "el registro falló (¿token caducado o ya usado?): genera un token nuevo en el panel"
  fi
  chmod 0600 "$NEW_CONFIG" 2>/dev/null || true
  mv -f "$NEW_CONFIG" "$CONFIG"
  log "registro nuevo guardado en $CONFIG (sustituye al anterior)"
fi

# --- Permisos guardados -----------------------------------------------------------------------------
# Los flags son el estado completo: lo que no se pasa queda apagado. Excepción: un servidor que ya estaba
# gestionado y se reinstala sin --allow-* conserva lo que se fijó desde el panel.
if [ "$MANAGED_SUPPORT" -eq 1 ]; then
  if [ "$LOCKED" -eq 1 ]; then MODE="--locked"; else MODE="--managed"; fi
  if [ "$LOCKED" -eq 0 ] && [ "$ALLOW_PTY" -eq 1 ]; then FLAGS="$FLAGS --allow-pty"; fi
  # shellcheck disable=SC2086
  runuser -u "$RUN_USER" -- "$BIN" permissions $MODE --config "$CONFIG"$ROOT_FLAG$FLAGS >/dev/null \
    || die "no se pudieron guardar los permisos en $CONFIG"
fi

# --- Unidad systemd --------------------------------------------------------------------------------
EXEC="$BIN run --config $CONFIG"
if [ "$RUN_USER" = "root" ]; then EXEC="$EXEC --allow-root"; fi
if [ "$LOCKED" -eq 0 ]; then
  # Esta unidad es de root: --managed aquí es lo que autoriza al panel a cambiar los permisos.
  EXEC="$EXEC --managed"
else
  if [ "$ALLOW_PTY" -eq 1 ]; then EXEC="$EXEC --allow-pty"; fi
  # Siempre explícito: una reinstalación sin --allow-actions debe revocar el permiso guardado en connector.json.
  if [ "$ALLOW_ACTIONS" -eq 1 ]; then EXEC="$EXEC --allow-actions=true"; else EXEC="$EXEC --allow-actions=false"; fi
fi
# Una copia de «Reinstalar» desde el panel que quedó a medias no puede deshacer esta instalación.
rm -f "$UNIT.prev" "$SUDOERS.prev"
{
  # Marca de root: con ella el helper se niega a pasar este servidor a permisos gestionados.
  if [ "$LOCKED" -eq 1 ]; then printf '%s\n' "# agents-city-mode: locked"; fi
  printf '%s\n' "[Unit]"
  printf '%s\n' "Description=Agents City connector"
  printf '%s\n' "After=network-online.target"
  printf '%s\n' "Wants=network-online.target"
  printf '\n%s\n' "[Service]"
  printf '%s\n' "User=$RUN_USER"
  if [ -n "$RUN_HOME" ]; then
    # Entorno explícito: el servicio no es una sesión de login, así que lo que no se declare aquí no
    # existe (de ahí que `hermes` y la configuración del usuario no aparecieran con el usuario de sistema).
    printf '%s\n' "Environment=HOME=$RUN_HOME"
    printf '%s\n' "Environment=SHELL=$RUN_SHELL"
    printf '%s\n' "Environment=PATH=$SERVICE_PATH"
    RUN_UID="$(id -u "$RUN_USER" 2>/dev/null || true)"
    if [ -n "$RUN_UID" ] && [ -d "/run/user/$RUN_UID" ]; then
      printf '%s\n' "Environment=XDG_RUNTIME_DIR=/run/user/$RUN_UID"
      printf '%s\n' "Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$RUN_UID/bus"
    fi
  fi
  printf '%s\n' "ExecStart=$EXEC"
  printf '%s\n' "Restart=always"
  printf '%s\n' "RestartSec=5"
  if [ "$USE_HELPER" -eq 0 ]; then printf '%s\n' "NoNewPrivileges=yes"; fi
  if [ -n "$RUN_HOME" ]; then
    # El home del usuario es donde vive su estado (Hermes escribe en ~/.hermes): tiene que poder escribir.
    printf '%s\n' "ProtectHome=no"
  else
    printf '%s\n' "ProtectHome=read-only"
  fi
  if [ "$USE_HELPER" -eq 0 ]; then
    # Con acciones (o si el panel puede activarlas), el helper root hereda este espacio de nombres vía sudo: ProtectSystem/PrivateTmp
    # dejarían /usr, /etc y /var en solo lectura (apt y pacman fallarían) y /tmp vacío para el antivirus.
    printf '%s\n' "ProtectSystem=strict"
    printf '%s\n' "PrivateTmp=yes"
    printf '%s\n' "ReadWritePaths=/var/lib/agents-city"
  fi
  printf '\n%s\n' "[Install]"
  printf '%s\n' "WantedBy=multi-user.target"
} > "$UNIT"
chmod 0644 "$UNIT"

systemctl daemon-reload
systemctl enable "$UNIT_NAME"
# `restart` y no `enable --now`: en una reinstalación el servicio ya está activo y seguiría corriendo el
# proceso viejo con su modo y sus permisos anteriores. Va al final: si esto se lanzó desde la terminal del
# panel, el reinicio la corta, pero systemd ya tiene la orden y el servicio vuelve.
log "reiniciando el connector (si usas la terminal del panel, se cortará ahora)"
systemctl restart "$UNIT_NAME" || true
# `restart` devuelve 0 aunque el servicio muera al instante (registro rechazado, configuración
# inválida). Sin comprobarlo, el instalador decía «listo» con el conector caído.
if command -v systemctl >/dev/null 2>&1; then
  tries=0
  while [ "$tries" -lt 3 ] && ! systemctl is-active --quiet "$UNIT_NAME" >/dev/null 2>&1; do
    tries=$((tries + 1))
    sleep 1
  done
  if ! systemctl is-active --quiet "$UNIT_NAME" >/dev/null 2>&1; then
    systemctl status "$UNIT_NAME" --no-pager 2>/dev/null || true
    command -v journalctl >/dev/null 2>&1 && journalctl -u "$UNIT_NAME" -n 20 --no-pager 2>/dev/null
    die "$UNIT_NAME no quedó activo: el conector no está funcionando (revisa «journalctl -u $UNIT_NAME -e»)"
  fi
fi
if [ -n "$RUN_HOME" ]; then
  log "corre como $RUN_USER: hereda su home, su PATH y su shell ($RUN_SHELL); para el modo encerrado, reinstala con --run-as-service"
fi
if [ "$LOCKED" -eq 1 ]; then
  log "permisos bloqueados por el host (--locked): para cambiarlos, reinstala con otros --allow-*"
else
  log "permisos: se activan en el panel, en la pestaña «Permisos» del servidor (una instalación nueva los deja apagados)"
fi
log "listo: el servidor aparecerá en la ciudad en unos segundos (systemctl status $UNIT_NAME)"
