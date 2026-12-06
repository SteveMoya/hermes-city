// Alta y autenticación de connectors (IMPLEMENTATION §7 y §8). Lógica PURA sobre una interfaz
// de almacén (ConnectorStore): D1 en producción (connector-db.ts), memoria en las pruebas.
//   - Token de instalación: 32 bytes aleatorios (base64url), válido 10 min, UN solo uso.
//     En D1 solo se guarda su SHA-256; el consumo es atómico (UPDATE … RETURNING).
//   - Secreto del connector: 32 bytes aleatorios; en D1 solo su SHA-256. Se envía una vez.
//   - Un servidor tiene un único connector activo: registrar otro revoca los anteriores.
import { randomToken, sha256Hex } from "./crypto";
import { stripInvisible } from "./text-safety";

export const CONNECTOR_TOKEN_TTL_MS = 10 * 60_000;

/** Credenciales en base64url de 32 bytes = 43 caracteres; se admite un margen razonable. */
const CREDENTIAL = /^[A-Za-z0-9_-]{32,128}$/;

export type ConsumeResult =
  | { status: "ok"; buildingId: string; createdBy: string }
  | { status: "unknown" | "used" | "expired" };

export interface ConnectorFingerprint {
  hostname: string;
  os: string;
  arch: string;
  version: string;
}

export interface NewConnectorRow {
  id: string;
  buildingId: string;
  tokenHash: string;
  secretHash: string;
  fingerprint: ConnectorFingerprint;
  createdAt: string;
}

export interface ConnectorCredentials {
  id: string;
  buildingId: string;
  revokedAt: string | null;
}

export interface ConnectorStore {
  /** Marca el token como usado SOLO si existe, no se usó y no caducó (atómico). */
  consumeToken(tokenHash: string, nowIso: string): Promise<ConsumeResult>;
  insertConnector(row: NewConnectorRow): Promise<void>;
  /** Revoca los demás connectors activos del servidor; devuelve sus ids. */
  revokeOtherConnectors(buildingId: string, exceptId: string, nowIso: string): Promise<string[]>;
  findBySecretHash(secretHash: string): Promise<ConnectorCredentials | null>;
}

// --- Rutas de máquina (sin Cloudflare Access) ---

/**
 * ÚNICAS rutas que no pasan por Cloudflare Access: el connector se autentica con sus propias
 * credenciales (token de un solo uso al registrarse, secreto en el WebSocket). Coincidencia
 * EXACTA de método y ruta. En Cloudflare Access hay que crear una política Bypass SOLO para
 * estas dos rutas (aplicación aparte con ruta /api/connectors/register y /ws/connector).
 */
export const MACHINE_ROUTES: ReadonlyArray<{ readonly method: string; readonly path: string }> = [
  { method: "POST", path: "/api/connectors/register" },
  { method: "GET", path: "/ws/connector" },
];

export function isMachineRoute(method: string, path: string): boolean {
  return MACHINE_ROUTES.some((r) => r.method === method && r.path === path);
}

// --- Tokens de instalación ---

export interface MintedToken {
  token: string;
  tokenHash: string;
  expiresAt: string;
  createdAt: string;
}

export async function mintConnectorToken(now: number, random: () => string = () => randomToken(32)): Promise<MintedToken> {
  const token = random();
  return {
    token,
    tokenHash: await sha256Hex(token),
    expiresAt: new Date(now + CONNECTOR_TOKEN_TTL_MS).toISOString(),
    createdAt: new Date(now).toISOString(),
  };
}

/**
 * Comando listo para copiar en el servidor. Es el instalador, no `register && run`: deja el connector
 * como servicio (usuario propio, unidad systemd), verifica la firma de la Release y reaprovecha un
 * registro viejo. `register && run` exigía el binario ya instalado, fallaba al ejecutarse como root y
 * dejaba un proceso en primer plano que moría con la sesión. El token es de un solo uso (10 min).
 */
