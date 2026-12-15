---
name: Hermes City
description: Panel de operaciones con forma de city builder isométrico
colors:
  night: "#0a1120"
  panel: "#0f1a2e"
  panel-2: "#16233b"
  line: "#2a3b5c"
  ink: "#e2e8f0"
  ink-dim: "#a3b3cc"
  accent: "#38bdf8"
  alert: "#f87171"
typography:
  micro:
    fontFamily: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace'
    fontSize: "10px"
    fontWeight: 400
    lineHeight: 1
    letterSpacing: "0.18em"
  label:
    fontFamily: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace'
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: "0.12em"
  detail:
    fontFamily: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace'
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
  body:
    fontFamily: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace'
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.625
    letterSpacing: "0em"
  heading:
    fontFamily: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace'
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0.18em"
  value:
    fontFamily: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace'
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "0em"
  title:
    fontFamily: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace'
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0.025em"
  fallback-display:
    fontFamily: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace'
    fontSize: "30px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "0.18em"
rounded:
  none: "0px"
  full: "9999px"
spacing:
  "0.5": "2px"
  "1": "4px"
  "1.5": "6px"
  "2": "8px"
  "2.5": "10px"
  "3": "12px"
  "4": "16px"
components:
  button-primary:
    backgroundColor: "transparent"
    textColor: "{colors.accent}"
    rounded: "{rounded.none}"
    padding: "4px 10px"
    height: "32px"
  button-primary-hover:
    backgroundColor: "rgb(56 189 248 / 0.10)"
    textColor: "{colors.accent}"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "4px 10px"
    height: "32px"
  input-field:
    backgroundColor: "{colors.night}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "6px 10px"
  chip-status:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "2px 6px"
  panel-surface:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "12px"
---

# Design System: Hermes City

## Overview

**Creative North Star: "El Turno de Noche"**

Hermes City se ve como el turno de noche de una sala de control: la ciudad está encendida y en movimiento, y todo lo que la rodea se apaga para dejarla hablar. El chrome no compite. Paneles de azul noche, líneas de un píxel, etiquetas monoespaciadas en mayúsculas y un único azul de baliza: la interfaz es el instrumento que sostiene el mapa, no el mapa.

La densidad es de consola, no de revista: 11 px es el tamaño de trabajo, 6 a 8 px es el aire entre piezas, y cada número se lee con cifras tabulares. La escala es corta y funcional —10, 11, 12, 14, 16 y 18 px— y solo la cifra de un dato sube al tramo de 16–18 px; no hay titulares porque no hay párrafos largos que jerarquizar. El resto lo hacen el color, la mayúscula y el tracking. El monoespaciado no es un disfraz de "técnico": el producto muestra hosts, rutas, métricas, tokens y una terminal real, así que la mono es la voz legítima de casi todo lo que aparece en pantalla.

El color pertenece a la ciudad. Fuera del canvas existen los neutros, la baliza, el rojo de alerta y un juego corto de colores de estado (aviso, éxito, en curso, Hermes) que solo acompañan a un texto que ya nombra el estado. Los siete colores de departamento viven en la leyenda y en los datos de cada piso; nunca tiñen un botón, un borde de panel ni una fila seleccionada. Esa restricción es lo que permite que un edificio en rojo signifique algo.

