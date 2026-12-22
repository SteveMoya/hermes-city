// Parte B (B4): reglas de interfaz. Clave vinculada a su servidor de origen en el formulario de alta, origen de
// una tarea delegada en la pestaña «Agentes» y lectura del interruptor «Colaboración».
import { describe, expect, it } from "vitest";
import { parseCollaboration } from "../../src/lib/admin-api";
import { taskOrigin } from "../../src/components/admin/agents-model";
import { DEFAULT_KEY_DRAFT, keyCreateRequest, validateKeyDraft, type KeyDraft } from "../../src/components/admin/keys-model";
import type { AgentTask } from "../../src/lib/tasks-protocol";
import type { Building } from "../../src/lib/types";

const KNOWN = ["srv-1", "srv-2"];
const draft = (over: Partial<KeyDraft>): KeyDraft => ({ ...DEFAULT_KEY_DRAFT, name: "cron", kind: "mcp", ...over });

describe("alta de clave con tasks:delegate", () => {
  it("exige elegir un servidor de origen que exista", () => {
    expect(validateKeyDraft(draft({ scopes: ["tasks:delegate"] }), KNOWN).origin).toBe("Elige el servidor desde el que delega la clave.");
    expect(validateKeyDraft(draft({ scopes: ["tasks:delegate"], originBuildingId: "borrado" }), KNOWN).origin).toBe("Elige el servidor desde el que delega la clave.");
    expect(validateKeyDraft(draft({ scopes: ["tasks:delegate"], originBuildingId: "srv-1" }), KNOWN)).toEqual({});
  });

  it("envía el origen solo con tasks:delegate; sin él, la petición es la de siempre", () => {
    expect(keyCreateRequest(draft({ scopes: ["read", "tasks:delegate"], originBuildingId: "srv-2" }), KNOWN)).toMatchObject({ scopes: ["read", "tasks:delegate"], originBuildingId: "srv-2" });
    const plain = keyCreateRequest(draft({ scopes: ["read"], originBuildingId: "srv-2" }), KNOWN);
    expect(plain).toEqual({ name: "cron", kind: "mcp", scopes: ["read"], buildingIds: null, expiresInDays: 90 });
  });
});

describe("taskOrigin", () => {
  const task = (originBuildingId: string | null) => ({ originBuildingId }) as AgentTask;
  const buildings = [{ id: "srv-1", name: "Servidor 1" }] as Building[];

  it("nombra el servidor de origen de una tarea delegada", () => {
    expect(taskOrigin(task("srv-1"), buildings)).toBe("Delegada por Servidor 1");
    expect(taskOrigin(task("srv-9"), buildings)).toBe("Delegada por un servidor que ya no existe");
    expect(taskOrigin(task(null), buildings)).toBeNull();
  });
});

describe("parseCollaboration", () => {
  it("acepta {serverId, enabled} y rechaza cualquier otra forma", () => {
    expect(parseCollaboration({ serverId: "srv-1", enabled: true })).toEqual({ serverId: "srv-1", enabled: true });
    for (const bad of [null, {}, { serverId: "srv-1" }, { serverId: 1, enabled: true }, { serverId: "srv-1", enabled: "sí" }]) expect(parseCollaboration(bad)).toBeNull();
  });
});
