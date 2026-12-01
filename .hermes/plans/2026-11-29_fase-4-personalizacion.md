# Fase 4 (plan oficial) — Personalización

Estado: IMPLEMENTADO EN `main` (2026-11-29). T1–T6 hechos; **T7 cumplida en local el 2026-12-01** (batería completa en verde, 41/41 e2e). Lo único que falta para darla por cerrada es que el CI de `main` corra verde, y eso depende del push, que decide Steve.
Entrega real: commits directos en `main` vía el PR `merge/agents-city`; no se abrió `feat/fase-4-personalizacion` ni hubo un commit limpio por tarea.

Fuente: docs/IMPLEMENTATION.md §3 «Fase 4» y §6. DT oficial:
- Cambiar un skin sobrevive a recargar.
- Añadir un pack nuevo no requiere recompilar el frontend.

## Punto de partida (verificado en el repo)
- Ya existe: selector de estilo de edificio (`skin.style`, 7 estilos) en `Wizard.tsx`/`EditServer.tsx`; `PATCH /api/agents/:id` (solo nombre); `POST /api/agents/:id/move`; 7 paletas del pack `core` generadas por código en `src/game/sprite-catalog.ts`; `SpriteRef = {pack, palette}` en `src/lib/types.ts`.
- Los agentes con `source === "hermes"` son solo lectura salvo mover de piso (los descubre el connector).
- No existe: `sprites/registry.json`, carga de packs en runtime, editor de agente, presets de ciudad.

## Tareas
- [x] T1 Editor de skin completo (paleta/colores del edificio además del estilo) · S: DT1 · commit `d87754e`
  - Hecho en `Wizard.tsx` y `EditServer.tsx` (7 paletas + hex libres). **Falta** la prueba de que el cambio sobrevive a recargar: `admin.spec.ts:178` solo verifica el body del POST.
- [x] T2 Editor de agente en admin: sprite (pack + paleta), rol, nombre; `PATCH /api/agents/:id` ampliado con validación en lista blanca (agentes `hermes`: solo sprite; el piso va por `/move`) · commit `75c6e8a`
  - La restricción vive en `worker/src/db.ts:527`, pero **no tiene prueba**.
- [x] T3 Mover agentes entre pisos con capacidad: selector en `EditServer.tsx:223`; el Worker ya rechazaba con 409 (`db.ts:590`, preexistente de la entrega del 2026-11-27)
  - **Falta** la prueba del caso límite: ningún test cubre el 409 «El piso … está lleno».
- [x] T4 `public/sprites/registry.json` + carga en runtime; `core` registrado ahí · commit `c578b39`
- [x] T5 Packs `bots` y `critters` definidos con datos · commit `c578b39`
  - **Falta** la prueba de «pack nuevo sin build»: `sprite-packs.test.ts` valida el registro publicado y rechaza inválidos, pero no demuestra que un pack añadido al JSON se dibuje sin recompilar.
- [x] T6 Presets de ciudad para demo · commit `ac18553` — **desviado**: viven en `src/data/presets.ts`, no en `public/presets/*.json`.
- [x] T7 Verificación: `astro check`, `worker:check`, `test:unit`, build + `check:public --dist`, e2e, Go sin cambios. **Cumplida en local el 2026-12-01** (ver «Cierre»).
  - Las cuatro pruebas prometidas están escritas y en verde: `tests/unit/agent-limits.test.ts`, `tests/e2e/skin-persistence.spec.ts`, `tests/e2e/sprite-pack-runtime.spec.ts`.

## Seguridad / riesgos
- Toca el contrato `src/lib/types.ts`/`protocol.ts` compartido con el Worker (T2/T4): se comprueban ambos lados. Los nuevos campos pasan por la proyección pública por lista blanca; no se exponen roles ni nombres al público.
- El registry se sirve estático y se valida en cliente (esquema + límites de tamaño) antes de usarlo: no ejecuta código.
- Cada endpoint nuevo/cambiado es solo admin; la auditoría hoy solo cubre el borrado de servidores (aviso abierto del T18). Nota en docs/IMPLEMENTATION.md §12 si cambia algo de seguridad.
- Pruebas primero: cada regla nueva lleva una prueba que falla antes del cambio.

