// Tokens de instalación del connector (worker/src/connectors.ts): un solo uso, 10 min,
// solo hashes en el almacén, revocación de los connectors anteriores del servidor.
import { describe, expect, it } from "vitest";
import {
  authenticateConnector,
  CONNECTOR_TOKEN_TTL_MS,
  installCommand,
  mintConnectorToken,
  registerConnector,
  type ConnectorCredentials,
  type ConnectorStore,
  type ConsumeResult,
  type NewConnectorRow,
} from "../../worker/src/connectors";
import { sha256Hex } from "../../worker/src/crypto";

interface TokenRow {
  tokenHash: string;
  buildingId: string;
  expiresAt: string;
  usedAt: string | null;
  createdBy: string;
}

/** Almacén en memoria con la MISMA semántica que D1ConnectorRepository (consumo atómico). */
class MemoryStore implements ConnectorStore {
  tokens: TokenRow[] = [];
  connectors: Array<NewConnectorRow & { revokedAt: string | null }> = [];

  async consumeToken(tokenHash: string, nowIso: string): Promise<ConsumeResult> {
    // Sin await entre leer y escribir: atómico como el UPDATE … RETURNING de D1.
    const row = this.tokens.find((t) => t.tokenHash === tokenHash);
    if (!row) return { status: "unknown" };
    if (row.usedAt !== null) return { status: "used" };
    if (row.expiresAt <= nowIso) return { status: "expired" };
    row.usedAt = nowIso;
    return { status: "ok", buildingId: row.buildingId, createdBy: row.createdBy };
  }
  async insertConnector(row: NewConnectorRow): Promise<void> {
    this.connectors.push({ ...row, revokedAt: null });
  }
  async revokeOtherConnectors(buildingId: string, exceptId: string, nowIso: string): Promise<string[]> {
    const revoked = this.connectors.filter((c) => c.buildingId === buildingId && c.id !== exceptId && c.revokedAt === null);
    for (const c of revoked) c.revokedAt = nowIso;
    return revoked.map((c) => c.id);
  }
  async findBySecretHash(secretHash: string): Promise<ConnectorCredentials | null> {
    const row = this.connectors.find((c) => c.secretHash === secretHash);
    return row ? { id: row.id, buildingId: row.buildingId, revokedAt: row.revokedAt } : null;
  }
}

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const fingerprint = { hostname: "workstation", os: "Linux", arch: "amd64", version: "0.3.0" };
let counter = 0;
const deps = () => ({ newId: () => `c-${++counter}`, newSecret: () => `secret${counter}`.padEnd(43, "x") });

async function storeWithToken(buildingId = "hermes-local") {
  const store = new MemoryStore();
  const minted = await mintConnectorToken(NOW);
  store.tokens.push({ tokenHash: minted.tokenHash, buildingId, expiresAt: minted.expiresAt, usedAt: null, createdBy: "steve@example.com" });
  return { store, minted };
}

describe("mintConnectorToken", () => {
  it("genera 32 bytes en base64url, guarda solo su SHA-256 y caduca en 10 min", async () => {
    const minted = await mintConnectorToken(NOW);
    expect(minted.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(minted.tokenHash).toBe(await sha256Hex(minted.token));
    expect(minted.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(minted.expiresAt) - NOW).toBe(CONNECTOR_TOKEN_TTL_MS);
    expect(CONNECTOR_TOKEN_TTL_MS).toBe(10 * 60_000);
    const other = await mintConnectorToken(NOW);
    expect(other.token).not.toBe(minted.token);
  });

  it("el comando de instalación es el instalador (servicio, no un proceso en primer plano)", () => {
    expect(installCommand("https://agents.example.com", "tok_123")).toBe(
      "curl -fsSL 'https://agents.example.com/install.sh' | sudo sh -s -- --url 'https://agents.example.com' --token 'tok_123'",
    );
  });
});

describe("registerConnector: un solo uso", () => {
  it("el primer registro gana; el segundo con el mismo token recibe 410", async () => {
    const { store, minted } = await storeWithToken();
    const first = await registerConnector({ token: minted.token, fingerprint }, store, NOW + 1000, deps());
    expect(first.ok).toBe(true);
    const second = await registerConnector({ token: minted.token, fingerprint }, store, NOW + 2000, deps());
    expect(second).toEqual({ ok: false, status: 410, error: "Token de instalación ya usado" });
    expect(store.connectors).toHaveLength(1);
  });

  it("dos registros simultáneos con el mismo token: solo uno lo consume", async () => {
    const { store, minted } = await storeWithToken();
    const results = await Promise.all([
      registerConnector({ token: minted.token, fingerprint }, store, NOW + 1000, deps()),
      registerConnector({ token: minted.token, fingerprint }, store, NOW + 1000, deps()),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(store.connectors).toHaveLength(1);
  });

  it("un token caducado recibe 410 y no crea connector", async () => {
    const { store, minted } = await storeWithToken();
    const result = await registerConnector({ token: minted.token, fingerprint }, store, NOW + CONNECTOR_TOKEN_TTL_MS + 1, deps());
    expect(result).toEqual({ ok: false, status: 410, error: "Token de instalación caducado" });
    expect(store.connectors).toHaveLength(0);
  });

  it("guarda solo hashes: ni el token ni el secreto aparecen en el almacén", async () => {
    const { store, minted } = await storeWithToken();
    const result = await registerConnector({ token: minted.token, fingerprint }, store, NOW + 1000, deps());
    if (!result.ok) throw new Error("registro fallido");
    const dump = JSON.stringify(store);
    expect(dump).not.toContain(minted.token);
    expect(dump).not.toContain(result.secret);
    const row = store.connectors[0];
    expect(row?.secretHash).toBe(await sha256Hex(result.secret));
    expect(row?.tokenHash).toBe(minted.tokenHash);
    expect(result.createdBy).toBe("steve@example.com");
    expect(result.buildingId).toBe("hermes-local");
  });

  it("registrar otro connector en el mismo servidor revoca el anterior", async () => {
    const a = await storeWithToken();
    const first = await registerConnector({ token: a.minted.token, fingerprint }, a.store, NOW + 1000, deps());
    const minted2 = await mintConnectorToken(NOW);
    a.store.tokens.push({ tokenHash: minted2.tokenHash, buildingId: "hermes-local", expiresAt: minted2.expiresAt, usedAt: null, createdBy: "steve@example.com" });
    const second = await registerConnector({ token: minted2.token, fingerprint }, a.store, NOW + 2000, deps());
    if (!first.ok || !second.ok) throw new Error("registro fallido");
    expect(second.revokedConnectorIds).toEqual([first.connectorId]);
    // El secreto del primero ya no abre el WebSocket; el del segundo sí.
    expect((await authenticateConnector(`Bearer ${first.secret}`, a.store)).ok).toBe(false);
    expect(await authenticateConnector(`Bearer ${second.secret}`, a.store)).toEqual({ ok: true, connectorId: second.connectorId, buildingId: "hermes-local" });
  });
});
