// Modelo compartido de agents.city: World → Building → Floor → Agent.
// Refleja el esquema conceptual de docs/PRD.md §9 y el SQL de docs/IMPLEMENTATION.md §4.

import type { AgentRuntime } from "./tasks-protocol";

export const FLOOR_KINDS = [
  "infra",
  "management",
  "marketing",
  "workspace",
  "bar",
  "disco",
  "recreation",
] as const;
export type FloorKind = (typeof FLOOR_KINDS)[number];

export const AGENT_STATES = ["working", "thinking", "idle", "error", "offline"] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export const SERVER_STATES = ["healthy", "warning", "critical", "offline"] as const;
export type ServerState = (typeof SERVER_STATES)[number];

export type TimeOfDay = "day" | "night";

/** Referencia al sprite de un agente: pack + paleta (ver docs/IMPLEMENTATION.md §6). */
export interface SpriteRef {
  pack: string;
  palette: SpritePaletteName;
}

export const SPRITE_PALETTES = [
  "cobalt",
  "ember",
  "moss",
  "violet",
  "amber",
  "rose",
  "teal",
  "slate",
] as const;
export type SpritePaletteName = (typeof SPRITE_PALETTES)[number];

/** Uso de una GPU (connector v0.11.0): `nvidia-smi` o sysfs de AMD/Intel. La memoria solo si se pudo leer. */
export interface GpuUsage {
  name: string;
  util: number; // %
  memUsedBytes?: number;
  memTotalBytes?: number;
}

/** Tráfico de una interfaz de red (connector v0.11.0), en bytes/s entre dos latidos. */
export interface NetInterfaceUsage {
  iface: string;
  rxBytesPerSec: number;
  txBytesPerSec: number;
}

/**
 * Métricas base de un servidor: el contrato de ingesta (`parseMetricsEvent`, /api/ingest/metrics).
 * Toda métrica lleva su hora de medición (regla de oro del PRD).
 */
export interface BuildingMetrics {
  cpu: number; // %
  ram: number; // %
  disk: number; // %
  load: number; // load average 1 min
  uptimeDays: number;
  measuredAt: string; // ISO 8601
}

/**
 * Métricas vivas del servidor tal como las ve el administrador: las base y, desde el connector
 * v0.11.0, `gpu` y `net` opcionales. Van aparte de BuildingMetrics para que la ingesta base (que
 * valida campo a campo con `collect`) no cambie. La proyección pública no copia métricas
 * (worker/src/public-world.ts construye por lista blanca).
 */
export interface MonitoredMetrics extends BuildingMetrics {
  /** Ausente: sin GPU, o connector anterior a v0.11.0. */
  gpu?: GpuUsage[];
  /** Ausente: connector anterior a v0.11.0 o primer latido (todavía sin tasa). */
  net?: NetInterfaceUsage[];
}

export interface Agent {
  id: string;
  name: string;
  role: string;
  state: AgentState;
  model: string;
  task: string | null;
  sprite: SpriteRef;
  tokensToday: number;
  lastSeenAt: string; // ISO 8601
  /** Origen del agente: demo, creado a mano o descubierto por el connector en Hermes. */
  source?: AgentSource;
  /** Programa del agente; solo en los que descubre el connector (`source: "hermes"`). */
  runtime?: AgentRuntime;
}

export type AgentSource = "demo" | "manual" | "hermes";

export interface Floor {
  id: string;
  name: string;
  kind: FloorKind;
  /** Posición explícita (0 = planta baja); no depende del orden de creación. */
  position: number;
  capacity: number;
  agents: Agent[];
}

export interface BuildingSkin {
  facadeColor: string;
  accentColor: string;
  timeOfDay: TimeOfDay;
  /**
   * Estilo arquitectónico del edificio. Opcional: si falta, la escena elige uno estable a partir
   * del id (los vecinos no repiten). El editor de skins de la Fase 4 permitirá fijarlo.
   */
  style?: BuildingStyle;
}

/** Estilos arquitectónicos de los edificios-servidor (misma huella; cambian fachada, remate y detalles). */
export const BUILDING_STYLES = ["glass", "brick", "artdeco", "datacenter", "neon", "eco", "classic"] as const;
export type BuildingStyle = (typeof BUILDING_STYLES)[number];

export const BUILDING_STYLE_LABELS: Record<BuildingStyle, string> = {
  glass: "Torre de cristal",
  brick: "Loft de ladrillo",
  artdeco: "Art déco",
  datacenter: "Centro de datos",
  neon: "Neón",
  eco: "Ecológico",
  classic: "Clásico",
};

export interface Building {
  id: string;
  name: string;
  host: string;
  provider: string;
  region: string;
  os: string;
  state: ServerState;
  skin: BuildingSkin;
  /** Posición en el suelo de la ciudad (unidades de mundo). */
  position: { x: number; z: number };
  /** null = sin telemetría: se muestra así, nunca un número inventado. */
  metrics: MonitoredMetrics | null;
  floors: Floor[];
  /** Connector instalado en el servidor (Fase 3). Ausente o null = sin connector. */
  connector?: ConnectorInfo | null;
  /**
   * Vista pública (Fase 4): el rótulo solo dice «En línea» / «Sin conexión», sin host ni
   * vocabulario de salud. Lo fija únicamente el adaptador de la proyección pública.
   */
  publicView?: true;
}

