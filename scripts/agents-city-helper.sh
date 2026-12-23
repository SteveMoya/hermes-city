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
#   shutdown             apaga el servidor (no vuelve a encenderse solo)
#   kill <pid> <sig>     envía TERM, KILL o HUP a un proceso (pid entero > 1)
#   install-clamav       instala ClamAV con el gestor presente y actualiza sus firmas (best-effort)
#   clean-cache          libera la caché del gestor presente y reporta los MiB liberados (medidos)
#   install-crowdsec     instala CrowdSec y su bouncer de cortafuegos desde el repositorio OFICIAL firmado
#                        (apt o dnf/yum), con la huella de la clave fijada aquí; nunca ejecuta scripts remotos
#   crowdsec-status      versión, alertas (≤ 50) y decisiones (≤ 100) de cscli en JSON, separadas por marcas
#   crowdsec-enroll      inscribe la instancia en la CrowdSec Console. La clave se lee de la ENTRADA ESTÁNDAR
#                        (una línea): en la línea de órdenes quedaría en el registro de sudo y en `ps`
#   self-update [ver]    instala la última Release (o vX.Y.Z) firmada del connector y de este helper,
#                        y programa el reinicio del servicio
#   self-update managed  pasa este servidor a permisos gestionados desde el panel (reescribe la unidad y la
#                        regla de sudo conservando usuario, registro y permisos). Con --locked se rechaza.
#                        Cuelga de self-update porque es lo que ya autoriza el sudoers de las instalaciones
#                        anteriores; `managed-finish` es su segunda mitad, la lanza systemd y no cambia nada
#                        si no hay un cambio a medias.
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
CONNECTOR_CONFIG=/var/lib/agents-city/connector.json
UNIT_FILE=/etc/systemd/system/agents-city-connector.service
SUDOERS_FILE=/etc/sudoers.d/agents-city
HELPER_FILE=/usr/local/libexec/agents-city-helper

# CrowdSec: raíz de los ficheros de repositorio (las pruebas sustituyen SOLO esta línea en una copia).
CROWDSEC_ETC=/etc

