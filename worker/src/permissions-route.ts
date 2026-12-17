// Permisos del connector desde el panel: `PUT /api/buildings/:id/permissions`.
//
// Es la ruta más sensible del Worker: puede abrir una terminal o el disco de un servidor. Defensas, en
// este orden y todas ANTES de enviar nada al connector:
//   1. solo una persona: una clave de agente nunca llega aquí (403), tenga el alcance que tenga;
//   2. forma (400), servidor (404) y `AES_KEY` (503: sin auditoría no hay cambios);
//   3. connector en línea y en modo gestionado (409); con --locked decide el host;
//   4. si el cambio ABRE algo: nombre del servidor (422) y contraseña (403), con el mismo límite de
//      intentos que el login (429). Así una cookie robada no basta. Cerrar permisos no lo pide: en una
//      emergencia tiene que ser inmediato. Con Cloudflare Access la contraseña la custodia Access;
//   5. auditoría.
// La contraseña incorrecta es 403 y no 401: el panel interpreta 401 como sesión caducada.
//
// `POST /api/buildings/:id/reinstall` pasa a gestionado un servidor instalado con una versión anterior. Es
// más sensible todavía (después se podrá abrir lo demás), así que nombre y contraseña se piden SIEMPRE. El
// host sigue mandando: con --locked lo rechaza el helper de root, no esta ruta.
import { Hono, type Context } from "hono";
import { REINSTALL_MIN_VERSION, type PermissionsUpdateRequest, type ReinstallRequest, type ReinstallResponse } from "../../src/lib/admin-protocol";
import { checkPermissions, permissionsExpand, versionAtLeast } from "../../src/lib/permissions";
import { D1AdminRepository } from "./admin-db";
import { AUTH_AUDIT_BUILDING } from "./audit";
import { writeAuditEntry } from "./audit-log";
import { denyAgentKey, type AuthVariables } from "./auth";
import { auditKeyErrorMessage, importAuditKey } from "./crypto";
import { ipHash } from "./derived";
import type { Env } from "./env";
import { LoginLimiter } from "./login-limiter";
import { checkCredentials, loadAdminConfig } from "./session";
import { isValidId } from "./validation";

type AppEnv = { Bindings: Env; Variables: AuthVariables };
type Ctx = Context<AppEnv>;

export const permissionsRoutes = new Hono<AppEnv>();

const MAX_FIELD = 256;

/** Solo JSON explícito, igual que index.ts (importarlo desde aquí crearía un ciclo). */
async function readJson(c: Ctx): Promise<unknown> {
  const type = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return undefined;
  try {
    return await c.req.json<unknown>();
  } catch {
    return undefined;
  }
}

function parseBody(body: unknown): { ok: true; value: PermissionsUpdateRequest } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, error: "El cuerpo debe ser un objeto JSON" };
  const { permissions, confirm, password, ...extra } = body as Record<string, unknown>;
  const unknown = Object.keys(extra)[0];
  if (unknown !== undefined) return { ok: false, error: `Campo no admitido: ${unknown}` };
  for (const value of [confirm, password]) {
    if (value !== undefined && (typeof value !== "string" || value.length > MAX_FIELD)) return { ok: false, error: "confirm y password deben ser texto" };
  }
  const checked = checkPermissions(permissions);
  if (!checked.ok) return checked;
  return {
    ok: true,
    value: {
      permissions: checked.value,
      ...(typeof confirm === "string" ? { confirm } : {}),
      ...(typeof password === "string" ? { password } : {}),
    },
  };
}

