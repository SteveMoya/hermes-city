// Lógica pura de la vista «Claves»: orden y estado de las filas, etiquetas de caducidad y uso,
// validación del formulario de alta, concesiones de terminal completa y ejemplo de uso.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_DRAFT,
  KEY_SCOPE_HINTS,
  activeKeyCount,
  displayPrefix,
  effectiveStatus,
  expiryLabel,
  hasErrors,
  keyCreateRequest,
  keySearchFields,
  keyServers,
  lastUsedLabel,
  ptyExpiryAboveRecommended,
  ptyGrantRows,
  removeKey,
  replaceKey,
  sortKeys,
  toggleBuilding,
  toggleScope,
  MCP_USAGE_NOTE,
  usageExample,
  validateKeyDraft,
  type KeyDraft,
} from "../../src/components/admin/keys-model";
import { filterByQuery } from "../../src/lib/text-search";
import { AGENT_KEY_MAX_EXPIRY_DAYS, AGENT_KEY_NAME_MAX, AGENT_KEY_SCOPE_LABELS, AGENT_KEY_SCOPES, type AgentKeyInfo } from "../../src/lib/keys-protocol";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();

function key(id: string, over: Partial<AgentKeyInfo> = {}): AgentKeyInfo {
  return {
    id,
    name: `clave-${id}`,
    kind: "api",
    prefix: "ack_api_AAAAAA",
    scopes: ["read"],
    buildingIds: null,
    ptyBuildingIds: [],
    originBuildingId: null,
    status: "active",
    createdAt: iso(-10 * DAY),
    createdBy: "steve",
    expiresAt: iso(80 * DAY),
    revokedAt: null,
    lastUsedAt: null,
    ...over,
  };
}

const BUILDINGS = [
  { id: "srv-1", name: "server-1" },
  { id: "srv-2", name: "server-2" },
  { id: "srv-3", name: "server-3" },
];

function draft(over: Partial<KeyDraft> = {}): KeyDraft {
  return { ...DEFAULT_KEY_DRAFT, name: "agente de despliegue", scopes: ["read"], ...over };
}

describe("estado efectivo y orden de las filas", () => {
  it("una clave activa cuya caducidad ya pasó cuenta como caducada; revocada gana siempre", () => {
    expect(effectiveStatus(key("a"), NOW)).toBe("active");
    expect(effectiveStatus(key("a", { expiresAt: iso(-1000) }), NOW)).toBe("expired");
    expect(effectiveStatus(key("a", { status: "expired" }), NOW)).toBe("expired");
    expect(effectiveStatus(key("a", { status: "revoked", revokedAt: iso(-DAY), expiresAt: iso(-1000) }), NOW)).toBe("revoked");
  });

  it("activas primero (más recientes arriba), luego caducadas y al final revocadas; no muta la entrada", () => {
    const input = [
      key("revoked", { status: "revoked", revokedAt: iso(-DAY), createdAt: iso(-1 * DAY) }),
      key("old-active", { createdAt: iso(-30 * DAY) }),
      key("expired", { status: "expired", expiresAt: iso(-DAY), createdAt: iso(-2 * DAY) }),
      key("new-active", { createdAt: iso(-3 * DAY) }),
      key("stale-active", { expiresAt: iso(-5000), createdAt: iso(-4 * DAY) }),
    ];
    const before = input.map((k) => k.id);
    expect(sortKeys(input, NOW).map((k) => k.id)).toEqual(["new-active", "old-active", "expired", "stale-active", "revoked"]);
    expect(input.map((k) => k.id)).toEqual(before);
  });

  it("cuenta solo las claves vivas y sustituye una fila por su versión nueva sin moverla", () => {
    const list = [key("a"), key("b", { status: "revoked" }), key("c", { expiresAt: iso(-1) })];
    expect(activeKeyCount(list, NOW)).toBe(1);
    const next = replaceKey(list, key("a", { status: "revoked", revokedAt: iso(0) }));
    expect(next.map((k) => `${k.id}:${k.status}`)).toEqual(["a:revoked", "b:revoked", "c:active"]);
    expect(list[0]?.status).toBe("active");
    // Una clave desconocida se añade al principio (recién creada).
    expect(replaceKey(list, key("z")).map((k) => k.id)).toEqual(["z", "a", "b", "c"]);
  });
});

