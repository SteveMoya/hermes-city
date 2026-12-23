// Búsqueda de texto en las listas del panel (Servidores, Conectores, Claves, Auditoría). Pura y en el cliente:
// sin mayúsculas ni tildes, y cada palabra de la búsqueda tiene que aparecer en algún campo.

/** Minúsculas, sin tildes (NFD + marcas combinantes fuera) y con los espacios colapsados. */
export function normalizeSearch(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

export type SearchField = string | number | null | undefined;

/** ¿Todas las palabras de `query` aparecen en alguno de `fields`? La búsqueda vacía coincide siempre. */
export function matchesQuery(fields: readonly SearchField[], query: string): boolean {
  const terms = normalizeSearch(query).split(" ").filter((t) => t !== "");
  if (terms.length === 0) return true;
  const haystack = fields
    .filter((f): f is string | number => f !== null && f !== undefined)
    .map((f) => normalizeSearch(String(f)))
    .join("\n");
  return terms.every((term) => haystack.includes(term));
}

/** Filtra conservando el orden; `fields` dice en qué campos de cada elemento se busca. */
export function filterByQuery<T>(list: readonly T[], query: string, fields: (item: T) => readonly SearchField[]): T[] {
  return list.filter((item) => matchesQuery(fields(item), query));
}
