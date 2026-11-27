// Rótulo de los edificios: en la vista pública solo muestra "En línea" / "Sin conexión" (nunca
// el vocabulario de salud, nombres reales ni host) y la clave de caché distingue ambos modos.
import { describe, expect, it } from "vitest";
import { buildingLabelKey, buildingLabelLines } from "../../src/game/buildings";
import type { Building } from "../../src/lib/types";

function building(patch: Partial<Building> = {}): Building {
  return {
    id: "b1",
    name: "Servidor 1",
    host: "",
    provider: "",
    region: "",
    os: "",
    state: "healthy",
    skin: { facadeColor: "#35435F", accentColor: "#38BDF8", timeOfDay: "day" },
    position: { x: 0, z: 0 },
    metrics: null,
    floors: [],
    ...patch,
  };
}

describe("rótulo del edificio", () => {
  it("modo administrador: nombre, host y estado de salud en texto", () => {
    const lines = buildingLabelLines(building({ name: "dokploy-01", host: "vps-demo.example", state: "warning" }));
    expect(lines.map((l) => l.text)).toEqual(["dokploy-01", "vps-demo.example", "● AVISO"]);
  });

  it("vista pública en línea: solo etiqueta genérica y «EN LÍNEA» (sin línea de host, sin «SANO»)", () => {
    const lines = buildingLabelLines(building({ publicView: true }));
    expect(lines.map((l) => l.text)).toEqual(["Servidor 1", "● EN LÍNEA"]);
  });

  it("vista pública sin conexión: «SIN CONEXIÓN»", () => {
    const lines = buildingLabelLines(building({ publicView: true, state: "offline" }));
    expect(lines.map((l) => l.text)).toEqual(["Servidor 1", "● SIN CONEXIÓN"]);
  });

  it("vista pública: cualquier estado que no sea offline cuenta como en línea (la salud no se revela)", () => {
    for (const state of ["healthy", "warning", "critical"] as const) {
      const text = buildingLabelLines(building({ publicView: true, state })).at(-1)?.text;
      expect(text).toBe("● EN LÍNEA");
    }
  });

  it("la clave de caché cambia con el modo público y con el estado", () => {
    const admin = buildingLabelKey(building());
    const pub = buildingLabelKey(building({ publicView: true }));
    const pubOffline = buildingLabelKey(building({ publicView: true, state: "offline" }));
    expect(new Set([admin, pub, pubOffline]).size).toBe(3);
  });
});
