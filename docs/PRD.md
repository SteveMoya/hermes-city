# PRD — agents.city

| Campo | Valor |
|-------|-------|
| Producto | agents.city (repo `agents-city`) |
| Dominio | `agents.stevemoya.me` |
| Autor | Steve Moya Cepeda |
| Redacción | Roxy (Hermes Agent) |
| Versión | 1.0 — borrador para aprobación |
| Fecha | 2026-11-24 |
| Estado | **Esperando aprobación para desarrollo** |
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
4. Conectar servidores reales por **SSH** (a través de un connector) y mostrar métricas y terminal.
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
- Connector en el VPS: métricas, logs y terminal SSH.
- Alertas configurables (disco, RAM, agente en error) con aviso opcional a Telegram.
- Autenticación con Cloudflare Access.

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
| RF-02 | Cada edificio representa un servidor con nombre, host y estado | M | El rótulo flotante muestra nombre y host, sin truncar |
| RF-03 | Cada piso representa un departamento con color propio | M | 7 tipos definidos y visibles en la leyenda |
| RF-04 | Cada agente se dibuja como sprite dentro de su piso | M | Los sprites se distinguen entre sí por color y posición |
| RF-05 | Estado del servidor visible en el edificio (baliza, alerta) | M | Un servidor en error muestra señal roja y la alerta aparece en el HUD |
| RF-06 | Zoom con rueda y paneo con arrastre | S | Se puede inspeccionar un piso sin perder la orientación |
| RF-07 | Vista alternativa en tabla (datos crudos) | C | Conmutador ciudad ⇄ tabla |
| RF-08 | Modo día/noche por edificio | C | Cambia la iluminación del edificio, no la del mundo |

### Inspector y datos

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-10 | Al hacer click en un edificio se abre su ficha | M | Muestra estado, host, proveedor, SO y métricas |
| RF-11 | Al hacer click en un piso se resalta en el edificio | M | Chip con el nombre del piso junto al volumen resaltado |
| RF-12 | Al hacer click en un agente se abre su ficha | M | Nombre, rol, estado, modelo, tarea, tokens, última actividad |
| RF-13 | Listar pisos y agentes desde el inspector | M | Navegación completa sin usar el canvas |
| RF-14 | Mostrar la hora de cada métrica | M | Ningún valor sin "actualizado hace X" |
| RF-15 | Historial de 24 h por edificio (mini gráfico) | S | Picos y caídas visibles |

### Agentes e integración con Hermes

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-20 | Leer el estado de cada instancia de Hermes | M | Activo/inactivo, modelo, tarea actual, última ejecución |
| RF-21 | Actualización en vivo por WebSocket | M | El estado cambia en la UI sin recargar |
| RF-22 | Asignar agente a un departamento | M | Cambiar de piso persiste y se refleja en la ciudad |
| RF-23 | Crear/editar agentes desde la UI | S | Formulario con validación |
| RF-24 | Contar tokens y tareas por agente y por día | C | Se muestra en la ficha y en el HUD |

### Servidores y SSH

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-30 | Registrar un servidor con host, usuario y clave | M | Validación real de conexión al guardar |
| RF-31 | Métricas del servidor: CPU, RAM, disco, load, uptime | M | Valores del sistema, no estimados |
| RF-32 | Terminal web con PTY | S | Se puede ejecutar `uptime` y ver la salida |
| RF-33 | Modo solo lectura por defecto | M | Los comandos destructivos requieren habilitación explícita |
| RF-34 | Auditoría de comandos ejecutados | M | Cada comando queda registrado con usuario y hora |
| RF-35 | Revocar un connector desde la UI | M | Tras revocar, la conexión muere y no se puede reabrir |

### Personalización

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-40 | Cambiar el skin de un edificio (fachada, paleta, ambiente) | S | Se guarda y sobrevive a recargas |
| RF-41 | Cambiar el sprite y el rol de un agente | M | Reflejado en la ciudad al instante |
| RF-42 | Mover agentes entre pisos | S | La capacidad del piso se respeta |
| RF-43 | Aportar sprite packs sin tocar el motor | S | Un pack nuevo aparece en la UI sin recompilar |

### Plataforma

| ID | Requisito | Prioridad | Criterio de aceptación |
|----|-----------|-----------|------------------------|
| RF-50 | Modo demo sin backend | M | `pnpm dev` muestra la ciudad con datos simulados |
| RF-51 | Autenticación | M | Sin sesión válida no se ve nada; Cloudflare Access o GitHub OAuth |
| RF-52 | Despliegue en Cloudflare Workers | M | `agents.stevemoya.me` responde por HTTPS |
| RF-53 | Exportar datos del mundo (JSON) | C | Descarga de respaldo |

---

## 8. Requisitos no funcionales

| Área | Requisito |
|------|-----------|
| **Rendimiento** | Ciudad con 10 edificios y 50 agentes a ≥ 50 fps en un portátil con GPU integrada; primera carga < 1,5 MB gzip |
| **Seguridad** | Claves SSH cifradas en reposo (AES-GCM); nunca en el repositorio ni en logs. Panel cerrado por defecto |
| **Privacidad** | Datos de infraestructura propiedad de Steve; nada se envía a terceros |
| **Accesibilidad** | Navegación por teclado, foco visible, contraste ≥ 4.5:1 en texto, estado no comunicado solo por color |
| **Responsive** | Funcional en 360×640; el panel no debe tapar la ciudad |
| **i18n** | Español por defecto; estructura preparada para inglés |
| **Mantenibilidad** | TypeScript estricto, `astro check` sin errores, componentes separados de la escena |
| **Observabilidad** | Errores del cliente y del connector registrados con contexto suficiente para reproducir |

---

## 9. Modelo de datos (conceptual)

```
World
├── id, name, owner_id, timestamps
└── Building
    ├── id, name, host, provider, region, os, state
    ├── skin: facade_color, accent_color, time_of_day
    ├── metrics: cpu, ram, disk, load, uptime_days, measured_at
    ├── Floors[]
    │   ├── id, name, kind, position, capacity, decoration
    │   └── Agents[]
    │       ├── id, name, role, state, model, task
    │       ├── sprite_pack, sprite_palette, tokens_today, last_seen_at
    └── Connectors[]
        └── id, token_hash, version, last_heartbeat, revoked_at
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
- Los packs se aportan como PNG + `pack.json`; el motor los carga sin recompilar.
- Los packs generados con IA deben declararlo (`ai_assisted: true`).
- Licencias aceptadas: MIT, CC0, CC-BY con atribución.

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
4. **Agente**: rol, estado, tarea actual, tokens, sprite, historial.
5. **Terminal** (v0.2): consola sobre un servidor, con auditoría.
6. **Ajustes**: skins, packs de sprites, reglas de alerta, connectores.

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

1. ¿Nombre público definitivo: **agents.city**, Hermes City u otro?
2. ¿Métricas de Hermes por API oficial o leyendo sus archivos de estado?
3. ¿Autenticación con **Cloudflare Access** o GitHub OAuth?
4. ¿El MVP se valida con el VPS de Dokploy o primero solo con demo?
5. ¿Editor de skins dentro de la app o skins por archivo JSON en el repo?
6. ¿Presupuesto de arte para sprites propios?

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
