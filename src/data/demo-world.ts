// Mundo simulado de la Fase 1: sin backend, sin SSH, sin servidores reales.
// Refleja entornos típicos (VPS con Dokploy, equipo local con Hermes, Workers en el edge); todas las cifras son datos de demostración.
import type { Agent, Building, Floor, World } from "../lib/types";

/** Marca de tiempo relativa al momento de carga, para que "hace X" sea coherente. */
function minutesAgo(minutes: number, now: number = Date.now()): string {
  return new Date(now - minutes * 60_000).toISOString();
}

function agent(data: Omit<Agent, "lastSeenAt"> & { seenMinutesAgo: number }): Agent {
  const { seenMinutesAgo, ...rest } = data;
  return { ...rest, lastSeenAt: minutesAgo(seenMinutesAgo) };
}

const dokploy: Building = {
  id: "dokploy-01",
  name: "dokploy-01",
  host: "vps-demo.example",
  provider: "Hetzner",
  region: "fsn1",
  os: "Ubuntu 24.04",
  state: "warning",
  skin: { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "night" },
  position: { x: -6.5, z: 0 },
  metrics: { cpu: 38, ram: 61, disk: 88, load: 1.42, uptimeDays: 47, measuredAt: minutesAgo(1) },
  floors: [
    {
      id: "dokploy-01-infra",
      name: "Sala de máquinas",
      kind: "infra",
      position: 0,
      capacity: 3,
      agents: [
        agent({
          id: "roxy",
          name: "Roxy",
          role: "IT manager",
          state: "working",
          model: "claude-opus-5",
          task: "Revisando contenedores de Dokploy",
          sprite: { pack: "core", palette: "violet" },
          tokensToday: 182_400,
          seenMinutesAgo: 0,
        }),
        agent({
          id: "disk-watch",
          name: "Disk Watch",
          role: "Monitor de disco",
          state: "error",
          model: "mimo-v2",
          task: "Disco al 88 %: no puede rotar logs",
          sprite: { pack: "core", palette: "ember" },
          tokensToday: 9_800,
          seenMinutesAgo: 22,
        }),
      ],
    },
    {
      id: "dokploy-01-workspace",
      name: "Taller de código",
      kind: "workspace",
      position: 1,
      capacity: 3,
      agents: [
        agent({
          id: "builder",
          name: "Builder",
          role: "Desarrollo",
          state: "working",
          model: "claude-sonnet-5",
          task: "Compilando candidates para Dokploy",
          sprite: { pack: "core", palette: "cobalt" },
          tokensToday: 96_300,
          seenMinutesAgo: 1,
        }),
        agent({
          id: "n8n-runner",
          name: "n8n Runner",
          role: "Automatización",
          state: "thinking",
          model: "gpt-5-mini",
          task: "Planificando el flujo de leads",
          sprite: { pack: "core", palette: "teal" },
          tokensToday: 41_050,
          seenMinutesAgo: 3,
        }),
      ],
    },
    {
      id: "dokploy-01-marketing",
      name: "Agencia",
      kind: "marketing",
      position: 2,
      capacity: 3,
      agents: [
        agent({
          id: "seo-scout",
          name: "SEO Scout",
          role: "SEO / GEO",
          state: "working",
          model: "claude-haiku-5",
          task: "Escaneando sigdotec.com",
          sprite: { pack: "core", palette: "rose" },
          tokensToday: 27_900,
          seenMinutesAgo: 2,
        }),
      ],
    },
    {
      id: "dokploy-01-management",
      name: "Dirección",
      kind: "management",
      position: 3,
      capacity: 2,
      agents: [
        agent({
          id: "planner",
          name: "Planner",
          role: "Supervisor",
          state: "thinking",
          model: "claude-opus-5",
          task: "Priorizando la lista de tareas",
          sprite: { pack: "core", palette: "amber" },
          tokensToday: 63_200,
          seenMinutesAgo: 4,
        }),
      ],
    },
    {
      id: "dokploy-01-bar",
      name: "Bar de la azotea",
      kind: "bar",
      position: 4,
      capacity: 3,
      agents: [
        agent({
          id: "cron-bot",
          name: "Cron Bot",
          role: "Tareas programadas",
          state: "idle",
          model: "mimo-v2",
          task: null,
          sprite: { pack: "core", palette: "slate" },
          tokensToday: 3_100,
          seenMinutesAgo: 18,
        }),
      ],
    },
  ],
};

