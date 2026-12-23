// Búsqueda de texto en las listas del panel (Servidores, Conectores, Claves, Auditoría): sin mayúsculas ni
// tildes, todas las palabras deben aparecer en algún campo, y la búsqueda vacía lo deja todo.
import { describe, expect, it } from "vitest";
import { filterByQuery, matchesQuery, normalizeSearch } from "../../src/lib/text-search";

describe("normalizeSearch", () => {
  it("quita mayúsculas, tildes y espacios de más", () => {
    expect(normalizeSearch("  Auditoría  CÓDIGO ")).toBe("auditoria codigo");
  });
});

describe("matchesQuery", () => {
  const fields = ["dokploy-01", "vps-demo.example", "Hetzner", null, undefined, 42];

  it("la búsqueda vacía o solo de espacios coincide siempre", () => {
    expect(matchesQuery(fields, "")).toBe(true);
    expect(matchesQuery(fields, "   ")).toBe(true);
  });

  it("cada palabra debe aparecer en algún campo, sin importar mayúsculas ni tildes", () => {
    expect(matchesQuery(fields, "DOKPLOY")).toBe(true);
    expect(matchesQuery(fields, "hétzner demo")).toBe(true);
    expect(matchesQuery(fields, "hetzner azure")).toBe(false);
    expect(matchesQuery(fields, "42")).toBe(true);
  });

  it("ignora campos nulos o indefinidos", () => {
    expect(matchesQuery([null, undefined], "x")).toBe(false);
  });
});

describe("filterByQuery", () => {
  it("filtra conservando el orden", () => {
    const list = [{ n: "alfa" }, { n: "beta" }, { n: "alfabeto" }];
    expect(filterByQuery(list, "alfa", (i) => [i.n]).map((i) => i.n)).toEqual(["alfa", "alfabeto"]);
    expect(filterByQuery(list, "", (i) => [i.n])).toHaveLength(3);
  });
});