/** Segunda comprobación de la contraseña; null si es correcta. Comparte contador con el login. */
async function denyWrongPassword(c: Ctx, password: string | undefined): Promise<Response | null> {
  if (password === undefined || password === "") return c.json({ error: "Escribe tu contraseña para confirmar" }, 403);
  const config = await loadAdminConfig(c.env);
  if (!config) return c.json({ error: "Administración no configurada" }, 503);
  const ipTag = await ipHash(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  const limiter = new LoginLimiter(c.env.DB);
  const slot = await limiter.reserve(ipTag, Date.now());
  if (!slot.allowed) return c.json({ error: "Demasiados intentos. Inténtalo más tarde." }, 429, { "Retry-After": String(slot.retryAfterSec) });
  if (await checkCredentials(config, config.username, password)) {
    await limiter.reset(ipTag);
    return null;
  }
  const entry = { buildingId: AUTH_AUDIT_BUILDING, sessionId: null, actor: c.get("actor") ?? "desconocido", mode: null, detail: `ip=${ipTag.slice(0, 12)} origen=permisos` };
  await writeAuditEntry(c.env, { ...entry, kind: "auth.fail" });
  if (slot.lastAllowed) await writeAuditEntry(c.env, { ...entry, kind: "auth.lockout" });
  return c.json({ error: "Contraseña incorrecta" }, 403);
}

permissionsRoutes.put("/api/buildings/:id/permissions", async (c) => {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const parsed = parseBody(await readJson(c));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const { permissions, confirm, password } = parsed.value;
  const store = new D1AdminRepository(c.env.DB);
  const name = await store.buildingName(c.env.WORLD_ID, buildingId);
  if (name === null) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  const key = await importAuditKey(c.env.AES_KEY);
  if (!key.ok) return c.json({ error: auditKeyErrorMessage(key.reason) }, 503);

  const [current, online] = await Promise.all([store.effectivePermissions(buildingId), store.connectorOnline(buildingId)]);
  if (!online) return c.json({ error: "El connector de este servidor no está en línea: los permisos se cambian con el servidor conectado." }, 409);
  if (!current.managed) return c.json({ error: "Los permisos de este servidor los fija el host: reinstala el connector para gestionarlos desde aquí." }, 409);

  // El objeto lo vuelve a comprobar con el estado vigente: `current` puede quedarse viejo entre medias.
  const opens = permissionsExpand(current.permissions, permissions);
  if (opens) {
    if (confirm !== name) return c.json({ error: "Escribe el nombre exacto del servidor para confirmar" }, 422);
    if (c.get("authKind") === "session") {
      const wrong = await denyWrongPassword(c, password);
      if (wrong) return wrong;
    }
  }

  // Si la auditoría falla se lanza aquí (500) y el connector no recibe nada.
  await writeAuditEntry(c.env, {
    buildingId,
    sessionId: null,
    actor: c.get("actor") ?? "desconocido",
    kind: "permission.update",
    mode: null,
    detail: `antes=${JSON.stringify(current.permissions)} pedido=${JSON.stringify(permissions)}`,
  });
  const room = c.env.WORLD_ROOM.get(c.env.WORLD_ROOM.idFromName(c.env.WORLD_ID));
  const result = await room.applyPermissions(buildingId, permissions, opens);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json({ capabilities: result.capabilities });
});

function parseReinstall(body: unknown): { ok: true; value: ReinstallRequest } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, error: "El cuerpo debe ser un objeto JSON" };
  const { confirm, password, ...extra } = body as Record<string, unknown>;
  const unknown = Object.keys(extra)[0];
  if (unknown !== undefined) return { ok: false, error: `Campo no admitido: ${unknown}` };
  if (typeof confirm !== "string" || confirm.length > MAX_FIELD) return { ok: false, error: "confirm es obligatorio y debe ser texto" };
  if (password !== undefined && (typeof password !== "string" || password.length > MAX_FIELD)) return { ok: false, error: "password debe ser texto" };
  return { ok: true, value: { confirm, ...(typeof password === "string" ? { password } : {}) } };
}

permissionsRoutes.post("/api/buildings/:id/reinstall", async (c) => {
  const denied = denyAgentKey(c);
  if (denied) return denied;
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const parsed = parseReinstall(await readJson(c));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const store = new D1AdminRepository(c.env.DB);
  const name = await store.buildingName(c.env.WORLD_ID, buildingId);
  if (name === null) return c.json({ error: `No existe el servidor ${buildingId}` }, 404);
  const key = await importAuditKey(c.env.AES_KEY);
  if (!key.ok) return c.json({ error: auditKeyErrorMessage(key.reason) }, 503);
  if (parsed.value.confirm !== name) return c.json({ error: "Escribe el nombre exacto del servidor para confirmar" }, 422);
  if (c.get("authKind") === "session") {
    const wrong = await denyWrongPassword(c, parsed.value.password);
    if (wrong) return wrong;
  }

  const [capabilities, online, version] = await Promise.all([store.getCapabilities(buildingId), store.connectorOnline(buildingId), store.connectorVersion(buildingId)]);
  if (!online) return c.json({ error: "El connector de este servidor no está en línea." }, 409);
  if (capabilities.managed) return c.json({ error: "Este servidor ya se gestiona desde el panel." }, 409);
  if (!capabilities.allowActions) return c.json({ error: "Este servidor tiene las acciones de administración apagadas: reinstálalo con el comando." }, 409);
  if (!versionAtLeast(version, REINSTALL_MIN_VERSION)) return c.json({ status: "update-required" } satisfies ReinstallResponse);

  await writeAuditEntry(c.env, {
    buildingId,
    sessionId: null,
    actor: c.get("actor") ?? "desconocido",
    kind: "permission.update",
    mode: null,
    detail: "reinstalación desde el panel: pasa a permisos gestionados",
  });
  const room = c.env.WORLD_ROOM.get(c.env.WORLD_ROOM.idFromName(c.env.WORLD_ID));
  const result = await room.reinstallConnector(buildingId);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json({ status: "restarting" } satisfies ReinstallResponse);
});