const hermesLocal: Building = {
  id: "hermes-local",
  name: "hermes-local",
  host: "workstation.local",
  provider: "Equipo local",
  region: "Casa",
  os: "Linux (Arch)",
  state: "healthy",
  skin: { facadeColor: "#3B3657", accentColor: "#F472B6", timeOfDay: "night" },
  position: { x: 0, z: 0 },
  metrics: { cpu: 22, ram: 47, disk: 54, load: 0.86, uptimeDays: 3, measuredAt: minutesAgo(2) },
  floors: [
    {
      id: "hermes-local-marketing",
      name: "Estudio de contenido",
      kind: "marketing",
      position: 0,
      capacity: 3,
      agents: [
        agent({
          id: "video-maker",
          name: "Video Maker",
          role: "Vídeo",
          state: "working",
          model: "gemini-3-pro",
          task: "Renderizando short de agents.city",
          sprite: { pack: "core", palette: "rose" },
          tokensToday: 54_700,
          seenMinutesAgo: 1,
        }),
        agent({
          id: "blog-writer",
          name: "Blog Writer",
          role: "Blog",
          state: "thinking",
          model: "claude-sonnet-5",
          task: "Borrador: Convertí mi infraestructura en un city builder",
          sprite: { pack: "core", palette: "amber" },
          tokensToday: 38_200,
          seenMinutesAgo: 2,
        }),
      ],
    },
    {
      id: "hermes-local-workspace",
      name: "Escritorio de Gentle",
      kind: "workspace",
      position: 1,
      capacity: 3,
      agents: [
        agent({
          id: "gentle",
          name: "Gentle AI",
          role: "Arquitecto",
          state: "working",
          model: "claude-opus-5",
          task: "Construyendo la Fase 1 de agents.city",
          sprite: { pack: "core", palette: "cobalt" },
          tokensToday: 211_000,
          seenMinutesAgo: 0,
        }),
      ],
    },
    {
      id: "hermes-local-recreation",
      name: "Jardín",
      kind: "recreation",
      position: 2,
      capacity: 2,
      agents: [
        agent({
          id: "napper",
          name: "Napper",
          role: "Agente de pruebas",
          state: "offline",
          model: "llama-4-8b",
          task: null,
          sprite: { pack: "core", palette: "moss" },
          tokensToday: 0,
          seenMinutesAgo: 340,
        }),
      ],
    },
  ],
};

const workersEdge: Building = {
  id: "workers-edge",
  name: "workers-edge",
  host: "*.workers.dev",
  provider: "Cloudflare",
  region: "global",
  os: "workerd",
  state: "healthy",
  skin: { facadeColor: "#4A3A2E", accentColor: "#FB923C", timeOfDay: "night" },
  position: { x: 6.5, z: 0 },
  metrics: null,
  floors: [
    {
      id: "workers-edge-infra",
      name: "Borde",
      kind: "infra",
      position: 0,
      capacity: 3,
      agents: [
        agent({
          id: "edge-guard",
          name: "Edge Guard",
          role: "WAF / caché",
          state: "working",
          model: "workers-ai-llama",
          task: "Purgando caché de medallion",
          sprite: { pack: "core", palette: "teal" },
          tokensToday: 12_600,
          seenMinutesAgo: 1,
        }),
      ],
    },
    {
      id: "workers-edge-disco",
      name: "Club de deploys",
      kind: "disco",
      position: 1,
      capacity: 4,
      agents: [
        agent({
          id: "deploy-dj",
          name: "Deploy DJ",
          role: "Celebraciones",
          state: "idle",
          model: "mimo-v2",
          task: "Último deploy: portafolio OK",
          sprite: { pack: "core", palette: "violet" },
          tokensToday: 1_900,
          seenMinutesAgo: 9,
        }),
      ],
    },
  ],
};

export const demoWorld: World = {
  id: "demo",
  name: "Hermes City",
  ownerId: "steve",
  buildings: [dokploy, hermesLocal, workersEdge],
};

// --- Utilidades de lectura compartidas por HUD, inspector y escena ---

export function allFloors(world: World): Floor[] {
  return world.buildings.flatMap((b) => b.floors);
}

export function allAgents(world: World): Agent[] {
  return allFloors(world).flatMap((f) => f.agents);
}

/** Alertas derivadas: servidores no sanos + agentes en error. */
export function countAlerts(world: World): number {
  const servers = world.buildings.filter((b) => b.state === "warning" || b.state === "critical" || b.state === "offline").length;
  const agents = allAgents(world).filter((a) => a.state === "error").length;
  return servers + agents;
}
