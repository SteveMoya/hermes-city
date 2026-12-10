// Fase 10 (entrega 3): terminal para claves de agente. Formas en src/lib/key-terminal-protocol.ts.
//
// SOLO LECTURA — `POST /api/buildings/:id/terminal/exec` {command} → `KeyExecResponse`.
// COMPLETA (PTY) — `POST …/terminal/sessions` (abrir), `POST …/sessions/:sessionId/input` (escribir),
//   `GET …/sessions/:sessionId/output` (leer con cursor) y `POST …/sessions/:sessionId/close`.
//   Alcance `terminal:pty`. Las cinco condiciones para abrir (alcance, concesión humana, servidor
//   de la clave, terminal habilitada, connector en línea con --allow-pty) las comprueba el WorldRoom
//   (`keyPtyOpen`) contra el estado guardado: nada del cuerpo las suple, y `confirm` es un 400. Una
//   sesión solo la ve la clave que la abrió (otra recibe el mismo 404 que si no existiera). Escribir
//   vuelve a exigir la concesión en D1. Auditoría como la terminal web: apertura, cada línea ANTES de
//   reenviarla y cierre. Sin `AES_KEY`, abrir y escribir responden 503.
//
// - Solo claves de agente con el alcance `terminal:readonly` (lo decide `authorize` con la tabla de
//   key-scopes.ts, que también aplica la restricción por servidor). Una sesión humana recibe 403: las
//   personas usan la terminal web (`/ws/terminal`), que sigue cerrada a toda clave.
// - Mismas condiciones que la terminal web de solo lectura: connector en línea y comando EXACTO de
//   `READONLY_COMMANDS`. No exige `terminalEnabled`, concesión de PTY ni `--allow-pty`.
// - Misma auditoría que la terminal web (actor `key:<id>`): apertura, comando y cierre; un comando
//   fuera de la lista queda auditado como RECHAZADO y nunca llega al servidor. Sin `AES_KEY`, 503.
import { Hono, type Context } from "hono";
import type { KeyExecResponse } from "../../src/lib/key-terminal-protocol";
import { agentKeyStatus } from "./agent-keys";
import { D1AgentKeyRepository } from "./agent-keys-db";
import type { AuthVariables } from "./auth";
import { auditKeyErrorMessage, importAuditKey } from "./crypto";
import type { Env } from "./env";
import { KEY_PTY_SESSION_ID, parseKeyExecBody, parseKeyPtyOpenBody, parseKeyPtyReadQuery, parseKeyPtyWriteBody } from "./key-terminal";
import { isValidId } from "./validation";

type AppEnv = { Bindings: Env; Variables: AuthVariables };
type Ctx = Context<AppEnv>;

/** Solo JSON explícito, como el resto de la API; cualquier otra cosa es `undefined`. */
async function readJson(c: Ctx): Promise<unknown> {
  const type = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return undefined;
  try {
    return await c.req.json<unknown>();
  } catch {
    return undefined;
  }
}

const room = (c: Ctx) => c.env.WORLD_ROOM.get(c.env.WORLD_ROOM.idFromName(c.env.WORLD_ID));

/**
 * Defensa en profundidad de las rutas PTY: el guard ya exigió el alcance y el servidor; aquí se exige
 * además que quien llama sea una clave de agente (una sesión humana usa la terminal web) y que los
 * ids tengan su forma. Devuelve la clave y los ids, o la respuesta de rechazo.
 */
function ptyCaller(c: Ctx, withSession: boolean): { keyId: string; buildingId: string; sessionId: string } | Response {
  const keyId = c.get("keyId");
  if (c.get("authKind") !== "key" || !keyId || !(c.get("keyScopes") ?? []).includes("terminal:pty")) {
    return c.json({ error: "Esta ruta es solo para claves de agente con el alcance terminal:pty" }, 403);
  }
  const buildingId = c.req.param("id") ?? "";
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  const sessionId = c.req.param("sessionId") ?? "";
  if (withSession && !KEY_PTY_SESSION_ID.test(sessionId)) return c.json({ error: "No existe la sesión de terminal" }, 404);
  return { keyId, buildingId, sessionId };
}

