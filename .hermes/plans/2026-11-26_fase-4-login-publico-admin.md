# Fase 4 — Vista pública + login de administrador + gestión de servidores

Estado: EJECUTADO Y DESPLEGADO (2026-11-27). Se conserva como registro del diseño; el detalle de lo implementado vive en `docs/IMPLEMENTATION.md` §12.

## Lo que pidió Steve (textual)
"que exista un sistema de login [...] se muestre una public donde solo se ven la vista 3D de los edificios que se vean trabajando, sin mostrar un dato importante o incluso poder hacer algo, ya que esto estaria desplegado al publico y por otro lado si me logueo con un admin desde unos valores del .env tales como admin user name y password, ya ahi si me deje hacer configuraciones, conectarme mediante terminal, y manejar todo lo de los agentes y los servidores, que luego tenemos que ver ya que si quiero agregar o eliminar servidores como se realizaria, ya que solo creaste 3 Edificios de Demo"

## Punto de partida (verificado en el código)
- La API ya tiene el CRUD completo: `POST/PATCH/DELETE /api/buildings`, `/api/floors`, `/api/agents` y `POST /api/connectors/token` + `/revoke` (worker/src/index.ts:185-333). **Falta la interfaz** para usarlo; por eso solo ves los 3 edificios de demo.
- Hoy TODO `/api/*` y `/ws/*` está detrás de Cloudflare Access (worker/src/auth.ts) y sin Access configurado responde 401. No existe sesión propia ni vista pública.
- El Durable Object envía el mundo completo a cada socket `/ws/world` (worker/src/world-do.ts).

## Diseño

### 1. Dos roles
| | Público (sin login) | Admin (login) |
|---|---|---|
| Vista 3D de la ciudad | sí, edificios, pisos y sprites animados | sí |
| Datos | **solo lo necesario para dibujar**: posición, estilo, nº de pisos, estado (trabajando/parado/offline) y animación de cada sprite | todo |
| Nombres, hosts, IP, métricas, tareas, alertas, auditoría | **nunca salen del servidor** | sí |
| Clic en edificio/piso/agente, inspector, terminal, conectores | **no** (solo mover/girar/zoom de cámara) | sí |

Decisión de seguridad clave: la proyección pública se construye en el **servidor** con una lista blanca (se copia solo lo permitido, nunca "quitar lo sensible"). Ocultar cosas en la UI no sirve porque el JSON se vería en la pestaña Red.

### 2. Login de administrador
- Credenciales en variables de entorno: `ADMIN_USERNAME`, `ADMIN_PASSWORD` (y `SESSION_SECRET`). En local van en `worker/.dev.vars` (ya ignorado por git); en producción un Worker no lee `.env`, se cargan como **secretos de Wrangler** (`wrangler secret put`), que hago yo.
- Opción más segura que recomiendo: guardar `ADMIN_PASSWORD_HASH` (PBKDF2) en vez de la contraseña en claro; incluyo un script para generarlo. Si prefieres la contraseña en claro, también se soporta.
- `POST /api/auth/login` → cookie de sesión firmada (HMAC), `HttpOnly; Secure; SameSite=Strict`, caduca a las 12 h. `POST /api/auth/logout`, `GET /api/auth/me`.
- Comparación en tiempo constante, límite de intentos (5 fallos / 15 min por IP, con bloqueo en D1), mismo mensaje para usuario o contraseña incorrectos, cada login/fallo/logout queda en la auditoría.
- Protección CSRF: SameSite=Strict + comprobación de `Origin` + cabecera obligatoria en las peticiones que modifican datos.
- Fallo cerrado: si faltan `ADMIN_*` o `SESSION_SECRET`, nadie entra como admin (la vista pública sigue funcionando).
- Cloudflare Access pasa a ser **opcional** (capa extra), ya no es necesario para que funcione.

### 3. Públicas vs. protegidas (rutas)
- Públicas: `GET /api/health`, `GET /api/public/world` (proyección sanitizada), `WS /ws/public`.
- Máquina (sin cambios, credenciales propias): `POST /api/connectors/register`, `WS /ws/connector`.
- Todo lo demás (`/api/*`, `/ws/world`, `/ws/terminal`) exige sesión de admin.
- El socket público y el de admin los distingue el **Worker** (cabecera interna, igual que `X-AC-Route`) y el Durable Object envía a cada uno su versión; el público nunca recibe el estado completo. Los sockets de admin se cierran al caducar la sesión y al hacer logout.
- Limitación de conexiones públicas por IP y snapshot público en caché para que un visitante no pueda saturar el Worker.

