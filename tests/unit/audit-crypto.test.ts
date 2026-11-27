// AES-GCM de la auditoría (worker/src/crypto.ts y worker/src/audit.ts): ida y vuelta, IV
// aleatorio y fallo ante cualquier manipulación (texto, IV, fila, clave).
import { describe, expect, it } from "vitest";
import { openAuditRecord, sealAuditRecord, UNREADABLE_DETAIL, type AuditInput } from "../../worker/src/audit";
import { bytesToBase64, importAuditKey, MISSING_AES_KEY_MESSAGE, auditKeyErrorMessage, openText, sealText } from "../../worker/src/crypto";

function randomKeyB64(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

async function key(b64 = randomKeyB64()): Promise<CryptoKey> {
  const status = await importAuditKey(b64);
  if (!status.ok) throw new Error("clave de prueba inválida");
  return status.key;
}

function flipFirstByte(b64: string): string {
  const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  bytes[0] = (bytes[0] ?? 0) ^ 0x01;
  return bytesToBase64(bytes);
}

describe("importAuditKey (falla cerrado)", () => {
  it("sin clave → missing (503 'terminal deshabilitada: falta AES_KEY')", async () => {
    expect(await importAuditKey(undefined)).toEqual({ ok: false, reason: "missing" });
    expect(await importAuditKey("   ")).toEqual({ ok: false, reason: "missing" });
    expect(auditKeyErrorMessage("missing")).toBe(MISSING_AES_KEY_MESSAGE);
    expect(MISSING_AES_KEY_MESSAGE).toBe("terminal deshabilitada: falta AES_KEY");
  });
  it("clave que no es base64 o no mide 32 bytes → invalid", async () => {
    expect(await importAuditKey("no-es-base64!!")).toEqual({ ok: false, reason: "invalid" });
    expect(await importAuditKey(bytesToBase64(new Uint8Array(16)))).toEqual({ ok: false, reason: "invalid" });
  });
  it("32 bytes en base64 → clave AES-GCM", async () => {
    const status = await importAuditKey(randomKeyB64());
    expect(status.ok).toBe(true);
  });
});

describe("sealText / openText", () => {
  it("ida y vuelta con UTF-8 y un IV distinto en cada cifrado", async () => {
    const k = await key();
    const a = await sealText(k, "ps aux --sort=-%cpu | head -n 15 · ñandú 🚀", "aad");
    const b = await sealText(k, "ps aux --sort=-%cpu | head -n 15 · ñandú 🚀", "aad");
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(await openText(k, a, "aad")).toBe("ps aux --sort=-%cpu | head -n 15 · ñandú 🚀");
  });
  it("texto cifrado manipulado → null", async () => {
    const k = await key();
    const sealed = await sealText(k, "uptime", "aad");
    expect(await openText(k, { ...sealed, ciphertext: flipFirstByte(sealed.ciphertext) }, "aad")).toBeNull();
  });
  it("IV manipulado → null", async () => {
    const k = await key();
    const sealed = await sealText(k, "uptime", "aad");
    expect(await openText(k, { ...sealed, iv: flipFirstByte(sealed.iv) }, "aad")).toBeNull();
    expect(await openText(k, { ...sealed, iv: "corto" }, "aad")).toBeNull();
  });
  it("otros datos asociados u otra clave → null", async () => {
    const k = await key();
    const sealed = await sealText(k, "uptime", "aad");
    expect(await openText(k, sealed, "otra-fila")).toBeNull();
    expect(await openText(await key(), sealed, "aad")).toBeNull();
  });
});

describe("registros de auditoría", () => {
  const input: AuditInput = {
    buildingId: "hermes-local",
    sessionId: "s-1",
    actor: "steve@example.com",
    kind: "command",
    mode: "pty",
    detail: "echo agents-city-ok",
  };

  it("el detalle se guarda cifrado y se sirve descifrado", async () => {
    const k = await key();
    const record = await sealAuditRecord(k, input, "a-1", "2026-11-26T12:00:00.000Z");
    expect(record.detailCiphertext).not.toContain("agents-city-ok");
    expect(JSON.stringify(record)).not.toContain("echo agents-city-ok");
    const entry = await openAuditRecord(k, record);
    expect(entry).toEqual({ ...input, id: "a-1", createdAt: "2026-11-26T12:00:00.000Z" });
  });

  it("mover el cifrado a otra fila (otro servidor, tipo u hora) lo vuelve ilegible", async () => {
    const k = await key();
    const record = await sealAuditRecord(k, input, "a-1", "2026-11-26T12:00:00.000Z");
    for (const tampered of [
      { ...record, buildingId: "dokploy-01" },
      { ...record, kind: "terminal.open" as const },
      { ...record, createdAt: "2026-11-26T12:00:01.000Z" },
      { ...record, id: "a-2" },
    ]) {
      expect((await openAuditRecord(k, tampered)).detail).toBe(UNREADABLE_DETAIL);
    }
  });

  it("sin clave se registra el hecho pero nunca el texto en claro", async () => {
    const record = await sealAuditRecord(null, input, "a-1", "2026-11-26T12:00:00.000Z");
    expect(record.detailCiphertext).toBeNull();
    expect(record.detailIv).toBeNull();
    expect(JSON.stringify(record)).not.toContain("agents-city-ok");
    expect((await openAuditRecord(await key(), record)).detail).toBeNull();
  });
});
