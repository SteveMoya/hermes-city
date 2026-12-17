// Flujo de «Reinstalar» en el navegador: contraseña primero, actualizar solo si hace falta y no dar nada por
// hecho hasta que el servidor lo confirma.
import { describe, expect, it, vi } from "vitest";
import { reinstallServer, stopsBatch, type ReinstallApi, type ReinstallStep } from "../../src/components/admin/reinstall";
import { ApiError } from "../../src/lib/api-client";

const SERVER = { id: "srv-1", name: "server-1" };
type Answer = "restarting" | "update-required" | Error;

function rig(answers: Answer[], managedAfter = 0, updateStatus = "ok") {
  let checks = 0;
  const calls: string[] = [];
  const api = {
    requestReinstall: vi.fn(async () => {
      calls.push("reinstall");
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (next instanceof Error) throw next;
      return next;
    }),
    requestAction: vi.fn(async (_id: string, request: { action: string }) => {
      calls.push(request.action);
      return { id: "act-1" };
    }),
    pollAction: vi.fn(async () => ({ status: updateStatus, summary: updateStatus === "ok" ? "hecho" : "la firma no es válida" })),
    getServerAdmin: vi.fn(async () => ({ capabilities: { managed: checks++ >= managedAfter } })),
  };
  const steps: ReinstallStep[] = [];
  const controller = new AbortController();
  const run = (password = "clave") =>
    reinstallServer(SERVER, password, { signal: controller.signal, onStep: (step) => steps.push(step), api: api as unknown as ReinstallApi, sleep: async () => undefined });
  return { api, calls, steps, controller, run };
}

describe("reinstallServer", () => {
  it("con un connector reciente no actualiza y espera la confirmación", async () => {
    const r = rig(["restarting"], 3);
    expect(await r.run()).toMatchObject({ managed: true });
    expect(r.calls).toEqual(["reinstall"]);
    expect(r.api.getServerAdmin).toHaveBeenCalledTimes(4);
    expect(r.api.requestReinstall).toHaveBeenCalledWith("srv-1", { confirm: "server-1", password: "clave" }, expect.anything());
  });

  it("uno anterior se actualiza una vez y se reintenta mientras vuelve", async () => {
    const r = rig(["update-required", "update-required", new ApiError("sin conexión", 409), "restarting"]);
    await r.run();
    expect(r.calls).toEqual(["reinstall", "connector.update", "reinstall", "reinstall", "reinstall"]);
    expect(r.steps).toEqual(["checking", "updating", "waiting", "restarting"]);
  });

  it("con la contraseña mal no se actualiza nada, y un lote se detiene", async () => {
    const r = rig([new ApiError("Contraseña incorrecta", 403)]);
    const error: unknown = await r.run().catch((e: unknown) => e);
    expect(stopsBatch(error)).toBe(true);
    expect(stopsBatch(new ApiError("x", 409))).toBe(false);
    expect(r.calls).toEqual(["reinstall"]);
  });

  it("si la actualización falla, se dice y no se sigue", async () => {
    const r = rig(["update-required"], 0, "failed");
    await expect(r.run()).rejects.toThrow("la firma no es válida");
    expect(r.calls).toEqual(["reinstall", "connector.update"]);
  });

  it("si el servidor nunca lo confirma, es un error y no un «hecho»", async () => {
    await expect(rig(["restarting"], Infinity).run()).rejects.toThrow("no confirmó");
    await expect(rig(["update-required"]).run()).rejects.toThrow("no volvió con la versión nueva");
  });

  it("sin contraseña (Cloudflare Access) no se envía el campo; cancelar corta el seguimiento", async () => {
    const r = rig(["restarting"]);
    await r.run("");
    expect(r.api.requestReinstall).toHaveBeenCalledWith("srv-1", { confirm: "server-1" }, expect.anything());
    const cancelled = rig(["restarting"], Infinity);
    cancelled.controller.abort();
    await expect(cancelled.run()).rejects.toMatchObject({ name: "AbortError" });
  });
});
