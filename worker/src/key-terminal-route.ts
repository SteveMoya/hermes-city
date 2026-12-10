// Fase 10 (entrega 3): terminal de SOLO LECTURA para claves de agente.
// `POST /api/buildings/:id/terminal/exec` {command} → `KeyExecResponse` (src/lib/key-terminal-protocol.ts).
//
// - Solo claves de agente con el alcance `terminal:readonly` (lo decide `authorize` con la tabla de
//   key-scopes.ts, que también aplica la restricción por servidor). Una sesión humana recibe 403: las
//   personas usan la terminal web (`/ws/terminal`), que sigue cerrada a toda clave.
// - Mismas condiciones que la terminal web de solo lectura: connector en línea y comando EXACTO de
//   `READONLY_COMMANDS`. No exige `terminalEnabled`, concesión de PTY ni `--allow-pty`.
// - Misma auditoría que la terminal web (actor `key:<id>`): apertura, comando y cierre; un comando
//   fuera de la lista queda auditado como RECHAZADO y nunca llega al servidor. Sin `AES_KEY`, 503.
import { Hono } from "hono";
import type { KeyExecResponse } from "../../src/lib/key-terminal-protocol";
import type { AuthVariables } from "./auth";
import { auditKeyErrorMessage, importAuditKey } from "./crypto";
import type { Env } from "./env";
import { parseKeyExecBody } from "./key-terminal";
import { isValidId } from "./validation";

type AppEnv = { Bindings: Env; Variables: AuthVariables };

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