die_usage() {
  echo "agents-city-helper: $1" >&2
  echo "uso: agents-city-helper updates-apply | reboot | shutdown | kill <pid> <TERM|KILL|HUP> | install-clamav | clean-cache | install-crowdsec | crowdsec-status | crowdsec-enroll (clave por stdin) | self-update [latest|vX.Y.Z|managed]" >&2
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

cmd_shutdown() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl poweroff
  elif command -v poweroff >/dev/null 2>&1; then
    poweroff
  else
    echo "agents-city-helper: no se encontró systemctl ni poweroff" >&2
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

# --- permisos gestionados desde el panel --------------------------------------------------------
# La unidad y la regla de sudo son de root. Solo se editan si tienen exactamente la forma que escribe
# install.sh: ante cualquier otra cosa no se toca nada y se pide reinstalar a mano.

unit_is_locked() {
  grep -q '^# agents-city-mode: locked$' "$UNIT_FILE"
}

restore_previous() {
  mv -f "$UNIT_FILE.prev" "$UNIT_FILE"
  mv -f "$SUDOERS_FILE.prev" "$SUDOERS_FILE"
}

cmd_managed() {
  for bin in grep cp mv rm chmod runuser visudo systemctl systemd-run; do
    command -v "$bin" >/dev/null 2>&1 || die_update "falta $bin en este servidor"
  done
  if [ ! -f "$UNIT_FILE" ] || [ ! -f "$SUDOERS_FILE" ]; then
    die_update "no se encontró la instalación del connector: reinstala con install.sh"
  fi
  if unit_is_locked; then
    die_update "este servidor se instaló con --locked: sus permisos solo se cambian desde el propio servidor"
  fi

  user='' users=0 exec_line='' execs=0
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      User=*) user=${line#User=}; users=$((users + 1)) ;;
      ExecStart=*) exec_line=${line#ExecStart=}; execs=$((execs + 1)) ;;
    esac
  done <"$UNIT_FILE"
  manual="la unidad $CONNECTOR_UNIT no es la que escribe el instalador: reinstala a mano"
  if [ "$users" -ne 1 ] || [ "$execs" -ne 1 ]; then die_update "$manual"; fi
  case $user in '' | -* | *[!A-Za-z0-9._@-]*) die_update "$manual" ;; esac

  prefix="$CONNECTOR_BIN run --config $CONNECTOR_CONFIG"
  case "$exec_line " in "$prefix "*) ;; *) die_update "$manual" ;; esac
  root_flag='' keep='' managed=0
  # Sin comillas a propósito: separa por espacios y el globbing está desactivado (set -f).
  for word in ${exec_line#"$prefix"}; do
    case $word in
      --managed) managed=1 ;;
      --allow-root) root_flag=--allow-root ;;
      --allow-actions=true) keep="$keep --allow-actions" ;;
      --allow-actions=false) ;;
      --allow-pty) keep="$keep --allow-pty" ;;
      *) die_update "$manual" ;;
    esac
  done
  if [ "$managed" -eq 1 ]; then
    echo "este servidor ya se gestiona desde el panel"
    return 0
  fi

  # Regla de sudo nueva: la misma que escribe install.sh sin --locked. Se valida antes de usarla.
  rules=0
  umask 077
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      "$user ALL=(root) NOPASSWD: $HELPER_FILE"*)
        line="$user ALL=(root) NOPASSWD: $HELPER_FILE"
        rules=$((rules + 1))
        ;;
      '' | '#'* | "Defaults!$HELPER_FILE !requiretty") ;;
      *) rules=99 ;;
    esac
    printf '%s\n' "$line"
  done <"$SUDOERS_FILE" >"$SUDOERS_FILE.new" || die_update "no se pudo escribir junto a $SUDOERS_FILE"
  chmod 0440 "$SUDOERS_FILE.new"
  if [ "$rules" -ne 1 ] || ! visudo -cf "$SUDOERS_FILE.new" >/dev/null 2>&1; then
    rm -f "$SUDOERS_FILE.new"
    die_update "la regla de sudo no es la que escribe el instalador: reinstala a mano"
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      ExecStart=*) line="ExecStart=$prefix${root_flag:+ $root_flag} --managed" ;;
    esac
    printf '%s\n' "$line"
  done <"$UNIT_FILE" >"$UNIT_FILE.new" || die_update "no se pudo escribir junto a $UNIT_FILE"
  chmod 0644 "$UNIT_FILE.new"

  # Los permisos actuales pasan a connector.json. Lo escribe el usuario del servicio, nunca root: el
  # directorio es suyo y podría haber puesto ahí un enlace. Con la unidad anterior este dato no concede nada.
  # shellcheck disable=SC2086
  if ! runuser -u "$user" -- "$CONNECTOR_BIN" permissions --managed --keep --config "$CONNECTOR_CONFIG" $root_flag $keep >/dev/null 2>&1; then
    rm -f "$UNIT_FILE.new" "$SUDOERS_FILE.new"
    die_update "no se pudieron conservar los permisos actuales: no se ha cambiado nada"
  fi

  # El paso anterior lo controla el usuario del servicio y pudo alargarlo: si entretanto el host reinstaló con
  # --locked, la unidad preparada arriba ya no vale.
  if unit_is_locked; then
    rm -f "$UNIT_FILE.new" "$SUDOERS_FILE.new"
    die_update "este servidor se instaló con --locked: no se ha cambiado nada"
  fi

  if ! cp -p "$UNIT_FILE" "$UNIT_FILE.prev" || ! cp -p "$SUDOERS_FILE" "$SUDOERS_FILE.prev"; then
    rm -f "$UNIT_FILE.new" "$SUDOERS_FILE.new" "$UNIT_FILE.prev" "$SUDOERS_FILE.prev"
    die_update "no se pudo guardar una copia de la configuración: no se ha cambiado nada"
  fi
  # Reinicio diferido y fuera del servicio: en el acto mataría a este proceso a medias.
  if ! mv -f "$SUDOERS_FILE.new" "$SUDOERS_FILE" || ! mv -f "$UNIT_FILE.new" "$UNIT_FILE" \
    || ! systemd-run --quiet --collect --on-active=3 --unit=agents-city-reinstall \
      /bin/sh "$HELPER_FILE" self-update managed-finish >/dev/null 2>&1; then
    restore_previous
    rm -f "$UNIT_FILE.new" "$SUDOERS_FILE.new"
    die_update "no se pudo programar el reinicio: se ha dejado la configuración anterior"
  fi
  echo "servidor preparado para gestionarse desde el panel; el servicio se reinicia en 3 s"
}

