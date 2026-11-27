// A6 (T10): el AAD de las filas NUEVAS (versión 2) ata también actor, sessionId y modo; las
// filas antiguas (versión 1, ya en la D1 de producción) se siguen descifrando. La migración
// 0004 añade aad_version con DEFAULT 1 sin tocar las filas existentes.
import { describe, expect, it } from "vitest";
import { openAuditRecord, sealAuditRecord, UNREADABLE_DETAIL, type AuditInput, type AuditRecord } from "../../worker/src/audit";
import { D1ConnectorRepository } from "../../worker/src/connector-db";
import { bytesToBase64, importAuditKey, sealText } from "../../worker/src/crypto";

async function key(): Promise<CryptoKey> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const status = await importAuditKey(bytesToBase64(bytes));
  if (!status.ok) throw new Error("clave de prueba inválida");
  return status.key;
}

const input: AuditInput = { buildingId: "hermes-local", sessionId: "s-1", actor: "steve@example.com", kind: "command", mode: "pty", detail: "echo agents-city-ok" };
const AT = "2026-11-26T12:00:00.000Z";

/** Fila v1 tal como la escribía el código ya desplegado (AAD sin actor/sesión/modo). */
async function legacyRow(k: CryptoKey): Promise<AuditRecord> {
  const base = { id: "a-old", buildingId: "hermes-local", sessionId: "s-0", actor: "steve@example.com", kind: "command" as const, mode: "pty" as const, createdAt: AT };
  const sealed = await sealText(k, "uptime", `agents-city/audit/v1|${base.id}|${base.buildingId}|${base.kind}|${base.createdAt}`);
  return { ...base, detailCiphertext: sealed.ciphertext, detailIv: sealed.iv, aadVersion: 1 } as AuditRecord;
}

describe("A6: AAD v2 para filas nuevas", () => {
  it("las filas nuevas son versión 2 y se descifran", async () => {
    const k = await key();
    const record = await sealAuditRecord(k, input, "a-1", AT);
    expect((record as AuditRecord & { aadVersion?: number }).aadVersion).toBe(2);
    expect((await openAuditRecord(k, record)).detail).toBe("echo agents-city-ok");
  });

  it.each([
    ["actor", { actor: "intruso@example.com" }],
    ["sessionId", { sessionId: "s-2" }],
    ["sessionId → null", { sessionId: null }],
    ["mode", { mode: "readonly" as const }],
    ["mode → null", { mode: null }],
  ])("cambiar %s de una fila v2 la vuelve ilegible", async (_name, change) => {
    const k = await key();
    const record = await sealAuditRecord(k, input, "a-1", AT);
    expect((await openAuditRecord(k, { ...record, ...change })).detail).toBe(UNREADABLE_DETAIL);
  });

  it("degradar una fila v2 a v1 (o a una versión desconocida) no la abre", async () => {
    const k = await key();
    const record = await sealAuditRecord(k, input, "a-1", AT);
    expect((await openAuditRecord(k, { ...record, aadVersion: 1 } as AuditRecord)).detail).toBe(UNREADABLE_DETAIL);
    expect((await openAuditRecord(k, { ...record, aadVersion: 3 } as unknown as AuditRecord)).detail).toBe(UNREADABLE_DETAIL);
  });
});

describe("A6: compatibilidad con las filas v1 ya escritas", () => {
  it("una fila v1 se sigue descifrando", async () => {
    const k = await key();
    expect((await openAuditRecord(k, await legacyRow(k))).detail).toBe("uptime");
  });
  it("en una fila v1 mover id/edificio/tipo/hora sigue detectándose", async () => {
    const k = await key();
    const row = await legacyRow(k);
    for (const tampered of [{ ...row, id: "a-x" }, { ...row, buildingId: "dokploy-01" }, { ...row, kind: "terminal.open" as const }, { ...row, createdAt: "2026-11-26T12:00:01.000Z" }]) {
      expect((await openAuditRecord(k, tampered)).detail).toBe(UNREADABLE_DETAIL);
    }
  });
});

