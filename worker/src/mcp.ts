// Endpoint MCP (fase 10, entrega 2): `POST /mcp`, transporte Streamable HTTP en modo SIN ESTADO y con
// respuesta JSON (sin SSE y sin `Mcp-Session-Id`). JSON-RPC 2.0 a mano: sin dependencias.
//
// Especificación: Model Context Protocol, revisión 2025-11-25 (modelcontextprotocol.io/specification/
// 2025-11-25: basic/transports, basic/lifecycle y server/tools). También se aceptan 2025-06-18 y
// 2025-03-26 en la negociación de `initialize`.
//
// Lo que este módulo NO hace:
// - Autenticar: lo hace `authorize()` (auth.ts) antes de llegar aquí; solo pasa una clave de tipo `mcp`.
// - Autorizar ni ejecutar: cada herramienta se despacha a su ruta REST por la aplicación real
//   (`dispatch`), marcada como interna con `delegateKeyRequest`. Alcances, servidor, validación,
//   auditoría y manejador son los de REST. Una llamada MCP gasta UNA unidad del límite por clave.
import { Hono, type Context, type ExecutionContext } from "hono";
import { delegateKeyRequest, MCP_PATH, type AuthVariables } from "./auth";
import type { Env } from "./env";
import { toolsForScopes, validateAgainstSchema, type McpTool, type RestRequest, type RestResult } from "./mcp-tools";

type AppEnv = { Bindings: Env; Variables: AuthVariables };
type Ctx = Context<AppEnv>;

/** Versiones de protocolo admitidas, la más reciente primero. */
export const MCP_SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const MCP_PROTOCOL_VERSION = MCP_SUPPORTED_VERSIONS[0];
/** Sin cabecera `MCP-Protocol-Version`, la especificación manda asumir esta. */
const ASSUMED_VERSION = "2025-03-26";
/** `structuredContent` existe desde esta revisión. */
const STRUCTURED_CONTENT_SINCE = "2025-06-18";

const SERVER_INFO = { name: "agents-city", title: "agents.city", version: "1.0.0" } as const;
const INSTRUCTIONS =
  "Opera los servidores de agents.city. Empieza con get_world para conocer el id y el nombre de cada servidor. " +
  "Las acciones que modifican algo exigen `confirm` con el nombre exacto del servidor y quedan auditadas. " +
  "Límite: 120 llamadas por minuto y clave (HTTP 429 con Retry-After). " +
  "Terminal: readonly_exec ejecuta un comando de diagnóstico de la lista cerrada; pty_open, pty_write, pty_read y pty_close manejan un shell completo, " +
  "solo en los servidores donde una persona lo permitió para esta clave. Cierra siempre la sesión con pty_close.";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

type RpcId = string | number;

/** Aplicación que atiende las rutas REST: `mcp.ts` no importa `index.ts` (sería un ciclo). */
export type InternalDispatch = (request: Request, env: Env, executionCtx: ExecutionContext | undefined) => Response | Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcError(c: Ctx, id: RpcId | null, code: number, message: string, status: 200 | 400 | 415 = 200): Response {
  return c.json({ jsonrpc: "2.0", id, error: { code, message } }, status);
}

function rpcResult(c: Ctx, id: RpcId, result: unknown): Response {
  return c.json({ jsonrpc: "2.0", id, result });
}

function describeTool(tool: McpTool): Record<string, unknown> {
  return { name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: { title: tool.title, ...tool.annotations } };
}