# Reinicia y vigila unos segundos. Si el servicio no se mantiene en pie, vuelve a lo anterior.
cmd_managed_finish() {
  if [ ! -f "$UNIT_FILE.prev" ] || [ ! -f "$SUDOERS_FILE.prev" ]; then
    echo "no hay ningún cambio pendiente"
    return 0
  fi
  if unit_is_locked; then
    rm -f "$UNIT_FILE.prev" "$SUDOERS_FILE.prev"
    die_update "este servidor se instaló con --locked"
  fi
  systemctl daemon-reload || true
  healthy=1
  systemctl restart "$CONNECTOR_UNIT" || healthy=0
  before=$(systemctl show -p NRestarts "$CONNECTOR_UNIT" 2>/dev/null || true)
  tries=0
  while [ "$healthy" -eq 1 ] && [ "$tries" -lt 12 ]; do
    sleep 1
    tries=$((tries + 1))
    systemctl is-active --quiet "$CONNECTOR_UNIT" || healthy=0
    [ "$(systemctl show -p NRestarts "$CONNECTOR_UNIT" 2>/dev/null || true)" = "$before" ] || healthy=0
  done
  if [ "$healthy" -eq 1 ]; then
    rm -f "$UNIT_FILE.prev" "$SUDOERS_FILE.prev"
    echo "el connector funciona con permisos gestionados"
    return 0
  fi
  restore_previous
  systemctl daemon-reload || true
  systemctl restart "$CONNECTOR_UNIT" || true
  die_update "el connector no arrancó: se ha vuelto a la configuración anterior"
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

# --- CrowdSec -----------------------------------------------------------------------------------
# Repositorio oficial firmado de packagecloud, tal como lo documenta CrowdSec para la instalación manual:
#   https://docs.crowdsec.net/u/getting_started/installation/linux  («Manual Repository Installation»)
#   fuente: github.com/crowdsecurity/crowdsec-docs, crowdsec-docs/unversioned/getting_started/installation/linux.mdx
# apt:  clave https://packagecloud.io/crowdsec/crowdsec/gpgkey (dearmor) en /etc/apt/keyrings y
#       «deb [signed-by=…] https://packagecloud.io/crowdsec/crowdsec/any any main» (suite genérica `any`:
#       la documentación no mapea codenames).
# rpm:  baseurl …/rpm_any/rpm_any/$basearch con gpgcheck=1 y repo_gpgcheck=1, y las claves de packagecloud
#       más crowdsec-crowdsec-C822EDD6B39954A1.pub.gpg y crowdsec-crowdsec-FED78314A2468CCF.pub.gpg.
# La documentación NO publica huellas completas (solo los ID largos de los dos ficheros rpm, que coinciden
# con sus subclaves). Las huellas de abajo son las de las claves primarias que se sirven en esas URL,
# observadas el 2026-12-23; si CrowdSec rota una clave, la instalación ABORTA y hay que revisar y actualizar
# la huella aquí: nunca se acepta una clave distinta. Las claves rpm se instalan como ficheros locales ya
# comprobados (gpgkey=file://…), así dnf no descarga ninguna sin comprobar.
# Bouncer: crowdsec-firewall-bouncer-nftables si `iptables -V` dice nf_tables (o solo hay nft) y -iptables si
# no; es el criterio de https://docs.crowdsec.net/u/bouncers/firewall («iptables -V … nf_tables»).
CROWDSEC_REPO_URL=https://packagecloud.io/crowdsec/crowdsec
CROWDSEC_PACKAGECLOUD_FPR=6A89E3C2303A901A889971D3376ED5326E93CD0C
CROWDSEC_RPM_C822_FPR=79B8CC3F94472AC862A8AD8DB06F1981145CE2F2
CROWDSEC_RPM_FED7_FPR=9082D8CACBBEB0DAB218BAB04C3D386C3CDF0DB4

crowdsec_bouncer_flavor() {
  if command -v iptables >/dev/null 2>&1; then
    case $(iptables -V 2>/dev/null || true) in
      *nf_tables*) echo nftables ;;
      *) echo iptables ;;
    esac
  elif command -v nft >/dev/null 2>&1; then
    echo nftables
  else
    echo iptables
  fi
}

# Descarga una clave pública solo por HTTPS y exige que su ÚNICA clave primaria tenga la huella fijada.
crowdsec_fetch_key() {
  url=$1
  dest=$2
  want=$3
  curl -fsSL --proto '=https' -o "$dest" "$url" || die_update "no se pudo descargar la clave $url"
  listing=$(gpg --batch --no-tty --with-colons --show-keys "$dest" 2>/dev/null) || die_update "no se pudo leer la clave $url"
  pubs=0 first='' expect=0
  while IFS= read -r line; do
    case $line in
      pub:*) pubs=$((pubs + 1)); expect=1 ;;
      sub:*) expect=0 ;;
      fpr:*)
        if [ "$expect" -eq 1 ]; then
          first=${line#fpr:::::::::}
          first=${first%%:*}
          expect=0
        fi
        ;;
    esac
  done <<EOF_LISTING
$listing
EOF_LISTING
  if [ "$pubs" -ne 1 ] || [ "$first" != "$want" ]; then
    die_update "la clave de $url no coincide con la huella fijada ($want): no se instala nada"
  fi
}

