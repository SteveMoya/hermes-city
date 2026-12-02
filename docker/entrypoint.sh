#!/bin/sh
# Arranque de la demo local de agents.city dentro del contenedor (docker compose up).
#   1. Comprueba que la web compilada existe.
#   2. Genera la configuración local (equivalente a worker/.dev.vars) en el volumen /data.
#   3. Aplica las migraciones de D1 a una base local (incluye el mundo demo, 0002_seed_demo.sql).
#   4. Arranca `wrangler dev` en 0.0.0.0:8787: web, API, WebSocket y Durable Object en un proceso.
# Todo lo que se escribe en ejecución vive en /data (volumen): el repositorio no se toca.
# Sin sesión de Cloudflare ni red: wrangler dev en modo local usa workerd y Miniflare.
set -u

APP_DIR=/app
DATA_DIR=/data
STATE_DIR="$DATA_DIR/state"
ENV_FILE="$DATA_DIR/dev.vars"
AES_FILE="$DATA_DIR/aes_key"
LOG_FILE="$DATA_DIR/migraciones.log"
WRANGLER="$APP_DIR/node_modules/.bin/wrangler"
CONFIG="$APP_DIR/worker/wrangler.toml"
PORT=8787

step() { printf '\n[agents.city] %s\n' "$1"; }

# Explica qué falló y qué hacer, y termina sin volcar trazas.
fail() {
  printf '\n[agents.city] ERROR: %s\n' "$1" >&2
  printf '[agents.city] Qué hacer: %s\n' "$2" >&2
  exit 1
}

cd "$APP_DIR" || fail "no existe $APP_DIR dentro de la imagen." \
  "reconstruye la imagen: docker compose build --no-cache"

step "1/4 Comprobando la web compilada (dist/)…"
[ -f "$APP_DIR/dist/index.html" ] || fail "falta dist/index.html: la imagen no incluye la web compilada." \
  "reconstruye la imagen: docker compose up --build"
[ -x "$WRANGLER" ] || fail "falta wrangler en node_modules." \
  "reconstruye la imagen: docker compose build --no-cache"

step "2/4 Preparando la configuración local en el volumen /data…"
mkdir -p "$STATE_DIR" 2>/dev/null && [ -w "$DATA_DIR" ] || fail "no se puede escribir en /data." \
  "borra el volumen y vuelve a arrancar: docker compose down -v && docker compose up --build"
# AES_KEY: clave aleatoria de la auditoría, generada una sola vez y guardada en el volumen para que
# lo cifrado siga legible entre reinicios. Nunca sale del contenedor ni del volumen.
if [ ! -s "$AES_FILE" ]; then
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64"))' > "$AES_FILE" \
    || fail "no se pudo generar la clave AES_KEY." "vuelve a arrancar; si se repite, docker compose down -v"
  chmod 600 "$AES_FILE"
fi
# DEV_AUTH_BYPASS=true: administración sin login, SOLO para esta demo local (el puerto se publica
# únicamente en 127.0.0.1). El Worker lo ignora en cuanto existe cualquier ADMIN_*.
{
  printf '# Generado por docker/entrypoint.sh en cada arranque. Solo demo local.\n'
  printf 'DEV_AUTH_BYPASS=true\n'
  printf 'AES_KEY=%s\n' "$(cat "$AES_FILE")"
} > "$ENV_FILE" || fail "no se pudo escribir $ENV_FILE." \
  "borra el volumen y vuelve a arrancar: docker compose down -v && docker compose up --build"
chmod 600 "$ENV_FILE"

step "3/4 Aplicando las migraciones de D1 a la base local (mundo demo incluido)…"
if ! "$WRANGLER" d1 migrations apply agents-city --local --config "$CONFIG" --persist-to "$STATE_DIR" \
  > "$LOG_FILE" 2>&1; then
  printf '[agents.city] Últimas líneas de la salida de wrangler:\n' >&2
  tail -n 15 "$LOG_FILE" >&2
  fail "no se pudieron aplicar las migraciones de D1 a la base local." \
    "si la base quedó a medias, empieza de cero: docker compose down -v && docker compose up --build"
fi
grep -E 'No migrations to apply|✅' "$LOG_FILE" | tail -n 3

step "4/4 Arrancando el Worker local en el puerto $PORT…"
"$WRANGLER" dev --config "$CONFIG" --ip 0.0.0.0 --port "$PORT" --persist-to "$STATE_DIR" \
  --env-file "$ENV_FILE" --show-interactive-dev-session=false &
child=$!
# Reenvía la parada de `docker compose down`/Ctrl+C al Worker para que cierre limpio.
trap 'kill -TERM "$child" 2>/dev/null' TERM INT
printf '[agents.city] Cuando /api/health responda, abre http://localhost:%s\n' "$PORT"
wait "$child"
status=$?
# Tras una señal, `wait` vuelve antes de que el hijo termine: espera su salida real.
if kill -0 "$child" 2>/dev/null; then
  wait "$child"
  status=$?
fi
case "$status" in
  0 | 130 | 143) exit 0 ;;
esac
fail "el Worker local terminó con código $status (mira las líneas de arriba)." \
  "empieza de cero con docker compose down -v && docker compose up --build; si se repite, abre un issue con estas líneas"
