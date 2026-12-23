// API y WebSockets simulados para las pruebas E2E de la Fase 4: no hace falta Worker.
// Guarda todo lo que el navegador pide (rutas y cuerpos) para comprobar qué toca cada rol.
import type { Page, Route, WebSocketRoute } from "@playwright/test";
import type { PermissionsUpdateRequest, ReinstallRequest, ActionRecord, AppNotification, CrowdSecState, ServerAdminBundle, ServerSettings, StorageAudit, StorageEntry, StorageListing, StorageRequest } from "../../../src/lib/admin-protocol";
import type { AuditEntry } from "../../../src/lib/protocol";
import { checkTaskRequest, isTerminalTask, type AgentRuntime, type AgentTask } from "../../../src/lib/tasks-protocol";
import type { MonitoredMetrics } from "../../../src/lib/types";

const AT = "2026-11-26T12:00:00.000Z";

export interface MockBuilding {
  id: string;
  name: string;
  host: string;
  provider: string;
  state: "healthy" | "offline";
  style?: string;
  /** Colores e iluminación guardados por PATCH; sin ellos el mundo sirve los de fábrica. */
  skin?: MockSkin;
  floors: Array<{ id: string; name: string; kind: string; position: number }>;
  /** `version` es opcional: sin ella el mundo sirve «0.4.0»; con `null`, el connector no la declara. */
  connector: { id: string; status: "online" | "pending" | "offline" | "revoked"; version?: string | null; terminalEnabled?: boolean } | null;
  /** Agentes descubiertos por el connector (`source: "hermes"`), en el segundo piso (o el primero si solo hay uno). */
  agents?: MockAgent[];
  /** Última medición del latido (con `gpu`/`net` si el connector es v0.11.0); sin ella, `null`. */
  metrics?: MonitoredMetrics | null;
}

/** Agente descubierto por el connector, como lo sirve el Worker. */
export interface MockAgent {
  id: string;
  name: string;
  role: string;
  runtime: AgentRuntime;
  state: "working" | "thinking" | "idle" | "error" | "offline";
  model: string;
  task: string | null;
}

export interface MockSkin {
  facadeColor: string;
  accentColor: string;
  timeOfDay: "day" | "night";
}

export interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

export interface MockApi {
  buildings: MockBuilding[];
  authed: boolean;
  requests: Recorded[];
  sockets: Array<{ path: string; ws: WebSocketRoute }>;
  /** Credenciales aceptadas por el login simulado. */
  credentials: { username: string; password: string };
  /** Respuestas forzadas del login (p. ej. 429), consumidas en orden. */
  loginOverrides: Array<{ status: number; retryAfter?: string }>;
  /** El servidor sirve una copia local porque D1 no responde (aviso de modo limitado). */
  storageLimited: boolean;
  pushToAdminSockets: (message: unknown) => void;
  /** Fase 5: estado simulado de administración por servidor y notificaciones. */
  admin: MockAdmin;
  /** Fase 7: canal de almacenamiento simulado (auditoría, explorador, editor). */
  storage: MockStorage;
  /**
   * Tareas a agentes por id de edificio, las más recientes primero. Cada GET avanza una consulta:
   * «Enviando» pasa a «En cola» y «Cancelando…» a «Cancelada», como cuando confirma el connector.
   */
  tasks: Map<string, AgentTask[]>;
  /** Interruptor «Colaboración» por id de edificio (parte B); ausente = apagado. */
  collaboration: Map<string, boolean>;
  /** Registro de auditoría que sirve GET /api/audit, filtrado por `buildingId`. */
  auditEntries: AuditEntry[];
}

/** POST /api/buildings/:id/storage simulado: datos plausibles y escrituras que se pueden comprobar. */
export interface MockStorage {
  audit: StorageAudit;
  /** Contenido por ruta absoluta. */
  listings: Map<string, StorageListing>;
  /** Ficheros de texto (o binarios) por ruta absoluta. */
  files: Map<string, { text: string; binary?: boolean }>;
  /** Escrituras aceptadas (`confirm` incluido), en orden. */
  writes: Array<{ path: string; confirm: string | null; bytes: number }>;
  /** Rutas borradas por `storage.remove` (para comprobar la petición). */
  removes: string[];
  /** Simula el connector arrancado sin `--allow-files`: todo responde 409. */
  filesDisabled: boolean;
}

/** Contraseña que el simulador acepta al activar permisos. */
export const MOCK_PASSWORD = "clave-de-prueba";

