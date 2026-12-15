# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Steve — dueño y operador de la infraestructura.** Situación: opera varios VPS y decenas de agentes de Hermes repartidos entre Dokploy, `df`, `htop`, uptime checks y chats. Trabajo: saber de un vistazo qué está sano, qué está en apuros y quién trabaja en qué, y abrir una terminal sin cambiar de herramienta.
- **Colaborador técnico.** Situación: entra a una infraestructura que no armó. Trabajo: entender qué corre dónde sin que nadie se lo explique.
- **Visitante de la vista pública** (reclutador, cliente potencial y operador de Hermes evaluando montarlo). Trabajo: entender el producto en segundos, ver la ciudad en vivo como demostración real, y quedar con una idea clara de que otro operador puede desplegar su propia instancia.
- **Agentes de IA como clientes** (Hermes, Claude Code, Codex…). Trabajo: consultar el estado y operar los servidores por la API o el servidor MCP con una clave de alcance limitado, sin sesión de navegador; la terminal completa solo donde una persona la concedió, servidor a servidor.
- **Futuro contribuidor de arte.** Trabajo: aportar sprite packs sin tocar el motor.

## Product Purpose

agents.city es un panel de operaciones con forma de city builder isométrico: cada edificio es un servidor, cada piso un departamento y cada agente un sprite con estado propio. Existe porque al operar muchos servidores y agentes el estado real se pierde entre dashboards, logs y chats. El éxito es detectar un problema en menos de 10 segundos desde que se abre la ciudad, y que el formato invite a contribuir.

## Positioning

La intersección que ningún vecino puede copiar de verdad: los dashboards de infraestructura son tablas, los city builders son juegos. Además, la ciudad dice la verdad: todo dato lleva su hora de medición y lo que no se puede medir se muestra como "sin telemetría", nunca como un número inventado. No es un juego (sin economía, puntuación ni progresión) ni un orquestador de despliegues ni un reemplazo de Grafana/Prometheus.

## Operating Context

- Despliegue del panel: Cloudflare Worker + Durable Objects + D1; frontend Astro estático. Producción en `agents.stevemoya.me`.
- Cada servidor gestionado corre un **connector** Go instalado una vez, que abre una conexión saliente por 443 (funciona tras NAT, no exige abrir puertos ni guardar claves SSH en Cloudflare), envía un latido cada 30 s con métricas y el estado de Hermes leído de `~/.hermes` (solo metadatos); sin latido durante 90 s el connector se da por caído.
- El operador trabaja desde el navegador de escritorio mirando la ciudad; el panel se usa en ráfagas cortas de vigilancia, no en sesiones largas.
- La vista pública y la vista de administración son roles distintos del mismo producto: la pública es una proyección por lista blanca armada en el servidor, la de administración exige sesión.
- Los servidores gestionados son Linux. No se soporta Windows Server.

## Capabilities and Constraints

**Confirmado y en operación:** ciudad isométrica con datos demo; edificios por pisos con siete tipos de departamento; agentes con sprite y estado; inspector mundo → servidor → piso → agente; mundo persistente y actualización por WebSocket; connector con métricas reales y estado de Hermes; terminal web de solo lectura por defecto y PTY completo tras habilitación explícita con auditoría; vista pública por proyección de lista blanca; login de administración por sesión de 12 h; siete estilos arquitectónicos de edificio; administración por servidor (actualizaciones, seguridad con ClamAV, procesos, almacenamiento con explorador y editor de archivos, reinicio y limpieza de caché de paquetes por API/MCP), con acciones confirmadas por nombre y auditadas; campana de notificaciones; claves de agente de API y MCP con alcances, restricción por servidor y terminal para claves (solo lectura, o PTY con concesión humana por servidor); instalador `install.sh` con firma verificada, autoactualización del connector desde el panel y desinstalación guiada.

**Modelo de producto:** cada operador despliega su propia instancia independiente (self-host). **No hay multiusuario dentro de una ciudad**: un workspace, un dueño.

**Fuera de alcance de v1:** multiusuario con roles y permisos; aplicación móvil nativa; retención de métricas a largo plazo o alertas de tendencia; gestión de despliegues (eso es Dokploy); Windows Server; presupuesto o editor de arte dentro de la app más allá de los packs.

**Restricciones técnicas que condicionan el producto:** TypeScript estricto; español como idioma de interfaz; `astro check` sin errores; primera carga < 1,5 MB gzip; ciudad con 10 edificios y 50 agentes a ≥ 50 fps en GPU integrada; no se guardan claves SSH (el connector abre la conexión con su propio secreto); el detalle de auditoría se cifra en reposo (AES-GCM); secretos nunca en repositorio ni logs.

## Brand Commitments

- Nombre del producto: **Hermes City**; `agents.city` es el nombre alterno y el dominio del repo.
- Dominio de producción: `agents.stevemoya.me`. Autor: Steve Moya Cepeda.
- Licencia MIT, código abierto en el lanzamiento; el repositorio es público.
- Voz de producto en español, directa y sin jerga de marketing.
- Regla de honestidad de datos: nada de métricas inventadas. Con el seed, un edificio con métricas viejas aparece `offline` a propósito.

## Evidence on Hand

- `docs/PRD.md`, `docs/IMPLEMENTATION.md`, `docs/DEPLOY.md`, `README.md`: producto, arquitectura y despliegue reales.
- `src/data/demo-world.ts` y el seed de D1: mundo simulado navegable sin backend.
- Connector Go funcionando contra un VPS real (latido cada 30 s, WebSocket con ping/pong).
- Capturas del build real en `docs/img/` (las de `tests/e2e/captures/` las genera el e2e y no se versionan).
- **Ausencias que el trabajo futuro no debe rellenar inventando:** no hay testimonios, clientes, benchmarks, precios ni métricas de adopción. Hay logotipo (`public/logo.svg`), pero no hay pack de sprites de terceros con licencia firmada todavía.

## Product Principles

1. **La ciudad dice la verdad.** Si un dato no se puede medir, se dice; nunca se estima ni se decora.
2. **Un vistazo antes que una tabla.** La lectura visual es el mecanismo, no la decoración; si el formato visual no responde "qué está sano y quién trabaja en qué", el diseño falló.
3. **Lo sensible no sale del servidor.** La separación público/administrador se resuelve por proyección en el backend, no ocultando cosas en la interfaz.
4. **Instalar no puede ser el precio de mirar.** El formato invita a contribuir y a montar la propia instancia; la fricción se concentra en el connector, una vez por servidor, y se explica en la UI.
5. **Útil primero, demostrable después.** El panel tiene que servir para operar de verdad; el valor de portafolio es consecuencia de eso, no un escenario montado.

## Accessibility & Inclusion

Navegación por teclado, foco visible, contraste ≥ 4.5:1 en texto y estado nunca comunicado solo por color. Respeto de `prefers-reduced-motion`. Funcional en 360×640 sin que el panel tape la ciudad.