describe("A6: D1 guarda y lee aad_version", () => {
  /** D1 falsa que registra SQL y parámetros (solo lo que usa el repositorio aquí). */
  function recordingDb(rows: Array<Record<string, unknown>> = []) {
    const calls: Array<{ sql: string; args: unknown[] }> = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          calls.push({ sql, args });
          return { run: async () => ({}), all: async () => ({ results: rows }) };
        },
      }),
    };
    return { calls, repo: new D1ConnectorRepository(db as unknown as ConstructorParameters<typeof D1ConnectorRepository>[0]) };
  }

  it("insertAudit escribe aad_version = 2", async () => {
    const k = await key();
    const { calls, repo } = recordingDb();
    await repo.insertAudit(await sealAuditRecord(k, input, "a-1", AT));
    expect(calls[0]?.sql).toContain("aad_version");
    expect(calls[0]?.args).toContain(2);
  });

  it("listAudit trae la versión (filas sin columna o NULL → 1)", async () => {
    const base = { id: "a", building_id: "b", session_id: null, actor: "x", kind: "command", mode: null, detail_ciphertext: null, detail_iv: null, created_at: AT };
    const { repo } = recordingDb([{ ...base, aad_version: 2 }, { ...base, id: "b", aad_version: 1 }, { ...base, id: "c" }]);
    const list = (await repo.listAudit("demo", null, 10)) as Array<AuditRecord & { aadVersion?: number }>;
    expect(list.map((r) => r.aadVersion)).toEqual([2, 1, 1]);
  });
});

describe("A6: migración 0004 compatible con las filas existentes", () => {
  it("añade aad_version con DEFAULT 1: una fila previa queda en 1 y se pueden insertar v2", async () => {
    // node:fs y node:sqlite (Node ≥ 22) por especificador dinámico: el proyecto no instala @types/node.
    const fsSpecifier = "node:fs";
    const { readdirSync, readFileSync } = (await import(fsSpecifier)) as {
      readdirSync(path: URL): string[];
      readFileSync(path: URL, encoding: "utf8"): string;
    };
    // `import.meta.url` sin depender de los tipos de Vite/DOM (el tsconfig del Worker no los carga).
    const meta = import.meta as ImportMeta & { url: string };
    const dir = new URL("../../worker/migrations/", meta.url);
    const files = readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    const m4 = files.find((f) => f.startsWith("0004_"));
    expect(m4).toBeDefined();
    const specifier = "node:sqlite";
    const { DatabaseSync } = (await import(specifier)) as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { get(...a: unknown[]): Record<string, unknown> | undefined } };
    };
    const db = new DatabaseSync(":memory:");
    for (const f of files.filter((f) => f < "0004_")) db.exec(readFileSync(new URL(f, dir), "utf8"));
    db.exec("INSERT INTO audit_log (id, building_id, session_id, actor, kind, mode, detail_ciphertext, detail_iv, created_at) VALUES ('old', 'hermes-local', NULL, 'steve', 'command', 'pty', 'c', 'i', '2026-11-26T00:00:00.000Z')");
    db.exec(readFileSync(new URL(m4 ?? "", dir), "utf8"));
    expect(db.prepare("SELECT aad_version FROM audit_log WHERE id = 'old'").get()).toEqual({ aad_version: 1 });
    db.exec("INSERT INTO audit_log (id, building_id, session_id, actor, kind, mode, detail_ciphertext, detail_iv, created_at, aad_version) VALUES ('new', 'hermes-local', NULL, 'steve', 'command', 'pty', 'c', 'i', '2026-11-26T00:00:01.000Z', 2)");
    expect(db.prepare("SELECT aad_version FROM audit_log WHERE id = 'new'").get()).toEqual({ aad_version: 2 });
  });
});