crowdsec_install_apt() {
  if ! command -v curl >/dev/null 2>&1 || ! command -v gpg >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update </dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y curl gnupg ca-certificates </dev/null
  fi
  keyring=$CROWDSEC_ETC/apt/keyrings/crowdsec_crowdsec-archive-keyring.gpg
  list=$CROWDSEC_ETC/apt/sources.list.d/crowdsec_crowdsec.list
  crowdsec_fetch_key "$CROWDSEC_REPO_URL/gpgkey" "$tmp/packagecloud.asc" "$CROWDSEC_PACKAGECLOUD_FPR"
  gpg --batch --no-tty --yes --dearmor -o "$tmp/packagecloud.gpg" "$tmp/packagecloud.asc" || die_update "no se pudo convertir la clave"
  mkdir -p "$CROWDSEC_ETC/apt/keyrings" "$CROWDSEC_ETC/apt/sources.list.d"
  install -m 0644 "$tmp/packagecloud.gpg" "$keyring"
  printf 'deb [signed-by=%s] %s/any any main\n' "$keyring" "$CROWDSEC_REPO_URL" > "$list.new"
  chmod 0644 "$list.new"
  mv -f "$list.new" "$list"
  DEBIAN_FRONTEND=noninteractive apt-get update </dev/null
  # El motor primero: el bouncer se registra en su API local al instalarse.
  DEBIAN_FRONTEND=noninteractive apt-get install -y crowdsec </dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y "crowdsec-firewall-bouncer-$flavor" </dev/null
}

crowdsec_install_rpm() {
  pm=$1
  if ! command -v curl >/dev/null 2>&1 || ! command -v gpg >/dev/null 2>&1; then
    "$pm" install -y curl gnupg2 </dev/null
  fi
  keys=$CROWDSEC_ETC/pki/rpm-gpg
  repo=$CROWDSEC_ETC/yum.repos.d/crowdsec_crowdsec.repo
  crowdsec_fetch_key "$CROWDSEC_REPO_URL/gpgkey" "$tmp/packagecloud.asc" "$CROWDSEC_PACKAGECLOUD_FPR"
  crowdsec_fetch_key "$CROWDSEC_REPO_URL/gpgkey/crowdsec-crowdsec-C822EDD6B39954A1.pub.gpg" "$tmp/C822EDD6B39954A1.asc" "$CROWDSEC_RPM_C822_FPR"
  crowdsec_fetch_key "$CROWDSEC_REPO_URL/gpgkey/crowdsec-crowdsec-FED78314A2468CCF.pub.gpg" "$tmp/FED78314A2468CCF.asc" "$CROWDSEC_RPM_FED7_FPR"
  mkdir -p "$keys" "$CROWDSEC_ETC/yum.repos.d"
  install -m 0644 "$tmp/packagecloud.asc" "$keys/RPM-GPG-KEY-crowdsec-packagecloud"
  install -m 0644 "$tmp/C822EDD6B39954A1.asc" "$keys/RPM-GPG-KEY-crowdsec-C822EDD6B39954A1"
  install -m 0644 "$tmp/FED78314A2468CCF.asc" "$keys/RPM-GPG-KEY-crowdsec-FED78314A2468CCF"
  {
    printf '%s\n' '[crowdsec_crowdsec]' 'name=crowdsec_crowdsec'
    # $basearch lo expande dnf, no este script.
    # shellcheck disable=SC2016
    printf '%s\n' 'baseurl=https://packagecloud.io/crowdsec/crowdsec/rpm_any/rpm_any/$basearch'
    printf '%s\n' 'repo_gpgcheck=1' 'gpgcheck=1' 'enabled=1'
    printf 'gpgkey=file://%s/RPM-GPG-KEY-crowdsec-packagecloud file://%s/RPM-GPG-KEY-crowdsec-C822EDD6B39954A1 file://%s/RPM-GPG-KEY-crowdsec-FED78314A2468CCF\n' "$keys" "$keys" "$keys"
    printf '%s\n' 'sslverify=1' 'metadata_expire=3600'
  } > "$repo.new"
  chmod 0644 "$repo.new"
  mv -f "$repo.new" "$repo"
  "$pm" install -y crowdsec </dev/null
  "$pm" install -y "crowdsec-firewall-bouncer-$flavor" </dev/null
}

