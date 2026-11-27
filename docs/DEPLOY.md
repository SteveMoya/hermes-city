# Despliegue en Cloudflare

agents.city se despliega como **un solo Worker** (`hermes-city`) que sirve la web estática, la API,
los WebSockets y un Durable Object (`WorldRoom`), con una base D1. Para un uso personal cabe en el
plan gratuito de Cloudflare. El repositorio no contiene identificadores de ninguna cuenta.

## Requisitos

- Cuenta de Cloudflare y `wrangler` con sesión iniciada (`pnpm exec wrangler login`).
- Node ≥ 22 y pnpm (`corepack enable`); Go ≥ 1.27 si compilas el connector.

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

**Reinicia los connectors después de desplegar.** Un Durable Object con sockets abiertos sigue
ejecutando el código anterior (`The RPC receiver does not implement the method …`); al cerrar sus
sockets se libera y arranca con el código nuevo.

## 4. Connector

```bash
cd connector && go build -o ../dist-connector/agents-city-connector .
# Token de un solo uso (10 min): «Nuevo servidor» en la interfaz de administración
./dist-connector/agents-city-connector register --url https://hermes-city.<tu-subdominio>.workers.dev --token <token>
./dist-connector/agents-city-connector run      # --allow-pty habilita la terminal completa (opcional)
```

El connector abre una conexión **saliente** (no hace falta abrir puertos) y la mantiene con
ping/pong; si se corta, reconecta solo. Para que arranque con la máquina, instálalo como servicio
(por ejemplo, una unidad de usuario de systemd).

## 5. Cloudflare Access (opcional)

Si defines `ACCESS_TEAM_DOMAIN` y `ACCESS_AUD` en `worker/wrangler.toml`, un JWT válido de Access
también concede acceso de administrador. Crea la aplicación de Access con una política **Bypass**
solo para `POST /api/connectors/register` y `GET /ws/connector` (rutas de máquina con credenciales
propias).

## 6. Dominio propio

Añade una ruta o dominio personalizado al Worker desde el panel de Cloudflare (Workers →
hermes-city → Settings → Domains & Routes).

## Comprobaciones tras desplegar

```bash
URL=https://hermes-city.<tu-subdominio>.workers.dev
curl -s -o /dev/null -w '%{http_code}\n' $URL/api/health         # 200
curl -s -o /dev/null -w '%{http_code}\n' $URL/api/public/world   # 200 (solo la proyección pública)
curl -s -o /dev/null -w '%{http_code}\n' $URL/api/world          # 401 sin sesión
curl -s -o /dev/null -w '%{http_code}\n' $URL/ws/terminal        # 401 sin sesión
```
