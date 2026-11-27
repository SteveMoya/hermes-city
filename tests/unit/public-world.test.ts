// Adaptador PublicWorld → World y validación de lo que llega por la red pública (Fase 4).
import { describe, expect, it } from "vitest";
import type { PublicWorld } from "../../src/lib/protocol";
import { parsePublicMessage, parsePublicWorld, publicToWorld } from "../../src/lib/public-world";

const PUBLIC: PublicWorld = {
  buildings: [
    {
      id: "b-1",
      label: "Servidor 1",
      skin: { facadeColor: "#223344", accentColor: "#aabbcc", timeOfDay: "night", style: "neon" },
      online: true,
      floors: [
        {
          id: "f-1",
          kind: "infra",
          position: 0,
          capacity: 4,
          agents: [{ id: "a-1", sprite: { pack: "office-worker", palette: "cobalt" }, state: "working" }],
        },
      ],
    },
    { id: "b-2", label: "Servidor 2", skin: { facadeColor: "#112233", accentColor: "#ddeeff", timeOfDay: "day" }, online: false, floors: [] },
  ],
};

describe("publicToWorld", () => {
  it("rellena el mundo con marcadores neutros: nada sensible ni inventado", () => {
    const world = publicToWorld(PUBLIC);
    const [first, second] = world.buildings;
    expect(world.buildings).toHaveLength(2);
    expect(first).toMatchObject({ id: "b-1", name: "Servidor 1", host: "", provider: "", region: "", os: "", state: "healthy", metrics: null, connector: null });
    expect(first?.skin).toEqual({ facadeColor: "#223344", accentColor: "#aabbcc", timeOfDay: "night", style: "neon" });
    expect(second?.state).toBe("offline");
    // Sin estilo en la entrada, el skin no lleva la clave (exactOptionalPropertyTypes).
    expect(second && "style" in second.skin).toBe(false);
    const agent = first?.floors[0]?.agents[0];
    expect(agent).toMatchObject({ id: "a-1", name: "", role: "", model: "", task: null, tokensToday: 0, state: "working", sprite: { pack: "office-worker", palette: "cobalt" } });
    expect(first?.floors[0]).toMatchObject({ id: "f-1", kind: "infra", position: 0, capacity: 4 });
  });

  it("asigna posiciones distintas para que la escena no apile edificios", () => {
    const world = publicToWorld(PUBLIC);
    const [a, b] = world.buildings;
    expect(a && b && (a.position.x !== b.position.x || a.position.z !== b.position.z)).toBe(true);
  });

  it("no filtra ningún campo de datos: el JSON del mundo no contiene hostnames ni latidos", () => {
    const json = JSON.stringify(publicToWorld(PUBLIC));
    expect(json).not.toMatch(/hostname|lastHeartbeat/);
  });
});

describe("parsePublicWorld", () => {
  it("acepta el contrato y descarta campos extra (lista blanca también en el cliente)", () => {
    const dirty = structuredClone(PUBLIC) as unknown as { buildings: Array<Record<string, unknown>> };
    const first = dirty.buildings[0];
    if (first) {
      first["name"] = "dokploy-01";
      first["host"] = "10.0.0.1";
    }
    const parsed = parsePublicWorld(dirty);
    expect(parsed).toEqual(PUBLIC);
    expect(JSON.stringify(parsed)).not.toContain("dokploy");
  });

  it("rechaza formas inválidas", () => {
    expect(parsePublicWorld(null)).toBeNull();
    expect(parsePublicWorld({})).toBeNull();
    expect(parsePublicWorld({ buildings: [{ id: "x" }] })).toBeNull();
    const badState = structuredClone(PUBLIC) as unknown as { buildings: Array<{ floors: Array<{ agents: Array<{ state: string }> }> }> };
    const agent = badState.buildings[0]?.floors[0]?.agents[0];
    if (agent) agent.state = "error";
    expect(parsePublicWorld(badState)).toBeNull();
  });
});

describe("parsePublicMessage", () => {
  it("public.snapshot válido → mensaje; pong → pong; otro tipo → null", () => {
    expect(parsePublicMessage({ type: "public.snapshot", world: PUBLIC })).toEqual({ type: "public.snapshot", world: PUBLIC });
    expect(parsePublicMessage({ type: "pong", at: "2026-11-26T12:00:00.000Z" })).toMatchObject({ type: "pong" });
    expect(parsePublicMessage({ type: "snapshot", world: PUBLIC })).toBeNull();
    expect(parsePublicMessage({ type: "public.snapshot", world: {} })).toBeNull();
  });
});
