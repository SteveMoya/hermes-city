#!/bin/sh
# agents-city-helper — helper privilegiado del connector de agents.city (Fase 5).
#
# Instalación (como root; el connector corre SIN privilegios y lo invoca con `sudo -n`):
#
#   install -o root -g root -m 0755 agents-city-helper.sh /usr/local/libexec/agents-city-helper
#   # /etc/sudoers.d/agents-city (visudo -f): solo ESTE binario, sin contraseña:
#   #   <usuario-del-connector> ALL=(root) NOPASSWD: /usr/local/libexec/agents-city-helper
#
# Subcomandos CERRADOS (cualquier otra cosa → exit 64 con mensaje):
#
#   updates-apply        actualiza con el gestor presente (apt, dnf o pacman)
#   reboot               reinicia el servidor
#   kill <pid> <sig>     envía TERM, KILL o HUP a un proceso (pid entero > 1)
#   install-clamav       instala ClamAV con el gestor presente y actualiza sus firmas (best-effort)
#   clean-cache          libera la caché del gestor presente y reporta los MiB liberados (medidos)
#   self-update [ver]    instala la última Release (o vX.Y.Z) firmada del connector y de este helper,
#                        y programa el reinicio del servicio
#
# Seguridad: ignora el entorno (re-ejecuta con `env -i` y PATH fijo), no usa evaluación dinámica ni globbing,
# valida cada argumento con `case` (sin expandir nada) y no ejecuta texto recibido.
set -eu
set -f # sin globbing: ningún argumento se expande

# El PATH es fijo: nunca se hereda. (Las pruebas sustituyen SOLO esta línea en una copia.)
HELPER_PATH=/usr/sbin:/usr/bin:/sbin:/bin
PATH=$HELPER_PATH
export PATH

# Origen y destino de las actualizaciones del connector (mismos que public/install.sh).
# (Las pruebas sustituyen SOLO estas líneas en una copia.)
RELEASE_REPO=SteveMoya/hermes-city
RELEASE_PUBKEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGKDKKrjbp4PapiwK/NAlSswcvoBFNUOauloI4yrPPJW"
CONNECTOR_BIN=/usr/local/bin/agents-city-connector
CONNECTOR_UNIT=agents-city-connector.service

die_usage() {
  echo "agents-city-helper: $1" >&2
  echo "uso: agents-city-helper updates-apply | reboot | kill <pid> <TERM|KILL|HUP> | install-clamav | clean-cache | self-update [latest|vX.Y.Z]" >&2
  exit 64
}

die_update() {
  echo "agents-city-helper: $1" >&2
  exit 70
}

# --- entorno limpio -------------------------------------------------------------------------
# Si queda cualquier variable ajena (LD_PRELOAD, DEBIAN_FRONTEND, …) se re-ejecuta una sola vez
# con `env -i`. Si aun así hubiera suciedad, se aborta (evita bucles y saltos de la limpieza).
dirty=$(env | while IFS= read -r line; do
  case $line in
    PATH=* | LC_ALL=* | PWD=* | OLDPWD=* | SHLVL=* | _=* | AGENTS_CITY_HELPER_REEXEC=*) ;;
    *)
      echo x
      break
      ;;
  esac
done)
if [ -n "$dirty" ]; then
  if [ "${AGENTS_CITY_HELPER_REEXEC:-}" = "1" ]; then
    echo "agents-city-helper: entorno no limpio tras la limpieza; abortando" >&2
    exit 70
  fi
  exec env -i PATH="$HELPER_PATH" LC_ALL=C AGENTS_CITY_HELPER_REEXEC=1 /bin/sh "$0" "$@"
fi
LC_ALL=C
export LC_ALL

