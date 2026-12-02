#!/bin/sh
# Demo local de agents.city con Docker: construye, arranca y espera a que la ciudad responda.
#
#   scripts/demo.sh          construye y arranca en segundo plano; espera a /api/health
#   scripts/demo.sh down     para la demo y borra su volumen (base local y clave de la demo)
#
# Equivale a `docker compose up -d --build` + esperar, pero dice cuánto tardó y, si algo falla,
# muestra las últimas líneas del contenedor en vez de dejarte adivinando.
set -eu

URL=http://localhost:8787
TIMEOUT_SECONDS=600

cd "$(dirname "$0")/.."

say() { printf '[demo] %s\n' "$1"; }
die() { printf '[demo] ERROR: %s\n' "$1" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "no encuentro docker. Instala Docker (con Compose v2) y vuelve a probar."
docker compose version >/dev/null 2>&1 || die "falta 'docker compose' (Compose v2). Actualiza Docker o instala el plugin compose."
docker info >/dev/null 2>&1 || die "el demonio de Docker no responde. Arráncalo (o revisa los permisos de tu usuario) y vuelve a probar."

if [ "${1:-up}" = "down" ]; then
  docker compose down -v
  say "Demo parada y volumen borrado."
  exit 0
fi
[ "${1:-up}" = "up" ] || die "uso: scripts/demo.sh [up|down]"

start=$(date +%s)
say "Construyendo y arrancando (la primera vez descarga la imagen de Node y las dependencias)…"
docker compose up -d --build || die "docker compose no pudo construir o arrancar el servicio (mira la salida de arriba). Si el puerto 8787 está ocupado, libéralo y vuelve a probar."

say "Esperando a que la ciudad responda en $URL…"
while :; do
  health=$(docker inspect --format '{{.State.Health.Status}}' agents-city-demo-1 2>/dev/null || echo missing)
  running=$(docker inspect --format '{{.State.Running}}' agents-city-demo-1 2>/dev/null || echo false)
  elapsed=$(( $(date +%s) - start ))
  if [ "$health" = "healthy" ]; then
    say "Lista en ${elapsed} s: abre $URL"
    say "Para pararla: scripts/demo.sh down  (o docker compose down -v)"
    exit 0
  fi
  if [ "$running" != "true" ] || [ "$health" = "unhealthy" ] || [ "$elapsed" -ge "$TIMEOUT_SECONDS" ]; then
    printf '[demo] La demo no arrancó (estado: %s). Últimas líneas del contenedor:\n' "$health" >&2
    docker compose logs --no-color --tail 30 demo >&2 || true
    die "revisa el mensaje [agents.city] de arriba; para empezar de cero: scripts/demo.sh down && scripts/demo.sh"
  fi
  sleep 2
done