export interface MockAdmin {
  /** Por id de edificio; los no sembrados usan `defaultBundle`. */
  bundles: Map<string, ServerAdminBundle>;
  notifications: AppNotification[];
  /** Acciones aceptadas (para comprobar qué se pidió y con qué `confirm`). */
  actionRequests: Array<{ buildingId: string; body: unknown }>;
  settingsSaved: Array<{ buildingId: string; settings: ServerSettings }>;
  /** Peticiones de cambio de permisos (cuerpo tal cual). */
  permissionRequests: Array<{ buildingId: string; body: PermissionsUpdateRequest }>;
  /** Cuántas consultas devuelven «running» antes de pasar a «ok». */
  runningPolls: number;
}

const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

export function defaultBundle(buildingId: string, over: Partial<ServerAdminBundle> = {}): ServerAdminBundle {
  return {
    buildingId,
    capabilities: { managed: true, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: true, packageManager: "apt", clamav: true },
    settings: { autoUpdate: false, autoUpdateHour: 4 },
    updates: {
      manager: "apt",
      pending: [
        { name: "openssl", from: "3.0.11", to: "3.0.13" },
        { name: "curl", from: "8.5.0", to: "8.6.0" },
        { name: "tzdata", from: null, to: "2026b" },
      ],
      count: 3,
      securityCount: 2,
      rebootRequired: true,
      measuredAt: ago(2 * 60_000),
    },
    security: {
      engine: "clamav",
      available: true,
      lastScan: {
        startedAt: ago(3 * 3600_000 + 120_000),
        finishedAt: ago(3 * 3600_000),
        scannedFiles: 48213,
        infected: [{ path: "/var/tmp/sample/eicar.com", signature: "Eicar-Test-Signature" }],
        paths: ["/var/www", "/var/tmp"],
      },
      measuredAt: ago(3 * 3600_000),
    },
    processes: {
      processes: [
        { pid: 812, name: "node", user: "app", cpuPercent: 42.5, memBytes: 310 * 1024 * 1024, cmd: "node /srv/app/server.js --port 3000" },
        { pid: 301, name: "postgres", user: "postgres", cpuPercent: 7.2, memBytes: 520 * 1024 * 1024, cmd: "postgres: main: writer process" },
        { pid: 95, name: "nginx", user: "www-data", cpuPercent: 0.4, memBytes: 24 * 1024 * 1024, cmd: "nginx: worker process" },
        { pid: 1204, name: "sshd", user: "root", cpuPercent: null, memBytes: 8 * 1024 * 1024, cmd: "sshd: usuario@pts/0" },
      ],
      measuredAt: ago(20_000),
    },
    actions: [
      { id: "act-0", buildingId, action: "updates.check", args: null, status: "ok", requestedAt: ago(2 * 60_000), finishedAt: ago(110_000), summary: "3 paquetes pendientes (2 de seguridad)" },
    ],
    ...over,
  };
}

/**
 * Estado de CrowdSec plausible tras instalar: dos alertas y dos decisiones. IP de documentación
 * (RFC 5737), nunca reales.
 */
export function sampleCrowdSec(over: Partial<CrowdSecState> = {}): CrowdSecState {
  return {
    installed: true,
    version: "v1.6.4",
    alerts: [
      { id: 12, scenario: "crowdsecurity/ssh-bf", sourceIp: "192.0.2.10", sourceCountry: "DO", createdAt: ago(5 * 60_000), eventsCount: 6 },
      { id: 11, scenario: "crowdsecurity/http-probing", sourceIp: "203.0.113.0/24", sourceCountry: null, createdAt: ago(60 * 60_000), eventsCount: 11 },
    ],
    decisions: [
      { id: 501, value: "192.0.2.10", type: "ban", scope: "Ip", duration: "3h59m12s", origin: "crowdsec", scenario: "crowdsecurity/ssh-bf" },
      { id: 502, value: "198.51.100.0/24", type: "captcha", scope: "Range", duration: "23h00m00s", origin: "cscli", scenario: null },
    ],
    measuredAt: ago(30_000),
    ...over,
  };
}

const GIB = 1024 ** 3;
const MIB = 1024 * 1024;

function storageEntry(name: string, path: string, dir: boolean, sizeBytes: number | null, modifiedAt: string | null): StorageEntry {
  return { name, path, dir, sizeBytes, modifiedAt };
}

