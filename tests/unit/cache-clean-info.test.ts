// «Liberar caché» explica en el panel la orden que ejecutará el helper root. Si el helper cambia la
// orden o la ruta de algún gestor y el panel no, el operador confirmaría algo distinto de lo que corre.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CACHE_CLEAN_INFO } from "../../src/components/admin/views/model";

const HELPER = readFileSync(resolve(__dirname, "../../scripts/agents-city-helper.sh"), "utf8");
const cleanCache = HELPER.slice(HELPER.indexOf("cmd_clean_cache() {"), HELPER.indexOf("# --- despacho"));

describe("CACHE_CLEAN_INFO coincide con cmd_clean_cache del helper", () => {
  it("cubre exactamente los gestores que el helper detecta", () => {
    expect(Object.keys(CACHE_CLEAN_INFO).sort()).toEqual(["apt", "dnf", "pacman"]);
  });

  for (const [manager, info] of Object.entries(CACHE_CLEAN_INFO)) {
    it(`${manager}: la orden y la ruta del panel son las del helper`, () => {
      expect(cleanCache).toContain(`manager=${manager}`);
      expect(cleanCache).toContain(`cache=${info.dir}`);
      expect(cleanCache).toContain(info.command);
    });
  }

  it("pacman avisa de que necesita pacman-contrib, como exige el helper", () => {
    expect(cleanCache).toContain("pacman-contrib");
    expect(CACHE_CLEAN_INFO.pacman.note).toContain("pacman-contrib");
  });
});