export function installCommand(origin: string, token: string): string {
  return `curl -fsSL '${origin}/install.sh' | sudo sh -s -- --url '${origin}' --token '${token}'`;
}

// --- Registro ---

export type RegisterOutcome =
  | {
      ok: true;
      connectorId: string;
      secret: string;
      buildingId: string;
      createdBy: string;
      fingerprint: ConnectorFingerprint;
      revokedConnectorIds: string[];
    }
  | { ok: false; status: 400 | 401 | 410; error: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(obj: Record<string, unknown>, key: string, max: number): string | null {
  const value = obj[key];
  if (typeof value !== "string") return null;
  // Sin caracteres de control ni bidi/anchura cero (A9): estos textos acaban en la UI y en la auditoría.
  const cleaned = stripInvisible(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return cleaned.length > 0 && cleaned.length <= max ? cleaned : null;
}

export function parseRegisterBody(body: unknown): { ok: true; token: string; fingerprint: ConnectorFingerprint } | { ok: false; error: string } {
  if (!isObject(body)) return { ok: false, error: "El cuerpo debe ser un objeto JSON" };
  const token = body["token"];
  if (typeof token !== "string" || !CREDENTIAL.test(token)) return { ok: false, error: "token ausente o con formato inválido" };
  const fp = body["fingerprint"];
  if (!isObject(fp)) return { ok: false, error: "fingerprint es obligatorio" };
  const hostname = field(fp, "hostname", 255);
  const os = field(fp, "os", 64);
  const arch = field(fp, "arch", 32);
  const version = field(fp, "version", 32);
  if (!hostname || !os || !arch || !version) return { ok: false, error: "fingerprint debe incluir hostname, os, arch y version" };
  return { ok: true, token, fingerprint: { hostname, os, arch, version } };
}

export interface RegisterDeps {
  newId: () => string;
  newSecret: () => string;
}

export async function registerConnector(body: unknown, store: ConnectorStore, now: number, deps: RegisterDeps): Promise<RegisterOutcome> {
  const parsed = parseRegisterBody(body);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const nowIso = new Date(now).toISOString();
  const tokenHash = await sha256Hex(parsed.token);
  const consumed = await store.consumeToken(tokenHash, nowIso);
  if (consumed.status !== "ok") {
    if (consumed.status === "unknown") return { ok: false, status: 401, error: "Token de instalación no válido" };
    return { ok: false, status: 410, error: consumed.status === "used" ? "Token de instalación ya usado" : "Token de instalación caducado" };
  }

  const connectorId = deps.newId();
  const secret = deps.newSecret();
  await store.insertConnector({
    id: connectorId,
    buildingId: consumed.buildingId,
    tokenHash,
    secretHash: await sha256Hex(secret),
    fingerprint: parsed.fingerprint,
    createdAt: nowIso,
  });
  const revokedConnectorIds = await store.revokeOtherConnectors(consumed.buildingId, connectorId, nowIso);
  return {
    ok: true,
    connectorId,
    secret,
    buildingId: consumed.buildingId,
    createdBy: consumed.createdBy,
    fingerprint: parsed.fingerprint,
    revokedConnectorIds,
  };
}

// --- Autenticación del WebSocket ---

export type ConnectorAuth = { ok: true; connectorId: string; buildingId: string } | { ok: false; status: 401; error: string };

/** "Authorization: Bearer <secret>" → connector activo, o 401 (ausente, inválido o revocado). */
export async function authenticateConnector(authorization: string | undefined, store: ConnectorStore): Promise<ConnectorAuth> {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec((authorization ?? "").trim());
  const secret = match?.[1];
  if (!secret || !CREDENTIAL.test(secret)) return { ok: false, status: 401, error: "Credenciales del connector ausentes o inválidas" };
  const found = await store.findBySecretHash(await sha256Hex(secret));
  if (!found) return { ok: false, status: 401, error: "Connector desconocido" };
  if (found.revokedAt !== null) return { ok: false, status: 401, error: "Connector revocado" };
  return { ok: true, connectorId: found.id, buildingId: found.buildingId };
}