export const CONNECTOR_STATUSES = ["pending", "online", "offline", "revoked"] as const;
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number];

/** Estado público del connector de un edificio (nunca incluye secretos ni hashes). */
export interface ConnectorInfo {
  id: string;
  status: ConnectorStatus;
  version: string | null;
  hostname: string | null;
  lastHeartbeatAt: string | null; // ISO 8601
  /** Terminal PTY completa habilitada para este servidor (por defecto false: solo lectura). */
  terminalEnabled: boolean;
}

export interface World {
  id: string;
  name: string;
  ownerId: string;
  buildings: Building[];
}

/** Metadatos visibles de cada departamento. */
export interface DepartmentInfo {
  kind: FloorKind;
  label: string;
  color: string; // hex
  description: string;
}

export const DEPARTMENTS: Record<FloorKind, DepartmentInfo> = {
  infra: {
    kind: "infra",
    label: "Infraestructura",
    color: "#38BDF8",
    description: "Planta de máquinas y contenedores: CPU, RAM, disco, uptime.",
  },
  management: {
    kind: "management",
    label: "Management",
    color: "#A78BFA",
    description: "Oficina del manager: agentes supervisores, colas y políticas.",
  },
  marketing: {
    kind: "marketing",
    label: "Marketing",
    color: "#F472B6",
    description: "Campañas y contenido: agentes de SEO, vídeo y blog.",
  },
  workspace: {
    kind: "workspace",
    label: "Workspace",
    color: "#34D399",
    description: "Escritorios de trabajo: agentes de desarrollo y automatización.",
  },
  bar: {
    kind: "bar",
    label: "Bar",
    color: "#FBBF24",
    description: "Descanso: agentes en espera e historial.",
  },
  disco: {
    kind: "disco",
    label: "Discoteca",
    color: "#E879F9",
    description: "Celebración: deploys exitosos y eventos.",
  },
  recreation: {
    kind: "recreation",
    label: "Recreación",
    color: "#86EFAC",
    description: "Salud del sistema: alertas y moral de la ciudad.",
  },
};

export interface StateInfo {
  label: string;
  color: string;
}

export const AGENT_STATE_INFO: Record<AgentState, StateInfo> = {
  working: { label: "Trabajando", color: "#34D399" },
  thinking: { label: "Pensando", color: "#60A5FA" },
  idle: { label: "En espera", color: "#CBD5E1" },
  error: { label: "Error", color: "#F87171" },
  offline: { label: "Offline", color: "#94A3B8" },
};

export const SERVER_STATE_INFO: Record<ServerState, StateInfo> = {
  healthy: { label: "Sano", color: "#34D399" },
  warning: { label: "Aviso", color: "#FBBF24" },
  critical: { label: "Crítico", color: "#F87171" },
  offline: { label: "Offline", color: "#94A3B8" },
};

/** Selección actual del usuario (compartida entre escena e inspector). */
export type Selection =
  | { level: "world" }
  | { level: "building"; buildingId: string }
  | { level: "floor"; buildingId: string; floorId: string }
  | { level: "agent"; buildingId: string; floorId: string; agentId: string };

/**
 * Contrato entre la UI (CityView) y la escena Three.js (src/game/scene.ts).
 * La escena no conoce React: recibe el mundo y notifica selecciones por callback.
 */
export interface CitySceneOptions {
  /** Contenedor donde la escena inserta su <canvas> y observa el tamaño. */
  container: HTMLElement;
  world: World;
  /** Click sobre un elemento del canvas (losa/pared → piso, sprite → agente, rótulo → edificio). */
  onSelect: (selection: Selection) => void;
  reducedMotion: boolean;
  /**
   * false = escena de solo lectura (vista pública): sin picking, sin hover, sin enfoque por click.
   * La cámara (arrastrar, girar, zoom) sigue funcionando. Por defecto true.
   */
  interactive?: boolean;
}

export const DAY_NIGHT_MODES = ["auto", "cycle", "day", "night"] as const;
export type DayNightMode = (typeof DAY_NIGHT_MODES)[number];

export interface CitySceneHandle {
  /**
   * Aplica un mundo actualizado (Fase 2: datos en vivo). Si solo cambian estados/tareas,
   * actualiza en sitio (sprites, balizas); si cambia la estructura, reconstruye la ciudad
   * conservando cámara, zoom y selección cuando el elemento sigue existiendo.
   */
  setWorld: (world: World) => void;
  /** Refleja la selección venida del inspector (volumen translúcido + chip del piso). */
  setSelection: (selection: Selection) => void;
  /** Desplazamiento vertical del encuadre en píxeles CSS (hoja inferior en móvil). */
  setViewportInset: (bottomPx: number) => void;
  setReducedMotion: (reduced: boolean) => void;
  /** Gira la cámara alrededor del centro de la vista (radianes; positivo = antihorario visto desde arriba). */
  rotateBy: (radians: number) => void;
  /** Vuelve a la vista isométrica inicial (ángulo, zoom y encuadre). */
  resetView: () => void;
  /** Ciclo día/noche: "auto" sigue la hora local, "cycle" lo acelera para demo, "day"/"night" lo fijan. */
  setDayNightMode: (mode: DayNightMode) => void;
  dispose: () => void;
}