describe("etiquetas", () => {
  it("el prefijo visible va seguido de puntos suspensivos", () => {
    expect(displayPrefix("ack_api_AAAAAA")).toBe("ack_api_AAAAAA…");
  });

  it("caducidad relativa: días, horas, hoy y ya caducada", () => {
    expect(expiryLabel(iso(80 * DAY), NOW)).toBe("en 80 días");
    expect(expiryLabel(iso(1.4 * DAY), NOW)).toBe("en 1 día");
    expect(expiryLabel(iso(5 * 3_600_000), NOW)).toBe("en 5 h");
    expect(expiryLabel(iso(20 * 60_000), NOW)).toBe("en menos de 1 h");
    expect(expiryLabel(iso(-3 * DAY), NOW)).toBe("hace 3 días");
    expect(expiryLabel(iso(-2 * 3_600_000), NOW)).toBe("hace 2 h");
    expect(expiryLabel("no-es-fecha", NOW)).toBe("fecha desconocida");
  });

  it("último uso: «Nunca» si no hay registro; si lo hay, relativo", () => {
    expect(lastUsedLabel(null, NOW)).toBe("Nunca");
    expect(lastUsedLabel(iso(-3 * 3_600_000), NOW)).toBe("hace 3 h");
  });

  it("servidores: «Todos» sin restricción; con ella, sus nombres y los que ya no existen marcados", () => {
    expect(keyServers(key("a"), BUILDINGS)).toEqual({ all: true, items: [] });
    expect(keyServers(key("a", { buildingIds: ["srv-2", "gone"] }), BUILDINGS)).toEqual({
      all: false,
      items: [
        { buildingId: "srv-2", name: "server-2", known: true },
        { buildingId: "gone", name: "gone", known: false },
      ],
    });
  });
});

