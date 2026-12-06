# Fase 5 — Lanzamiento

Estado: **CERRADA (2026-12-06)** — CI en verde en `2bb13ae` (run `47675871659`), 43/43 e2e.

Objetivo: que un tercero clone el repositorio y vea la ciudad en menos de 5 minutos, que la instancia
pública viva en dominio propio con HTTPS, y que el proyecto se pueda presentar (capturas, GIF, caso de
estudio y artículo) sin filtrar datos de máquinas reales.

Rama: `feat/fase-5-lanzamiento` · Entrega: commits por unidad + PR al final · Runner: los mismos de la CI.

## Estado de partida (verificado el 2026-12-01)

- Ítem 1 del PRD (**repo público, licencia y contribución**) ya está: `hermes-city` es público, MIT,
  con `CONTRIBUTING.md`, `SECURITY.md` y CI verde (`run 46708732497`).
- Producción responde en el subdominio de Workers de la cuenta (`/` y `/api/health` → 200). El nombre
  anterior ya devuelve 404. (El dominio no se escribe aquí: `check:public` escanea también estas
  notas y marcaría el subdominio real de la cuenta.)
- **`agents.stevemoya.me` no resuelve** (curl 000): no hay DNS ni custom domain del Worker.
- **No existe `docker-compose.yml`**: hoy levantar la ciudad exige pnpm + Node 22 y conocer
  `worker:migrate`, `worker:dev` y `pnpm dev`. Eso incumple el DT de los 5 minutos.
- El seed demo existe (`worker/scripts/generate-seed.ts`) y el e2e ya guarda capturas reales en
  `tests/e2e/captures/` (ignoradas por git).

## Specs (aceptación)

- S1 **DT-5min**: en una máquina limpia con Docker instalado, `git clone` + `docker compose up`
  deja la ciudad demo en `http://localhost:8787` en menos de 5 minutos, sin cuenta de Cloudflare y
  sin salida a Internet más allá de la descarga de imágenes. Un fallo de arranque se explica en
  pantalla (no un stack trace) y `docker compose down` deja el repositorio limpio.
- S2 **Dominio**: `https://agents.stevemoya.me` sirve la app con certificado válido, la vista pública
  funciona sin sesión y el panel sigue cerrado (sin sesión no se exponen datos ni se puede actuar).
  La vista pública es indexable; el modo administración no añade rutas ni contenido indexable.
- S3 **Presentación**: capturas reales de la app corriendo (vista pública, administración, editor de
  agente, inspector) y un GIF de ~8-10 s de la ciudad viva, generados por un script reproducible; sin
  IPs, nombres de host reales, rutas locales ni correos.
- S4 **Difusión**: README con esas imágenes y un caso de estudio breve; artículo «Convertí mi
  infraestructura en un city builder» en borrador para revisión de Steve.

## Tareas

| ID | Spec | Qué | Modelo | Superficie |
|----|------|-----|--------|-----------|
| T1 | S1 | `docker-compose.yml` + servicio único que sirve el build estático y el Worker con D1 local (Miniflare/`wrangler dev`) + seed demo; `scripts/demo-up.sh` idempotente; documentación en `docs/DEPLOY.md` y README | opus (riesgo de entorno) | `docker-compose.yml`, `Dockerfile`, `scripts/demo-*`, `docs/DEPLOY.md`, `README.md` |
| T2 | S2 | DNS Cloudflare + custom domain del Worker; verificación de TLS, cabeceras y que el panel no se indexa | sonnet | `worker/wrangler.toml`, `docs/DEPLOY.md`, `public/` (solo si hace falta `robots`) |
| T3 | S3 | Script `scripts/captures.mjs`: recorre la app real con Playwright y genera capturas + GIF en `docs/img/` (ignorando datos reales) | haiku (es guion de pruebas) | `scripts/captures.mjs`, `docs/img/`, `.gitignore` |
| T4 | S4 | README nuevo con las imágenes y el caso de estudio; ficha del portafolio | haiku | `README.md`, portafolio |
| T5 | S4 | Artículo en markdown, borrador para Steve | haiku | `docs/ARTICULO.md` (o el destino que elija Steve) |
| T6 | S1-S4 | Verificación de aceptación: clon limpio en otro directorio + `docker compose up`, cronómetro real; `check:public`; CI en verde | inline | — |

