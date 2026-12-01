# Fase 4 (plan oficial) — Personalización

Estado: IMPLEMENTADO EN `main` (2026-11-29). T1–T6 hechos; T7 (verificación) no cumplida: CI rojo al 2026-11-30.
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
- [ ] T7 Verificación: `astro check`, `worker:check`, `test:unit`, build + `check:public --dist`, e2e, Go sin cambios. Cierre con Risk line. **No cumplida** (ver «Cierre pendiente»).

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

## Cierre pendiente (T7)
Evidencia al 2026-11-30: CI de `main` en rojo con el commit `b5e3439` (run [46346317223](https://github.com/SteveMoya/hermes-city/actions/runs/46346317223)). Falla el job «Pruebas de punta a punta» con 5 tests (vista pública, login, sesión caducada, asistente y admin-views); Web+Worker, Go y secretos verdes.

Reproducción local: `admin.spec.ts` pasa 12/12 → no es un fallo funcional evidente; apunta a lentitud/flakiness de CI (timeout 60 s, SwiftShader). Hay que estabilizarlo antes de cerrar.

Pruebas prometidas que faltan:
1. 409 al editar un agente `hermes` (`worker/src/db.ts:527`).
2. 409 al mover a un piso lleno (`worker/src/db.ts:590`).
3. DT1: el skin guardado se ve tras recargar.
4. T5: un pack añadido a `registry.json` se dibuja sin build.

## Decisiones de Steve (2026-11-29)
1. Packs 2 y 3 a mi elección, respetando el proyecto: tira horizontal de frames 16×24, anclaje en los pies, ≤8 colores por frame, definidos con datos (paleta + look) sobre el mismo motor de `sprite-catalog.ts`. Elegidos: **`bots`** (robots/androides, encaja con agentes de IA) y **`critters`** (mascotas/animales de oficina).
2. Editor de skin: **paletas predefinidas + colores libres** (selector hex validado `#RRGGBB` en cliente y Worker; la paleta elegida rellena los campos y se pueden ajustar a mano).

## Preguntas abiertas
- Una sola: ¿los presets se mueven a `public/presets/*.json` como decía el plan, o se acepta `src/data/presets.ts` y se documenta la excepción? Solo afecta al modo demo.