describe("formulario de alta", () => {
  it("el alcance de escritura de archivos va tras `actions`, con su etiqueta y un aviso de que equivale a ejecutar código", () => {
    expect(AGENT_KEY_SCOPES.indexOf("files:write")).toBe(AGENT_KEY_SCOPES.indexOf("actions") + 1);
    expect(AGENT_KEY_SCOPE_LABELS["files:write"]).toBe("Escribir y borrar archivos");
    expect(KEY_SCOPE_HINTS["files:write"]).toBe("Permite modificar archivos del servidor; en hosts con escritura habilitada equivale a ejecutar código.");
    expect(KEY_SCOPE_HINTS.actions).not.toMatch(/almacenamiento|escrib/i);
    expect(toggleScope(["audit", "files:write"], "read")).toEqual(["read", "files:write", "audit"]);
  });

  it("el borrador inicial propone tipo API, todos los servidores y la caducidad por defecto del contrato", () => {
    expect(DEFAULT_KEY_DRAFT).toEqual({ name: "", kind: "api", scopes: [], allServers: true, buildingIds: [], originBuildingId: "", expiryDays: "90" });
  });

  it("un borrador válido no tiene errores y produce el cuerpo del contrato", () => {
    const valid = draft({ name: "  agente de despliegue  ", scopes: ["actions", "read"], expiryDays: " 30 " });
    expect(validateKeyDraft(valid, ["srv-1"])).toEqual({});
    expect(hasErrors(validateKeyDraft(valid, ["srv-1"]))).toBe(false);
    // Nombre recortado, alcances en el orden del contrato, `null` = todos los servidores.
    expect(keyCreateRequest(valid)).toEqual({ name: "agente de despliegue", kind: "api", scopes: ["read", "actions"], buildingIds: null, expiresInDays: 30 });
  });

  it("exige nombre y respeta su máximo", () => {
    expect(validateKeyDraft(draft({ name: "   " }), []).name).toBe("Escribe un nombre para reconocer la clave.");
    expect(validateKeyDraft(draft({ name: "x".repeat(AGENT_KEY_NAME_MAX) }), []).name).toBeUndefined();
    expect(validateKeyDraft(draft({ name: "x".repeat(AGENT_KEY_NAME_MAX + 1) }), []).name).toBe(`El nombre admite como máximo ${AGENT_KEY_NAME_MAX} caracteres.`);
  });

  it("exige al menos un alcance", () => {
    expect(validateKeyDraft(draft({ scopes: [] }), []).scopes).toBe("Marca al menos un alcance.");
  });

  it("con selección de servidores exige al menos uno que exista", () => {
    expect(validateKeyDraft(draft({ allServers: false, buildingIds: [] }), ["srv-1"]).servers).toBe("Selecciona al menos un servidor o elige «Todos».");
    expect(validateKeyDraft(draft({ allServers: false, buildingIds: ["gone"] }), ["srv-1"]).servers).toBe("Selecciona al menos un servidor o elige «Todos».");
    const ok = draft({ allServers: false, buildingIds: ["srv-2", "gone", "srv-1"] });
    expect(validateKeyDraft(ok, ["srv-1", "srv-2"]).servers).toBeUndefined();
    // Solo viajan los servidores que existen, en el orden de la lista.
    expect(keyCreateRequest(ok, ["srv-1", "srv-2"]).buildingIds).toEqual(["srv-1", "srv-2"]);
    // Con «Todos», una selección anterior no viaja.
    expect(keyCreateRequest(draft({ allServers: true, buildingIds: ["srv-1"] }), ["srv-1"]).buildingIds).toBeNull();
  });

  it("la caducidad es un entero de días entre 1 y el máximo del contrato", () => {
    const message = `Indica un número entero de días entre 1 y ${AGENT_KEY_MAX_EXPIRY_DAYS}.`;
    for (const bad of ["", "0", "-3", "1.5", "abc", "7d", String(AGENT_KEY_MAX_EXPIRY_DAYS + 1)]) {
      expect(validateKeyDraft(draft({ expiryDays: bad }), []).expiry, bad).toBe(message);
    }
    for (const good of ["1", "90", String(AGENT_KEY_MAX_EXPIRY_DAYS)]) {
      expect(validateKeyDraft(draft({ expiryDays: good }), []).expiry, good).toBeUndefined();
    }
  });

  it("marcar y desmarcar alcances conserva el orden del contrato", () => {
    expect(toggleScope(["audit"], "read")).toEqual(["read", "audit"]);
    expect(toggleScope(["read", "audit"], "terminal:pty")).toEqual(["read", "terminal:pty", "audit"]);
    expect(toggleScope(["read", "audit"], "read")).toEqual(["audit"]);
  });

  it("marcar y desmarcar servidores", () => {
    expect(toggleBuilding(["srv-1"], "srv-2")).toEqual(["srv-1", "srv-2"]);
    expect(toggleBuilding(["srv-1", "srv-2"], "srv-1")).toEqual(["srv-2"]);
  });

  it("avisa de la caducidad solo con terminal completa y por encima de lo recomendado", () => {
    expect(ptyExpiryAboveRecommended(draft({ scopes: ["terminal:pty"], expiryDays: "90" }))).toBe(true);
    expect(ptyExpiryAboveRecommended(draft({ scopes: ["terminal:pty"], expiryDays: "7" }))).toBe(false);
    expect(ptyExpiryAboveRecommended(draft({ scopes: ["read"], expiryDays: "90" }))).toBe(false);
    // Una caducidad inválida ya tiene su propio error: no se duplica el aviso.
    expect(ptyExpiryAboveRecommended(draft({ scopes: ["terminal:pty"], expiryDays: "abc" }))).toBe(false);
  });
});

describe("terminal completa por servidor", () => {
  it("sin el alcance `terminal:pty` no hay sección", () => {
    expect(ptyGrantRows(key("a", { scopes: ["read", "terminal:readonly"] }), BUILDINGS, NOW)).toBeNull();
  });

  it("una clave revocada o caducada no ofrece concesiones", () => {
    expect(ptyGrantRows(key("a", { scopes: ["terminal:pty"], status: "revoked" }), BUILDINGS, NOW)).toBeNull();
    expect(ptyGrantRows(key("a", { scopes: ["terminal:pty"], expiresAt: iso(-1) }), BUILDINGS, NOW)).toBeNull();
  });

  it("sin restricción lista todos los servidores con su concesión", () => {
    const rows = ptyGrantRows(key("a", { scopes: ["terminal:pty"], ptyBuildingIds: ["srv-2"] }), BUILDINGS, NOW);
    expect(rows).toEqual([
      { buildingId: "srv-1", name: "server-1", granted: false },
      { buildingId: "srv-2", name: "server-2", granted: true },
      { buildingId: "srv-3", name: "server-3", granted: false },
    ]);
  });

  it("con restricción lista solo sus servidores que siguen existiendo", () => {
    const rows = ptyGrantRows(key("a", { scopes: ["terminal:pty"], buildingIds: ["srv-3", "gone", "srv-1"], ptyBuildingIds: ["srv-3"] }), BUILDINGS, NOW);
    expect(rows).toEqual([
      { buildingId: "srv-1", name: "server-1", granted: false },
      { buildingId: "srv-3", name: "server-3", granted: true },
    ]);
  });
});

