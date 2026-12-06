# Fase 8 — Administración de ficheros de todo el sistema

Objetivo: que al instalar un servidor se pueda elegir administrar **todo el sistema de ficheros** (contenedores,
configuración) sin depender de declarar carpetas a mano, y que la auditoría de disco mida el disco real.

## La restricción que manda el diseño

El connector corre como usuario **sin privilegios** (`agentscity`). Por tanto:

- **Leer** todo el sistema: funciona hoy si se declara `/` — los ficheros de configuración son legibles por todos.
- **Escribir** en `/etc`, `/usr`, unidades de systemd: **imposible** sin root. No es una decisión de producto: es
  el sistema operativo. La alternativa (escritura root arbitraria desde el panel) convierte un bug en root en tus
  servidores, y no la voy a hacer sin que lo pidas explícitamente y por escrito.

Conclusión honesta: «todo» = **ver y descargar todo, editar lo que el connector ya puede editar**. Para escribir en
un `/etc` concreto, el camino sigue siendo cambiar el dueño de ese fichero/directorio o editar por SSH.

## S1 — Flag explícito `--allow-files-all`

- Nuevo flag del instalador y del connector. No se escribe con `/` a mano: un `--allow-files=/` pegado por descuido
  no debe abrir el sistema. `--allow-files-all` es una decisión deliberada y legible en el comando.
- Implica `--allow-actions` (el almacenamiento es una acción), igual que `--allow-files`.
- Escribir sigue exigiendo `--allow-files-write`.
- Se guarda en `connector.json` y se revalida al arrancar.

## S2 — Raíz `/` correcta en `cleanPath`/`insideRootsResolved`

Hoy `/` se rechaza y la única cosa que impide que una raíz enlazada a `/` lo abra todo es un `"/"+"/"` accidental.
Con S1 hay que soportar `/` **a propósito** y sin accidentes:

- `insideRoots` con raíz `/` acepta cualquier ruta absoluta; con cualquier otra raíz, el prefijo debe llevar separador
  (`/srv/app/` no casa `/srv/app-otro`), que ya está y se mantiene.
- Pruebas: raíz `/` acepta `/etc/hostname` y rechaza rutas relativas o con `..`; raíz `/srv/app` sigue rechazando
  `/srv/app-otro`; raíz `/` **no** se obtiene por enlace desde otra raíz.

## S3 — El panel reparte el comando con los flags elegidos

En el asistente de creación de servidor y en el panel del connector, un selector con cuatro opciones:

1. **Sin ficheros** (comportamiento actual): sin flags.
2. **Carpetas concretas**: campo de texto, se valida contra el mismo charset cerrado de `install.sh`.
3. **Todo el sistema, solo lectura**: `--allow-files-all`.
4. **Todo el sistema, lectura y escritura**: `--allow-files-all --allow-files-write`.

El Worker construye `installCommand` con los flags ya validados (charset y tope de longitud); la UI no concatena
texto libre en un comando que se ejecuta con sudo.

## S4 — Auditoría de discos legible

- La auditoría mide el **montaje completo** (`statfs` + `du -x -d 1` sobre `/`), no las raíces declaradas: es
  información de solo lectura y es lo único que sirve con el disco al 80 %.
- Los mayores ficheros se buscan en las raíces del explorador si están declaradas; si no, en el montaje con un tope
  de entradas y de tiempo.
- Se mantiene la regla de la casa: todo dato con `measuredAt`.

## S5 — Descargas auditadas cuando se ve todo el sistema

Con `/` declarado, leer equivale a exfiltrar el servidor. Se auditan `storage.read`/`storage.text` **cuando la raíz
incluye `/`** (no en el caso acotado, para no gastar la cuota de D1 con cada navegación). La auditoría va antes de
despachar, como las escrituras, y sin `AES_KEY` falla cerrado.

## Verificación

- Go: pruebas de las cuatro combinaciones de flags y de las rutas de S2, incluida la de que `/` no se alcanza por
  enlace. `go vet` + `go test -race`.
- Unit: `install.sh` con `--allow-files-all` (comando exacto, sudoers intacto) y la validación del Worker.
- e2e: selector de las cuatro opciones y comando resultante en el panel; auditoría con raíz `/`.
- Batería completa antes de subir: `pnpm check`, `worker:check`, `test:unit`, `build` + `check:public --dist`, e2e.

## Riesgo

`Risk: item 2 y 3` — seguridad (lectura de todo el sistema desde una sesión de administración) y contratos
(`installCommand` y sus flags cambian). La exposición nueva se mitiga con: no se concede escritura root, las
descargas quedan auditadas con raíz `/`, y el flag es explícito y visible en el comando y en el panel.