/** Almacenamiento plausible: un disco de 40 GiB, raíz `/var/www` y un fichero de texto editable. */
export function defaultStorage(): MockStorage {
  const measuredAt = ago(90_000);
  const totalBytes = 40 * GIB;
  const usedBytes = Math.round(31.4 * GIB);
  const audit: StorageAudit = {
    usage: { mount: "/", totalBytes, usedBytes, freeBytes: totalBytes - usedBytes, measuredAt },
    topDirs: [
      { path: "/var/lib/docker", bytes: Math.round(9.4 * GIB) },
      { path: "/var/log", bytes: Math.round(6.1 * GIB) },
      { path: "/srv/app", bytes: Math.round(4.7 * GIB) },
      { path: "/home", bytes: Math.round(2.2 * GIB) },
    ],
    biggestFiles: [
      storageEntry("syslog.1", "/var/log/syslog.1", false, Math.round(1.4 * GIB), ago(5 * 3600_000)),
      storageEntry("media.tar", "/srv/app/media/media.tar", false, Math.round(900 * MIB), ago(26 * 3600_000)),
      storageEntry("journal.log", "/var/log/journal.log", false, Math.round(640 * MIB), ago(2 * 3600_000)),
    ],
    roots: ["/var/www"],
    measuredAt,
  };
  const listings = new Map<string, StorageListing>([
    [
      "/var/www",
      {
        path: "/var/www",
        parent: null,
        measuredAt,
        entries: [
          storageEntry("logs", "/var/www/logs", true, null, ago(3 * 3600_000)),
          storageEntry("static", "/var/www/static", true, null, ago(30 * 60_000)),
          storageEntry("config.yml", "/var/www/config.yml", false, 4096, ago(2 * 3600_000)),
          storageEntry("app.log", "/var/www/app.log", false, 1_258_291, ago(45_000)),
        ],
      },
    ],
    [
      "/var/www/logs",
      {
        path: "/var/www/logs",
        parent: "/var/www",
        measuredAt,
        entries: [
          storageEntry("app.log", "/var/www/logs/app.log", false, 5_242_880, ago(20_000)),
          storageEntry("error.log", "/var/www/logs/error.log", false, 311_296, ago(24 * 3600_000)),
        ],
      },
    ],
    [
      "/var/www/static",
      {
        path: "/var/www/static",
        parent: "/var/www",
        measuredAt,
        entries: [storageEntry("logo.png", "/var/www/static/logo.png", false, 18_432, ago(4 * 3600_000))],
      },
    ],
  ]);
  const files = new Map<string, { text: string; binary?: boolean }>([
    ["/var/www/config.yml", { text: "port: 8080\nworkers: 4\n" }],
    ["/var/www/app.log", { text: "2026-12-06T12:00:00Z GET / 200\n2026-12-06T12:00:01Z GET /static/logo.png 304\n" }],
    ["/var/www/logs/app.log", { text: "2026-12-06T11:58:00Z listening on :8080\n" }],
    ["/var/www/logs/error.log", { text: "" }],
    ["/var/www/static/logo.png", { text: "", binary: true }],
  ]);
  return { audit, listings, files, writes: [], removes: [], filesDisabled: false };
}

/** Copia el tamaño nuevo a la entrada visible en los listados (como el connector tras escribir). */
function touchStorageEntry(storage: MockStorage, path: string, bytes: number, at: string): void {
  for (const listing of storage.listings.values()) {
    const entry = listing.entries.find((e) => e.path === path);
    if (entry) {
      entry.sizeBytes = bytes;
      entry.modifiedAt = at;
    }
  }
}

export function makeNotification(index: number, over: Partial<AppNotification> = {}): AppNotification {
  return {
    id: `n-${index}`,
    buildingId: "srv-1",
    buildingName: "server-1",
    kind: "updates.available",
    severity: "info",
    title: "Actualizaciones disponibles",
    body: "3 paquetes pendientes (2 de seguridad)",
    createdAt: ago(index * 5 * 60_000),
    readAt: null,
    ...over,
  };
}

export function makeBuilding(index: number, overrides: Partial<MockBuilding> = {}): MockBuilding {
  return {
    id: `srv-${index}`,
    name: `server-${index}`,
    host: `10.0.0.${index}`,
    provider: "Hetzner",
    state: "healthy",
    floors: [
      { id: `srv-${index}-f0`, name: "Sala de máquinas", kind: "infra", position: 0 },
      { id: `srv-${index}-f1`, name: "Taller", kind: "workspace", position: 1 },
    ],
    connector: null,
    ...overrides,
  };
}

const FACTORY_SKIN: MockSkin = { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "night" };

/** Skin que sirven los dos mundos: lo guardado por PATCH o, si no hay, el de fábrica. */
function skinOf(b: MockBuilding) {
  return { ...(b.skin ?? FACTORY_SKIN), ...(b.style ? { style: b.style } : {}) };
}