describe("ejemplo de uso", () => {
  it("API: curl con Bearer en una variable de entorno, nunca con el secreto incrustado", () => {
    const example = usageExample("api", "https://panel.example.com/", ["read"]);
    expect(example.title).toBe("Ejemplo con curl");
    expect(example.code).toBe('export AGENTS_CITY_KEY="<pega aquí la clave>"\ncurl -H "Authorization: Bearer $AGENTS_CITY_KEY" https://panel.example.com/api/world');
    expect(example.note).toBeNull();
  });

  it("API sin el alcance de lectura: el ejemplo avisa de que esa ruta lo exige", () => {
    expect(usageExample("api", "https://panel.example.com", ["actions"]).note).toBe("Este ejemplo lee el estado del mundo, que exige el alcance «Leer estado».");
  });

  it("MCP: bloque de configuración HTTP con la URL /mcp y nota de conexión real", () => {
    const example = usageExample("mcp", "https://panel.example.com", ["read"]);
    expect(example.title).toBe("Configuración del servidor MCP");
    expect(JSON.parse(example.code)).toEqual({
      mcpServers: { "agents-city": { type: "http", url: "https://panel.example.com/mcp", headers: { Authorization: "Bearer <pega aquí la clave>" } } },
    });
    expect(example.note).toBe(MCP_USAGE_NOTE);
    expect(example.note).not.toContain("siguiente entrega");
  });
});

describe("búsqueda y borrado en la lista", () => {
  it("busca por nombre, prefijo, tipo, alcances, estado, servidores y creador", () => {
    const a = key("a", { name: "despliegue nocturno", kind: "mcp", prefix: "ack_mcp_QWERTY", scopes: ["read", "terminal:pty"], buildingIds: ["srv-1", "borrado"], createdBy: "ana" });
    const b = key("b", { name: "guardia", status: "revoked", revokedAt: iso(-DAY) });
    const c = key("c", { name: "auditora", expiresAt: iso(-DAY), scopes: ["audit"] });
    const list = [a, b, c];
    const ids = (query: string): string[] => filterByQuery(list, query, (k) => keySearchFields(k, BUILDINGS, NOW)).map((k) => k.id);
    expect(ids("")).toEqual(["a", "b", "c"]);
    expect(ids("NOCTURNO")).toEqual(["a"]);
    expect(ids("ack_mcp_qwe")).toEqual(["a"]);
    expect(ids("mcp")).toEqual(["a"]);
    expect(ids("terminal completa")).toEqual(["a"]);
    expect(ids("leer auditoria")).toEqual(["c"]);
    expect(ids("revocada")).toEqual(["b"]);
    // El estado es el efectivo: una activa cuya caducidad pasó se busca como «caducada».
    expect(ids("caducada")).toEqual(["c"]);
    expect(ids("server-1")).toEqual(["a"]);
    expect(ids("borrado")).toEqual(["a"]);
    expect(ids("todos")).toEqual(["b", "c"]);
    expect(ids("ana")).toEqual(["a"]);
    expect(ids("no-existe")).toEqual([]);
  });

  it("quitar una clave de la lista conserva el orden y no muta la entrada", () => {
    const list = [key("a"), key("b"), key("c")];
    expect(removeKey(list, "b").map((k) => k.id)).toEqual(["a", "c"]);
    expect(removeKey(list, "x").map((k) => k.id)).toEqual(["a", "b", "c"]);
    expect(list).toHaveLength(3);
  });
});
