# Fase 9 — Explorador de archivos con forma de Drive

Objetivo: que la pestaña Almacenamiento se maneje como un gestor de archivos (Google Drive / Dropbox) y no como
una lista de texto: tarjetas con icono, selección múltiple, y acciones de editar, descargar y eliminar.

## Lo que hay hoy

El explorador lista carpetas y ficheros en una tabla, navega con «Subir un nivel» y abre el editor con un botón.
No hay selección ni borrado: para quitar un fichero hay que entrar por SSH.

## S1 — Vista de tarjetas con migas de pan

- Rejilla de tarjetas (2–3 columnas según ancho) con icono por tipo (carpeta, texto, binario, imagen,
  comprimido), nombre truncado, tamaño y fecha. Las carpetas primero, luego los ficheros, ambos por nombre.
- Migas de pan navegables (`/` › `srv` › `app`) en lugar del campo de texto actual, y se mantiene «Subir un nivel».
- Conmutador tarjetas/lista, porque para mirar tamaños la lista sigue siendo mejor.

## S2 — Selección y acciones en lote

- Casilla en cada tarjeta, «seleccionar todo», contador y barra de acciones fija: **Descargar**, **Editar**
  (solo con un fichero seleccionado), **Eliminar**.
- Clic en la tarjeta abre carpeta o editor; la casilla no dispara la navegación.

## S3 — Eliminar (acción nueva `storage.remove`)

- Acepta hasta 20 rutas; **solo ficheros regulares** en esta versión. Un directorio se rechaza con su mensaje:
  borrar un árbol entero con un clic es exactamente el accidente que no quiero programar.
- Exige `--allow-files-write` y el nombre del servidor escrito a mano (igual que guardar), y se **audita antes**
  de despachar, con la lista de rutas y sin contenido.
- El borrado es definitivo (no hay papelera): el diálogo lo dice con esa palabra.
- El connector reutiliza `cleanPath` para cada ruta, así que un enlace o un `..` no puede sacar el borrado de
  las raíces declaradas.

## S4 — Detalles de la tarjeta

- Descargar y «Abrir en el editor» desde la propia tarjeta, sin pasar por el editor primero.
- El editor gana «Guardar y cerrar» para no dejar dos pasos.
- Renombrar queda **fuera** de esta fase: es otra acción que escribe y merece su propio diálogo y pruebas.

## Verificación

- Go: `storage.remove` (solo ficheros, rechazo de directorios, `--allow-files-write`, rutas fuera de las raíces,
  enlace a fuera) y que el borrado no se ejecuta si una sola ruta es inválida.
- Unit: ruta del Worker (auditoría antes de despachar, confirmación obligatoria, tope de 20) y el modelo de la UI
  (selección, «seleccionar todo», acciones habilitadas según la selección).
- e2e: rejilla con tarjetas, selección de dos ficheros, eliminar pidiendo el nombre, y el estado vacío.
- Batería completa antes de subir, y Release nueva para que el connector llegue por el panel.

## Riesgo

`Risk: item 1 y 2` — borrar ficheros en servidores ajenos es irreversible y la ruta es de administración.
Mitigación: solo ficheros regulares, confirmación por nombre, auditoría previa, `cleanPath` por ruta, y verificador
independiente antes de publicar.
