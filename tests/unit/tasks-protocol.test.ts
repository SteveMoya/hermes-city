// Contrato de tareas a agentes (parte A): validación de la petición, estados y su máquina, y el cable.
import { describe, expect, it } from "vitest";
import {
  AGENT_RUNTIMES,
  TASK_LIMITS,
  checkTaskRequest,
  isAgentRuntime,
  isTerminalTask,
  nextTaskStatus,
  parseTaskUpdate,
  statusFromKanban,
} from "../../src/lib/tasks-protocol";

const ID = "4b6f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";

describe("runtime de un agente", () => {
  it("admite solo los cinco conocidos", () => {
    expect(AGENT_RUNTIMES).toEqual(["hermes", "opencode", "antigravity", "claude", "codex"]);
    expect(isAgentRuntime("opencode")).toBe(true);
    expect(isAgentRuntime("claude")).toBe(true);
    expect(isAgentRuntime("codex")).toBe(true);
    expect(isAgentRuntime("Claude")).toBe(false);
    expect(isAgentRuntime("gemini")).toBe(false);
    expect(isAgentRuntime("Hermes")).toBe(false);
    expect(isAgentRuntime(undefined)).toBe(false);
  });
});

describe("checkTaskRequest", () => {
  const ok = { profile: "default", title: "Revisar logs", body: "Mira /var/log/syslog y resume." };

  it("acepta una petición válida y recorta el título", () => {
    expect(checkTaskRequest({ ...ok, title: "  Revisar logs  " })).toEqual({ ok: true, value: ok });
  });

  it("rechaza campos de más o faltantes", () => {
    expect(checkTaskRequest({ ...ok, extra: 1 })).toEqual({ ok: false, error: "Campo no admitido: extra" });
    expect(checkTaskRequest({ title: "x", body: "y" }).ok).toBe(false);
    expect(checkTaskRequest(null).ok).toBe(false);
    expect(checkTaskRequest([ok]).ok).toBe(false);
  });

  it("un perfil con forma de opción nunca pasa", () => {
    for (const profile of ["--yolo", "-z", "", ".", "..", "a/b", "a b", "x".repeat(65)]) {
      expect(checkTaskRequest({ ...ok, profile }).ok, profile).toBe(false);
    }
    expect(checkTaskRequest({ ...ok, profile: "ops_2.prod-1" }).ok).toBe(true);
  });

  it("un título con forma de opción es texto: se admite (va detrás de «--»)", () => {
    expect(checkTaskRequest({ ...ok, title: "--yolo" })).toEqual({ ok: true, value: { ...ok, title: "--yolo" } });
  });

  it("título: obligatorio, una línea y con tope", () => {
    expect(checkTaskRequest({ ...ok, title: "   " }).ok).toBe(false);
    expect(checkTaskRequest({ ...ok, title: "a\nb" }).ok).toBe(false);
    expect(checkTaskRequest({ ...ok, title: "a\u0007" }).ok).toBe(false);
    expect(checkTaskRequest({ ...ok, title: "t".repeat(TASK_LIMITS.titleMax) }).ok).toBe(true);
    expect(checkTaskRequest({ ...ok, title: "t".repeat(TASK_LIMITS.titleMax + 1) }).ok).toBe(false);
  });

  it("instrucciones: obligatorias, admiten saltos de línea y tienen tope", () => {
    expect(checkTaskRequest({ ...ok, body: " \n " }).ok).toBe(false);
    expect(checkTaskRequest({ ...ok, body: "uno\r\n\tdos" }).ok).toBe(true);
    expect(checkTaskRequest({ ...ok, body: "a\u0000b" }).ok).toBe(false);
    expect(checkTaskRequest({ ...ok, body: "b".repeat(TASK_LIMITS.bodyMax + 1) }).ok).toBe(false);
  });
});

describe("estados", () => {
  it("traduce los de kanban a los del panel", () => {
    for (const s of ["triage", "todo", "scheduled", "ready"]) expect(statusFromKanban(s)).toBe("queued");
    expect(statusFromKanban("running")).toBe("running");
    expect(statusFromKanban("blocked")).toBe("attention");
    expect(statusFromKanban("review")).toBe("attention");
    expect(statusFromKanban("done")).toBe("done");
    expect(statusFromKanban("archived")).toBe("cancelled");
    expect(statusFromKanban("otro")).toBeNull();
  });

  it("terminadas: done, cancelled y failed", () => {
    expect(["done", "cancelled", "failed"].every((s) => isTerminalTask(s as never))).toBe(true);
    expect(isTerminalTask("running")).toBe(false);
    expect(isTerminalTask("cancelling")).toBe(false);
  });

  it("una terminada no vuelve atrás", () => {
    expect(nextTaskStatus("done", "running")).toBeNull();
    expect(nextTaskStatus("cancelled", "done")).toBeNull();
    expect(nextTaskStatus("failed", "queued")).toBeNull();
  });

  it("cancelando solo cambia a un estado final", () => {
    expect(nextTaskStatus("cancelling", "running")).toBeNull();
    expect(nextTaskStatus("cancelling", "cancelled")).toBe("cancelled");
    expect(nextTaskStatus("cancelling", "done")).toBe("done");
  });

  it("lo demás avanza; repetir el mismo estado no es un cambio", () => {
    expect(nextTaskStatus("sending", "queued")).toBe("queued");
    expect(nextTaskStatus("queued", "running")).toBe("running");
    expect(nextTaskStatus("running", "attention")).toBe("attention");
    expect(nextTaskStatus("running", "running")).toBeNull();
  });
});

describe("parseTaskUpdate", () => {
  const base = { type: "task.update", taskId: ID, status: "running", at: "2026-12-18T10:00:00Z" };

  it("acepta una actualización válida", () => {
    expect(parseTaskUpdate({ ...base, kanbanId: "t_42" })).toEqual({ taskId: ID, status: "running", kanbanId: "t_42", at: base.at });
    expect(parseTaskUpdate({ ...base, status: "done", result: "hecho" })).toEqual({ taskId: ID, status: "done", result: "hecho", at: base.at });
    expect(parseTaskUpdate({ ...base, status: "failed", error: "perfil inexistente" })).toEqual({ taskId: ID, status: "failed", error: "perfil inexistente", at: base.at });
  });

  it("el connector no puede fijar estados que solo pone el Worker", () => {
    expect(parseTaskUpdate({ ...base, status: "sending" })).toBeNull();
    expect(parseTaskUpdate({ ...base, status: "cancelling" })).toBeNull();
    expect(parseTaskUpdate({ ...base, status: "otro" })).toBeNull();
  });

  it("rechaza ids, fechas y tipos inválidos", () => {
    expect(parseTaskUpdate({ ...base, taskId: "no-uuid" })).toBeNull();
    expect(parseTaskUpdate({ ...base, at: "ayer" })).toBeNull();
    expect(parseTaskUpdate({ ...base, kanbanId: 5 })).toBeNull();
    expect(parseTaskUpdate({ ...base, kanbanId: "x".repeat(129) })).toBeNull();
    expect(parseTaskUpdate({ ...base, result: 5 })).toBeNull();
  });

  it("recorta resultado y error a su tope", () => {
    const long = "r".repeat(TASK_LIMITS.resultMax + 50);
    const parsed = parseTaskUpdate({ ...base, status: "done", result: long, error: "e".repeat(2000) });
    expect(parsed?.result).toHaveLength(TASK_LIMITS.resultMax);
    expect(parsed?.error).toHaveLength(TASK_LIMITS.errorMax);
  });
});