# Idempotente: con cscli y el bouncer presentes no toca nada.
cmd_install_crowdsec() {
  if command -v cscli >/dev/null 2>&1 && command -v crowdsec-firewall-bouncer >/dev/null 2>&1; then
    echo "CrowdSec ya está instalado"
    return 0
  fi
  if command -v apt-get >/dev/null 2>&1; then
    manager=apt
  elif command -v dnf >/dev/null 2>&1; then
    manager=dnf
  elif command -v yum >/dev/null 2>&1; then
    manager=yum
  else
    echo "agents-city-helper: CrowdSec solo se instala desde su repositorio oficial firmado con apt o dnf/yum; en este servidor instálalo a mano" >&2
    exit 69
  fi
  flavor=$(crowdsec_bouncer_flavor)
  tmp=$(mktemp -d) || die_update "no se pudo crear un directorio temporal"
  trap 'rm -rf "$tmp"' EXIT INT TERM
  GNUPGHOME=$tmp/gnupg
  export GNUPGHOME
  mkdir -m 0700 "$GNUPGHOME"
  case $manager in
    apt) crowdsec_install_apt ;;
    *) crowdsec_install_rpm "$manager" ;;
  esac
  echo "CrowdSec instalado (bouncer $flavor)"
}

cmd_crowdsec_status() {
  if ! command -v cscli >/dev/null 2>&1; then
    echo "agents-city-helper: CrowdSec no está instalado (falta cscli)" >&2
    exit 69
  fi
  echo "@@agents-city version"
  cscli version </dev/null 2>&1
  echo "@@agents-city alerts"
  cscli alerts list -o json --limit 50 </dev/null
  echo "@@agents-city decisions"
  cscli decisions list -o json --limit 100 </dev/null
  echo "@@agents-city end"
}

# La clave nunca se repite en un mensaje. Misma regla que CROWDSEC_ENROLL_KEY_PATTERN: 10 a 64 caracteres
# [A-Za-z0-9_-], empezando por letra o dígito (así cscli no puede leerla como opción).
cmd_crowdsec_enroll() {
  key=''
  IFS= read -r key || true
  case $key in
    '' | -* | _* | *[!A-Za-z0-9_-]*) die_usage "la clave de inscripción no tiene el formato de la CrowdSec Console" ;;
  esac
  if [ "${#key}" -lt 10 ] || [ "${#key}" -gt 64 ]; then
    die_usage "la clave de inscripción no tiene el formato de la CrowdSec Console"
  fi
  if ! command -v cscli >/dev/null 2>&1; then
    echo "agents-city-helper: CrowdSec no está instalado (falta cscli)" >&2
    exit 69
  fi
  cscli console enroll "$key" </dev/null
  # La documentación pide recargar el servicio para que la inscripción surta efecto.
  if command -v systemctl >/dev/null 2>&1; then
    systemctl reload crowdsec </dev/null || echo "agents-city-helper: no se pudo recargar crowdsec; hazlo a mano" >&2
  fi
  echo "instancia inscrita: acéptala en la CrowdSec Console"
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
  shutdown)
    [ "$#" -eq 0 ] || die_usage "shutdown no admite argumentos"
    cmd_shutdown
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
  install-crowdsec)
    [ "$#" -eq 0 ] || die_usage "install-crowdsec no admite argumentos"
    cmd_install_crowdsec
    ;;
  crowdsec-status)
    [ "$#" -eq 0 ] || die_usage "crowdsec-status no admite argumentos"
    cmd_crowdsec_status
    ;;
  crowdsec-enroll)
    # La clave llega por la entrada estándar, nunca como argumento.
    [ "$#" -eq 0 ] || die_usage "crowdsec-enroll no admite argumentos: la clave se lee de la entrada estándar"
    cmd_crowdsec_enroll
    ;;
  self-update)
    [ "$#" -le 1 ] || die_usage "self-update admite como mucho una versión"
    case ${1:-latest} in
      managed) cmd_managed ;;
      managed-finish) cmd_managed_finish ;;
      *) cmd_self_update "${1:-latest}" ;;
    esac
    ;;
  *)
    die_usage "subcomando desconocido"
    ;;
esac