/** Error de herramienta: resultado MCP con `isError`, para que el modelo lo lea y corrija. */
function toolError(message: string): Record<string, unknown> {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Mensaje de un error REST: solo el `error` que la ruta ya devuelve en español; nunca trazas. */
function restErrorMessage(result: RestResult): string {
  const detail = isRecord(result.body) && typeof result.body["error"] === "string" ? result.body["error"] : "La operación no se pudo completar";
  return `Error ${result.status}: ${detail}`;
}

export function createMcpRoutes(dispatch: InternalDispatch): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  /** Despacha UNA petición REST interna en nombre de la clave que llamó a la herramienta. */
  async function callRest(c: Ctx, spec: RestRequest): Promise<RestResult> {
    const url = new URL(spec.path, new URL(c.req.url).origin);
    for (const [key, value] of Object.entries(spec.query ?? {})) url.searchParams.set(key, value);
    // Petición nueva y limpia: sin Authorization, sin cookies, sin Origin y sin nada del cliente.
    const request =
      spec.body === undefined
        ? new Request(url, { method: spec.method })
        : new Request(url, { method: spec.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(spec.body) });
    delegateKeyRequest(c, request);
    let executionCtx: ExecutionContext | undefined;
    try {
      executionCtx = c.executionCtx;
    } catch {
      executionCtx = undefined;
    }
    const response = await dispatch(request, c.env, executionCtx);
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  }

  async function callTool(c: Ctx, id: RpcId, params: unknown, structured: boolean): Promise<Response> {
    if (!isRecord(params) || typeof params["name"] !== "string") return rpcError(c, id, INVALID_PARAMS, "tools/call exige params {name, arguments}");
    const rawArgs = params["arguments"] ?? {};
    if (!isRecord(rawArgs)) return rpcError(c, id, INVALID_PARAMS, "arguments debe ser un objeto");
    const name = params["name"];
    // Fuera de los alcances de la clave una herramienta no existe: mismo error que una desconocida.
    const tool = toolsForScopes(c.get("keyScopes") ?? []).find((t) => t.name === name);
    if (!tool) return rpcError(c, id, INVALID_PARAMS, "Herramienta desconocida o no permitida para esta clave");
    const problem = validateAgainstSchema(tool.inputSchema, rawArgs);
    if (problem !== null) return rpcResult(c, id, toolError(`Argumentos no válidos: ${problem}`));
    const result = await tool.run(rawArgs, (spec) => callRest(c, spec));
    if (result.status >= 400) return rpcResult(c, id, toolError(restErrorMessage(result)));
    const payload: Record<string, unknown> = { content: [{ type: "text", text: JSON.stringify(result.body) }], isError: false };
    if (structured && isRecord(result.body)) payload["structuredContent"] = result.body;
    return rpcResult(c, id, payload);
  }

  routes.post(MCP_PATH, async (c) => {
    // Defensa en profundidad: aquí solo se llega con una clave `mcp` ya admitida por `authorize()`.
    if (c.get("authKind") !== "key" || c.get("keyKind") !== "mcp") return c.json({ error: "No autenticado" }, 401);

    const versionHeader = c.req.header("MCP-Protocol-Version");
    if (versionHeader !== undefined && !(MCP_SUPPORTED_VERSIONS as readonly string[]).includes(versionHeader)) {
      return rpcError(c, null, INVALID_REQUEST, `Versión de protocolo no admitida. Admitidas: ${MCP_SUPPORTED_VERSIONS.join(", ")}`, 400);
    }
    const structured = (versionHeader ?? ASSUMED_VERSION) >= STRUCTURED_CONTENT_SINCE;

    const type = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") return rpcError(c, null, PARSE_ERROR, "El cuerpo debe ser JSON (Content-Type: application/json)", 415);
    let message: unknown;
    try {
      message = JSON.parse(await c.req.text());
    } catch {
      return rpcError(c, null, PARSE_ERROR, "JSON no válido", 400);
    }
    if (Array.isArray(message)) return rpcError(c, null, INVALID_REQUEST, "Los lotes JSON-RPC no están admitidos: envía un mensaje por petición", 400);
    if (!isRecord(message) || message["jsonrpc"] !== "2.0") return rpcError(c, null, INVALID_REQUEST, "Se esperaba un mensaje JSON-RPC 2.0", 400);

    const hasId = Object.hasOwn(message, "id");
    const rawId = message["id"];
    const method = message["method"];
    if (typeof method !== "string") {
      // Una respuesta del cliente (el servidor nunca le pide nada) se acepta sin cuerpo.
      const isResponse = hasId && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"));
      return isResponse ? c.body(null, 202) : rpcError(c, null, INVALID_REQUEST, "Falta el método", 400);
    }
    // Notificación (sin id): no lleva respuesta. `notifications/initialized` no cambia nada: no hay sesión.
    if (!hasId) return c.body(null, 202);
    if (typeof rawId !== "string" && !(typeof rawId === "number" && Number.isInteger(rawId))) {
      return rpcError(c, null, INVALID_REQUEST, "id debe ser un texto o un número entero", 400);
    }
    const id: RpcId = rawId;
    const params = message["params"];
    if (params !== undefined && !isRecord(params)) return rpcError(c, id, INVALID_REQUEST, "params debe ser un objeto", 400);

    switch (method) {
      case "initialize": {
        const requested = isRecord(params) ? params["protocolVersion"] : undefined;
        // Solo un texto puede ser una versión: cualquier otro tipo (también un objeto hostil) cae a la versión por defecto.
        const protocolVersion = typeof requested === "string" && (MCP_SUPPORTED_VERSIONS as readonly string[]).includes(requested) ? requested : MCP_PROTOCOL_VERSION;
        return rpcResult(c, id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
      }
      case "ping":
        return rpcResult(c, id, {});
      case "tools/list":
        return rpcResult(c, id, { tools: toolsForScopes(c.get("keyScopes") ?? []).map(describeTool) });
      case "tools/call":
        return callTool(c, id, params, structured);
      default:
        return rpcError(c, id, METHOD_NOT_FOUND, "Método no admitido");
    }
  });

  return routes;
}
