// Ataque (verificador T28, B1): alguien SIN credencial manda un Bearer con forma de clave a una ruta
// con saltos de línea y controles bidi codificados. La ruta decodificada no puede llegar tal cual al
// detalle auditado de `key.reject`: permitiría fabricar líneas y campos falsos en la auditoría.
import { describe, expect, it } from "vitest";
import { mintAgentKey } from "../../worker/src/agent-keys";
import { SESSION_COOKIE } from "../../worker/src/session";
import { createHarness } from "./auth-d1.test";

const ORIGIN = "https://agents.test";

async function rejectDetail(path: string): Promise<string> {
  const h = await createHarness();
  const stranger = await mintAgentKey({ worldId: "demo", name: "x", kind: "api", scopes: ["read"], buildingIds: null, expiresInDays: 1, createdBy: "x" }, Date.now());
  const rejected = await h.request(`${ORIGIN}${path}`, { headers: { Authorization: `Bearer ${stranger.secret}` } });
  expect(rejected.status).toBe(401);
  const login = await h.request(`${ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ username: "steve", password: "una-clave-larga-1" }),
  });
  const cookie = /ac_session=([^;]+)/.exec(login.headers.get("Set-Cookie") ?? "")?.[1] ?? "";
  const audit = await h.request(`${ORIGIN}/api/audit?limit=200`, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } });
  expect(audit.status).toBe(200);
  const entries = ((await audit.json()) as Array<{ kind: string; detail: string | null }>).filter((e) => e.kind === "key.reject");
  expect(entries).toHaveLength(1);
  return entries[0]?.detail ?? "";
}

describe("detalle auditado de una clave rechazada", () => {
  it("no conserva saltos de línea, controles ni marcas bidi de la ruta", async () => {
    const detail = await rejectDetail("/api/x%0Aactor=steve%20kind=auth.login%E2%80%AE%00%1B%5B31m");
    expect(detail.startsWith("motivo=unknown prefijo=ack_api_")).toBe(true);
    expect(detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
    expect(detail.split("\n")).toHaveLength(1);
  });

  it("recorta una ruta desmesurada", async () => {
    const detail = await rejectDetail(`/api/${"a".repeat(4000)}`);
    expect(detail.length).toBeLessThanOrEqual(320);
  });

  it("una ruta normal se anota igual que antes", async () => {
    const detail = await rejectDetail("/api/world");
    expect(detail.endsWith(" metodo=GET ruta=/api/world")).toBe(true);
  });
});
