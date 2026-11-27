// Proyección PÚBLICA del mundo (Fase 4, IMPLEMENTATION §8). Módulo PURO, sin E/S.
//
// Regla de oro: el resultado se CONSTRUYE campo a campo desde una lista blanca (el contrato
// PublicWorld de src/lib/protocol.ts). Nunca se hace spread de los objetos de origen ni se
// "borra lo sensible": un campo nuevo en Building/Floor/Agent no sale al público por descuido.
//   - ids opacos: primeros 16 hex de HMAC-SHA256(secret, `${tipo}:${idReal}`) (estables, y el
//     tipo evita colisiones entre edificio, piso y agente con el mismo id real);
//   - etiqueta del edificio: "Servidor N" por orden de creación (el del repositorio: created_at,
//     rowid), sin nombres ni hosts;
//   - agentes: thinking → working, error → idle (el público no ve salud ni fallos);
//   - sin nombres, hosts, proveedores, métricas, tareas, modelos, tokens, alertas, marcas de
//     tiempo, posición, información del connector ni ids reales.
import type { PublicAgent, PublicAgentState, PublicBuilding, PublicFloor, PublicWorld, WorldSnapshot } from "../../src/lib/protocol";
import type { AgentState, Building } from "../../src/lib/types";

const encoder = new TextEncoder();
const ID_HEX_CHARS = 16;

export type IdKind = "building" | "floor" | "agent";

const STATE_MAP: Record<AgentState, PublicAgentState> = {
  working: "working",
  thinking: "working",
  idle: "idle",
  error: "idle",
  offline: "offline",
};

/** Cualquier estado desconocido se muestra como "idle" (el valor menos informativo y seguro). */
function publicState(state: AgentState): PublicAgentState {
  return STATE_MAP[state] ?? "idle";
}

async function opaqueId(key: CryptoKey, kind: IdKind, realId: string): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${kind}:${realId}`)));
  let hex = "";
  for (const byte of mac) hex += byte.toString(16).padStart(2, "0");
  return hex.slice(0, ID_HEX_CHARS);
}

async function projectBuilding(source: Building, index: number, key: CryptoKey): Promise<PublicBuilding> {
  const floors: PublicFloor[] = [];
  for (const floor of [...source.floors].sort((a, b) => a.position - b.position)) {
    const agents: PublicAgent[] = [];
    for (const agent of floor.agents) {
      agents.push({
        id: await opaqueId(key, "agent", agent.id),
        sprite: { pack: agent.sprite.pack, palette: agent.sprite.palette },
        state: publicState(agent.state),
      });
    }
    floors.push({
      id: await opaqueId(key, "floor", floor.id),
      kind: floor.kind,
      position: floor.position,
      capacity: floor.capacity,
      agents,
    });
  }
  const skin: PublicBuilding["skin"] = {
    facadeColor: source.skin.facadeColor,
    accentColor: source.skin.accentColor,
    timeOfDay: source.skin.timeOfDay,
  };
  if (source.skin.style !== undefined) skin.style = source.skin.style;
  return {
    id: await opaqueId(key, "building", source.id),
    label: `Servidor ${index + 1}`,
    skin,
    online: source.state !== "offline",
    floors,
  };
}

/** Proyección pública del mundo. `secret` es la clave HMAC de los ids opacos (nunca sale del servidor). */
export async function projectPublicWorld(world: WorldSnapshot, secret: string): Promise<PublicWorld> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const buildings: PublicBuilding[] = [];
  let index = 0;
  for (const building of world.buildings) {
    buildings.push(await projectBuilding(building, index, key));
    index += 1;
  }
  return { buildings };
}