Orden: T1 y T3 pueden ir en paralelo (superficies disjuntas); T2 depende de que Steve confirme la zona
DNS; T4 y T5 esperan a T3.

## Riesgos

- **T1 es el riesgo real**: `wrangler dev`/Miniflare puede requerir red la primera vez (descarga de
  workerd) y la imagen de Node debe ser fija. Si Miniflare no arranca offline, la alternativa es un
  servicio Node que sirva `dist/` + un Worker emulado, y el DT se mide igual.
- **T2 toca producción**: añadir el custom domain no debe dejar la app caída; se valida con `curl` a
  los dos nombres antes y después, y hay vuelta atrás (quitar el dominio del Worker).
- Nada de datos reales en capturas: sale de la ciudad demo, nunca del connector de esta máquina.

## Decisiones que asumo (dime si alguna no te vale)

1. **Dominio**: `agents.stevemoya.me`, como dicen el plan y los metadatos del sitio. Necesito que la
   zona `stevemoya.me` esté en la misma cuenta de Cloudflare con la que ya despliego el Worker; si no,
   T2 se queda en «listo para que añadas el registro».
2. **Compose con seed demo** (3 edificios con métricas de mentira y un edificio `offline` a propósito),
   no un mundo vacío: el DT es «ve la ciudad», y el asistente de alta ya se puede probar después.
3. **Artículo en el repositorio** (`docs/`) además de en el portafolio, para que el enlace no muera si
   el blog cambia.

## Verificación

1. Clon limpio en `/tmp` + `docker compose up` cronometrado (<5 min) y `docker compose down`.
2. `curl -I https://agents.stevemoya.me` (200, TLS válido) y comprobación de que `/api/*` sin sesión
   sigue cerrado donde debe.
3. `pnpm check`, `pnpm worker:check`, `pnpm test:unit`, `PUBLIC_WORLD_SOURCE=api pnpm build` +
   `check:public --dist`, `pnpm test:e2e`.
4. CI en verde en el PR de la fase.

## Resultado (2026-12-02)

1. `docker compose up --build` desde un clon limpio: **115 s** hasta healthy (125 s en máquina fría,
   sin capas de Node en caché). Verificado otra vez por el padre desde `main`: healthy en 9 s con la
   imagen ya construida, `/api/health` ok, `/api/public/world` con los 3 edificios del seed, ciudad
   renderizada con 0 errores de página. `docker compose down -v` deja el repo limpio.
2. `https://agents.stevemoya.me` → **200** con certificado válido; `/api/world` → **401** sin sesión;
   `/api/auth/me` → `{"authenticated":false}`. `<tu-subdominio>.workers.dev` sigue en 200.
3. `pnpm check` 0/0/0 · `pnpm worker:check` ok · `pnpm test:unit` **1163** · build api +
   `check:public --dist` sin hallazgos (307 ficheros) · `pnpm test:e2e` **41/41** en 10,1 min.
4. Push `8573ef7..cbbf881` con CI en verde (run `47667543143`).
5. Añadido después, a petición de Steve: **flujo guiado de desinstalación** en la app
   (`Conector → Desinstalar…`: revocar, comandos según cómo se instaló, comprobar) con dos pruebas
   nuevas; e2e **43/43** en 10,0 min y CI en verde en `2bb13ae` (run `47675871659`).

Trampas nuevas, ya en `AGENTS.md` y `docs/DEPLOY.md`: `check:public` escanea `.hermes/plans/` (rompió
el CI con el subdominio real escrito aquí); desplegar con `routes` y sin `workers_dev = true` apaga
`<tu-subdominio>.workers.dev`; el dominio nuevo devuelve 522 hasta que Cloudflare propaga el host.
