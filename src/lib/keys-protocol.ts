// Contrato de las claves de agente (fase 10): claves de API y de MCP con las que un agente opera
// los servidores sin sesión de navegador. Es la ÚNICA fuente de verdad compartida entre el Worker y
// la interfaz. Solo tipos y constantes: sin lógica ni dependencias.
//
// Reglas que este contrato fija (la implementación las prueba):
// - El secreto solo viaja una vez, en la respuesta de alta. El Worker guarda únicamente su SHA-256.
// - Una clave se autentica con `Authorization: Bearer <secreto>`; nunca con cookie.
// - Las rutas de gestión de claves (`KEY_ROUTES`) solo las usa una sesión humana: una clave no
//   puede crear, listar, revocar ni eliminar claves, ni concederse la terminal completa.

/* ------------------------------------------------------------------ */
/* Tipos de clave y alcances                                           */
/* ------------------------------------------------------------------ */

export const AGENT_KEY_KINDS = ["api", "mcp"] as const;
export type AgentKeyKind = (typeof AGENT_KEY_KINDS)[number];

/**
 * Alcances de una clave (lista cerrada). Una ruta sin alcance asignado no es accesible con clave.
 * - `read`: estado del mundo, administración de un servidor, procesos, notificaciones.
 * - `actions`: acciones de servidor y lectura del contenido de archivos.
 * - `files:write`: escribir y borrar archivos (en un host con escritura habilitada equivale a ejecutar código).
 * - `terminal:readonly`: comandos de la lista cerrada de solo lectura.
 * - `terminal:pty`: terminal completa, solo en servidores con concesión humana (`ptyBuildingIds`).
 * - `audit`: lectura del registro de auditoría.
 * - `tasks:delegate`: encargar tareas a agentes de otros servidores con «Colaboración» activa. Exige que la
 *   clave esté vinculada a su servidor de origen (`originBuildingId`), que es el único origen que vale.
 */
export const AGENT_KEY_SCOPES = ["read", "actions", "files:write", "terminal:readonly", "terminal:pty", "audit", "tasks:delegate"] as const;
export type AgentKeyScope = (typeof AGENT_KEY_SCOPES)[number];

export const AGENT_KEY_SCOPE_LABELS: Record<AgentKeyScope, string> = {
  read: "Leer estado",
  actions: "Ejecutar acciones",
  "files:write": "Escribir y borrar archivos",
  "terminal:readonly": "Terminal de solo lectura",
  "terminal:pty": "Terminal completa",
  audit: "Leer auditoría",
  "tasks:delegate": "Delegar tareas a otros servidores",
};

/* ------------------------------------------------------------------ */
/* Formato del secreto                                                 */
/* ------------------------------------------------------------------ */

/** Prefijo del secreto según el tipo: permite reconocer una clave de agente sin consultar D1. */
export const AGENT_KEY_SECRET_PREFIX: Record<AgentKeyKind, string> = { api: "ack_api_", mcp: "ack_mcp_" };

/** Secreto completo: prefijo de tipo + 32 bytes aleatorios en base64url sin relleno (43 caracteres). */
export const AGENT_KEY_SECRET_PATTERN = /^ack_(api|mcp)_[A-Za-z0-9_-]{43}$/;

/** Caracteres iniciales del secreto que se guardan y se muestran para identificar la clave. */
export const AGENT_KEY_DISPLAY_PREFIX_LENGTH = 14;

/* ------------------------------------------------------------------ */
/* Límites                                                             */
/* ------------------------------------------------------------------ */

export const AGENT_KEY_NAME_MAX = 60;
export const AGENT_KEY_DEFAULT_EXPIRY_DAYS = 90;
export const AGENT_KEY_MAX_EXPIRY_DAYS = 365;
/** Caducidad recomendada (no obligatoria) cuando la clave incluye `terminal:pty`. */
export const AGENT_KEY_PTY_RECOMMENDED_EXPIRY_DAYS = 7;
/** Claves vivas (no revocadas ni caducadas) que admite una instalación. */
export const AGENT_KEY_MAX_ACTIVE = 50;
/** Peticiones por minuto que admite una clave antes de responder 429. */
export const AGENT_KEY_RATE_LIMIT_PER_MINUTE = 120;

/* ------------------------------------------------------------------ */
/* Formas REST                                                         */
/* ------------------------------------------------------------------ */

export type AgentKeyStatus = "active" | "expired" | "revoked";

/** Lo que el Worker devuelve de una clave. Nunca incluye el secreto ni su hash. */
export interface AgentKeyInfo {
  id: string;
  name: string;
  kind: AgentKeyKind;
  /** Primeros `AGENT_KEY_DISPLAY_PREFIX_LENGTH` caracteres del secreto. */
  prefix: string;
  scopes: AgentKeyScope[];
  /** `null` = todos los servidores. Restringe acciones y terminal; las lecturas globales no se filtran. */
  buildingIds: string[] | null;
  /** Servidores donde una persona permitió a esta clave la terminal completa. */
  ptyBuildingIds: string[];
  /** Servidor desde el que delega (solo con `tasks:delegate`); `null` si no tiene o si ese servidor se borró. */
  originBuildingId: string | null;
  status: AgentKeyStatus;
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  revokedAt: string | null;
  /** Último uso registrado (con granularidad gruesa para no gastar escrituras); `null` si nunca se usó. */
  lastUsedAt: string | null;
}

/** Cuerpo de `POST /api/keys`. */
export interface AgentKeyCreateRequest {
  name: string;
  kind: AgentKeyKind;
  scopes: AgentKeyScope[];
  buildingIds: string[] | null;
  /** Obligatorio con `tasks:delegate` y prohibido sin él: el servidor desde el que delega la clave. */
  originBuildingId?: string | null;
  /** Entero entre 1 y `AGENT_KEY_MAX_EXPIRY_DAYS`; por omisión `AGENT_KEY_DEFAULT_EXPIRY_DAYS`. */
  expiresInDays?: number;
}

/** Respuesta 201 de `POST /api/keys`: única vez que el secreto sale del Worker. */
export interface AgentKeyCreateResponse {
  key: AgentKeyInfo;
  secret: string;
}

/** Respuesta de `GET /api/keys`. */
export interface AgentKeyListResponse {
  keys: AgentKeyInfo[];
}

/** Cuerpo de `PUT /api/keys/:id/pty/:buildingId`. La clave debe tener el alcance `terminal:pty`. */
export interface AgentKeyPtyGrantRequest {
  enabled: boolean;
}

/** Respuesta de revocar o de cambiar una concesión de terminal: la clave ya actualizada. */
export interface AgentKeyResponse {
  key: AgentKeyInfo;
}

/** Respuesta de `DELETE /api/keys/:id`: el id de la clave eliminada (fila y concesiones borradas). */
export interface AgentKeyDeleteResponse {
  id: string;
}

/**
 * Rutas de gestión. Solo sesión humana (cookie + `X-AC-Client` + Origin, como el resto de
 * mutaciones del panel); con una clave de agente responden 403.
 */
export const KEY_ROUTES = {
  list: "/api/keys",
  create: "/api/keys",
  revoke: (id: string) => `/api/keys/${encodeURIComponent(id)}/revoke`,
  /** Borra la clave (viva o no): deja de autenticar al instante, como una desconocida. */
  delete: (id: string) => `/api/keys/${encodeURIComponent(id)}`,
  ptyGrant: (id: string, buildingId: string) => `/api/keys/${encodeURIComponent(id)}/pty/${encodeURIComponent(buildingId)}`,
} as const;
