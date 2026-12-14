# Plan: liberar caché de paquetes en los servidores (`cache.clean`)

Fecha: 2026-12-14
Autor: Gentle AI (a pedido de Steve)
Rama: `feat/cache-clean`

## Objetivo

Una acción auditable que libere la caché de paquetes de un servidor, y una herramienta MCP que la
pida en todos los servidores conectados. El caso real que la motivó: el disco de `Desktop Local` al
93% con 27 GiB en `/var/cache/pacman/pkg`.

## Alcance

**Entra:**
- Acción `cache.clean` en la lista cerrada de `SERVER_ACTIONS`, sin argumentos.
- Ejecución en el connector: detecta el gestor y limpia **solo su caché de paquetes**.
- Medición real del espacio liberado (antes/después), reportada en el resumen de la acción.
- Tool MCP `clean_all_caches` que recorre los servidores con connector en línea.

**No entra (explícito):**
- Borrar cachés de usuario (`~/.cache/yay`, `mise`, `uv`): viven en el home de un usuario humano y
  el connector no corre como ese usuario. Sería una acción distinta, con detección de home y
  argumentos. Se propone como fase 2 si hace falta.
- Borrar VMs, ISOs, juegos o cualquier ruta arbitraria. La acción no acepta rutas.
- `sudo`/shell libre: se mantiene el modelo de lista cerrada + helper root.

## Decisiones de diseño

1. **Lista cerrada por gestor de paquetes**, mismo patrón que el helper de `clamav.install`:
   - Arch: `paccache -r -k 2` (conserva 2 versiones; si no está `paccache`, no hace nada y lo dice).
   - Debian/Ubuntu: `apt-get clean`.
   - Fedora/RHEL: `dnf clean all`.
   - Gestor desconocido → la acción termina `failed` con el motivo, no "ok" silencioso.
   El porqué: es lo único universal en la flota (Arch de escritorio + Ubuntu en VPS) y es
   regenerable por definición. Nada de rutas que venga del llamador.
2. **Sin argumentos.** `cache.clean` cae en la rama que ya rechaza `args` para acciones sin
   parámetros (`worker/src/validation.ts:534`), así que no hay superficie nueva que validar.
3. **Exige `confirm` con el nombre exacto del servidor** (va a `CONFIRMED_ACTIONS`), porque borra
   datos aunque sean recuperables. Auditada como cualquier acción.
4. **`freedBytes` se mide, no se estima.** El connector mide la caché antes y después
   (`du -sm` sobre la ruta del gestor) y reporta la diferencia. Si no puede medir, reporta `null`.
   Es la regla del proyecto: nada de métricas inventadas.
5. **Bulk (`clean_all_caches`)**: la tool MCP lee `get_world`, filtra servidores con connector en
   línea, y pide `cache.clean` en cada uno rellenando `confirm` con el nombre exacto que acaba de
   leer. Eso **no agrega ni quita autorización**: para una clave con `actions`, el `confirm` ya es
   hoy una guarda contra el typo (lo llena el propio agente). Las barreras reales siguen siendo el
   alcance `actions`, la restricción por servidor y la auditoría. Devuelve un resultado por
   servidor y falla parcial de forma honesta (no "ok" si falló uno).
   Alternativa si te parece débil: dejarlo solo en la acción por servidor y que el "todos" sea un
   bucle del agente. Recomiendo la tool igual porque es lo que pediste.
6. **Un solo commit** (la feature es chica) + push a `feat/cache-clean`; el merge a `main` lo
   decidís vos.

## Archivos

| Archivo | Cambio |
|---|---|
| `src/lib/admin-protocol.ts` | `cache.clean` en `SERVER_ACTIONS`, en `CONFIRMED_ACTIONS` y en `ACTION_TIMEOUT_MS` (120 s) |
| `worker/src/admin-rules.ts` | etiqueta humana `"liberar caché de paquetes"` |
| `worker/src/mcp-tools.ts` | descripción de `run_action` + tool `clean_all_caches` |
| `worker/src/mcp-server.ts` (o donde se resuelvan las tools) | handler de `clean_all_caches` |
| `connector/actions.go` | `cache.clean` en `actionNames` y en el `switch` de ejecución |
| `connector/cache.go` (nuevo) | limpieza por gestor + medición antes/después |
| `connector/cache_test.go` (nuevo) | pruebas de cada gestor, gestor desconocido, medición y fallo de comando |
| `tests/unit/mcp-tools.test.ts` | confirm obligatorio y rechazo sin `actions` |
| `tests/unit/admin-rules.test.ts` | etiqueta y `freedBytes` en el resumen |
| `docs/MCP.md` | fila de la tool y mención del `confirm` |
| `docs/IMPLEMENTATION.md` §12 | nota de seguridad: qué borra y qué no |

## Pruebas (lo que voy a correr)

1. `cd connector && go test ./...`
2. `pnpm test:unit`
3. `pnpm worker:check` y `pnpm check`
4. `pnpm check:public` (que no se filtre nada)

RED primero en `connector/cache_test.go` (el gestor se inyecta por el `cmdRunner` que ya existe, así
que el test es determinista y no toca el disco real).

## Límite de la prueba

Los tiempos reales del connector solo se ven después de desplegar el Worker y actualizar el
connector en cada host (`connector.update`). Eso **no** lo hago yo: push/deploy es tu decisión.
Lo que pruebo local es unidad + tipos + e2e simulado; el día que despliegues, el primer servidor
donde conviene ejecutarlo es `Desktop Local`, que tiene las cachés regenerables.
