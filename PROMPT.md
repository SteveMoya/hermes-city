# Prompt de arranque

Copia el bloque de abajo en un agente de código (Hermes Agent, Claude Code, Cursor, Codex…)
con el repositorio `SteveMoya/agents-city` abierto. Está escrito para que el agente no tenga
que adivinar nada: contexto, alcance, archivos exactos y criterios de verificación.

> **Antes de pegarlo:** el agente debe leer `docs/PRD.md` y `docs/IMPLEMENTATION.md`.
> Este prompt solo arranca la **Fase 1** (MVP visual con datos demo). Las fases siguientes
> tienen su propio prompt al final del documento.

---

## Prompt — Fase 1

```
Eres un ingeniero frontend senior. Vas a construir la Fase 1 de agents.city, un panel de
operaciones con forma de city builder isométrico para servidores y agentes de Hermes.

CONTEXTO
- Repo: SteveMoya/agents-city (privado). Dominio final: agents.stevemoya.me.
- Documentación obligatoria: docs/PRD.md y docs/IMPLEMENTATION.md. Léelos completos antes
  de escribir una línea. Si algo contradice este prompt, mandan los documentos.
- En esta fase NO hay backend, NO hay SSH y NO se conecta a servidores reales. Todo sale de
  un mundo simulado. No inventes integraciones que la fase no pide.

OBJETIVO DE LA FASE 1
Una ciudad isométrica pixel art navegable, con edificios = servidores, pisos = departamentos
y agentes = sprites, más un inspector para recorrer mundo → servidor → piso → agente.

STACK OBLIGATORIO
- Astro 7 + integración React + Tailwind v4 (plugin de Vite).
- Three.js con cámara ORTOGRÁFICA (isométrico 2.5D).
- TypeScript estricto. Sin `any` salvo en bordes de Three.js, comentado.
- Node 22+. TypeScript 6 (astro check aún no soporta TypeScript 7).

ESTRUCTURA A CREAR
src/pages/index.astro        → shell de la página, monta <CityView client:only="react" />
src/pages/debug.astro        → sprite lab para revisar texturas
src/components/CityView.tsx  → contenedor del canvas + HUD + leyenda + hint
src/components/Inspector.tsx → panel mundo → servidor → piso → agente
src/components/SpriteLab.tsx
src/game/scene.ts            → Three.js: luces, suelo, edificios, sprites, picking, resize
src/game/sprites.ts          → texturas procedurales en canvas (personajes, ventanas, suelo, rótulos)
src/data/demo-world.ts       → mundo simulado
src/lib/types.ts             → modelo y catálogo de departamentos/estados
src/styles/global.css

MODELO DE DATOS (respetar)
World → Building → Floor → Agent.
Departamentos: infra, management, marketing, workspace, bar, disco, recreation.
Estados de agente: working, thinking, idle, error, offline.
Estados de servidor: healthy, warning, critical, offline.
Cada departamento tiene color propio y descripción; el agente tiene sprite {pack, palette},
modelo, tarea, tokens y última actividad.

MUNDO DEMO MÍNIMO (3 edificios, 10 pisos, 13 agentes)
1. dokploy-01 — VPS Hetzner 49.13.80.117, estado "warning", disco 88 %.
   Pisos: infraestructura (2 agentes, uno en error por el disco), workspace (2), marketing (1),
   management (1), bar (1).
2. hermes-local — PC CachyOS de Steve, estado healthy.
   Pisos: marketing (2 agentes: video y blog), workspace (1), recreación (1 en offline).
3. workers-edge — Cloudflare, estado healthy.
   Pisos: infraestructura (1), discoteca (1).

ESCENA 3D — REQUISITOS TÉCNICOS
- Cámara ortográfica a ~19° de elevación (position 17, 11.5, 17 mirando a 0, 3.2, 0).
  Una cámara más alta esconde a los agentes bajo el forjado del piso superior: no la subas.
- Cada piso es un corte abierto: losa, pared trasera con textura de ventanas encendidas,
  pared lateral solo en el fondo, franja de color del departamento en el borde frontal.
- Los agentes son sprites al borde frontal del piso (z ≈ 1.22), no en el centro.
- SpriteMaterial con toneMapped:false para que el pixel art conserve el color.
- Muebles por tipo: racks y LEDs en infraestructura; escritorios con monitor en workspace,
  marketing y management; barra y botellas en el bar; bola de espejos y pista en la discoteca;
  plantas y banco en recreación.
- Suelo con rejilla sutil, niebla lejana, tone mapping ACES con exposición ~1.35.
- Sombras direccionales suaves; sin post-proceso.

INTERACCIÓN
- Raycaster sobre losas, paredes y sprites. Click en piso → selección + inspector.
- Click en agente → ficha del agente.
- Rueda = zoom (clamp 0.72–1.9). ResizeObserver para el frustum.
- Al seleccionar un piso: volumen translúcido + chip con el nombre del piso junto al edificio.
  Un wireframe de 1 px NO se lee como selección: el chip es obligatorio.
- Cursor pointer sobre elementos clicables; grab sobre el resto.

HUD Y DISEÑO
- Estética pixel/terminal sobre fondo azul noche (#0A1120). Sin librerías de UI.
- Fuente monoespaciada del sistema; mayúsculas con letter-spacing en etiquetas.
- Arriba izquierda: marca "HERMES CITY" + subtítulo. Arriba derecha: servidores, agentes,
  pisos y alertas (en rojo si hay alertas).
- Inspector a la derecha (352 px). En pantallas ≤860 px pasa a hoja inferior (máx. 46 % de alto)
  y la ciudad se desplaza hacia arriba para no quedar tapada.
- Leyenda de departamentos abajo izquierda; hint de controles abajo derecha.
- Contraste mínimo 4.5:1; foco visible; navegación por teclado en el inspector.

ACCESIBILIDAD Y MOVIMIENTO
- prefers-reduced-motion: desactiva bobbing, giros y pulsos.
- El estado nunca se comunica solo por color: hay texto (chip) además del color.

CALIDAD
- astro check: 0 errores y 0 warnings.
- pnpm build limpio. Sin dependencias innecesarias.
- Nada de secretos en el repo. .gitignore con node_modules, dist, .astro, .env*, .dev.vars.
- Comentarios en español; identificadores en inglés.
- Sin `console.log` en el código entregado.

VERIFICACIÓN OBLIGATORIA ANTES DE TERMINAR
Escribe y ejecuta una prueba E2E con Playwright (Chromium headless con
--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader) que compruebe:
1. El canvas existe y hay contexto WebGL.
2. Hay 3 servidores en el HUD y 3 tarjetas en el inspector.
3. Click en una tarjeta abre la ficha del servidor con sus pisos.
4. Click en un piso resalta la selección y muestra el chip con el nombre.
5. Click en un agente abre su ficha.
6. Click directo sobre el canvas selecciona algún edificio o agente.
7. No hay errores de consola ni de página.
8. Capturas en tests/e2e/captures: ciudad, edificio, piso, agente y móvil (414×896).

Revisa las capturas: si la ciudad se ve vacía, los sprites no se distinguen o un rótulo se
corta, la fase NO está terminada aunque los checks pasen.

ENTREGABLE
- Código de la Fase 1 en el repo, build limpio y prueba E2E verde con sus capturas.
- README actualizado con "cómo arrancar" y estado de la fase.
- Commit inicial con mensaje:
  feat: fase 1 — ciudad isométrica con datos demo, inspector y sprites

NO HAGAS
- No conectes servidores reales ni implementes SSH.
- No añadas autenticación todavía.
- No introduzcas un estado global ni una librería de UI.
- No cambies la estructura de documentos (PRD/IMPLEMENTATION) sin pedirlo.
- No crees el despliegue ni el dominio: eso es Fase 5.

SI ALGO ES AMBIGUO
Pregunta antes de improvisar. Las decisiones de producto son de Steve; las técnicas, tuyas,
pero se anotan en docs/IMPLEMENTATION.md (sección "Registro de decisiones").
```

