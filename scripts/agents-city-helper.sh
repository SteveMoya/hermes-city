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
#
# Seguridad: ignora el entorno (re-ejecuta con `env -i` y PATH fijo), no usa evaluación dinámica ni globbing,
# valida cada argumento con `case` (sin expandir nada) y no ejecuta texto recibido.
set -eu
set -f # sin globbing: ningún argumento se expande

# El PATH es fijo: nunca se hereda. (Las pruebas sustituyen SOLO esta línea en una copia.)
HELPER_PATH=/usr/sbin:/usr/bin:/sbin:/bin
PATH=$HELPER_PATH
export PATH

die_usage() {
  echo "agents-city-helper: $1" >&2
  echo "uso: agents-city-helper updates-apply | reboot | kill <pid> <TERM|KILL|HUP>" >&2
  exit 64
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
  *)
    die_usage "subcomando desconocido"
    ;;
esac