# --- utilidades -----------------------------------------------------------------------------
# Lee el PPid de un pid desde /proc (sin procesos externos). Imprime vacío si no se puede.
ppid_of() {
  [ -r "/proc/$1/status" ] || return 0
  while IFS= read -r l; do
    case $l in
      PPid:*)
        # Sin comillas a propósito: la separación de palabras recorta el tabulador de /proc y el globbing
        # está desactivado (set -f al inicio).
        # shellcheck disable=SC2086
        set -- ${l#PPid:}
        echo "$1"
        return 0
        ;;
    esac
  done <"/proc/$1/status"
}

is_kernel_thread() {
  [ "$1" = "2" ] && return 0
  parent=$(ppid_of "$1")
  [ "$parent" = "2" ]
}

cmd_updates_apply() {
  if command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update </dev/null
    DEBIAN_FRONTEND=noninteractive apt-get -y upgrade </dev/null
  elif command -v dnf >/dev/null 2>&1; then
    dnf -y upgrade </dev/null
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Syu --noconfirm </dev/null
  else
    echo "agents-city-helper: no se detectó apt, dnf ni pacman" >&2
    exit 69
  fi
}

cmd_reboot() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl reboot
  elif command -v reboot >/dev/null 2>&1; then
    reboot
  else
    echo "agents-city-helper: no se encontró systemctl ni reboot" >&2
    exit 69
  fi
}

cmd_kill() {
  pid=$1
  sig=$2
  # pid: solo dígitos, sin ceros a la izquierda, como mucho 8 cifras.
  case $pid in
    '' | *[!0-9]* | 0*) die_usage "pid no válido" ;;
  esac
  [ "${#pid}" -le 8 ] || die_usage "pid no válido"
  [ "$pid" -gt 1 ] || die_usage "pid no permitido"
  case $sig in
    TERM | KILL | HUP) ;;
    *) die_usage "señal no permitida (TERM, KILL o HUP)" ;;
  esac
  # Nunca a sí mismo, a su padre (sudo) ni al padre de este (el connector).
  own_parent=$PPID
  grand_parent=$(ppid_of "$own_parent")
  if [ "$pid" = "$$" ] || [ "$pid" = "$own_parent" ] || [ "$pid" = "$grand_parent" ]; then
    die_usage "no se puede señalar al propio helper ni al connector"
  fi
  if [ ! -d "/proc/$pid" ]; then
    echo "agents-city-helper: el proceso $pid no existe" >&2
    exit 66
  fi
  if is_kernel_thread "$pid"; then
    die_usage "no se señalan hilos del kernel"
  fi
  kill -s "$sig" "$pid"
}

# --- ClamAV -----------------------------------------------------------------------------------
# Instala ClamAV con el gestor presente. Idempotente: si `clamscan` ya existe, no toca nada. La
# actualización de firmas (freshclam) es best-effort: sin red la instalación sigue siendo válida.
cmd_install_clamav() {
  if command -v clamscan >/dev/null 2>&1; then
    echo "ClamAV ya está instalado"
    return 0
  fi
  if command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y clamav </dev/null
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y clamav clamav-update </dev/null
  elif command -v pacman >/dev/null 2>&1; then
    pacman -S --noconfirm clamav </dev/null
  else
    echo "agents-city-helper: no se detectó apt, dnf ni pacman" >&2
    exit 69
  fi
  if command -v freshclam >/dev/null 2>&1; then
    freshclam </dev/null || echo "agents-city-helper: no se pudo actualizar la base de firmas (¿sin red?)" >&2
  fi
}

