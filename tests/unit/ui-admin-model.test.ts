// Lógica pura de la administración de servidores (Fase 4): borrador del asistente, plantillas de
// pisos, comandos de instalación, caducidad de sesión y confirmación de borrado.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DRAFT,
  FLOOR_TEMPLATES,
  buildingPayload,
  SKIN_PALETTES,
  deleteConfirmMatches,
  isHexColor,
  matchSkinPalette,
  floorPayloads,
  installCommands,
  moveFloor,
  sanitizeFileDirs,
  nextFloorPosition,
  sessionExpiry,
  validateServerStep,
} from "../../src/components/admin/model";
import { FLOOR_KINDS } from "../../src/lib/types";

describe("plantillas de pisos", () => {
  it("Completo, Solo infraestructura y Vacío", () => {
    expect(FLOOR_TEMPLATES.map((t) => t.label)).toEqual(["Completo", "Solo infraestructura", "Vacío"]);
    expect(floorPayloads("b-1", "full").map((f) => f.kind)).toEqual([...FLOOR_KINDS]);
    expect(floorPayloads("b-1", "infra")).toEqual([{ buildingId: "b-1", name: "Infraestructura", kind: "infra", position: 0 }]);
    expect(floorPayloads("b-1", "empty")).toEqual([]);
  });

  it("las posiciones son 0..n-1 y consecutivas", () => {
    expect(floorPayloads("b", "full").map((f) => f.position)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});

describe("borrador del asistente", () => {
  it("el paso 1 exige nombre y respeta los máximos del Worker", () => {
    expect(validateServerStep({ ...DEFAULT_DRAFT, name: "  " }, 1)).toBe("Escribe un nombre para el servidor");
    expect(validateServerStep({ ...DEFAULT_DRAFT, name: "x".repeat(65) }, 1)).toBe("El nombre admite hasta 64 caracteres");
    expect(validateServerStep({ ...DEFAULT_DRAFT, name: "ok", host: "h".repeat(256) }, 1)).toBe("El host admite hasta 255 caracteres");
    expect(validateServerStep({ ...DEFAULT_DRAFT, name: "ok", provider: "p".repeat(65) }, 1)).toBe("El proveedor admite hasta 64 caracteres");
    expect(validateServerStep({ ...DEFAULT_DRAFT, name: "dokploy-02" }, 1)).toBeNull();
  });

  it("el paso 2 exige colores #RRGGBB", () => {
    expect(validateServerStep({ ...DEFAULT_DRAFT, name: "a", facadeColor: "red" }, 2)).toBe("El color de fachada debe ser #RRGGBB");
    expect(validateServerStep({ ...DEFAULT_DRAFT, name: "a", accentColor: "#12" }, 2)).toBe("El color de acento debe ser #RRGGBB");
    expect(validateServerStep({ ...DEFAULT_DRAFT, name: "a" }, 2)).toBeNull();
  });

  it("buildingPayload: recorta textos, omite vacíos y solo envía estilo si se eligió", () => {
    const body = buildingPayload({ ...DEFAULT_DRAFT, name: "  srv  ", host: " 10.0.0.1 ", provider: "", style: "neon", timeOfDay: "day" });
    expect(body).toEqual({
      name: "srv",
      host: "10.0.0.1",
      skin: { facadeColor: DEFAULT_DRAFT.facadeColor, accentColor: DEFAULT_DRAFT.accentColor, timeOfDay: "day", style: "neon" },
    });
    const auto = buildingPayload({ ...DEFAULT_DRAFT, name: "a", style: null });
    expect(auto.skin && "style" in auto.skin).toBe(false);
    expect("host" in auto).toBe(false);
  });
});

describe("instalación", () => {
  it("dos comandos: register con origen y token, y run (sin --allow-pty por defecto)", () => {
    const cmd = installCommands("https://agents.city", "tok_123");
    expect(cmd.register).toBe("agents-city-connector register --url 'https://agents.city' --token 'tok_123'");
    expect(cmd.run).toBe("agents-city-connector run");
    expect(cmd.run).not.toContain("--allow-pty");
  });

  it("comando principal: curl | sudo sh con --url y --token; sin opciones extra por defecto", () => {
    const cmd = installCommands("https://agents.city", "tok_123");
    expect(cmd.oneLiner).toBe("curl -fsSL 'https://agents.city/install.sh' | sudo sh -s -- --url 'https://agents.city' --token 'tok_123'");
    expect(cmd.scriptUrl).toBe("https://agents.city/install.sh");
  });

  it("las casillas añaden --allow-pty y --allow-actions al comando principal y a la vía manual", () => {
    const cmd = installCommands("https://agents.city", "tok_123", { allowPty: true, allowActions: true });
    expect(cmd.oneLiner.endsWith("--token 'tok_123' --allow-pty --allow-actions")).toBe(true);
    expect(cmd.register).toBe("agents-city-connector register --url 'https://agents.city' --token 'tok_123' --allow-actions");
    expect(cmd.run).toBe("agents-city-connector run --allow-pty --allow-actions");
    const pty = installCommands("https://agents.city", "tok_123", { allowPty: true });
    expect(pty.oneLiner).toContain("--allow-pty");
    expect(pty.oneLiner).not.toContain("--allow-actions");
  });

  it("el token aparece una sola vez y solo detrás de --token", () => {
    const cmd = installCommands("https://agents.city", "tok_UNIQUE", { allowPty: true, allowActions: true });
    for (const line of [cmd.oneLiner, cmd.register]) {
      expect(line.split("tok_UNIQUE")).toHaveLength(2);
      expect(line).toContain("--token 'tok_UNIQUE'");
    }
    expect(cmd.run).not.toContain("tok_UNIQUE");
    expect(cmd.scriptUrl).not.toContain("tok_UNIQUE");
  });

  it("escapa comillas simples en los valores", () => {
    expect(installCommands("https://a.city", "a'b").register).toContain(`'a'\\''b'`);
    expect(installCommands("https://a.city", "a'b").oneLiner).toContain(`--token 'a'\\''b'`);
    expect(installCommands("https://a.city", "x; reboot").oneLiner).toContain(`--token 'x; reboot'`);
  });
});

describe("caducidad de sesión", () => {
  const expiresAt = "2026-11-26T20:00:00.000Z";
  const at = (iso: string) => Date.parse(iso);
  it("aviso 5 min antes, caducada después, nada antes", () => {
    expect(sessionExpiry(expiresAt, at("2026-11-26T19:00:00.000Z"))).toEqual({ state: "ok", minutesLeft: 60 });
    expect(sessionExpiry(expiresAt, at("2026-11-26T19:55:01.000Z"))).toEqual({ state: "soon", minutesLeft: 5 });
    expect(sessionExpiry(expiresAt, at("2026-11-26T19:59:30.000Z"))).toEqual({ state: "soon", minutesLeft: 1 });
    expect(sessionExpiry(expiresAt, at("2026-11-26T20:00:00.000Z"))).toEqual({ state: "expired", minutesLeft: 0 });
  });
  it("fecha inválida cuenta como sin aviso", () => {
    expect(sessionExpiry("nope", 0).state).toBe("ok");
  });
});

describe("borrado", () => {
  it("exige el nombre exacto (mayúsculas y espacios incluidos)", () => {
    expect(deleteConfirmMatches("dokploy-01", "dokploy-01")).toBe(true);
    expect(deleteConfirmMatches("Dokploy-01", "dokploy-01")).toBe(false);
    expect(deleteConfirmMatches("dokploy-01 ", "dokploy-01")).toBe(false);
    expect(deleteConfirmMatches("", "")).toBe(false);
  });
});

describe("pisos: orden", () => {
  const floors = [
    { id: "a", position: 0 },
    { id: "b", position: 1 },
    { id: "c", position: 2 },
  ];
  it("nextFloorPosition = máximo + 1 (o 0)", () => {
    expect(nextFloorPosition(floors)).toBe(3);
    expect(nextFloorPosition([])).toBe(0);
  });
  it("moveFloor intercambia posiciones con el vecino y devuelve los dos cambios", () => {
    expect(moveFloor(floors, "b", "up")).toEqual([
      { id: "b", position: 2 },
      { id: "c", position: 1 },
    ]);
    expect(moveFloor(floors, "b", "down")).toEqual([
      { id: "b", position: 0 },
      { id: "a", position: 1 },
    ]);
    expect(moveFloor(floors, "c", "up")).toBeNull();
    expect(moveFloor(floors, "a", "down")).toBeNull();
  });
});

describe("paletas de aspecto del edificio", () => {
  it("hay paletas predefinidas con ids únicos y colores #RRGGBB válidos", () => {
    expect(SKIN_PALETTES.length).toBeGreaterThanOrEqual(6);
    expect(new Set(SKIN_PALETTES.map((p) => p.id)).size).toBe(SKIN_PALETTES.length);
    for (const p of SKIN_PALETTES) {
      expect(isHexColor(p.facadeColor)).toBe(true);
      expect(isHexColor(p.accentColor)).toBe(true);
    }
  });

  it("matchSkinPalette reconoce una paleta (sin importar mayúsculas) y devuelve null con colores libres", () => {
    const first = SKIN_PALETTES[0];
    if (!first) throw new Error("sin paletas");
    expect(matchSkinPalette(first.facadeColor.toLowerCase(), first.accentColor)?.id).toBe(first.id);
    expect(matchSkinPalette("#123456", "#654321")).toBeNull();
  });

  it("la paleta por defecto del asistente es una de las predefinidas", () => {
    expect(matchSkinPalette(DEFAULT_DRAFT.facadeColor, DEFAULT_DRAFT.accentColor)).not.toBeNull();
  });
});

describe("comando de instalación con ficheros (Fase 8)", () => {
  it("sin ficheros no aparece ningún flag de almacenamiento", () => {
    const cmd = installCommands("https://agents.city", "tok_1");
    expect(cmd.oneLiner).not.toContain("--allow-files");
  });

  it("carpetas concretas: --allow-files con la lista y --allow-actions implícito", () => {
    const cmd = installCommands("https://agents.city", "tok_1", { allowFiles: ["/var/www", "/srv/app"] });
    expect(cmd.oneLiner.endsWith("--allow-actions --allow-files /var/www,/srv/app")).toBe(true);
    expect(cmd.register).toContain("--allow-files /var/www,/srv/app");
    // La unidad no necesita los flags: se guardan al registrar.
    expect(cmd.run).not.toContain("--allow-files");
  });

  it("todo el sistema usa --allow-files-all y nunca una lista", () => {
    const cmd = installCommands("https://agents.city", "tok_1", { allowFilesAll: true, allowFiles: ["/srv"] });
    expect(cmd.oneLiner).toContain("--allow-files-all");
    expect(cmd.oneLiner).not.toContain("--allow-files ");
    expect(cmd.oneLiner).toContain("--allow-actions");
  });

  it("--allow-files-write solo aparece si hay raíces declaradas", () => {
    const sinRaiz = installCommands("https://agents.city", "tok_1", { allowFilesWrite: true });
    expect(sinRaiz.oneLiner).not.toContain("--allow-files-write");
    const conRaiz = installCommands("https://agents.city", "tok_1", { allowFiles: ["/srv"], allowFilesWrite: true });
    expect(conRaiz.oneLiner.endsWith("--allow-files /srv --allow-files-write")).toBe(true);
    const conTodo = installCommands("https://agents.city", "tok_1", { allowFilesAll: true, allowFilesWrite: true });
    expect(conTodo.oneLiner.endsWith("--allow-files-all --allow-files-write")).toBe(true);
  });

  it("descarta carpetas que no pueden ir en un comando con sudo", () => {
    expect(sanitizeFileDirs([" /srv/app ", "srv/relativa", "/", "/srv/../etc", "/srv/ap p", "/srv/a;b", "/srv/app"])).toEqual(["/srv/app"]);
  });
});
