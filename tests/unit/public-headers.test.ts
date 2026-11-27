// Cabeceras de Cloudflare (`public/_headers`): la vista pública es indexable y el sprite lab
// (solo desarrollo) sigue fuera de los buscadores. Los invariantes de seguridad no cambian.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const RAW = readFileSync(new URL("../../public/_headers", import.meta.url), "utf8");

/** Bloques de `_headers`: una ruta seguida de sus cabeceras (separados por línea en blanco). */
function blocks(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of RAW.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (!line.startsWith(" ") && !line.startsWith("\t")) {
      current = trimmed;
      out.set(current, []);
      continue;
    }
    if (current !== null) out.get(current)?.push(trimmed);
  }
  return out;
}

describe("public/_headers", () => {
  it("mantiene las cabeceras de seguridad en todo el sitio", () => {
    const global = blocks().get("/*");
    expect(global).toBeDefined();
    expect(global).toContain("X-Content-Type-Options: nosniff");
    expect(global).toContain("Referrer-Policy: no-referrer");
  });

  it("permite indexar la vista pública (sin X-Robots-Tag global)", () => {
    const global = blocks().get("/*") ?? [];
    expect(global.some((header) => /^x-robots-tag:/i.test(header))).toBe(false);
  });

  it("mantiene el sprite lab fuera de los buscadores", () => {
    for (const path of ["/debug", "/debug/*"]) {
      const block = blocks().get(path) ?? [];
      expect(block, `falta el bloque ${path}`).not.toHaveLength(0);
      expect(block.some((header) => /^x-robots-tag:\s*noindex/i.test(header))).toBe(true);
    }
  });
});