## Fuera de alcance
Fase 5 (docker compose, dominio, artículo) y pendientes de Steve (Access, systemd del connector, rotar contraseña admin).

## Desviaciones respecto al plan
- Presets en `src/data/presets.ts` (TypeScript compilado) en vez de `public/presets/*.json`; siguen siendo solo del modo demo, pero un preset nuevo exige rebuild.
- «Departamento» del agente no es un campo propio: se cambia moviendo el agente de piso (mismo endpoint `/move`).
- Entrega: el plan pedía «un commit por tarea, sin PR»; entró por el PR `merge/agents-city` y el historial quedó con commits duplicados por cherry-pick (`91b3365`=`e450373`, `41be037`=`75c6e8a`, `81c7651`=`5b7dec5`).

## Cierre (T7) — 2026-12-01

Causa del rojo del CI (run `46346317223`, commit `b5e3439`): los cinco fallos del job «Pruebas de punta a punta» son agotamiento del presupuesto de 60 s mientras `page.screenshot` estaba en curso con SwiftShader (`admin.spec.ts:29/71/124/140`, `admin-views.spec.ts:108`), no defectos funcionales. Arreglo en `playwright.config.ts`: `timeout: 120_000` con la causa documentada; las aserciones conservan sus 15 s.

Las cuatro pruebas prometidas ya existen y pasan:

1. 409 al editar un agente `hermes` (`worker/src/db.ts:527`) → `tests/unit/agent-limits.test.ts`.
2. 409 al mover a un piso lleno (`worker/src/db.ts:590`) y al crear en uno lleno (`:518`) → mismo fichero.
3. DT1: el skin guardado se ve tras recargar → `tests/e2e/skin-persistence.spec.ts` (afirma sobre el mundo servido, no sobre la petición).
4. Un pack añadido a `registry.json` se ofrece y se guarda sin build → `tests/e2e/sprite-pack-runtime.spec.ts`.

Batería del cierre, observada por el padre en `main`: `astro check` 0/0/0 · `worker:check` verde · `test:unit` 1163 tests · build api + `check:public --dist` sin hallazgos · `test:e2e` **41/41** (8,7 min).

Pendiente para darlo por cerrado: el primer push a `main` tiene que dejar el CI en verde.

Segunda vuelta (2026-12-01, tras el push `2a6727a`): el presupuesto de 120 s quitó tres de los cinco fallos (los de captura) y dejó dos reales, `admin.spec.ts:71` y `:124`. Causa, medida con reproducción local bajo carga (12 procesos + `--repeat-each`): al cambiar de rol la app desmonta y vuelve a montar la escena completa y el armazón no existe hasta que llega el primer mundo; con SwiftShader saturando el hilo principal eso pasa de los 15 s de aserción. Arreglo: `ROLE_SWITCH_TIMEOUT` de 60 s en esas tres aserciones, documentado en el propio test. Además, el job de CI subía `playwright-report/`, que nunca se genera; ahora sube `test-results/` con `error-context.md` de cada fallo.

Avisos abiertos, fuera de T7: `SkinForm` (`src/components/admin/EditServer.tsx`) no re-lee el edificio mientras está abierto; el mock compartido sigue sin `PATCH /api/agents/:id`.

## Decisiones de Steve (2026-11-29)
1. Packs 2 y 3 a mi elección, respetando el proyecto: tira horizontal de frames 16×24, anclaje en los pies, ≤8 colores por frame, definidos con datos (paleta + look) sobre el mismo motor de `sprite-catalog.ts`. Elegidos: **`bots`** (robots/androides, encaja con agentes de IA) y **`critters`** (mascotas/animales de oficina).
2. Editor de skin: **paletas predefinidas + colores libres** (selector hex validado `#RRGGBB` en cliente y Worker; la paleta elegida rellena los campos y se pueden ajustar a mano).

## Preguntas abiertas
- Una sola: ¿los presets se mueven a `public/presets/*.json` como decía el plan, o se acepta `src/data/presets.ts` y se documenta la excepción? Solo afecta al modo demo.
