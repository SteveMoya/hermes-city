// Herramientas del endpoint MCP (fase 10, entrega 2). Solo DECLARACIONES: nombre, alcance que la
// muestra en `tools/list`, esquema de entrada estricto y a qué ruta REST despacha.
//
// UNA SOLA FUENTE DE AUTORIZACIÓN: aquí no se decide nada. Cada herramienta construye la petición de
// la ruta REST equivalente y la entrega a `rest()`, que la despacha por la aplicación real: el guard
// (`key-scopes.ts`: alcance y servidor), la validación (`validation.ts`), la auditoría y el manejador
// son los mismos que usa una clave `api`. El campo `scope` solo filtra qué se anuncia; si alguna vez
// discrepara de la tabla de alcances, mandaría la tabla (y una prueba lo detecta).
//
// Entrega 3: herramientas de terminal (`readonly_exec` y `pty_*`). Igual que el resto, solo traducen
// argumentos a la ruta REST (key-terminal-route.ts): las cinco condiciones de la terminal completa,
// el aislamiento de sesiones y la auditoría se deciden allí. Ningún esquema admite `confirm`.
import { DELEGATION_LIMITS } from "../../src/lib/delegation-protocol";
import { PROCESS_SIGNALS, SERVER_ACTIONS } from "../../src/lib/admin-protocol";
import { KEY_PTY_MAX_INPUT_BYTES, KEY_PTY_READ_MAX_WAIT_MS } from "../../src/lib/key-terminal-protocol";
import type { AgentKeyScope } from "../../src/lib/keys-protocol";
import { READONLY_COMMANDS } from "../../src/lib/protocol";

/* ------------------------------------------------------------------ */
/* Esquema de entrada (subconjunto de JSON Schema) y su validador      */
/* ------------------------------------------------------------------ */

/** Subconjunto de JSON Schema 2020-12 que usan las herramientas. Los objetos son siempre cerrados. */
export type JsonSchema =
  | { type: "string"; description?: string; enum?: readonly string[]; pattern?: string; minLength?: number; maxLength?: number }
  | { type: "integer"; description?: string; minimum?: number; maximum?: number }
  | { type: "boolean"; description?: string }
  | { type: "array"; description?: string; items: JsonSchema; minItems?: number; maxItems?: number }
  | ObjectSchema;