async function requireAudit(c: Ctx): Promise<Response | null> {
  const key = await importAuditKey(c.env.AES_KEY);
  return key.ok ? null : c.json({ error: auditKeyErrorMessage(key.reason) }, 503);
}

export const keyTerminalRoutes = new Hono<AppEnv>();

keyTerminalRoutes.post("/api/buildings/:id/terminal/exec", async (c) => {
  // Defensa en profundidad: el guard ya exigió el alcance; aquí se exige además que sea una clave.
  const actor = c.get("actor");
  if (c.get("authKind") !== "key" || !actor || !(c.get("keyScopes") ?? []).includes("terminal:readonly")) {
    return c.json({ error: "Esta ruta es solo para claves de agente con el alcance terminal:readonly" }, 403);
  }
  const buildingId = c.req.param("id");
  if (!isValidId(buildingId)) return c.json({ error: "id de servidor no válido" }, 400);
  // Solo JSON explícito, como el resto de la API.
  const type = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  let body: unknown;
  try {
    body = type === "application/json" ? await c.req.json<unknown>() : undefined;
  } catch {
    body = undefined;
  }
  const parsed = parseKeyExecBody(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  // Sin AES_KEY no hay auditoría: falla cerrado antes de tocar el objeto.
  const key = await importAuditKey(c.env.AES_KEY);
  if (!key.ok) return c.json({ error: auditKeyErrorMessage(key.reason) }, 503);
  const room = c.env.WORLD_ROOM.get(c.env.WORLD_ROOM.idFromName(c.env.WORLD_ID));
  const result = await room.keyReadonlyExec(buildingId, actor, parsed.command);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  const response: KeyExecResponse = result.response;
  return c.json(response);
});

keyTerminalRoutes.post("/api/buildings/:id/terminal/sessions", async (c) => {
  const caller = ptyCaller(c, false);
  if (caller instanceof Response) return caller;
  const parsed = parseKeyPtyOpenBody(await readJson(c));
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const noAudit = await requireAudit(c);
  if (noAudit) return noAudit;
  const result = await room(c).keyPtyOpen(caller.buildingId, caller.keyId, parsed.value.cols, parsed.value.rows);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json(result.response, 201);
});

keyTerminalRoutes.post("/api/buildings/:id/terminal/sessions/:sessionId/input", async (c) => {
  const caller = ptyCaller(c, true);
  if (caller instanceof Response) return caller;
  const parsed = parseKeyPtyWriteBody(await readJson(c));
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const noAudit = await requireAudit(c);
  if (noAudit) return noAudit;
  // La concesión se vuelve a exigir en cada escritura: si alguien la retiró (o revocó la clave) y el
  // aviso al objeto se perdió, la sesión se cierra aquí y nada llega al shell.
  const key = await new D1AgentKeyRepository(c.env.DB).get(c.env.WORLD_ID, caller.keyId);
  if (!key || agentKeyStatus(key, Date.now()) !== "active" || !key.scopes.includes("terminal:pty") || !key.ptyBuildingIds.includes(caller.buildingId)) {
    await room(c).keyPtyRevoked(caller.keyId, caller.buildingId, "concesión de terminal retirada");
    return c.json({ error: "Esta clave ya no tiene permitida la terminal completa en este servidor" }, 403);
  }
  const result = await room(c).keyPtyWrite(caller.buildingId, caller.keyId, caller.sessionId, parsed.value.b64);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json(result.response);
});

keyTerminalRoutes.get("/api/buildings/:id/terminal/sessions/:sessionId/output", async (c) => {
  const caller = ptyCaller(c, true);
  if (caller instanceof Response) return caller;
  const parsed = parseKeyPtyReadQuery(c.req.query("cursor"), c.req.query("waitMs"));
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const result = await room(c).keyPtyRead(caller.buildingId, caller.keyId, caller.sessionId, parsed.value.cursor, parsed.value.waitMs);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json(result.response);
});

// Cerrar no depende de AES_KEY ni del cuerpo: siempre se puede terminar un shell.
keyTerminalRoutes.post("/api/buildings/:id/terminal/sessions/:sessionId/close", async (c) => {
  const caller = ptyCaller(c, true);
  if (caller instanceof Response) return caller;
  const result = await room(c).keyPtyClose(caller.buildingId, caller.keyId, caller.sessionId);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json(result.response);
});