**Key Characteristics:**
- Chrome oscuro (#0a1120 base) con la ciudad como única fuente de luz y color.
- Esquinas rectas en todo el chrome: 0 px de radio, 1 px de trazo.
- Un solo acento (la baliza) usado como señal de estado y de foco, nunca como color de marca.
- Tipografía monoespaciada en mayúsculas para etiquetas, con tracking de 0.12 em a 0.18 em.
- Profundidad por capas tonales y transparencia sobre el canvas; sombra solo cuando una superficie se despega.
- Datos siempre con cifras tabulares y hora de medición; el estado se comunica con forma, texto y color a la vez.

## Colors

Paleta nocturna de cuatro neutros azulados, un acento luminoso, un rojo reservado al fallo y unos pocos colores de estado para el chrome.

### Primary
- **Baliza de cielo** (#38bdf8): el acento del sistema. Aparece en el borde y el texto de la acción primaria, en el 10–15 % de fondo de los estados seleccionados o pulsados (`bg-accent/10`, `bg-accent/15`), en el anillo de foco global y en las superficies de la leyenda. También es el color del departamento `infra`, lo que refuerza su lectura como "lo que está midiendo el sistema". Contraste medido sobre `night`: 8.80:1.

### Neutral
- **Asfalto nocturno** (#0a1120): el fondo de todo. Fondo de la página, de los campos de formulario y de la capa que oscurece el canvas cuando hay un diálogo.
- **Panel de turno** (#0f1a2e): la superficie de cualquier panel flotante: HUD, inspector, barra de administración, diálogo de login.
- **Panel elevado** (#16233b): segundo nivel tonal, para filas y botones que se asientan sobre un panel (fichas del inspector, `bg-panel-2/40`).
- **Línea de trazo** (#2a3b5c): el borde de 1 px que define todas las superficies. Es estructura, no decoración: si algo se agrupa, lleva línea. Contraste sobre `night`: 1.69:1, deliberadamente bajo — nunca se usa como texto.
- **Tinta** (#e2e8f0): texto principal, cifras y títulos. Contraste sobre `night`: 15.29:1.
- **Tinta atenuada** (#a3b3cc): etiquetas, ayudas, texto secundario y la mayoría de las leyendas del HUD. Contraste sobre `night`: 8.87:1; sobre panel: 8.18:1.

### Tertiary
- **Rojo de alerta** (#f87171): exclusivo de error, peligro y estado `error`/`sin conexión`. Se aplica a borde y texto a la vez (`border-alert text-alert`) en un contenedor propio; nunca como relleno de un botón. Contraste sobre panel: 6.29:1.

### Status (hex sueltos, sin token)
Estos colores **no** son tokens de `src/styles/global.css`: se escriben como hex en los componentes (`text-[#FBBF24]`, `border-[#34D399]`) o en tablas `{ label, color }`. Siempre van con un texto que nombra el estado («Aviso», «En línea», «En curso»), nunca solos.
- **Ámbar de aviso** (#FBBF24): atención sin fallo. Conexión `reconectando`, connector `sin conexión`, alerta y notificación de severidad aviso, acción remota sin respuesta (`timeout`), aviso de sesión de la barra de administración (`AdminBar`), avisos de antivirus no disponible y de reinicio en curso, y la confirmación de terminal completa (PTY). Es el «aviso de mantenimiento» que no merece el rojo.
- **Verde de éxito** (#34D399): resultado correcto o vivo. Conexión `en vivo`, connector `en línea`, actualización `ok`, «Guardado», connector detectado en el paso de instalación, análisis sin infectados y terminal de solo lectura.
- **Azul en curso** (#60A5FA): transición, sin juicio. Conexión `conectando`, connector `pendiente`, lote de actualización `en curso` y severidad `info` del inspector.
- **Violeta Hermes** (#C084FC): solo el inspector (`Inspector.tsx`): la insignia `HERMES` y la flecha de tarea en vivo de un agente real leído por el connector.
- **Gris demo** (#94A3B8): estado neutro sin dato real o aún sin empezar (`demo`, lote `pendiente`, acción en cola).

El rojo de estado se escribe a veces como `#F87171`: es el mismo valor que el token `alert`, así que en piezas nuevas se prefiere la clase `alert`. Una pieza nueva reutiliza estos hex con el mismo significado y no inventa otro color de estado.

### Named Rules
**La Regla de la Baliza.** El acento es una señal, no una marca. Nunca rellena una superficie grande, nunca es un degradado y nunca aparece en dos niveles de énfasis a la vez en la misma pieza. Su escasez es lo que lo vuelve legible como "esto está vivo".

**La Regla del Departamento Fuera del Chrome.** Los colores de departamento existen en la leyenda, en los datos del piso y en la escena 3D. Ningún botón, borde de panel, fila seleccionada ni barra de progreso se tiñe con ellos: fuera de la leyenda, el chrome es neutro más baliza, más los colores de estado (sección Status) junto a su texto.

## Typography

**Display Font:** sistema monoespaciado (`ui-monospace`, `SFMono-Regular`, `JetBrains Mono`, `Cascadia Mono`, Menlo, Consolas)
**Body Font:** la misma pila; no hay segunda familia
**Label/Mono Font:** la misma pila

**Character:** una sola voz mecánica para todo. La personalidad no viene del contraste de familias sino del tamaño diminuto, la mayúscula y el tracking ancho: suena a instrumento leído de cerca, no a página impresa.

### Hierarchy
- **Fallback display** (700, 30 px, 0.18 em, mayúsculas): solo en el `<noscript>` — la portada estática que leen los rastreadores sin JavaScript. Es el único tamaño grande del sistema y no se usa dentro de la app.
- **Title** (600, 18 px, `tracking-wide`): el nombre del elemento seleccionado en la cabecera del inspector y el glifo de los botones de herramienta del rail.
- **Value** (600, 16 px, `leading-tight`, `tabular-nums`): la cifra de cada contador del HUD, el título de un diálogo de terminal y la marca del producto en escritorio (`text-sm` en móvil que sube a `text-base` desde 861 px).
- **Heading** (600, 14 px, 0.18 em, mayúsculas): el título de un diálogo o de un bloque destacado. En la práctica, `text-sm font-semibold uppercase tracking-[0.18em]`.
- **Body** (400, 14 px, `leading-relaxed` 1.625): texto corrido de diálogos, campos y el `<noscript>`. Medida máxima 65–75 ch en la portada estática y en nada más.
- **Detail** (400, 12 px): mensajes de estado, errores y ayudas cortas dentro de formularios.
- **Label** (400, 11 px, 0.12–0.14 em, mayúsculas): etiquetas de campo, botones y botones de la barra. Es el tamaño de trabajo de la interfaz.
- **Micro** (400, 10 px, 0.18 em, mayúsculas): leyendas del HUD, chips de conexión y metadatos.

### Named Rules
**La Regla del Instrumento.** Todo número se compone con cifras tabulares (`tabular-nums`), y toda etiqueta que nombre un dato va en micro o label con mayúsculas. Un dato sin hora de medición no entra a la interfaz.

**La Regla del Tracking.** El tracking crece cuando el tamaño baja: 0.12 em a 11 px, 0.14 em en etiquetas de campo, 0.16 em en estados, 0.18 em a 10 px y en títulos. Nunca se usa tracking negativo.

## Layout

El canvas 3D ocupa la ventana completa y es fijo; todo lo demás flota encima como capas absolutas con `pointer-events-none` en el contenedor y `pointer-events-auto` en las piezas. No hay scroll de página: la ciudad es el documento.

- **Escritorio (≥861 px):** rail derecho de 352 px para el inspector (`w-[352px]`, borde izquierdo de 1 px, sin sombra) y columnas de HUD en las esquinas. La barra de administración ocupa la franja superior.
- **Móvil (<861 px):** el inspector es una hoja inferior (`max-h-[46dvh]`, borde superior, sombra `0 -8px 24px`) que nunca tapa la ciudad entera. Los controles del HUD bajan a 10 px de etiqueta.
- **Breakpoints usados:** 480 px (densidad de la barra de administración y de los selectores: texto y padding crecen) y 861 px (cambio estructural rail ⇄ hoja). Dentro de las vistas de administración hay además rejillas internas con sus propios cortes (560 y 600 px, `sm:`/`lg:` en almacenamiento, `max-[860px]` para objetivos táctiles en claves); no cambian el layout global. No hay contenedor central ni grid de página.
- **Ritmo:** `gap-1.5` (6 px) dentro de un grupo de controles, `gap-2` (8 px) entre piezas de una misma fila, `p-3` (12 px) dentro de paneles compactos, `p-4` (16 px) en el diálogo y las tarjetas de datos. `space-y-2` / `space-y-3` separan bloques de un panel. Las secciones de un formulario se separan con `border-t border-line pt-3`.

## Elevation & Depth

Profundidad por capas tonales y transparencia, no por sombra. Un panel se distingue del canvas por su tinte (`night` → `panel` → `panel-2`) y por su borde de 1 px; la ciudad se sigue leyendo detrás porque los paneles flotantes son translúcidos (`bg-panel/85`, `/70`, `/40`, `/90` según cuánto ruido tenga debajo). La sombra aparece solo cuando una superficie se despega de la página y necesita separarse del mapa: el diálogo y la hoja inferior.

**The Flat-By-Default Rule.** Una superficie en reposo no proyecta sombra. Si una pieza necesita destacarse, primero se gana con borde, tinte o posición; la sombra es el último recurso y solo para lo que flota de verdad.

### Shadow Vocabulary
- **Diálogo flotante** (`box-shadow: 0 12px 40px rgba(0,0,0,0.55)`): el diálogo de login y cualquier modal centrado sobre el canvas.
- **Hoja inferior** (`box-shadow: 0 -8px 24px rgba(0,0,0,0.45)`): el inspector en móvil, proyectando hacia arriba desde el borde de la pantalla.
- **Hoja de terminal** (`box-shadow: 0 -12px 40px rgba(0,0,0,0.6)`): variante más densa de la hoja inferior, solo en la terminal (`Terminal.tsx`), que ocupa casi toda la altura.

## Shapes

Forma única: rectángulo, esquina viva, trazo de 1 px. El radio es 0 px en absolutamente todo el chrome — paneles, botones, campos, chips, filas y el diálogo. Las dos únicas excepciones son funcionales: el punto de estado de la vista pública (`rounded-full`, un círculo de 6 px) y la coronación decorativa de la miniatura de estilo de edificio, que imita la silueta de la arquitectura y no pertenece al chrome.

El borde nunca se sustituye por una barra lateral, un filete interno ni una sombra interna: una superficie agrupada se encierra con un borde completo. Los separadores internos son líneas de 1 px del mismo color, nunca más gruesas ni de otro tono.

## Components

### Buttons
- **Shape:** rectángulo de 1 px, radio 0, altura mínima 32 px (`min-h-8`), padding `px-2.5 py-1`, texto de 11 px en mayúsculas con tracking 0.12 em.
- **Primary:** fondo transparente, borde y texto en baliza, `hover:bg-accent/10`. Reservado a la acción que hace avanzar la tarea (guardar, enviar, entrar).
- **Secondary:** borde `line`, texto `ink`, `hover:border-accent` (el acento llega al borde, no al texto). Es el botón por defecto de la administración.
- **Hover / Focus:** la transición es solo de color y solo cuando el sistema no pide menos movimiento (`motion-safe:transition-colors`). El foco lo aporta el anillo global: `outline: 2px solid accent; outline-offset: 2px`.
- **Minor (7 px de alto, `min-h-7`, 11 px sin mayúsculas):** acciones de fila en listas de servidores y estilos, con el mismo borde `line`.
- **Disabled:** `opacity-45` más `cursor-not-allowed`; nunca cambia de forma ni de color.

### Chips (estado)
- **Style:** chip de conexión con borde, texto y punto cuadrado de 6 px, todo del mismo color (`borderColor` y `color` en línea, porque el color depende del estado). Fondo transparente, 10 px, mayúsculas, tracking 0.14 em.
- **State:** `demo` gris azulado, `conectando` azul claro, `en vivo` verde, `reconectando` ámbar, `sin conexión` rojo. En la vista pública el mismo dato es solo un punto circular de 6 px más una etiqueta en `ink-dim`, sin borde: el visitante no necesita el vocabulario técnico.
- **Toggles:** `aria-pressed` pinta borde baliza, `bg-accent/15` y texto baliza. Las opciones tipo radio (estilo de edificio, momento del día) usan borde baliza y `bg-accent/10` cuando están activas, y `hover:border-accent` cuando no.

### Cards / Containers
- **Corner Style:** 0 px.
- **Background:** `panel` para paneles flotantes, `panel-2/40` para filas que se asientan sobre un panel, `panel/85` cuando la ciudad debe seguir leyéndose detrás.
- **Opaco contra translúcido:** el rail del inspector y su hoja inferior son opacos (`bg-panel`) porque son superficies de lectura: tapan lo que hay detrás a propósito. Los chips de HUD, las etiquetas del mapa y la leyenda son translúcidos (`/70`–`/90`) para no borrar la ciudad.
- **Shadow Strategy:** ninguna por defecto; ver Elevation & Depth.
- **Border:** 1 px `line` en todo el perímetro (`border border-line`). Un contenedor agrupado sin borde es una excepción, no la norma.
- **Internal Padding:** `px-2.5 py-1.5` en piezas de HUD, `p-3` en paneles compactos, `p-4` en diálogos y bloques de datos.

### Inputs / Fields
- **Style:** `border-line`, fondo `night` (más oscuro que el panel que lo contiene), texto `ink` de 14 px, placeholder `ink-dim` al 70 %, radio 0.
- **Focus:** el borde pasa a baliza y además se suma el anillo global de 2 px. Dos señales simultáneas; se conserva por consistencia con el resto, no se dupliquen más.
- **Error:** texto de 12 px en `alert` dentro de un contenedor con borde `alert` y `role="alert"`, inmediatamente debajo del campo o del formulario.
- **Disabled:** `opacity-50` y sin cambio de borde.

### Navigation
- **AdminBar:** banda superior de 44 px de alto (`h-11`) con botones de 32 px (`h-8`) y texto de 10 px en mayúsculas (11 px desde 480 px), borde `line`, `hover:border-accent hover:text-accent`. En móvil se comprime el tracking antes que el texto.
- **HUD:** no es navegación, son lectores. Columnas de chips con `ink-dim`, cifras tabulares y la leyenda de departamentos como último bloque.
- **Marcas:** la marca del producto es texto — nombre en mayúsculas con tracking 0.18–0.28 em — nunca un logotipo gráfico; el único icono de sistema es la marca de GitHub como SVG en línea.

### Signature: panel de inspector
El inspector es la pieza que define el producto: una columna de secciones separadas por líneas de 1 px, cada una con su etiqueta micro en mayúsculas, filas que se encienden al pasar (`hover:border-accent hover:bg-panel-2`) y datos siempre con su hora de medición. En móvil la misma columna se convierte en hoja inferior sin cambiar el orden ni la densidad.

## Do's and Don'ts

### Do:
- **Do** mantener el radio en 0 px y el trazo en 1 px en cualquier pieza nueva del chrome.
- **Do** encerrar los grupos con `border border-line` completo; usar `border-t` solo como separador interno entre secciones de un panel.
- **Do** componer etiquetas en mayúsculas de 10–11 px con tracking entre 0.12 em y 0.18 em, en `ink-dim`.
- **Do** usar `tabular-nums` en toda métrica, contador y cifra de tiempo.
- **Do** elegir el tinte del panel según lo que haya debajo: `/40` sobre ciudad tranquila, `/85`–`/90` cuando el fondo tiene movimiento.
- **Do** dar al foco el anillo global de 2 px con 2 px de offset y no inventar un tratamiento propio por componente.
- **Do** nombrar el estado con texto además del color: "Sin conexión", "Reconectando", no solo un punto rojo.
- **Do** reservar el rojo de alerta para fallo real; un aviso de mantenimiento no es una alerta.

### Don't:
- **Don't** teñir el chrome con los colores de departamento, ni usarlos como acento de hover o de selección.
- **Don't** rellenar botones o paneles con la baliza: el acento es borde, texto y tinte translúcido, nunca bloque sólido.
- **Don't** introducir una segunda familia tipográfica ni un tamaño por encima de 18 px dentro de la aplicación.
- **Don't** usar sombras en reposo, ni sombras duras sin desenfoque; la profundidad es tonal.
- **Don't** poner la barra lateral de color a un contenedor (filete a un costado) en lugar de un borde completo.
- **Don't** bajar el texto por debajo de 10 px ni el contraste por debajo de 4.5:1; el placeholder mínimo es `ink-dim/70` sobre `night`, con 4.85:1 medidos.
- **Don't** mostrar un dato sin hora de medición ni rellenar un hueco con un valor estimado; "sin telemetría" es una respuesta válida y la única honesta.