### 4. Cómo agregar y eliminar servidores (la pregunta de Steve)
Interfaz de administración dentro de la ciudad, solo con login:
1. **Agregar servidor** → botón "+ Nuevo servidor": nombre, host/etiqueta, estilo del edificio (los 7 de T14), pisos iniciales (plantilla de departamentos o vacío). Crea el edificio en el mapa (en el siguiente solar libre).
2. La ficha del edificio genera el **token de instalación de un solo uso (10 min)** y muestra el comando listo para copiar en ese servidor (`agents-city-connector register --url … --token …` + `run`), con enlace de descarga del binario. Cuando el connector se registra, el edificio pasa a `online` y empieza a mostrar métricas y agentes reales.
3. **Editar**: renombrar, cambiar estilo y colores, agregar/quitar/renombrar pisos y departamentos, mover agentes de piso, habilitar terminal (confirmación por sesión + `--allow-pty`, como hoy).
4. **Eliminar servidor**: confirmación escribiendo su nombre; revoca el connector (cierra sus sockets al instante), borra el edificio con sus pisos, agentes y métricas; la auditoría se conserva. Los 3 de demo se podrán borrar igual; `hermes-local` es el real.
5. Servidores sin connector (solo para mostrar) siguen siendo posibles: edificio manual en estado offline.

### 5. Interfaz
- Público: ciudad a pantalla completa, sin Inspector, sin leyenda con datos, sin tooltips, sin terminal; botón discreto "Acceso" (abre el login).
- Admin: la interfaz actual + barra de administración (Servidores, Conectores, Auditoría, Cerrar sesión).

## Unidades de trabajo (con agentes)
Orden: contrato (yo) → backend y frontend en paralelo, superficies disjuntas → verificación independiente → despliegue.
- **T15 contrato** (yo, inline): tipos `PublicWorld`/`AuthState` en `src/lib/protocol.ts`, rutas y reglas de este documento en IMPLEMENTATION §5/§8.
- **T16 backend** (agente): sesión + login + rate limit + CSRF + auditoría; proyección pública con lista blanca; separación de sockets público/admin en el Worker y el DO; migración (intentos de login); retirar Access como requisito; pruebas primero (RED→GREEN). Superficies: `worker/**`, `tests/unit/auth*`, `tests/unit/public-*`.
- **T17 frontend** (agente, en paralelo): modo público vs. admin, login, barra de administración, asistente "Nuevo servidor", edición de pisos/estilo, eliminar con confirmación, token + comando de instalación. Superficies: `src/components/**`, `src/lib/world-source.ts`, `src/lib/api-client.ts`, `tests/e2e/**`.
- **T18 verificador independiente** (solo lectura, alto riesgo: autenticación y datos): intenta leer datos desde la vista pública (REST, WS, rutas codificadas, cabeceras falsas), saltarse el login, fuerza bruta, CSRF, sesiones caducadas, sockets de admin tras logout.
- **Despliegue** (yo): secretos con Wrangler, migración remota, deploy; te paso el usuario y la contraseña **por un canal que tú elijas, no por el chat** (o los defines tú con `wrangler secret put`).
- La variedad de edificios de **T14 sigue en marcha** y debe terminar antes de T17 (el selector de estilo la usa).

## Riesgos y límites aceptados
- Es el cambio de mayor riesgo del proyecto (autenticación + qué datos salen al público): lleva verificador independiente y pruebas que fallan antes de arreglar.
- Un solo administrador con usuario/contraseña por variables de entorno: sin 2FA ni recuperación por correo. Cloudflare Access puede añadirse encima cuando quieras.
- La vista pública revela, por diseño, qué edificios están "trabajando" o "offline" (es lo que pides ver); no revela nombres, hosts ni datos.
- Mientras no se despliegue, producción sigue como está: API cerrada (401) y la web mostrando el aviso. *(Resuelto: desplegado el 2026-11-27.)*

## Estado final (2026-11-30)
- T15–T18 ejecutados: sesión firmada, proyección pública por lista blanca, separación de sockets público/admin, migraciones 0005/0006 y auditoría están en `main` y desplegados con secretos de Wrangler (log de `docs/IMPLEMENTATION.md` del 2026-11-27).
- Avisos menores del T18 aún abiertos, ya anotados en §12: alta/edición de servidores, pisos y agentes sin auditar; el límite por IP no frena un ataque distribuido; `autocomplete=off` estorba a los gestores de contraseñas.
- Lo que sigue es Fase 5 (repo público, docker compose, dominio, artículo), fuera de este plan.
