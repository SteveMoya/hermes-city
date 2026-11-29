// Presets de ciudad para el modo demo (?preset=demo|startup|metropolis). Se derivan del mundo demo
// de la Fase 1 con transformaciones puras: ids nuevos, posiciones propias y packs de sprites.
import type { Agent, Building, BuildingStyle, World } from "../lib/types";
import { demoWorld } from "./demo-world";

export type PresetId = "demo" | "startup" | "metropolis";

export const PRESETS: ReadonlyArray<{ id: PresetId; label: string }> = [
  { id: "demo", label: "Demo (3 servidores)" },
  { id: "startup", label: "Startup (1 servidor)" },
  { id: "metropolis", label: "Metrópolis (6 servidores)" },
];

export const DEFAULT_PRESET_ID: PresetId = "demo";

function clone(source: Building, suffix: string, position: { x: number; z: number }, style: BuildingStyle, pack: string): Building {
  const retag = (agent: Agent): Agent => ({ ...agent, id: `${agent.id}-${suffix}`, sprite: { ...agent.sprite, pack } });
  return {
    ...source,
    id: `${source.id}-${suffix}`,
    name: `${source.name}-${suffix}`,
    position,
    skin: { ...source.skin, style },
    floors: source.floors.map((floor) => ({ ...floor, id: `${floor.id}-${suffix}`, agents: floor.agents.map(retag) })),
  };
}

function byId(id: string): Building {
  const found = demoWorld.buildings.find((b) => b.id === id);
  if (!found) throw new Error(`El mundo demo no tiene el edificio ${id}`);
  return found;
}

export function worldForPreset(id: PresetId): World {
  switch (id) {
    case "startup":
      return { ...demoWorld, id: "demo-startup", name: "Startup City", buildings: [{ ...byId("dokploy-01"), position: { x: 0, z: 0 } }] };
    case "metropolis": {
      const base = demoWorld.buildings;
      return {
        ...demoWorld,
        id: "demo-metropolis",
        name: "Metrópolis",
        buildings: [
          ...base,
          clone(byId("dokploy-01"), "bots", { x: -6.5, z: 6.5 }, "datacenter", "bots"),
          clone(byId("hermes-local"), "critters", { x: 0, z: 6.5 }, "eco", "critters"),
          clone(byId("workers-edge"), "bots", { x: 6.5, z: 6.5 }, "neon", "bots"),
        ],
      };
    }
    default:
      return demoWorld;
  }
}

export function presetFromSearch(search: string): PresetId {
  const value = new URLSearchParams(search).get("preset");
  return PRESETS.find((p) => p.id === value)?.id ?? DEFAULT_PRESET_ID;
}
