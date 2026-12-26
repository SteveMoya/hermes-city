# PRD — agents.city

| Campo | Valor |
|-------|-------|
| Producto | Hermes City (`SITE_NAME` en `src/lib/site.ts`); `agents.city` es el nombre alterno; repo `hermes-city` |
| Dominio | `agents.stevemoya.me` |
| Autor | Steve Moya Cepeda |
| Versión | 1.1 — alineado con el producto entregado (fases 1–10) |
| Fecha | 2026-11-24 (v1.0); revisado el 2026-12-14 |
| Estado | **Aprobado, en desarrollo y desplegado.** Las decisiones posteriores a la v1.0 están en [`IMPLEMENTATION.md` §12](IMPLEMENTATION.md#12-registro-de-decisiones) |
| Licencia prevista | MIT (código abierto en el lanzamiento) |

---

## 1. Resumen ejecutivo

**agents.city** es un panel de operaciones con forma de *city builder* isométrico. Sirve para
**gestionar servidores y agentes de Hermes** —no como una tabla de métricas, sino como una
ciudad: cada VPS es un edificio, cada piso es un departamento (infraestructura, marketing,
management, workspace, bar, discoteca, recreación) y cada agente es un sprite con estado
propio.

El producto resuelve un problema concreto: cuando se operan varios servidores y decenas de
agentes, el estado real se pierde entre dashboards, logs y chats. Un vistazo a la ciudad
debería responder *qué está sano, qué está en apuros y quién está trabajando en qué*.

---

## 2. Problema y oportunidad

**Hoy:**

- El estado de cada VPS vive en herramientas distintas (Dokploy, `df`, `htop`, uptime checks).
- Las instancias de Hermes no tienen una vista única: se sabe que corren, no cómo están.
- Las alertas llegan cuando algo ya falló; no hay una lectura visual temprana.
- No existe una forma entretenida y a la vez útil de mirar la infraestructura.

**Oportunidad:**

- Un panel que sea **legible de un vistazo** y a la vez **demostrable en portafolio**.
- Un proyecto de código abierto con un formato que invita a contribuir: **sprite packs**.
- Una base sobre la que construir herramientas internas (terminal, despliegues, alertas).

**Nadie lo hace así:** los dashboards de infraestructura son tablas; los city builders son
juegos. La intersección es el diferencial del producto.

---

## 3. Objetivos y no objetivos

### Objetivos (v1.0)

1. Visualizar N servidores como edificios y sus departamentos como pisos, en pixel art isométrico.
2. Mostrar el estado en vivo de los agentes de Hermes por departamento.
3. Permitir **personalizar** la vista: skin del edificio, sprite y rol de cada agente.
4. Conectar servidores reales con un **connector** de conexión saliente (sin guardar claves SSH) y mostrar métricas y terminal.
5. Ser **código abierto**, instalable en local con un comando y desplegable en Cloudflare Workers.
6. Servir como caso de estudio real en el portafolio de Steve.

### No objetivos (explícitos)

- **No** es un juego: no hay economía, puntuación ni progresión.
- **No** es un orquestador de despliegues (eso es Dokploy).
- **No** reemplaza a Grafana/Prometheus: no pretende retención de métricas a largo plazo.
- **No** es multiusuario en el MVP: un workspace, un dueño.
- **No** soporta Windows como servidor gestionado en el MVP.

---

## 4. Usuarios

| Persona | Necesidad | Cómo la resuelve el producto |
|---------|-----------|------------------------------|
| **Steve** — dueño de la infraestructura | Ver de un vistazo el estado de sus VPS y agentes, y abrir una terminal sin saltar de herramienta | Ciudad + inspector + terminal web |
| **Colaborador técnico** | Entender qué corre dónde sin que nadie se lo explique | Mapa visual con departamentos y agentes |
| **Visitante de la web pública** | Ver que la infraestructura está viva sin acceder a datos sensibles | Vista pública: proyección por lista blanca (`Servidor N` y estado), sin nombres, hosts, métricas, tareas ni alertas |
| **Visitante del repo (open source)** | Probar el proyecto sin infraestructura | Modo demo con datos simulados |
| **Futuro contribuidor de arte** | Aportar sprites sin tocar el motor | Spec de packs y `sprites/` |

---

## 5. Concepto de producto

### Jerarquía

```
World  →  Building (servidor/VPS)  →  Floor (departamento)  →  Agent (instancia de Hermes)
```

### Referencias visuales

Tiny Tower y Fallout Shelter (edificio en corte), Project Highrise (gestión por plantas),
Game Dev Tycoon (sprites de trabajadores), SimTower.

### Regla de oro

**La ciudad debe decir la verdad.** Si un dato no se puede obtener, se muestra "sin
telemetría", nunca un número inventado. Cada métrica lleva su hora de actualización.

---

## 6. Alcance por versiones

### MVP — v0.1 (Fase 1)

- Ciudad isométrica con **datos demo** (sin conexiones reales).
- Edificios en corte por pisos, con colores por departamento.
- Agentes con sprite, estado y animación básica.
- Inspector: mundo → servidor → piso → agente.
- Responsive (panel inferior en móvil) y `prefers-reduced-motion`.
- Build limpio, desplegable como sitio estático.

### v0.2 (Fases 2–3)

- Worker + D1 + Durable Objects: mundo persistente y estado en vivo por WebSocket.
- Connector en el VPS: métricas y terminal (PTY) por una conexión saliente, sin SSH desde el Worker.
- Alertas por reglas fijas: disco > 90 %, RAM > 90 %, agente en error > 15 min y servidor sin
  latido > 2 min (constantes en `worker/src/rules.ts`). **Pendiente, no entregado:** umbrales
  configurables desde la UI y aviso opcional a Telegram.
- Autenticación (resuelta en la Fase 4 con sesión propia de administrador y vista pública; ver RF-51).

### v1.0 (Fases 4–5)

- Editor de skins y de agentes, movimiento entre pisos.
- Tres packs de sprites completos.
- `docker compose up` para local; despliegue en `agents.stevemoya.me`.
- Documentación de contribución y caso de estudio publicado.

---

## 7. Requisitos funcionales

Prioridad MoSCoW (M = debe, S = debería, C = podría, W = no en esta versión).

### Ciudad y visualización

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-01 | Renderizar la ciudad en isométrico pixel art 3D | M | Se ven N edificios sin solaparse; 60 fps en un portátil normal |
| RF-02 | Cada edificio representa un servidor con nombre, host y estado | M | Para el administrador, el rótulo flotante muestra nombre y host sin truncar; en la vista pública solo `Servidor N` y «En línea» / «Sin conexión» |
| RF-03 | Cada piso representa un departamento con color propio | M | 7 tipos definidos y visibles en la leyenda |
| RF-04 | Cada agente se dibuja como sprite dentro de su piso | M | Los sprites se distinguen entre sí por color y posición |
| RF-05 | Estado del servidor visible en el edificio (baliza, alerta) | M | Un servidor en error muestra señal roja y la alerta aparece en el HUD |
| RF-06 | Zoom con rueda y paneo con arrastre | S | Se puede inspeccionar un piso sin perder la orientación |
| RF-07 | Vista alternativa en tabla (datos crudos) | C | Conmutador ciudad ⇄ tabla. **Pendiente, no entregado** |
| RF-08 | Modo día/noche por edificio | C | Cambia la iluminación del edificio, no la del mundo |

### Inspector y datos

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-10 | Al hacer click en un edificio se abre su ficha | M | Muestra estado, host, proveedor, SO y métricas |
| RF-11 | Al hacer click en un piso se resalta en el edificio | M | Chip con el nombre del piso junto al volumen resaltado |
| RF-12 | Al hacer click en un agente se abre su ficha | M | Nombre, rol, estado, modelo, tarea, tokens, última actividad |
| RF-13 | Listar pisos y agentes desde el inspector | M | Navegación completa sin usar el canvas |
| RF-14 | Mostrar la hora de cada métrica | M | Ningún valor sin "actualizado hace X" |
| RF-15 | Historial de 24 h por edificio (mini gráfico) — **aplazado** | W | No se implementa: desde la migración 0008 las métricas viven solo en memoria (última medición) para mantenerse en el plan gratuito de Cloudflare. Ver [`IMPLEMENTATION.md` §12](IMPLEMENTATION.md#12-registro-de-decisiones) (2026-11-27) y [`FREE-PLAN.md`](FREE-PLAN.md) |

### Agentes e integración con Hermes

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-20 | Leer el estado de cada instancia de Hermes | M | Activo/inactivo, modelo, tarea actual, última ejecución |
| RF-21 | Actualización en vivo por WebSocket | M | El estado cambia en la UI sin recargar |
| RF-22 | Asignar agente a un departamento | M | Cambiar de piso persiste y se refleja en la ciudad |
| RF-23 | Crear/editar agentes desde la UI | S | Formulario con validación |
| RF-24 | Contar tokens y tareas por agente y por día | C | Se muestra en la ficha y en el HUD. **Parcial:** la ficha muestra «Tokens hoy»; no se cuentan tareas por día ni hay tokens en el HUD |
| RF-25 | Pestaña «Agentes» (solo administrador): elegir un servidor y ver sus agentes descubiertos y qué hacen ahora | S | Se listan los perfiles y subagentes de Hermes, OpenCode y Antigravity con su programa; los agentes manuales y de demo no aparecen; nada de esto llega a la vista pública |
| RF-26 | Ver OpenCode, Antigravity, Claude Code y Codex (no reciben tareas) | S | OpenCode: estado, título y modelo de sus sesiones leídos de `session_v2` en solo lectura, nunca de las tablas de credenciales ni de mensajes. Antigravity, Claude Code y Codex: instalado y proceso vivo, sin leer sesiones ni credenciales; Antigravity en marcha se muestra «En ejecución, sin detalle». Todos se abren en una terminal (RF-93) |
| RF-27 | Enviar tareas a un perfil de Hermes y seguir su resultado (desde el 2026-12-22 solo por la API y la delegación; la pestaña «Agentes» abre una terminal con el agente, RF-93) | S | La tarea llega a `hermes kanban` sin shell (instrucciones por stdin) y exige connector v0.10.0 o posterior y el permiso «Tareas» (RF-68); estados Enviando, En cola, En curso, Necesita atención, Terminada, Cancelando…, Cancelada y Fallida; el resultado se muestra siempre; se puede cancelar una tarea viva; como mucho 20 sin terminar por servidor |
| RF-28 | Tareas cifradas, auditadas y que sobreviven a una reconexión | M | Título, instrucciones y resultado cifrados con AES-GCM (sin `AES_KEY`, 503); auditoría `task.create`, `task.cancel` y `task.result` sin instrucciones ni resultado; al reconectar se reenvía lo no confirmado sin duplicar; se conservan las 200 terminadas más recientes por servidor; una clave de agente recibe 403 |
| RF-29 | Colaboración entre servidores: un agente encarga tareas a un perfil de Hermes de otro servidor | M | Interruptor «Colaboración» por servidor en la pestaña «Agentes», apagado por defecto y solo para personas; origen y destino deben tenerlo activo (409 si no); clave MCP con el alcance `tasks:delegate` vinculada a su servidor de origen, que nunca sale de la petición; herramientas `list_delegation_targets`, `delegate_task` (destino concreto o `auto`: sano, métricas de menos de 90 s, menos tareas vivas y luego menor `max(cpu, ram)`, nunca el origen) y `get_delegated_task`; límites de 3 vivas por destino, 5 por origen y 50 al día por origen; instrucciones marcadas como contenido de terceros; la tarea se ve en el destino como «Delegada por <servidor>»; apagar el interruptor cancela lo no enviado |
| RF-93 | Abrir una terminal con un agente desde la pestaña «Agentes» | S | «Abrir terminal con este agente» abre la terminal completa del servidor (mismos requisitos y confirmación) y, cuando el shell terminó de arrancar, ejecuta `hermes -p <perfil> --tui` en cada perfil de Hermes, o el binario fijo `opencode`, `agy`, `claude` o `codex` en cada agente (app o sesión) de OpenCode, Antigravity, Claude Code o Codex; solo nombres de perfil de Hermes seguros (ASCII, dígitos, `_.-`, sin empezar por `-` ni `.`, ≤ 64) producen comando y en los demás programas el comando es una constante que nunca incluye datos del agente; los subagentes de Hermes no tienen botón; si la terminal no se puede abrir se dice por qué y el caso de permisos lleva a «Permisos»; la pestaña ya no tiene formulario ni listas de tareas |
| RF-94 | Búsqueda en «Servidores», «Conectores», «Claves» y «Auditoría» | S | Filtra en el cliente sin tildes ni mayúsculas, con todas las palabras; sin resultados lo dice; en «Conectores» las acciones en lote solo actúan sobre lo seleccionado y visible |
| RF-95 | Claves: vista corta, detalle al pulsar y eliminar | S | La fila muestra nombre, tipo, prefijo y estado; el detalle, alcances, servidores, caducidad, uso, concesiones y acciones; eliminar pide escribir el nombre, corta el acceso en el acto, audita antes de borrar y es solo de personas |
| RF-96 | Auditoría del servidor desde el panel lateral y desinstalar desde «Conectores» | S | «Auditoría» abre la vista del gestor con ese servidor elegido; cada fila de «Conectores» con connector ofrece «Desinstalar…» con el flujo guiado |
| RF-97 | «Administrar servidor»: acciones recientes en columna lateral y Almacenamiento con gráficos | S | Columna lateral desde `xl` (debajo en móvil); Almacenamiento en apartados numerados con índice, anillo usado/libre y barras de directorios accesibles; iconos en los botones de acción |

### Servidores y connector

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-30 | Registrar un servidor con un connector: token de un solo uso (10 min) y una línea de instalación | M | El edificio se enciende cuando el connector se registra; nunca se guardan claves SSH |
| RF-31 | Métricas del servidor: CPU, RAM, disco, load, uptime | M | Valores del sistema, no estimados |
| RF-32 | Terminal web con PTY | S | Se puede ejecutar `uptime` y ver la salida |
| RF-33 | Modo solo lectura por defecto | M | Los comandos destructivos requieren habilitación explícita |
| RF-34 | Auditoría de comandos ejecutados | M | Cada comando queda registrado con usuario y hora |
| RF-35 | Revocar un connector desde la UI | M | Tras revocar, la conexión muere y no se puede reabrir |

### Personalización

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-40 | Cambiar el skin de un edificio (fachada, paleta, ambiente) | S | Se guarda y sobrevive a recargas |
| RF-41 | Cambiar el sprite y el rol de un agente | M | Reflejado en la ciudad al instante. En los agentes descubiertos en Hermes (`source = hermes`) solo se cambian sprite y piso: el resto lo reescribe el connector y la API responde 409 (IMPLEMENTATION §12, 2026-11-29) |
| RF-42 | Mover agentes entre pisos | S | La capacidad del piso se respeta |
| RF-43 | Aportar sprite packs sin tocar el motor | S | Un pack nuevo aparece en la UI sin recompilar |

### Plataforma

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-50 | Modo demo sin backend | M | `pnpm dev` muestra la ciudad con datos simulados |
| RF-51 | Dos roles: vista pública y administrador | M | Sin sesión de administrador solo se sirve la proyección pública por lista blanca; el administrador entra con usuario y contraseña (cookie firmada de 12 h); Cloudflare Access es opcional |
| RF-52 | Despliegue en Cloudflare Workers | M | `agents.stevemoya.me` responde por HTTPS |
| RF-53 | Exportar datos del mundo (JSON) | C | Descarga de respaldo. **Parcial:** existe `GET /api/export` (administrador), sin botón en la interfaz |

### Administración de servidores (fases 5–8)

Solo para el administrador; nada de esto llega a la vista pública. Las acciones forman una lista
cerrada (`SERVER_ACTIONS` en `src/lib/admin-protocol.ts`) y las ejecuta el connector.

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-60 | Vista de administración por servidor con pestañas Actualizaciones, Seguridad, Procesos, Almacenamiento y Energía | S | Si el connector no tiene activadas las acciones, la vista es de solo lectura y la API responde 409 |
| RF-61 | Acciones auditadas y confirmadas | M | Una sola acción en curso por servidor (429); toda acción que modifica algo se audita antes de despacharse y, si la auditoría falla, no se despacha; `updates.apply`, `reboot`, `proc.signal`, `connector.update`, `clamav.install` y `cache.clean` exigen escribir el nombre exacto del servidor |
| RF-62 | Actualizaciones del sistema | S | Paquetes pendientes medidos (y cuántos son de seguridad, si el gestor lo distingue), buscar y aplicar, y actualización automática opcional a una hora del servidor (apagada por defecto) |
| RF-63 | Seguridad con ClamAV | S | Escaneo bajo demanda, instalación de ClamAV si falta (helper root) y último resultado con su hora; un archivo infectado genera notificación |
| RF-64 | Procesos | S | Tabla con búsqueda y orden, refresco cada 10 s y envío de TERM/KILL confirmado |
| RF-65 | Almacenamiento: auditoría de espacio, explorador, descarga, subida y editor rápido con copia `.bak` | S | Solo dentro de las carpetas permitidas (RF-68); escribir y borrar exige además el permiso de escritura; leer contenido y escribir se auditan antes de despachar |
| RF-66 | Energía: reiniciar el servidor | S | Confirmación por nombre y estado «Reiniciando…» hasta que el connector vuelve |
| RF-67 | Liberar la caché de paquetes (`cache.clean`) | C | Orden fija del gestor presente ejecutada por el helper root; el espacio liberado se mide, no se estima. Botón «Liberar caché» en la pestaña Actualizaciones (confirmación por nombre), además de API y MCP (`run_action`). En pacman exige `pacman-contrib` (`paccache`) |
| RF-68 | Permisos del connector desde el panel (pestaña «Permisos») | M | Acciones, terminal completa, carpetas y escritura se activan y desactivan sin reinstalar y empiezan apagados; activar exige sesión humana, nombre del servidor y contraseña; desactivar es inmediato y corta las terminales abiertas; una clave de agente nunca puede cambiarlos; el panel muestra lo confirmado por el connector; con `--locked` responde 409. Un servidor instalado con una versión anterior se pasa a este modo con «Reinstalar», conservando sus permisos. El permiso «Tareas» (RF-27) sigue las mismas reglas: apagado por defecto, sin flag de instalación (con `--locked` queda apagado) y solo en connectors v0.10.0 o posteriores |

### Notificaciones (fase 5)

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-70 | Campana de notificaciones en la barra de administración | S | Contador de no leídas, desplegable accesible, sondeo cada 20 s (en pausa con la pestaña oculta), marcar como leídas y abrir la vista del servidor |
| RF-71 | Notificaciones generadas solo por el Worker | S | Tipos: actualizaciones disponibles o aplicadas, reinicio pendiente, archivo infectado, escaneo fallido, servidor fuera de línea o de vuelta, acción fallida. «Fuera de línea» solo tras 2 min sin latido; máximo 500 por servidor |

### Claves de agente: API y MCP (fase 10)

Detalle de uso en [`MCP.md`](MCP.md) y decisiones en [`IMPLEMENTATION.md` §12](IMPLEMENTATION.md#12-registro-de-decisiones) (2026-12-09 y 2026-12-10).

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-80 | Vista «Claves»: crear, listar y revocar claves de tipo `api` o `mcp` | S | El secreto se muestra una sola vez y en D1 solo queda su SHA-256; caducidad por defecto de 90 días (máx. 365); máximo 50 claves vivas |
| RF-81 | Alcances por clave y restricción opcional por servidor | M | Alcances `read`, `actions`, `files:write`, `terminal:readonly`, `terminal:pty` y `audit`; solo se abren las rutas de la lista blanca de `worker/src/key-scopes.ts` (todo lo demás, 403); una clave nunca gestiona claves, servidores, pisos ni agentes, ni exporta, ni abre un WebSocket |
| RF-82 | Servidor MCP en `POST /mcp` | S | Solo con clave `mcp` (una clave `api` recibe 403); cada herramienta reutiliza su ruta REST con la misma validación y auditoría (actor `key:<id>`); 120 peticiones por minuto y clave |
| RF-83 | Terminal para claves | S | `terminal:readonly` ejecuta solo comandos de la lista cerrada; la PTY exige `terminal:pty` + concesión humana por servidor + terminal habilitada en el servidor + permiso de terminal en el connector; lo tecleado se audita; revocar la clave o retirar la concesión cierra las sesiones |

### Ciclo de vida del connector (fases 6–8)

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-90 | Instalador `install.sh` | M | Verifica la firma de `SHA256SUMS` y los checksums antes de instalar; registra con el token de un solo uso sin imprimirlo ni guardarlo en la unidad; deja un servicio systemd; por defecto los permisos se gestionan desde el panel y empiezan apagados; `--locked` los fija en el host con `--allow-*` |
| RF-91 | Autoactualización desde el panel (`connector.update`) | S | El helper descarga solo Releases de este repositorio y exige firma y checksum válidos antes de reemplazar el binario; la vista «Conectores» muestra versión y último latido y permite actualizar en lote |
| RF-92 | Desinstalación guiada | S | Tres pasos: revocar el acceso en la aplicación, `install.sh --uninstall` (`--purge` borra también el estado y el usuario) y comprobar que no queda nada |

---

## 8. Requisitos no funcionales

| Área | Requisito |
|------|-----------|
| **Rendimiento** | Ciudad con 10 edificios y 50 agentes a ≥ 50 fps en un portátil con GPU integrada; primera carga < 1,5 MB gzip |
| **Seguridad** | No se guardan claves SSH: el connector abre una conexión saliente con su propio secreto. El detalle de la auditoría se cifra en reposo (AES-GCM). Secretos nunca en el repositorio ni en logs. Lo público es una proyección por lista blanca; todo lo demás exige administrador |
| **Privacidad** | Datos de infraestructura propiedad de Steve; nada se envía a terceros |
| **Accesibilidad** | Navegación por teclado, foco visible, contraste ≥ 4.5:1 en texto, estado no comunicado solo por color |
| **Responsive** | Funcional en 360×640; el panel no debe tapar la ciudad |
| **i18n** | Español por defecto. **Pendiente:** los textos están escritos en los componentes, sin módulo de traducción |
| **Mantenibilidad** | TypeScript estricto, `astro check` sin errores, componentes separados de la escena |
| **Observabilidad** | Errores del cliente y del connector registrados con contexto suficiente para reproducir. **Parcial:** el Worker registra JSON estructurado y el connector escribe en el journal de systemd; los errores del navegador no se recogen |

---

## 9. Modelo de datos (conceptual)

```
World
├── id, name, owner_id, timestamps
└── Building
    ├── id, name, host, provider, region, os, state
    ├── skin: facade_color, accent_color, time_of_day, style
    ├── metrics: cpu, ram, disk, load, uptime_days, measured_at
    ├── Floors[]
    │   ├── id, name, kind, position, capacity, decoration
    │   └── Agents[]
    │       ├── id, name, role, state, model, task, source (demo | manual | hermes)
    │       ├── sprite_pack, sprite_palette, tokens_today, last_seen_at
    └── Connectors[]
        └── id, token_hash, secret_hash, status, terminal_enabled, version, last_heartbeat, revoked_at
```

Detalle SQL en [`IMPLEMENTATION.md`](IMPLEMENTATION.md#4-esquema-de-datos-d1).

**Estados de agente:** `working`, `thinking`, `idle`, `error`, `offline`.
**Estados de servidor:** `healthy`, `warning`, `critical`, `offline`.

---

## 10. Departamentos (pisos)

| Tipo | Nombre visible | Qué representa | Qué datos muestra |
|------|----------------|----------------|-------------------|
| `infra` | Infraestructura | Planta de máquinas y contenedores | CPU, RAM, disco, uptime, contenedores |
| `management` | Management | Oficina del manager | Agentes supervisores, colas, políticas |
| `marketing` | Marketing | Campañas y contenido | Agentes de SEO/contenido, tareas programadas |
| `workspace` | Workspace | Escritorios de trabajo | Agentes de desarrollo y automatización |
| `bar` | Bar | Descanso | Agentes en espera, historial |
| `disco` | Discoteca | Celebración | Deploys exitosos, eventos |
| `recreation` | Recreación | Salud del sistema | Alertas, "moral" del sistema |

Reglas:

- Un piso tiene **capacidad**; la UI impide superarla.
- Un agente pertenece a **un** piso a la vez.
- La posición del piso es explícita (no depende del orden de creación).

---

## 11. Sprites y personalización

- Cada agente usa un **sprite pack** y una **paleta**.
- Formato: lienzo 16×24 px, anclaje en los pies, fondo transparente, nearest-neighbor.
- Estados obligatorios: `idle`, `working`, `thinking`, `error`, `offline`.
- **Formato vigente:** los packs son datos, no imágenes. Cada pack es una entrada de
  `public/sprites/registry.json` (aspecto y paletas) que valida `parseRegistry`
  (`src/game/sprite-packs.ts`); el motor lo carga sin recompilar (IMPLEMENTATION §12, 2026-11-29).
- **Futuro, no implementado:** packs como atlas PNG + `pack.json`, con declaración de IA
  (`ai_assisted: true`) y licencia (MIT, CC0, CC-BY con atribución). El registro actual no tiene
  esos campos.

Especificación completa en [`IMPLEMENTATION.md`](IMPLEMENTATION.md#6-sprite-packs).

---

## 12. Conexión con los servidores (SSH)

**Decisión:** un **connector** ligero (binario Go) instalado en cada servidor, que abre una
WebSocket **saliente** hacia el Worker.

| Criterio | Connector (elegido) | SSH directo desde el Worker |
|----------|--------------------|-----------------------------|
| Claves privadas | Se quedan en el VPS | Viven en Cloudflare |
| Red | Solo salida 443; funciona tras NAT | Requiere TCP saliente + handshake SSH en JS/WASM |
| Terminal | PTY real | Implementación propia y frágil |
| Coste | Instalar un binario | Cero instalación |
| Riesgo si se compromete el Worker | Limitado | Catastrófico: todos los servidores |

Motivo: el producto gestiona acceso a infraestructura. La comodidad de no instalar nada no
justifica poner las claves donde un fallo las expone todas.

**Consecuencia de producto:** el usuario debe instalar el connector una vez por servidor.
La UI explica cómo hacerlo y muestra el estado del heartbeat.

---

## 13. UX — vistas principales

1. **Ciudad** (inicio): mapa isométrico, HUD con servidores/agentes/pisos/alertas, leyenda.
2. **Servidor**: ficha con métricas, lista de pisos y acciones.
3. **Piso**: agentes del departamento, capacidad, descripción.
4. **Agente**: rol, estado, tarea actual, tokens, sprite. El historial está pendiente: los eventos se guardan en `agent_events`, pero la ficha no los muestra.
5. **Terminal** (v0.2): consola sobre un servidor, con auditoría.
6. **Ajustes** — *pendiente, no entregado*: una vista única con skins, packs de sprites, reglas de
   alerta y connectores. Hoy el aspecto se edita en la edición de cada servidor, las reglas de
   alerta son fijas (`worker/src/rules.ts`) y los connectores tienen su propia vista.
7. **Administración** (barra del administrador): Servidores, Conectores, Claves, Auditoría y Agentes
   (RF-25 a RF-29), más la campana de notificaciones y la vista de administración de cada servidor
   (RF-60 a RF-92).

Flujo principal: *abrir la ciudad → ver una alerta → click en el edificio → click en el piso
→ abrir el agente → actuar*.

---

## 14. Métricas de éxito

| Métrica | Objetivo |
|---------|----------|
| Tiempo hasta detectar un problema | < 10 s desde que se abre la ciudad |
| Acciones soportadas sin salir del panel | Abrir terminal, ver métricas, ver estado de agentes |
| Instalación local para un tercero | `docker compose up` y ciudad visible en < 5 min |
| Calidad de código | `astro check` 0 errores; sin dependencias abandonadas |
| Portafolio | Caso de estudio publicado con demo en vivo |

---

## 15. Riesgos y mitigaciones

| Riesgo | Impacto | Mitigación |
|--------|---------|------------|
| El connector se convierte en puerta trasera | Crítico | Solo lectura por defecto, token revocable, auditoría, mínimo privilegio |
| Sprites pobres: el city builder no convence | Alto | Fase de arte dedicada; packs de terceros con licencia |
| Alcance enorme (juego + backend + SSH) | Alto | Fases navegables por sí solas; MVP demo primero |
| Durable Objects y WebSocket complican el desarrollo local | Medio | `wrangler dev`, modo demo sin DO, pruebas con datos simulados |
| Telemetría poco fiable | Medio | Mostrar siempre hora de medición; "sin telemetría" en vez de inventar |
| Dependencia de Cloudflare | Medio | Código portable: D1 detrás de una capa de repositorio |

---

## 16. Preguntas abiertas (para Steve)

1. ~~¿Nombre público definitivo?~~ **Resuelta:** Hermes City, con `agents.city` como nombre
   alterno (`SITE_NAME` y `SITE_ALTERNATE_NAME` en `src/lib/site.ts`).
2. ~~¿Métricas de Hermes por API oficial o leyendo sus archivos de estado?~~ **Resuelta:** el
   connector lee en solo lectura `~/.hermes` (`gateway_state.json` y `state.db`;
   `connector/hermes.go`). Ver IMPLEMENTATION §12 (2026-11-26).
3. ~~¿Autenticación con Cloudflare Access o GitHub OAuth?~~ **Resuelta en la Fase 4:** ninguna de
   las dos como requisito; sesión propia de administrador más vista pública, con Access opcional
   (RF-51). Ver IMPLEMENTATION §12 (2026-11-27).
4. ~~¿El MVP se valida con el VPS de Dokploy o primero solo con demo?~~ **Resuelta:** demo primero
   y después servidores reales con el connector, ya en producción. Ver IMPLEMENTATION §12
   (2026-11-24 y despliegue de la Fase 4, 2026-11-27).
5. ~~¿Editor de skins dentro de la app o skins por archivo JSON?~~ **Resuelta:** el aspecto de
   edificios y agentes se edita en la app; los packs de sprites son datos en
   `public/sprites/registry.json`. Ver IMPLEMENTATION §12 (2026-11-29).
6. ¿Presupuesto de arte para sprites propios? *Sigue abierta.*

---

## 17. Fuera de alcance

- Multiusuario con roles y permisos.
- Aplicación móvil nativa.
- Retención de métricas a largo plazo o alertas de tendencia.
- Gestión de despliegues (se delega en Dokploy).
- Soporte de Windows Server.

---

## 18. Glosario

| Término | Significado |
|---------|-------------|
| **World** | Espacio de trabajo; contiene todos los edificios de un dueño |
| **Building** | Servidor o VPS representado como edificio |
| **Floor** | Departamento dentro de un edificio |
| **Agent** | Instancia de Hermes Agent con estado y sprite |
| **Connector** | Binario instalado en el servidor que abre la conexión hacia el Worker |
| **Sprite pack** | Conjunto de sprites y paletas intercambiable |
| **DT** | Definition of Done: criterio verificable para cerrar una tarea |
