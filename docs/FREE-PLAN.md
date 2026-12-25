# Presupuesto del plan gratuito de Cloudflare

Objetivo: que el panel funcione siempre dentro del plan gratuito. Regla de diseño: **lo que el servidor
puede dar en vivo no se guarda**.

## Límites diarios que importan

| Recurso | Límite gratuito |
|---|---|
| Peticiones al Worker | 100 000 |
| D1: filas leídas / escritas | 5 000 000 / 100 000 |
| Durable Objects: peticiones | 100 000 (un mensaje entrante de WebSocket cuenta 1/20) |
| Durable Objects: duración | 13 000 GB·s |
| Durable Objects (SQLite): filas leídas / escritas | 5 000 000 / 100 000 (al agotarse, toda petición al objeto falla hasta las 00:00 UTC) |

El objeto se descarga de memoria y se despierta varias veces por minuto. Al despertar no debe recorrer la
cola `pending` entera (índice `pending_kind`) ni reescribir cada agente: el límite de una persistencia cada
5 min por agente parte del `lastSeenAt` cargado de D1. Incidente del 2026-12-25: el cupo de filas del objeto se
agotó y `/api/world`, `/api/public/world` y `/ws/connector` respondieron 500 hasta las 00:00 UTC.

## Qué se guarda y dónde

| Dato | Dónde | Frecuencia en D1 |
|---|---|---|
| Métricas (CPU, RAM, disco, carga) | Solo memoria del Durable Object | Nunca (no hay tabla; migración 0008) |
| Último latido del connector | Memoria | Al cambiar el estado, o como mucho cada 5 min |
| Estado de los agentes | Memoria + `pending` local | Al cambiar de verdad; lastSeen/tokens como mucho cada 5 min |
| Lista de procesos | Solo memoria | Nunca; `proc.list` no genera acción ni auditoría |
| Mundo (edificios, pisos, agentes) | D1 | Solo al editarlo |
| Alertas, notificaciones, auditoría | D1 | Solo cuando ocurre algo |
| Estado medido del servidor (`server_state`) | D1 | En cada comprobación del connector: cada 6 h por tipo |
| Último uso de una clave de agente (`last_used_at`) | D1 | Como mucho cada 10 min por clave |

Tras un reinicio del objeto la telemetría reaparece con el siguiente latido (≤ 30 s); mientras tanto no
se muestra ningún dato (nunca se inventa). Si D1 falla (p. ej. cupo agotado), el objeto sirve la copia
local del último mundo leído y la vista pública no devuelve 500.

## Cadencias

- Latido del connector: 30 s (se da por caído tras 90 s).
- Sondeo de notificaciones del administrador: 60 s y solo con la pestaña visible.

## Límite de frecuencia del connector

Cada mensaje de un connector cuesta cuota aunque se descarte pronto. El Durable Object admite como máximo
30 mensajes de control y 1 500 de datos de terminal por ventana de 10 s y connector; lo que excede se
descarta sin tocar D1, y a partir de 90 descartes en una ventana se cierra el socket (código 4008). Un
connector sano manda ~1 latido cada 30 s.

## Modo limitado

Si D1 no responde (p. ej. cupo agotado), el objeto sirve la copia local del mundo y el panel de
administración muestra el aviso «Base de datos en modo limitado».

## Guardas

`tests/unit/admin-do.test.ts` («presupuesto del plan gratuito») cuenta las sentencias que llegan a D1:
1 000 latidos seguidos hacen 0 lecturas y como mucho 110 escrituras.

## Vigilancia

`wrangler d1 insights <base>` muestra las consultas que más filas leen. Ante un salto, mira primero ahí.