---

## Prompts de continuación

### Fase 2 — Datos reales

```
Implementa la Fase 2 de agents.city según docs/IMPLEMENTATION.md.
Crea el Worker con Hono, el esquema D1 de la sección 4, la capa de repositorio y el Durable
Object WorldRoom con WebSocket (protocolo de la sección 5). El mundo demo debe seguir
funcionando sin backend: la UI usa el mismo componente y cambia la fuente de datos por una
capa `worldSource` (demo | api). Nada de métricas inventadas: cada dato lleva measured_at.
Verifica con wrangler dev y una prueba que cambie el estado de un agente y lo vea llegar por
WebSocket en menos de 2 segundos.
```

### Fase 3 — Connector y terminal

```
Implementa la Fase 3 de agents.city: connector en Go (registro con token de un solo uso,
heartbeat cada 15 s, métricas, logs y PTY) y terminal web con xterm.js.
Requisitos de seguridad: AES-GCM para credenciales, modo solo lectura por defecto, allowlist,
auditoría por comando y revocación inmediata. Prueba real contra un VPS de Hetzner:
métricas, `uptime` en la terminal, revocación y verificación de que la conexión muere.
```

### Fase 4 — Personalización

```
Implementa la Fase 4: editor de skins por edificio, editor de agente (sprite, paleta, rol y
departamento), movimiento entre pisos con validación de capacidad, tres packs de sprites con
pack.json y el registro de packs. Añadir un pack no debe requerir recompilar el frontend.
```

### Fase 5 — Lanzamiento

```
Prepara el lanzamiento: repo público con CONTRIBUTING y licencia MIT, docker compose con seed
demo, despliegue en Cloudflare Workers con D1 y R2, dominio agents.stevemoya.me detrás de
Cloudflare Access, y material de portafolio (GIF del mapa, capturas y caso de estudio).
Verifica: un tercero clona, corre `docker compose up` y ve la ciudad en menos de 5 minutos.
```
