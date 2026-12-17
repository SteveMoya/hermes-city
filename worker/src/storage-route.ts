// Fase 7 (S4/S6): canal síncrono de almacenamiento. `POST /api/buildings/:id/storage` con la forma
// de `StorageRequest` (src/lib/admin-protocol.ts) y respuesta `StorageResponse`.
//
// Es una ruta de ADMINISTRADOR: el middleware `authorize` (auth.ts) ya exige sesión, y por ser POST
// también X-AC-Client y Origin propio. La comprobación real de rutas (prefijo resuelto, enlaces,
// --allow-files / --allow-files-write) vive en el connector: aquí solo se descarta lo que nunca es
// una ruta válida.
//
// - `audit` y `list` son navegación: no tocan D1 ni se auditan (mismo criterio que `proc.list`, que
//   existe para no gastar cuota del plan gratuito con algo que se pulsa al navegar).
// - `read` y `text` TRANSPORTAN contenido (descarga y editor): se AUDITAN antes de despachar. Leer un
//   fichero del servidor es exactamente el dato sensible de esta superficie, y con `--allow-files-all`
//   equivale a poder copiar el servidor: sin rastro no habría forma de saber qué se sacó.
// - `write` modifica el servidor: exige confirmar el nombre y también se AUDITA antes de despachar; si
//   la auditoría falla, no se envía nada. Se usa el tipo de auditoría ya existente `action.request`
//   (`audit_log.kind` es un CHECK cerrado y el detalle va cifrado): el prefijo `canal=storage` lo
//   distingue en el registro. El contenido NUNCA se audita, solo la ruta y el tamaño.
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { D1AdminRepository } from "./admin-db";
import { writeAuditEntry } from "./audit-log";
import { denyKeyWithoutScope, type AuthVariables } from "./auth";
import { auditKeyErrorMessage, importAuditKey } from "./crypto";
import type { Env } from "./env";
import { storageScope } from "./key-scopes";
import { isValidId, parseStorageRequest } from "./validation";

type AppEnv = { Bindings: Env; Variables: AuthVariables };
type Ctx = Context<AppEnv>;

export const storageRoutes = new Hono<AppEnv>();

/**
 * Solo JSON explícito, igual que index.ts: un POST text/plain entre sitios no se interpreta (CSRF).
 * (Duplicado a propósito: importar index.ts desde aquí crearía un ciclo.)
 */
async function readJson(c: Ctx): Promise<unknown> {
  const type = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return undefined;
  try {
    return await c.req.json<unknown>();
  } catch {
    return undefined;
  }
}

/**
 * Tope propio de la ruta: la subida lleva el fichero en base64 (4 MiB de contenido ≈ 5,6 MB) más el
 * envoltorio JSON. Va DESPUÉS de `authorize` (index.ts monta esta ruta con `app.route`), así que solo
 * un administrador autenticado puede enviar un cuerpo de este tamaño.
 */
const MAX_STORAGE_BODY = 6 * 1024 * 1024;
storageRoutes.use("/api/buildings/:id/storage", bodyLimit({ maxSize: MAX_STORAGE_BODY, onError: (c) => c.json({ error: "Cuerpo demasiado grande (máx. 6 MB)" }, 413) }));

storageRoutes.post("/api/buildings/:id/storage", async (c) => {
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const store = new D1AdminRepository(c.env.DB);
  const name = await store.buildingName(c.env.WORLD_ID, buildingId);
  if (name === null) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  const body = await readJson(c);
  // Clave de agente: `audit` y `list` piden `read`; leer contenido, `actions`; escribir o borrar (y
  // cualquier operación no reconocida), `files:write`. Se decide
  // ANTES de validar, auditar o despachar nada.
  const keyDenied = await denyKeyWithoutScope(c, storageScope(body));
  if (keyDenied) return keyDenied;
  const parsed = parseStorageRequest(body, name);
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const request = parsed.value;
  const room = c.env.WORLD_ROOM.get(c.env.WORLD_ROOM.idFromName(c.env.WORLD_ID));

  // `remove` es destructivo: se audita ANTES de despachar, como `write`.
  if (request.op === "write" || request.op === "read" || request.op === "text" || request.op === "remove") {
    // Mismo orden que /actions: connector en línea y con --allow-actions (409) → auditoría → despacho.
    const [capabilities, online] = await Promise.all([store.getCapabilities(buildingId), store.connectorOnline(buildingId)]);
    if (!online) return c.json({ error: "El connector de este servidor no está en línea." }, 409);
    if (!capabilities.allowActions) return c.json({ error: "Las acciones de administración están desactivadas en este servidor: actívalas en la pestaña «Permisos»." }, 409);
    // Sin AES_KEY no hay auditoría: falla cerrado (503) y no se escribe nada.
    const key = await importAuditKey(c.env.AES_KEY);
    if (!key.ok) return c.json({ error: auditKeyErrorMessage(key.reason) }, 503);
    await writeAuditEntry(c.env, {
      buildingId,
      sessionId: null,
      actor: c.get("actor") ?? "desconocido",
      kind: "action.request",
      mode: null,
      // Ni una gota del contenido: en la escritura, la ruta y el tamaño en base64; en la lectura,
      // solo la ruta (lo que se descarga se deduce de ahí, el contenido no se guarda).
      detail:
        request.op === "write"
          ? `canal=storage accion=storage.write ruta=${request.path} base64=${request.base64.length}${request.backup === true ? " copia=true" : ""}`
          : request.op === "remove"
            ? `canal=storage accion=storage.remove rutas=${request.paths.join(",")}`
            : `canal=storage accion=storage.${request.op} ruta=${request.path}`,
    });
  }

  const result = await room.requestStorage(buildingId, request);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json(result.response);
});
