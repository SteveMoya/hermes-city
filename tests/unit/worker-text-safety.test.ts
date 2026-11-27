// A3 y A9 (T10) en el borde del Worker: los textos que llegan del connector y de la API no
// llevan controles bidi ni caracteres de anchura cero (suplantación visual), y los títulos o
// tareas con aspecto de secreto se sustituyen por [redactado].
import { describe, expect, it } from "vitest";
import { parseConnectorMessage, parseHermesSnapshot } from "../../worker/src/connector-protocol";
import { parseRegisterBody } from "../../worker/src/connectors";
import { parseCreateAgent, parseCreateBuilding, parseCreateFloor, parsePatchAgent } from "../../worker/src/validation";

const NOW = Date.parse("2026-11-26T22:30:00.000Z");
// U+202E (RLO), U+2066 (LRI), U+200B (ZWSP), U+FEFF (BOM), U+200F (RLM), U+200D (ZWJ).
const BIDI = "\u202Eevil\u2066\u200B\uFEFF\u200F\u200D";
const INVISIBLE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u200B-\u200D\uFEFF]/;

function agent(fields: Record<string, unknown>) {
  return { key: "profile:default", kind: "profile", name: "default", profile: "default", state: "working", model: "m", task: null, tool: null, tokensToday: 0, lastSeenAt: "2026-11-26T22:29:00.000Z", ...fields };
}

describe("A9: sin controles bidi ni anchura cero", () => {
  it("hello del connector: hostname limpio", () => {
    const msg = parseConnectorMessage(JSON.stringify({ type: "hello", version: "1", hostname: `srv${BIDI}01`, os: "linux", arch: "amd64", allowPty: false }), NOW);
    expect(msg?.type).toBe("hello");
    if (msg?.type === "hello") {
      expect(msg.hostname).toBe("srvevil01");
      expect(INVISIBLE.test(msg.hostname)).toBe(false);
    }
  });

  it("agentes de Hermes: nombre, tarea y modelo limpios", () => {
    const snap = parseHermesSnapshot({ agents: [agent({ name: `ad${BIDI}min`, task: `deploy ${BIDI}prod`, model: `gpt${BIDI}` })] }, NOW);
    const a = snap?.agents[0];
    expect(a?.name).toBe("adevilmin");
    expect(a?.task).toBe("deploy evilprod");
    expect(a?.model).toBe("gptevil");
  });

  it("alta del connector: hostname del fingerprint limpio", () => {
    const parsed = parseRegisterBody({ token: "t".repeat(43), fingerprint: { hostname: `host${BIDI}`, os: "linux", arch: "amd64", version: "1" } });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.fingerprint.hostname).toBe("hostevil");
  });

  it("un hostname que SOLO tiene invisibles se rechaza (queda vacío)", () => {
    expect(parseRegisterBody({ token: "t".repeat(43), fingerprint: { hostname: "\u200B\u202E", os: "linux", arch: "amd64", version: "1" } }).ok).toBe(false);
  });

  it("API REST: nombres, host y tareas limpios", () => {
    const building = parseCreateBuilding({ name: `dok${BIDI}ploy`, host: `10.0.0.1${BIDI}` });
    expect(building.ok && building.value.name).toBe("dokevilploy");
    expect(building.ok && building.value.host).toBe("10.0.0.1evil");
    const agentRes = parseCreateAgent({ floorId: "f1", name: `ro${BIDI}xy`, task: `revisar ${BIDI}logs` });
    expect(agentRes.ok && agentRes.value.name).toBe("roevilxy");
    expect(agentRes.ok && agentRes.value.task).toBe("revisar evillogs");
    const patch = parsePatchAgent({ name: `\u200Bx` });
    expect(patch.ok && patch.value.name).toBe("x");
    const floor = parseCreateFloor({ buildingId: "b1", name: `pi${BIDI}so`, kind: "workspace", position: 1 });
    expect(floor.ok && floor.value.name).toBe("pievilso");
  });
});

describe("A3: secretos en títulos y tareas → [redactado]", () => {
  const SECRETS: Array<[string, string]> = [
    ["OpenAI/Anthropic", "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv"],
    ["GitHub", "ghp_1234567890abcdefghijABCDEFGHIJ"],
    ["GitHub PAT", "github_pat_11ABCDEFG0123456789_abcdefghijk"],
    ["Slack", "xoxb-123456789012-abcdefghijkl"],
    ["AWS", "AKIAIOSFODNN7EXAMPLE"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl"],
    ["hex ≥ 32", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b"],
    ["base64 ≥ 32", "Qm9va3MgYXJlIGZvciByZWFkaW5nIDEyMw=="],
  ];
  it.each(SECRETS)("%s en la tarea de un agente", (_name, secret) => {
    const snap = parseHermesSnapshot({ agents: [agent({ task: `usar ${secret} en prod` })] }, NOW);
    const task = snap?.agents[0]?.task ?? "";
    expect(task).not.toContain(secret);
    expect(task).toContain("[redactado]");
    expect(task.startsWith("usar ")).toBe(true);
  });
  it("modelos: un id largo legítimo no se toca; una clave con prefijo conocido sí", () => {
    const snap = parseHermesSnapshot(
      { agents: [agent({ model: "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B" }), agent({ key: "profile:x", model: "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv" })] },
      NOW,
    );
    expect(snap?.agents[0]?.model).toBe("deepseek-ai/DeepSeek-R1-Distill-Qwen-32B");
    expect(snap?.agents[1]?.model).toBe("[redactado]");
  });
  it("no toca textos normales (rutas, uuids con guiones, palabras con 'sk-' dentro)", () => {
    const plain = "task-runner en /home/omarchy-thinkpad/orca/agents-city 048aff12-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const snap = parseHermesSnapshot({ agents: [agent({ task: plain })] }, NOW);
    expect(snap?.agents[0]?.task).toBe(plain);
  });
});
