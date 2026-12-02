# Imagen de la demo local de agents.city (docker compose up). Un solo proceso: `wrangler dev`
# sirve la web estática (dist/), la API, los WebSocket, el Durable Object y una D1 local.
# No es una imagen de producción: producción es Cloudflare (docs/DEPLOY.md).
# Versiones fijas: Node 24.22.3 sobre Debian bookworm (workerd necesita glibc, no Alpine).
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

# Arranque no interactivo: wrangler no pregunta por la telemetría y corepack no pide confirmación
# antes de descargar pnpm (solo durante la construcción de la imagen). Miniflare no descarga
# `Request.cf` de Internet (usa su valor de ejemplo): en ejecución no hace falta red.
ENV CI=true \
    WRANGLER_SEND_METRICS=false \
    CLOUDFLARE_CF_FETCH_ENABLED=false \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PUBLIC_WORLD_SOURCE=api

# workerd exige certificados de CA del sistema aunque todo corra en local (la imagen slim no los trae).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN corepack enable && chown node:node /app && mkdir -p /data && chown node:node /data
USER node

# Dependencias primero (capa cacheable). La versión de pnpm sale de package.json (packageManager).
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# Código y compilación de la web estática con la API como fuente de datos.
COPY --chown=node:node . .
RUN pnpm build

EXPOSE 8787
VOLUME ["/data"]
ENTRYPOINT ["/app/docker/entrypoint.sh"]