# --- actualización del connector ---------------------------------------------------------------
# Instala la Release firmada (binario + este helper) y programa el reinicio del servicio.
# Sin firma válida no se toca nada; todo se descarga y verifica antes de reemplazar.
cmd_self_update() {
  want=$1
  case $want in
    latest) ;;
    v*)
      rest=${want#v}
      major=${rest%%.*}
      rem=${rest#*.}
      minor=${rem%%.*}
      patch=${rem#*.}
      [ "$rem" != "$rest" ] || die_usage "versión no válida (latest o vX.Y.Z)"
      case $rem in *.*) ;; *) die_usage "versión no válida (latest o vX.Y.Z)" ;; esac
      case $patch in *.*) die_usage "versión no válida (latest o vX.Y.Z)" ;; esac
      for part in "$major" "$minor" "$patch"; do
        case $part in '' | *[!0-9]*) die_usage "versión no válida (latest o vX.Y.Z)" ;; esac
      done
      ;;
    *) die_usage "versión no válida (latest o vX.Y.Z)" ;;
  esac

  for bin in curl ssh-keygen sha256sum install systemd-run; do
    command -v "$bin" >/dev/null 2>&1 || die_update "falta $bin en este servidor"
  done

  machine=$(uname -m)
  case $machine in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) die_update "arquitectura no soportada: $machine" ;;
  esac
  asset="agents-city-connector-linux-$arch"

  if [ "$want" = latest ]; then
    base="https://github.com/$RELEASE_REPO/releases/latest/download"
  else
    base="https://github.com/$RELEASE_REPO/releases/download/$want"
  fi

  tmp=$(mktemp -d) || die_update "no se pudo crear un directorio temporal"
  trap 'rm -rf "$tmp"' EXIT INT TERM
  curl -fsSL -o "$tmp/$asset" "$base/$asset" || die_update "no se pudo descargar $asset"
  curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" || die_update "no se pudo descargar SHA256SUMS"
  curl -fsSL -o "$tmp/SHA256SUMS.sig" "$base/SHA256SUMS.sig" || die_update "la Release no está firmada: no se instala nada"
  curl -fsSL -o "$tmp/agents-city-helper.sh" "$base/agents-city-helper.sh" || die_update "no se pudo descargar el helper"

  # La firma demuestra que SHA256SUMS lo publicó quien tiene la clave de releases, aunque el origen
  # de la descarga estuviera comprometido. Sin firma válida no se reemplaza nada.
  printf 'agents-city-release %s\n' "$RELEASE_PUBKEY" > "$tmp/allowed_signers"
  ssh-keygen -Y verify -f "$tmp/allowed_signers" -I agents-city-release -n agents-city-release \
    -s "$tmp/SHA256SUMS.sig" < "$tmp/SHA256SUMS" >/dev/null 2>&1 \
    || die_update "la firma de SHA256SUMS no es válida: no se instala nada"

  : > "$tmp/wanted.sums"
  for name in "$asset" agents-city-helper.sh; do
    line=$(grep -E "^[0-9a-f]{64} [ *]?(\./)?$name\$" "$tmp/SHA256SUMS" | head -n 1 || true)
    [ -n "$line" ] || die_update "checksum ausente en SHA256SUMS para $name"
    printf '%s\n' "$line" >> "$tmp/wanted.sums"
  done
  (cd "$tmp" && sha256sum -c wanted.sums >/dev/null 2>&1) || die_update "el checksum no coincide: no se instala nada"

  # Versión efectiva: con `latest` la dice la PRIMERA redirección (sin -L). Con -L curl termina en
  # release-assets.githubusercontent.com ── la URL firmada del CDN, que no lleva el tag ── y el
  # subcomando moría con «respuesta inesperada» (código 70) aunque la Release existiese.
  tag=$want
  if [ "$want" = latest ]; then
    final=$(curl -fsS -o /dev/null -w '%{redirect_url}' "$base/SHA256SUMS") || die_update "no se pudo resolver la última versión"
    case $final in
      */releases/download/*/*)
        tag=${final#*/releases/download/}
        tag=${tag%%/*}
        ;;
      *) die_update "respuesta inesperada al resolver la última versión" ;;
    esac
  fi

  # Reemplazo atómico: primero el binario y después este helper (el que corre sigue en memoria).
  install -m 0755 -o root -g root "$tmp/$asset" "$CONNECTOR_BIN.new" \
    || die_update "no se pudo escribir junto a $CONNECTOR_BIN (¿servicio con ProtectSystem? reinstala una vez con install.sh)"
  mv -f "$CONNECTOR_BIN.new" "$CONNECTOR_BIN" || die_update "no se pudo reemplazar $CONNECTOR_BIN"
  install -m 0755 -o root -g root "$tmp/agents-city-helper.sh" "$0.new" \
    || die_update "no se pudo escribir junto a $0"
  mv -f "$0.new" "$0" || die_update "no se pudo reemplazar $0"

  # Reinicio diferido: reiniciar en el acto cortaría al connector que pidió la acción.
  systemd-run --quiet --collect --on-active=5 --unit=agents-city-self-restart \
    /bin/systemctl restart "$CONNECTOR_UNIT" >/dev/null 2>&1 \
    || die_update "actualizado a $tag, pero no se pudo programar el reinicio: reinicia a mano ($CONNECTOR_UNIT)"

  echo "connector actualizado a $tag; el servicio se reinicia en 5 s"
}

# --- caché de paquetes -------------------------------------------------------------------------
# Libera la caché del gestor presente y reporta lo liberado en MiB, MEDIDO antes y después. Sin
# argumentos: el gestor decide la única ruta que se toca, nunca el llamador.
size_mib() {
  if ! command -v du >/dev/null 2>&1; then
    echo ""
    return 0
  fi
  du -sm "$1" 2>/dev/null | cut -f1
}

cmd_clean_cache() {
  if command -v apt-get >/dev/null 2>&1; then
    manager=apt
    cache=/var/cache/apt/archives
  elif command -v dnf >/dev/null 2>&1; then
    manager=dnf
    cache=/var/cache/dnf
  elif command -v pacman >/dev/null 2>&1; then
    manager=pacman
    cache=/var/cache/pacman/pkg
  else
    echo "agents-city-helper: no se detectó apt, dnf ni pacman" >&2
    exit 69
  fi
  # pacman no trae paccache en el paquete base: sin él no se toca nada (mejor que borrar de más).
  if [ "$manager" = pacman ] && ! command -v paccache >/dev/null 2>&1; then
    echo "agents-city-helper: la limpieza de pacman necesita paccache (pacman-contrib)" >&2
    exit 69
  fi
  before=$(size_mib "$cache")
  case $manager in
    apt) DEBIAN_FRONTEND=noninteractive apt-get clean </dev/null ;;
    dnf) dnf clean all </dev/null ;;
    pacman) paccache -r -k 2 </dev/null ;;
  esac
  after=$(size_mib "$cache")
  freed=""
  if [ -n "$before" ] && [ -n "$after" ]; then
    freed=$((before - after))
    if [ "$freed" -lt 0 ]; then
      freed=0
    fi
  fi
  echo "manager=$manager cache=$cache before=$before after=$after freed=$freed"
}

# --- despacho (lista cerrada) ---------------------------------------------------------------
[ "$#" -ge 1 ] || die_usage "falta el subcomando"
sub=$1
shift
case $sub in
  updates-apply)
    [ "$#" -eq 0 ] || die_usage "updates-apply no admite argumentos"
    cmd_updates_apply
    ;;
  reboot)
    [ "$#" -eq 0 ] || die_usage "reboot no admite argumentos"
    cmd_reboot
    ;;
  kill)
    [ "$#" -eq 2 ] || die_usage "kill requiere <pid> <sig>"
    cmd_kill "$1" "$2"
    ;;
  install-clamav)
    [ "$#" -eq 0 ] || die_usage "install-clamav no admite argumentos"
    cmd_install_clamav
    ;;
  clean-cache)
    [ "$#" -eq 0 ] || die_usage "clean-cache no admite argumentos"
    cmd_clean_cache
    ;;
  self-update)
    [ "$#" -le 1 ] || die_usage "self-update admite como mucho una versión"
    cmd_self_update "${1:-latest}"
    ;;
  *)
    die_usage "subcomando desconocido"
    ;;
esac
