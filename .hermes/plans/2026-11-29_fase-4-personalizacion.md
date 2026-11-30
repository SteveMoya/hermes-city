# Fase 4 (plan oficial) — Personalización

Estado: PROPUESTO (esperando aprobación de Steve). Sin código escrito.
Rama propuesta: `feat/fase-4-personalizacion` desde `main` (364c3f4). Entrega: un commit por tarea, sin PR (merge directo a `main` cuando Steve lo pida).

Fuente: docs/IMPLEMENTATION.md §3 «Fase 4» y §6. DT oficial:
- Cambiar un skin sobrevive a recargar.
- Añadir un pack nuevo no requiere recompilar el frontend.

## Punto de partida (verificado en el repo)
- Ya existe: selector de estilo de edificio (`skin.style`, 7 estilos) en `Wizard.tsx`/`EditServer.tsx`; `PATCH /api/agents/:id` (solo nombre); `POST /api/agents/:id/move`; 7 paletas del pack `core` generadas por código en `src/game/sprite-catalog.ts`; `SpriteRef = {pack, palette}` en `src/lib/types.ts`.
- Los agentes con `source === "hermes"` son solo lectura salvo mover de piso (los descubre el connector).
- No existe: `sprites/registry.json`, carga de packs en runtime, editor de agente, presets de ciudad.

## Tareas
- T1 Editor de skin completo (paleta/colores del edificio además del estilo) + prueba de persistencia tras recarga · S: DT1
- T2 Editor de agente en admin: sprite (pack + paleta), rol, departamento, nombre; `PATCH /api/agents/:id` ampliado con validación en lista blanca (agentes `hermes`: solo sprite/paleta) · prueba que falle antes en worker
- T3 Mover agentes entre pisos con capacidad: UI (selector/arrastrar) + el worker rechaza con error claro si `capacity` se supera; prueba del caso límite
- T4 `public/sprites/registry.json` + carga en runtime de packs (el catálogo deja de estar solo en código); el pack `core` pasa a registrarse ahí · S: DT2
- T5 Dos packs adicionales (total 3) definidos solo con datos (sin recompilar); prueba que añade un pack falso al registry y se ve sin build
- T6 Presets de ciudad para demo (selector en modo demo; datos en `public/presets/*.json`)
- T7 Verificación: `astro check`, `worker:check`, `test:unit`, build + `check:public --dist`, e2e (nueva spec de personalización), Go sin cambios. Cierre con Risk line.

## Seguridad / riesgos
- Toca el contrato `src/lib/types.ts`/`protocol.ts` compartido con el Worker (T2/T4): se comprueban ambos lados. Los nuevos campos pasan por la proyección pública por lista blanca; no se exponen roles ni nombres al público.
- El registry se sirve estático y se valida en cliente (esquema + límites de tamaño) antes de usarlo: no ejecuta código.
- Cada endpoint nuevo/cambiado es solo admin y queda en auditoría. Nota en docs/IMPLEMENTATION.md §12 si cambia algo de seguridad.
- Pruebas primero: cada regla nueva lleva una prueba que falla antes del cambio.

## Fuera de alcance
Fase 5 (docker compose, dominio, artículo) y pendientes de Steve (Access, systemd del connector, rotar contraseña admin).

## Decisiones de Steve (2026-11-29)
1. Packs 2 y 3 a mi elección, respetando el proyecto: tira horizontal de frames 16×24, anclaje en los pies, ≤8 colores por frame, definidos con datos (paleta + look) sobre el mismo motor de `sprite-catalog.ts`. Elegidos: **`bots`** (robots/androides, encaja con agentes de IA) y **`critters`** (mascotas/animales de oficina).
2. Editor de skin: **paletas predefinidas + colores libres** (selector hex validado `#RRGGBB` en cliente y Worker; la paleta elegida rellena los campos y se pueden ajustar a mano).

## Preguntas abiertas
Ninguna. Falta el «sí» para ejecutar.