function fullBuilding(b: MockBuilding, index: number) {
  return {
    id: b.id,
    name: b.name,
    host: b.host,
    provider: b.provider,
    region: "eu",
    os: "linux",
    state: b.state,
    skin: skinOf(b),
    position: { x: (index - 1) * 7, z: 0 },
    metrics: b.metrics ?? null,
    connector: b.connector
      ? { id: b.connector.id, status: b.connector.status, version: b.connector.version === undefined ? "0.4.0" : b.connector.version, hostname: b.host, lastHeartbeatAt: AT, terminalEnabled: b.connector.terminalEnabled === true }
      : null,
    floors: b.floors.map((f, i) => ({
      id: f.id,
      name: f.name,
      kind: f.kind,
      position: f.position,
      capacity: 4,
      agents: [
        ...(i === Math.min(1, b.floors.length - 1)
          ? (b.agents ?? []).map((a) => ({ ...a, sprite: { pack: "office-worker", palette: "teal" }, tokensToday: 0, lastSeenAt: AT, source: "hermes" }))
          : []),
        ...(i === 0
          ? [
              {
                id: `${f.id}-a0`,
                name: `agente-${b.name}`,
                role: "ops",
                state: "working",
                model: "hermes-x",
                task: "secreto: revisar discos",
                sprite: { pack: "office-worker", palette: "cobalt" },
                tokensToday: 10,
                lastSeenAt: AT,
                source: "manual",
              },
            ]
          : []),
      ],
    })),
  };
}

function publicBuilding(b: MockBuilding, index: number) {
  return {
    id: `p-${index}`,
    label: `Servidor ${index + 1}`,
    skin: skinOf(b),
    online: b.state !== "offline",
    floors: b.floors.map((f, i) => ({
      id: `p-${index}-${i}`,
      kind: f.kind,
      position: f.position,
      capacity: 4,
      agents: i === 0 ? [{ id: `p-${index}-${i}-a`, sprite: { pack: "office-worker", palette: "cobalt" }, state: "working" }] : [],
    })),
  };
}

function json(route: Route, status: number, body: unknown, headers: Record<string, string> = {}): Promise<void> {
  return route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });
}