export interface ObjectSchema {
  type: "object";
  description?: string;
  properties: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties: false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Comprueba `value` contra `schema`. Devuelve null si cumple o el primer problema, en español y
 * pensado para que un modelo lo corrija. No convierte tipos ni rellena valores por defecto.
 */
export function validateAgainstSchema(schema: JsonSchema, value: unknown, where = "arguments"): string | null {
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") return `${where} debe ser un texto`;
      if (schema.enum && !schema.enum.includes(value)) return `${where} debe ser uno de: ${schema.enum.join(", ")}`;
      if (schema.minLength !== undefined && value.length < schema.minLength) return `${where} no puede estar vacío`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${where} admite como mucho ${schema.maxLength} caracteres`;
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) return `${where} no tiene el formato esperado`;
      return null;
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return `${where} debe ser un número entero`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${where} debe ser como mínimo ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${where} debe ser como máximo ${schema.maximum}`;
      return null;
    }
    case "boolean":
      return typeof value === "boolean" ? null : `${where} debe ser true o false`;
    case "array": {
      if (!Array.isArray(value)) return `${where} debe ser una lista`;
      if (schema.minItems !== undefined && value.length < schema.minItems) return `${where} debe tener al menos ${schema.minItems} elementos`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${where} admite como mucho ${schema.maxItems} elementos`;
      for (let i = 0; i < value.length; i++) {
        const problem = validateAgainstSchema(schema.items, value[i], `${where}[${i}]`);
        if (problem) return problem;
      }
      return null;
    }
    case "object": {
      if (!isRecord(value)) return `${where} debe ser un objeto`;
      for (const key of Object.keys(value)) {
        // Los nombres de campo los escribe quien llama: no se repiten en el mensaje.
        if (!Object.hasOwn(schema.properties, key)) return `${where} lleva un campo que esta herramienta no admite. Campos admitidos: ${Object.keys(schema.properties).join(", ") || "ninguno"}`;
      }
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) return `Falta el campo obligatorio ${where}.${key}`;
      }
      for (const [key, child] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(value, key)) continue;
        const problem = validateAgainstSchema(child, value[key], `${where}.${key}`);
        if (problem) return problem;
      }
      return null;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Despacho a REST                                                     */
/* ------------------------------------------------------------------ */

export interface RestRequest {
  method: "GET" | "POST";
  /** Ruta ya concreta. Los identificadores que lleva pasaron antes el patrón del esquema. */
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

export interface RestResult {
  status: number;
  body: unknown;
}

/** Despacha una petición a la ruta REST real en nombre de la clave que llamó a la herramienta. */
export type RestCall = (request: RestRequest) => Promise<RestResult>;

type Args = Record<string, unknown>;

export interface McpTool {
  name: string;
  /** Alcance que hace visible la herramienta. La autorización real la decide la ruta REST. */
  scope: AgentKeyScope;
  title: string;
  description: string;
  inputSchema: ObjectSchema;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  /** Rutas REST a las que despacha, tal como figuran en KEY_ROUTE_RULES (se contrasta en las pruebas). */
  routes: ReadonlyArray<{ method: "GET" | "POST"; template: string }>;
  run(args: Args, rest: RestCall): Promise<RestResult>;
}

/* ------------------------------------------------------------------ */
/* Piezas de esquema                                                   */
/* ------------------------------------------------------------------ */

/** Mismo formato que los ids del Worker: al cumplirlo, el id no puede alterar la ruta interna. */
const ID_PATTERN = "^[a-z0-9][a-z0-9-]{0,63}$";

const SERVER_ID: JsonSchema = { type: "string", pattern: ID_PATTERN, description: "Identificador del servidor: el campo `id` de cada elemento de `buildings` en get_world." };
const FILE_PATH: JsonSchema = { type: "string", minLength: 1, maxLength: 4096, description: "Ruta absoluta dentro de los directorios que el connector declaró (ver `roots` en storage_audit)." };
const CONFIRM: JsonSchema = { type: "string", minLength: 1, maxLength: 200, description: "Nombre EXACTO del servidor (campo `name` en get_world), como confirmación. No hay valor por defecto." };

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

const ROUTE_WORLD = { method: "GET", template: "/api/world" } as const;
const ROUTE_NOTIFICATIONS = { method: "GET", template: "/api/notifications" } as const;
const ROUTE_AUDIT = { method: "GET", template: "/api/audit" } as const;
const ROUTE_ADMIN = { method: "GET", template: "/api/buildings/:id/admin" } as const;
const ROUTE_ACTION = { method: "GET", template: "/api/buildings/:id/actions/:actionId" } as const;
const ROUTE_ACTIONS = { method: "POST", template: "/api/buildings/:id/actions" } as const;
const ROUTE_STORAGE = { method: "POST", template: "/api/buildings/:id/storage" } as const;
const ROUTE_EXEC = { method: "POST", template: "/api/buildings/:id/terminal/exec" } as const;
const ROUTE_PTY_OPEN = { method: "POST", template: "/api/buildings/:id/terminal/sessions" } as const;
const ROUTE_PTY_INPUT = { method: "POST", template: "/api/buildings/:id/terminal/sessions/:sessionId/input" } as const;
const ROUTE_PTY_OUTPUT = { method: "GET", template: "/api/buildings/:id/terminal/sessions/:sessionId/output" } as const;
const ROUTE_PTY_CLOSE = { method: "POST", template: "/api/buildings/:id/terminal/sessions/:sessionId/close" } as const;
const ROUTE_DELEGATION_TARGETS = { method: "GET", template: "/api/delegation/targets" } as const;
const ROUTE_DELEGATION_TASKS = { method: "POST", template: "/api/delegation/tasks" } as const;
const ROUTE_DELEGATION_TASK = { method: "GET", template: "/api/delegation/tasks/:taskId" } as const;
/** Mismo formato que exige checkTaskRequest (tasks-protocol.ts). */
const PROFILE: JsonSchema = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", description: "Perfil de Hermes." };

/** Mismo formato que exige la tabla de rutas: al cumplirlo, el id no puede alterar la ruta interna. */
const SESSION_ID: JsonSchema = { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", description: "Campo `sessionId` que devolvió pty_open. Solo vale para la clave que abrió la sesión." };
const TERMINAL_SIZE = (what: string): JsonSchema => ({ type: "integer", minimum: 1, maximum: 500, description: what });
/** No es de solo lectura, pero tampoco destruye nada ajeno: cierra el shell propio. */
const CLOSES_OWN = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const sessionPath = (args: Args, suffix: string): string => buildingPath(args, `terminal/sessions/${String(args["sessionId"])}/${suffix}`);

const buildingPath = (args: Args, suffix: string): string => `/api/buildings/${String(args["serverId"])}/${suffix}`;

function serverOnly(description: string): ObjectSchema {
  return { type: "object", description, properties: { serverId: SERVER_ID }, required: ["serverId"], additionalProperties: false };
}

function serverAndPath(): ObjectSchema {
  return { type: "object", properties: { serverId: SERVER_ID, path: FILE_PATH }, required: ["serverId", "path"], additionalProperties: false };
}

/** Copia solo los campos presentes: nada se inventa ni se rellena por defecto. */
function pick(args: Args, keys: readonly string[]): Args {
  const out: Args = {};
  for (const key of keys) if (Object.hasOwn(args, key)) out[key] = args[key];
  return out;
}

/* ------------------------------------------------------------------ */
/* Herramientas                                                        */
/* ------------------------------------------------------------------ */

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: "get_world",
    scope: "read",
    title: "Estado del mundo",
    description: "Devuelve todos los servidores (edificios) con sus pisos, agentes, métricas medidas (cada dato lleva `measuredAt`) y alertas. Empieza por aquí para conocer los `id` y `name` de los servidores.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    routes: [ROUTE_WORLD],
    run: (_args, rest) => rest({ method: "GET", path: "/api/world" }),
  },
  {
    name: "get_server_admin",
    scope: "read",
    title: "Administración de un servidor",
    description: "Capacidades del connector, ajustes, último estado medido (actualizaciones, antivirus, procesos) y acciones recientes de un servidor.",
    inputSchema: serverOnly("Servidor a consultar."),
    annotations: READ_ONLY,
    routes: [ROUTE_ADMIN],
    run: (args, rest) => rest({ method: "GET", path: buildingPath(args, "admin") }),
  },
  {
    name: "list_processes",
    scope: "read",
    title: "Procesos de un servidor",
    description: "Pide al connector la lista actual de procesos (hasta 100, por uso de CPU y memoria) y la devuelve con su `measuredAt`. Si el connector no está en línea devuelve un error.",
    inputSchema: serverOnly("Servidor cuyos procesos se listan."),
    annotations: READ_ONLY,
    routes: [ROUTE_ACTIONS, ROUTE_ADMIN],
    run: async (args, rest) => {
      const refreshed = await rest({ method: "POST", path: buildingPath(args, "actions"), body: { action: "proc.list" } });
      if (refreshed.status >= 400) return refreshed;
      const admin = await rest({ method: "GET", path: buildingPath(args, "admin") });
      if (admin.status >= 400) return admin;
      const processes = isRecord(admin.body) ? (admin.body["processes"] ?? null) : null;
      return { status: 200, body: { serverId: args["serverId"], processes } };
    },
  },
  {
    name: "get_action",
    scope: "read",
    title: "Estado de una acción",
    description: "Consulta una acción pedida con run_action: estado (pending, running, ok, failed, timeout, rejected) y resumen. Úsala para esperar el resultado.",
    inputSchema: {
      type: "object",
      properties: { serverId: SERVER_ID, actionId: { type: "string", pattern: "^[A-Za-z0-9-]{1,64}$", description: "Campo `id` de la acción que devolvió run_action." } },
      required: ["serverId", "actionId"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    routes: [ROUTE_ACTION],
    run: (args, rest) => rest({ method: "GET", path: buildingPath(args, `actions/${String(args["actionId"])}`) }),
  },
  {
    name: "list_notifications",
    scope: "read",
    title: "Notificaciones",
    description: "Notificaciones del panel (servidor caído, actualizaciones, resultados de acciones), la más reciente primero.",
    inputSchema: {
      type: "object",
      properties: {
        unread: { type: "boolean", description: "true para ver solo las no leídas." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Cuántas devolver (por omisión, 50)." },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    routes: [ROUTE_NOTIFICATIONS],
    run: (args, rest) => {
      const query: Record<string, string> = {};
      if (args["unread"] === true) query["unread"] = "1";
      if (args["limit"] !== undefined) query["limit"] = String(args["limit"]);
      return rest({ method: "GET", path: "/api/notifications", query });
    },
  },
  {
    name: "storage_audit",
    scope: "read",
    title: "Uso de disco",
    description: "Uso del disco de un servidor: ocupación del punto de montaje, mayores directorios y ficheros, y los directorios (`roots`) que el connector permite explorar.",
    inputSchema: serverOnly("Servidor a medir."),
    annotations: READ_ONLY,
    routes: [ROUTE_STORAGE],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "storage"), body: { op: "audit" } }),
  },
  {
    name: "storage_list",
    scope: "read",
    title: "Listar un directorio",
    description: "Lista las entradas de un directorio del servidor (nombre, tamaño, fecha). Solo dentro de los directorios declarados al instalar el connector.",
    inputSchema: serverAndPath(),
    annotations: READ_ONLY,
    routes: [ROUTE_STORAGE],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "storage"), body: { op: "list", path: args["path"] } }),
  },
  {
    name: "run_action",
    scope: "actions",
    title: "Ejecutar una acción",
    description:
      "Pide una acción de la lista cerrada al connector del servidor. `updates.apply`, `reboot`, `shutdown`, `proc.signal`, `connector.update`, `clamav.install`, `cache.clean`, `crowdsec.install` y `crowdsec.enroll` exigen `confirm` con el nombre exacto del servidor. `proc.signal` lleva `args` {pid, signal}; `av.scan` admite `args` {paths}; `crowdsec.enroll` lleva `args` {key} con la clave de inscripción de la CrowdSec Console (se guarda y audita redactada). `crowdsec.refresh` relee alertas y decisiones de CrowdSec (consúltalas con get_server_admin). Devuelve la acción registrada: consulta su resultado con get_action. Queda auditada. Para listar procesos usa list_processes.",
    inputSchema: {
      type: "object",
      properties: {
        serverId: SERVER_ID,
        action: { type: "string", enum: SERVER_ACTIONS, description: "Acción a ejecutar." },
        args: {
          type: "object",
          description: "Argumentos de la acción; solo para proc.signal, av.scan y crowdsec.enroll.",
          properties: {
            pid: { type: "integer", minimum: 2, maximum: 4_194_304, description: "proc.signal: PID destino." },
            signal: { type: "string", enum: PROCESS_SIGNALS, description: "proc.signal: señal." },
            paths: { type: "array", items: { type: "string", minLength: 1, maxLength: 512 }, minItems: 1, maxItems: 20, description: "av.scan: rutas absolutas a analizar." },
            key: { type: "string", minLength: 10, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{9,63}$", description: "crowdsec.enroll: clave de inscripción de la CrowdSec Console (secreto: no se guarda en claro)." },
          },
          additionalProperties: false,
        },
        confirm: CONFIRM,
      },
      required: ["serverId", "action"],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
    routes: [ROUTE_ACTIONS],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "actions"), body: pick(args, ["action", "args", "confirm"]) }),
  },
  {
    name: "storage_read",
    scope: "actions",
    title: "Descargar un fichero",
    description: "Devuelve el contenido de un fichero en base64 (hasta 4 MiB). Transporta contenido del servidor: queda auditada (solo la ruta, nunca el contenido).",
    inputSchema: serverAndPath(),
    annotations: READ_ONLY,
    routes: [ROUTE_STORAGE],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "storage"), body: { op: "read", path: args["path"] } }),
  },
  {
    name: "storage_text",
    scope: "actions",
    title: "Leer un fichero de texto",
    description: "Devuelve un fichero de texto (hasta 256 KiB) como texto; si es binario lo indica sin contenido. Queda auditada (solo la ruta).",
    inputSchema: serverAndPath(),
    annotations: READ_ONLY,
    routes: [ROUTE_STORAGE],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "storage"), body: { op: "text", path: args["path"] } }),
  },
  {
    name: "storage_write",
    scope: "files:write",
    title: "Escribir un fichero",
    description:
      "Crea o reemplaza un fichero con el contenido dado en base64. Exige `confirm` con el nombre exacto del servidor y que el connector permita escribir. La petición MCP completa no puede superar 64 KB (unos 45 KB de contenido). Queda auditada (ruta y tamaño).",
    inputSchema: {
      type: "object",
      properties: {
        serverId: SERVER_ID,
        path: FILE_PATH,
        base64: { type: "string", maxLength: 65_536, description: "Contenido del fichero en base64." },
        backup: { type: "boolean", description: "true para dejar antes una copia `.bak` del fichero existente." },
        confirm: CONFIRM,
      },
      required: ["serverId", "path", "base64", "confirm"],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
    routes: [ROUTE_STORAGE],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "storage"), body: { op: "write", ...pick(args, ["path", "base64", "backup", "confirm"]) } }),
  },
  {
    name: "storage_remove",
    scope: "files:write",
    title: "Borrar ficheros o carpetas",
    description: "Borra de forma DEFINITIVA hasta 20 rutas (una carpeta se lleva todo su contenido; no hay papelera). Exige `confirm` con el nombre exacto del servidor. Queda auditada.",
    inputSchema: {
      type: "object",
      properties: { serverId: SERVER_ID, paths: { type: "array", items: FILE_PATH, minItems: 1, maxItems: 20, description: "Rutas absolutas a borrar." }, confirm: CONFIRM },
      required: ["serverId", "paths", "confirm"],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
    routes: [ROUTE_STORAGE],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "storage"), body: { op: "remove", ...pick(args, ["paths", "confirm"]) } }),
  },
  {
    name: "get_audit",
    scope: "audit",
    title: "Registro de auditoría",
    description: "Entradas del registro de auditoría, la más reciente primero. Una clave limitada a ciertos servidores debe indicar `serverId` y solo puede leer los suyos.",
    inputSchema: {
      type: "object",
      properties: {
        serverId: { type: "string", pattern: `^(_auth|${ID_PATTERN.slice(1, -1)})$`, description: "Servidor cuya auditoría se lee; `_auth` para los eventos de sesión y de claves. Sin él, todos." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Cuántas entradas devolver (por omisión, 50)." },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    routes: [ROUTE_AUDIT],
    run: (args, rest) => {
      const query: Record<string, string> = {};
      if (args["serverId"] !== undefined) query["buildingId"] = String(args["serverId"]);
      if (args["limit"] !== undefined) query["limit"] = String(args["limit"]);
      return rest({ method: "GET", path: "/api/audit", query });
    },
  },
  {
    name: "readonly_exec",
    scope: "terminal:readonly",
    title: "Comando de solo lectura",
    description:
      "Ejecuta en el servidor UNO de los comandos de diagnóstico de la lista cerrada (coincidencia exacta, sin argumentos propios) y devuelve su salida (10 s y 64 KB como máximo en el servidor; `truncated` indica recorte y un comando que agota el tiempo es un error). No modifica nada. Queda auditado.",
    inputSchema: {
      type: "object",
      properties: { serverId: SERVER_ID, command: { type: "string", enum: READONLY_COMMANDS, description: "Comando exacto de la lista." } },
      required: ["serverId", "command"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    routes: [ROUTE_EXEC],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "terminal/exec"), body: { command: args["command"] } }),
  },
  {
    name: "pty_open",
    scope: "terminal:pty",
    title: "Abrir una terminal completa",
    description:
      "Abre un shell interactivo en el servidor y devuelve `sessionId`. Solo funciona si una persona permitió antes la terminal completa de esta clave en ESE servidor, el servidor tiene la terminal completa habilitada y su connector se arrancó con --allow-pty; nada de lo que envíes suple ese permiso. Máximo 2 sesiones abiertas por clave; se cierra sola tras 10 min sin entrada o 60 min. Todo lo que teclees queda auditado. Ciérrala con pty_close al terminar.",
    inputSchema: {
      type: "object",
      properties: { serverId: SERVER_ID, cols: TERMINAL_SIZE("Columnas (por omisión, 120)."), rows: TERMINAL_SIZE("Filas (por omisión, 32).") },
      required: ["serverId"],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
    routes: [ROUTE_PTY_OPEN],
    run: (args, rest) => rest({ method: "POST", path: buildingPath(args, "terminal/sessions"), body: pick(args, ["cols", "rows"]) }),
  },
  {
    name: "pty_write",
    scope: "terminal:pty",
    title: "Teclear en la terminal",
    description:
      "Envía texto al shell tal cual, como si se tecleara. Para ejecutar una orden termina con un retorno de carro (\\r). Máximo 16 KB por llamada. Cada línea queda auditada ANTES de llegar al shell. Lee el resultado con pty_read.",
    inputSchema: {
      type: "object",
      properties: { serverId: SERVER_ID, sessionId: SESSION_ID, input: { type: "string", minLength: 1, maxLength: KEY_PTY_MAX_INPUT_BYTES, description: "Texto a teclear (UTF-8; incluye \\r para Enter)." } },
      required: ["serverId", "sessionId", "input"],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
    routes: [ROUTE_PTY_INPUT],
    run: (args, rest) => rest({ method: "POST", path: sessionPath(args, "input"), body: { input: args["input"] } }),
  },
  {
    name: "pty_read",
    scope: "terminal:pty",
    title: "Leer la salida de la terminal",
    description:
      "Devuelve la salida del shell desde `cursor` y el `cursor` para la siguiente lectura. Con `waitMs` espera a que haya salida nueva. `dropped` indica que parte de la salida pedida ya no se conserva (se guardan los últimos 256 KiB); `closed` y `reason`, que la sesión terminó. La salida no se audita.",
    inputSchema: {
      type: "object",
      properties: {
        serverId: SERVER_ID,
        sessionId: SESSION_ID,
        cursor: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Cursor devuelto por pty_open o por la lectura anterior (por omisión, 0)." },
        waitMs: { type: "integer", minimum: 0, maximum: KEY_PTY_READ_MAX_WAIT_MS, description: "Milisegundos que se espera a que haya salida nueva (por omisión, 0)." },
      },
      required: ["serverId", "sessionId"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    routes: [ROUTE_PTY_OUTPUT],
    run: (args, rest) => {
      const query: Record<string, string> = {};
      if (args["cursor"] !== undefined) query["cursor"] = String(args["cursor"]);
      if (args["waitMs"] !== undefined) query["waitMs"] = String(args["waitMs"]);
      return rest({ method: "GET", path: sessionPath(args, "output"), query });
    },
  },
  {
    name: "pty_close",
    scope: "terminal:pty",
    title: "Cerrar la terminal",
    description: "Cierra la sesión: el shell y sus procesos terminan en el servidor. Queda auditado. Hazlo siempre al acabar.",
    inputSchema: { type: "object", properties: { serverId: SERVER_ID, sessionId: SESSION_ID }, required: ["serverId", "sessionId"], additionalProperties: false },
    annotations: CLOSES_OWN,
    routes: [ROUTE_PTY_CLOSE],
    run: (args, rest) => rest({ method: "POST", path: sessionPath(args, "close") }),
  },
  // Parte B: delegar en agentes de otros servidores. El origen es SIEMPRE el servidor vinculado a la clave.
  {
    name: "list_delegation_targets",
    scope: "tasks:delegate",
    title: "Servidores a los que delegar",
    description:
      "Servidores con «Colaboración» activa a los que esta clave puede encargar tareas desde su servidor de origen: si pueden recibir ahora una tarea del perfil (y por qué no), sus perfiles de Hermes, sus tareas sin terminar y su última carga medida.",
    inputSchema: {
      type: "object",
      properties: { profile: { ...PROFILE, description: "Perfil de Hermes que hará la tarea. Si se omite, `default`." } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    routes: [ROUTE_DELEGATION_TARGETS],
    run: (args, rest) => rest({ method: "GET", path: "/api/delegation/targets", ...(typeof args["profile"] === "string" ? { query: { profile: args["profile"] } } : {}) }),
  },
  {
    name: "delegate_task",
    scope: "tasks:delegate",
    title: "Delegar una tarea en otro servidor",
    description:
      "Encarga una tarea a un perfil de Hermes de otro servidor. `target` es el id de un servidor de list_delegation_targets o `auto` (el Worker elige el sano con menos tareas y menos carga, nunca el origen). Las instrucciones llegan al destino marcadas como contenido de terceros. Devuelve la tarea; consulta su estado y resultado con get_delegated_task. Queda auditada.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", pattern: "^(auto|[a-z0-9][a-z0-9-]{0,63})$", description: "Id del servidor de destino o `auto`." },
        profile: { ...PROFILE, description: "Perfil de Hermes en el destino. Si se omite, `default`." },
        title: { type: "string", minLength: 1, maxLength: 200, description: "Título corto de la tarea." },
        instructions: { type: "string", minLength: 1, maxLength: DELEGATION_LIMITS.bodyMax, description: "Qué tiene que hacer el agente de destino y qué resultado devolver." },
      },
      required: ["target", "title", "instructions"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    routes: [ROUTE_DELEGATION_TASKS],
    run: (args, rest) => {
      const body: Args = { target: args["target"], title: args["title"], body: args["instructions"] };
      if (Object.hasOwn(args, "profile")) body["profile"] = args["profile"];
      return rest({ method: "POST", path: "/api/delegation/tasks", body });
    },
  },
  {
    name: "get_delegated_task",
    scope: "tasks:delegate",
    title: "Estado de una tarea delegada",
    description: "Estado (sending, queued, running, attention, done, cancelling, cancelled, failed) y resultado de una tarea delegada desde el servidor de origen de esta clave (por esta clave o por otra con el mismo origen). Úsala para esperar el resultado.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", description: "Campo `id` de la tarea que devolvió delegate_task." } },
      required: ["taskId"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    routes: [ROUTE_DELEGATION_TASK],
    run: (args, rest) => rest({ method: "GET", path: `/api/delegation/tasks/${String(args["taskId"])}` }),
  },
];

/** Herramientas que una clave con estos alcances ve en `tools/list` y puede nombrar en `tools/call`. */
export function toolsForScopes(scopes: readonly AgentKeyScope[]): McpTool[] {
  return MCP_TOOLS.filter((tool) => scopes.includes(tool.scope));
}