export async function installMockApi(page: Page, init: { authed?: boolean; buildings: MockBuilding[] }): Promise<MockApi> {
  const api: MockApi = {
    buildings: init.buildings,
    authed: init.authed ?? false,
    requests: [],
    sockets: [],
    credentials: { username: "steve", password: "pw-ok" },
    loginOverrides: [],
    storageLimited: false,
    admin: { bundles: new Map(), notifications: [], actionRequests: [], settingsSaved: [], permissionRequests: [], runningPolls: 1 },
    storage: defaultStorage(),
    tasks: new Map(),
    collaboration: new Map(),
    auditEntries: [],
    pushToAdminSockets: (message) => {
      for (const s of api.sockets) if (s.path === "/ws/world") s.ws.send(JSON.stringify(message));
    },
  };
  const admin: MockAdmin = { bundles: new Map(), notifications: [], actionRequests: [], settingsSaved: [], permissionRequests: [], runningPolls: 1 };
  api.admin = admin;
  let counter = 100;
  const pollsLeft = new Map<string, number>();
  const bundleOf = (id: string): ServerAdminBundle => {
    let bundle = admin.bundles.get(id);
    if (!bundle) {
      bundle = defaultBundle(id);
      admin.bundles.set(id, bundle);
    }
    return bundle;
  };
  const finish = (bundle: ServerAdminBundle, record: ActionRecord): void => {
    record.status = "ok";
    record.finishedAt = new Date().toISOString();
    const at = record.finishedAt;
    if (record.action === "updates.check" && bundle.updates) {
      bundle.updates = { ...bundle.updates, measuredAt: at };
      record.summary = `${bundle.updates.count} paquetes pendientes`;
    } else if (record.action === "updates.apply" && bundle.updates) {
      bundle.updates = { ...bundle.updates, pending: [], count: 0, securityCount: 0, measuredAt: at };
      record.summary = "Actualizaciones aplicadas";
    } else if (record.action === "av.scan" && bundle.security) {
      bundle.security = { ...bundle.security, measuredAt: at };
      record.summary = "Escaneo terminado";
    } else if (record.action === "proc.list") {
      // Como el connector real: la primera medición llega con la lista, no solo con la hora.
      bundle.processes = bundle.processes
        ? { ...bundle.processes, measuredAt: at }
        : {
            measuredAt: at,
            processes: [
              { pid: 1, name: "systemd", user: "root", cpuPercent: 0.1, memBytes: 12_288, cmd: "/sbin/init" },
              { pid: 812, name: "node", user: "agentscity", cpuPercent: 3.4, memBytes: 92_160, cmd: "node server.js" },
              { pid: 998, name: "postgres", user: "postgres", cpuPercent: 1.2, memBytes: 240_640, cmd: "postgres -D /var/lib/postgresql" },
              { pid: 1204, name: "nginx", user: "www-data", cpuPercent: 0.3, memBytes: 8_192, cmd: "nginx: worker process" },
            ],
          };
      record.summary = "Procesos listados";
    } else if (record.action === "connector.update") record.summary = "connector actualizado a v0.5.0; el servicio se reinicia en 5 s";
    else if (record.action === "reboot") record.summary = "Reinicio programado";
    else if (record.action === "shutdown") record.summary = "Apagando";
    else if (record.action === "cache.clean") {
      // Mismo texto que arma el connector con lo que mide el helper (connector/cache.go).
      const manager = bundle.capabilities.packageManager ?? "apt";
      const dir = manager === "pacman" ? "/var/cache/pacman/pkg" : manager === "dnf" ? "/var/cache/dnf" : "/var/cache/apt/archives";
      record.summary = `Caché de ${manager} liberada: 42 MiB (${dir})`;
    }
    else if (record.action === "proc.signal") record.summary = `Señal ${record.args?.signal ?? "TERM"} enviada al PID ${record.args?.pid ?? 0}`;
    else if (record.action === "crowdsec.install") {
      // Como el connector: reanuncia la capacidad y emite el primer estado.
      bundle.capabilities = { ...bundle.capabilities, crowdsec: true };
      bundle.crowdsec = sampleCrowdSec({ measuredAt: at });
      record.summary = "CrowdSec instalado: CrowdSec instalado (bouncer nftables)";
    } else if (record.action === "crowdsec.refresh") {
      const next = bundle.crowdsec ?? sampleCrowdSec();
      bundle.crowdsec = { ...next, measuredAt: at };
      record.summary = `CrowdSec: ${next.alerts.length} alertas, ${next.decisions.length} decisiones activas`;
    } else if (record.action === "crowdsec.enroll") record.summary = "Instancia inscrita: acéptala en la CrowdSec Console (app.crowdsec.net)";
  };

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    let body: unknown = null;
    const raw = request.postData();
    if (raw) {
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        body = raw;
      }
    }
    api.requests.push({ method, path: url.pathname, body });
    const path = url.pathname;

    if (path === "/api/health") return json(route, 200, { ok: true });
    if (path === "/api/auth/me") {
      return json(route, 200, api.authed ? { authenticated: true, username: "steve", expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() } : { authenticated: false });
    }
    if (path === "/api/auth/login" && method === "POST") {
      const forced = api.loginOverrides.shift();
      if (forced) return json(route, forced.status, { error: "x" }, forced.retryAfter ? { "Retry-After": forced.retryAfter } : {});
      const credentials = body as { username?: string; password?: string } | null;
      if (credentials?.username === api.credentials.username && credentials.password === api.credentials.password) {
        api.authed = true;
        return json(route, 200, { authenticated: true, username: "steve", expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() });
      }
      return json(route, 401, { error: "Credenciales no válidas" });
    }
    if (path === "/api/auth/logout") {
      api.authed = false;
      return route.fulfill({ status: 204 });
    }
    if (path === "/api/public/world") return json(route, 200, { buildings: api.buildings.map(publicBuilding) });
    if (!api.authed) return json(route, 401, { error: "No autorizado" });

    if (path === "/api/world") {
      return json(route, 200, { id: "w", name: "Mi ciudad", ownerId: "o", buildings: api.buildings.map(fullBuilding), alerts: [], ...(api.storageLimited ? { storageLimited: true } : {}) });
    }
    if (path === "/api/buildings" && method === "POST") {
      const input = body as { name: string; host?: string; provider?: string; skin?: { style?: string } };
      const id = `new-${++counter}`;
      api.buildings.push(makeBuilding(counter, { id, name: input.name, host: input.host ?? "", provider: input.provider ?? "", floors: [], ...(input.skin?.style ? { style: input.skin.style } : {}) }));
      return json(route, 201, { id });
    }
    if (path === "/api/floors" && method === "POST") {
      const input = body as { buildingId: string; name: string; kind: string; position: number };
      const building = api.buildings.find((b) => b.id === input.buildingId);
      const id = `fl-${++counter}`;
      building?.floors.push({ id, name: input.name, kind: input.kind, position: input.position });
      return json(route, 201, { id });
    }
    const del = /^\/api\/buildings\/([^/]+)$/.exec(path);
    if (del && method === "PATCH") {
      // Como el Worker: un skin sin estilo conserva el estilo vigente.
      const building = api.buildings.find((b) => b.id === decodeURIComponent(del[1] ?? ""));
      if (!building) return json(route, 404, { error: "No encontrado" });
      const input = body as { name?: string; host?: string; provider?: string; skin?: MockSkin & { style?: string } } | null;
      if (input?.name !== undefined) building.name = input.name;
      if (input?.host !== undefined) building.host = input.host;
      if (input?.provider !== undefined) building.provider = input.provider;
      if (input?.skin) {
        building.skin = { facadeColor: input.skin.facadeColor, accentColor: input.skin.accentColor, timeOfDay: input.skin.timeOfDay };
        if (input.skin.style) building.style = input.skin.style;
      }
      return json(route, 200, { id: building.id });
    }
    if (del && method === "DELETE") {
      api.buildings = api.buildings.filter((b) => b.id !== decodeURIComponent(del[1] ?? ""));
      return route.fulfill({ status: 204 });
    }
    // --- Fase 5: administración por servidor y notificaciones ---
    const adminGet = /^\/api\/buildings\/([^/]+)\/admin$/.exec(path);
    if (adminGet && method === "GET") {
      const id = decodeURIComponent(adminGet[1] ?? "");
      if (!api.buildings.some((b) => b.id === id)) return json(route, 404, { error: "No encontrado" });
      return json(route, 200, bundleOf(id));
    }
    const actPost = /^\/api\/buildings\/([^/]+)\/actions$/.exec(path);
    if (actPost && method === "POST") {
      const id = decodeURIComponent(actPost[1] ?? "");
      const building = api.buildings.find((b) => b.id === id);
      const input = body as { action?: ActionRecord["action"]; args?: ActionRecord["args"]; confirm?: string } | null;
      admin.actionRequests.push({ buildingId: id, body });
      if (!building || !input?.action) return json(route, 422, { error: "Argumentos no válidos" });
      const bundle = bundleOf(id);
      if (!bundle.capabilities.allowActions || building.connector?.status !== "online") return json(route, 409, { error: "Connector sin conexión o sin acciones" });
      if (bundle.actions.some((a) => a.status === "pending" || a.status === "running")) return json(route, 429, { error: "Hay una acción en curso" });
      if (["updates.apply", "reboot", "shutdown", "proc.signal", "connector.update", "clamav.install", "cache.clean", "crowdsec.install", "crowdsec.enroll"].includes(input.action) && input.confirm !== building.name) {
        return json(route, 422, { error: "El nombre escrito no coincide con el del servidor" });
      }
      // Como el Worker: la clave de inscripción de CrowdSec se guarda y se devuelve redactada.
      const args = input.action === "crowdsec.enroll" && typeof input.args?.key === "string" ? { key: `…${input.args.key.slice(-4)}` } : (input.args ?? null);
      const record: ActionRecord = { id: `act-${++counter}`, buildingId: id, action: input.action, args, status: "pending", requestedAt: new Date().toISOString(), finishedAt: null, summary: null };
      bundle.actions.unshift(record);
      pollsLeft.set(record.id, admin.runningPolls);
      return json(route, 202, { action: record });
    }
    const actGet = /^\/api\/buildings\/([^/]+)\/actions\/([^/]+)$/.exec(path);
    if (actGet && method === "GET") {
      const bundle = bundleOf(decodeURIComponent(actGet[1] ?? ""));
      const record = bundle.actions.find((a) => a.id === decodeURIComponent(actGet[2] ?? ""));
      if (!record) return json(route, 404, { error: "No encontrado" });
      const left = pollsLeft.get(record.id) ?? 0;
      if (record.status === "pending" || record.status === "running") {
        if (left > 0) {
          record.status = "running";
          pollsLeft.set(record.id, left - 1);
        } else finish(bundle, record);
      }
      return json(route, 200, record);
    }
    const permissionsPut = /^\/api\/buildings\/([^/]+)\/permissions$/.exec(path);
    if (permissionsPut && method === "PUT") {
      const id = decodeURIComponent(permissionsPut[1] ?? "");
      const request = body as PermissionsUpdateRequest;
      admin.permissionRequests.push({ buildingId: id, body: request });
      // Como el Worker: la contraseña incorrecta es 403 (un 401 cerraría la sesión del panel).
      if (request.password !== undefined && request.password !== MOCK_PASSWORD) return json(route, 403, { error: "Contraseña incorrecta" });
      const bundle = bundleOf(id);
      bundle.capabilities = { ...bundle.capabilities, ...request.permissions };
      return json(route, 200, { capabilities: bundle.capabilities });
    }
    const reinstallPost = /^\/api\/buildings\/([^/]+)\/reinstall$/.exec(path);
    if (reinstallPost && method === "POST") {
      const id = decodeURIComponent(reinstallPost[1] ?? "");
      const request = body as ReinstallRequest;
      if (request.password !== MOCK_PASSWORD) return json(route, 403, { error: "Contraseña incorrecta" });
      const bundle = bundleOf(id);
      // Como un connector anterior: hasta que no se actualiza, no sabe reinstalarse.
      if (!bundle.actions.some((a) => a.action === "connector.update" && a.status === "ok")) return json(route, 200, { status: "update-required" });
      bundle.capabilities = { ...bundle.capabilities, managed: true };
      return json(route, 200, { status: "restarting" });
    }
    const settingsPut = /^\/api\/buildings\/([^/]+)\/settings$/.exec(path);
    if (settingsPut && method === "PUT") {
      const id = decodeURIComponent(settingsPut[1] ?? "");
      const settings = body as ServerSettings;
      bundleOf(id).settings = settings;
      admin.settingsSaved.push({ buildingId: id, settings });
      return json(route, 200, settings);
    }
    // --- Fase 7: almacenamiento (auditoría, explorador, editor y subida) ---
    const storagePost = /^\/api\/buildings\/([^/]+)\/storage$/.exec(path);
    if (storagePost && method === "POST") {
      const id = decodeURIComponent(storagePost[1] ?? "");
      const building = api.buildings.find((b) => b.id === id);
      const input = body as StorageRequest | null;
      const confirm = (body as { confirm?: unknown } | null)?.confirm;
      if (!building || !input || typeof input.op !== "string") return json(route, 422, { error: "Solicitud de almacenamiento no válida" });
      const store = api.storage;
      if (store.filesDisabled) return json(route, 409, { error: "No hay carpetas abiertas en este servidor: ábrelas en la pestaña «Permisos» (o con --allow-files)" });
      if (building.connector?.status !== "online") return json(route, 409, { error: "El connector no está conectado" });

      switch (input.op) {
        case "audit":
          return json(route, 200, { op: "audit", audit: store.audit });
        case "list": {
          const listing = store.listings.get(input.path);
          if (!listing) return json(route, 404, { error: "La carpeta no existe dentro de las rutas permitidas" });
          return json(route, 200, { op: "list", listing });
        }
        case "read": {
          const file = store.files.get(input.path);
          if (!file) return json(route, 404, { error: "El fichero no existe dentro de las rutas permitidas" });
          return json(route, 200, { op: "read", file: { path: input.path, base64: btoa(file.text), sizeBytes: file.text.length } });
        }
        case "text": {
          const file = store.files.get(input.path);
          if (!file) return json(route, 404, { error: "El fichero no existe dentro de las rutas permitidas" });
          const entry = [...store.listings.values()].flatMap((l) => l.entries).find((e) => e.path === input.path);
          return json(route, 200, {
            op: "text",
            text: { path: input.path, text: file.binary ? "" : file.text, sizeBytes: file.text.length, modifiedAt: entry?.modifiedAt ?? null, binary: file.binary === true },
          });
        }
        case "remove": {
          if (typeof confirm !== "string" || confirm !== building.name) return json(route, 422, { error: "Escribe el nombre exacto del servidor para confirmar el borrado" });
          const paths = Array.isArray((input as { paths?: unknown }).paths) ? ((input as { paths: string[] }).paths) : [];
          // Como el connector real: se quitan las entradas borradas y, si era una carpeta, lo que cuelga de ella.
          for (const [listedPath, listing] of [...store.listings]) {
            if (paths.some((removed) => listedPath === removed || listedPath.startsWith(`${removed}/`))) {
              store.listings.delete(listedPath);
              continue;
            }
            listing.entries = listing.entries.filter((entry) => !paths.includes(entry.path));
          }
          for (const one of paths) store.files.delete(one);
          store.removes.push(...paths);
          return json(route, 200, { op: "remove", removed: { removed: paths, removedAt: new Date().toISOString() } });
        }
        case "write": {
          if (typeof confirm !== "string" || confirm !== building.name) return json(route, 422, { error: "Escribe el nombre exacto del servidor para confirmar la escritura" });
          const text = input.base64.length > 0 ? new TextDecoder().decode(Uint8Array.from(atob(input.base64), (c) => c.charCodeAt(0))) : "";
          store.files.set(input.path, { text });
          const at = new Date().toISOString();
          store.writes.push({ path: input.path, confirm, bytes: text.length });
          touchStorageEntry(store, input.path, text.length, at);
          const parentPath = input.path.slice(0, input.path.lastIndexOf("/")) || "/";
          const parent = store.listings.get(parentPath);
          const name = input.path.slice(input.path.lastIndexOf("/") + 1);
          if (parent && !parent.entries.some((e) => e.path === input.path)) {
            parent.entries.push(storageEntry(name, input.path, false, text.length, at));
          }
          return json(route, 200, {
            op: "write",
            written: { path: input.path, bytesWritten: text.length, backupPath: input.backup ? `${input.path}.bak` : null, writtenAt: at },
          });
        }
      }
    }
    // --- Tareas a agentes (pestaña «Agentes») ---
    const tasksPath = /^\/api\/buildings\/([^/]+)\/tasks$/.exec(path);
    const cancelPath = /^\/api\/buildings\/([^/]+)\/tasks\/([^/]+)\/cancel$/.exec(path);
    if ((tasksPath || cancelPath) && (method === "GET" || method === "POST")) {
      const id = decodeURIComponent((tasksPath ?? cancelPath)?.[1] ?? "");
      const building = api.buildings.find((b) => b.id === id);
      if (!building) return json(route, 404, { error: "No encontrado" });
      const list = api.tasks.get(id) ?? [];
      api.tasks.set(id, list);
      if (tasksPath && method === "GET") {
        for (const t of list) {
          const next = t.status === "sending" ? "queued" : t.status === "cancelling" ? "cancelled" : null;
          if (next) Object.assign(t, { status: next, updatedAt: new Date().toISOString(), ...(next === "cancelled" ? { finishedAt: new Date().toISOString() } : {}) });
        }
        return json(route, 200, { tasks: list });
      }
      if (building.connector?.status !== "online") return json(route, 409, { error: "El connector de este servidor no está conectado" });
      if (tasksPath) {
        const check = checkTaskRequest(body);
        if (!check.ok) return json(route, 400, { error: check.error });
        if (!bundleOf(id).capabilities.allowTasks) return json(route, 409, { error: "El permiso «Tareas» está apagado en este servidor" });
        const at = new Date().toISOString();
        const created: AgentTask = { id: `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`, buildingId: id, ...check.value, status: "sending", result: null, error: null, kanbanId: null, createdAt: at, updatedAt: at, finishedAt: null, originBuildingId: null };
        list.unshift(created);
        return json(route, 201, { task: created });
      }
      const target = list.find((t) => t.id === decodeURIComponent(cancelPath?.[2] ?? ""));
      if (!target) return json(route, 404, { error: "No encontrado" });
      if (isTerminalTask(target.status)) return json(route, 409, { error: "La tarea ya terminó" });
      Object.assign(target, { status: "cancelling", updatedAt: new Date().toISOString() });
      return json(route, 200, { task: target });
    }
    // --- Interruptor «Colaboración» (parte B) ---
    const collaborationPath = /^\/api\/buildings\/([^/]+)\/collaboration$/.exec(path);
    if (collaborationPath && (method === "GET" || method === "PUT")) {
      const id = decodeURIComponent(collaborationPath[1] ?? "");
      if (!api.buildings.some((b) => b.id === id)) return json(route, 404, { error: "No encontrado" });
      if (method === "PUT") {
        const enabled = (body as { enabled?: unknown } | null)?.enabled;
        if (typeof enabled !== "boolean") return json(route, 400, { error: "enabled es obligatorio y debe ser true o false" });
        api.collaboration.set(id, enabled);
      }
      return json(route, 200, { serverId: id, enabled: api.collaboration.get(id) ?? false });
    }
    if (path === "/api/notifications" && method === "GET") {
      const onlyUnread = url.searchParams.get("unread") === "1";
      const list = admin.notifications.filter((n) => !onlyUnread || n.readAt === null);
      return json(route, 200, { notifications: list, unreadCount: admin.notifications.filter((n) => n.readAt === null).length });
    }
    if (path === "/api/notifications/clear-read" && method === "POST") {
      admin.notifications = admin.notifications.filter((n) => n.readAt === null);
      return json(route, 200, { notifications: admin.notifications, unreadCount: admin.notifications.length });
    }
    if (path === "/api/notifications/read" && method === "POST") {
      const input = body as { ids?: string[]; all?: boolean } | null;
      const at = new Date().toISOString();
      for (const n of admin.notifications) if (n.readAt === null && (input?.all || input?.ids?.includes(n.id))) n.readAt = at;
      return json(route, 200, { notifications: admin.notifications, unreadCount: admin.notifications.filter((n) => n.readAt === null).length });
    }
    if (path === "/api/audit" && method === "GET") {
      const buildingId = url.searchParams.get("buildingId");
      return json(route, 200, { entries: api.auditEntries.filter((entry) => entry.buildingId === buildingId) });
    }
    if (path === "/api/connectors/token" && method === "POST") {
      return json(route, 201, { token: "tok_E2E_123", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), installCommand: "unused" });
    }
    const revokePost = /^\/api\/connectors\/([^/]+)\/revoke$/.exec(path);
    if (revokePost && method === "POST") {
      // Como el Worker: el connector queda revocado y el edificio se queda sin conexión activa.
      const id = decodeURIComponent(revokePost[1] ?? "");
      const owner = api.buildings.find((b) => b.connector?.id === id);
      if (!owner?.connector) return json(route, 404, { error: "No encontrado" });
      owner.connector = { id: owner.connector.id, status: "revoked" };
      return json(route, 200, {
        connector: { id, status: "revoked", version: "0.4.0", hostname: owner.host, lastHeartbeatAt: AT, terminalEnabled: false },
      });
    }
    return json(route, 404, { error: "Ruta no simulada" });
  });

  await page.routeWebSocket(/\/ws\//, (ws) => {
    const path = new URL(ws.url()).pathname;
    api.sockets.push({ path, ws });
    api.requests.push({ method: "WS", path, body: null });
    if (path === "/ws/public") ws.send(JSON.stringify({ type: "public.snapshot", world: { buildings: api.buildings.map(publicBuilding) } }));
    ws.onMessage((message) => {
      if (typeof message === "string" && message.includes("ping")) ws.send(JSON.stringify({ type: "pong", at: AT }));
    });
  });

  return api;
}
