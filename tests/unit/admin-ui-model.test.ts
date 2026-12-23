// Modelo de las vistas de administración: confirmación, disponibilidad, procesos, reinicio.
import { describe, expect, it } from "vitest";
import type { ActionRecord, ProcessInfo, ServerCapabilities } from "../../src/lib/admin-protocol";
import {
  ACTION_LABELS,
  STATUS_INFO,
  VIEW_TABS,
  draftToPermissions,
  effectivePermissions,
  permissionsToDraft,
  actionAvailability,
  advanceReboot,
  autoUpdateHourLabel,
  confirmTypedMatches,
  filterProcesses,
  formatBytes,
  isFinalStatus,
  sortProcesses,
  tabAfterKey,
  tasksToggleBlock,
  shutdownBlock,
} from "../../src/components/admin/views/model";

const caps = (over: Partial<ServerCapabilities> = {}): ServerCapabilities => ({ managed: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false, allowActions: true, packageManager: "apt", clamav: true, ...over });

describe("confirmTypedMatches", () => {
  it("exige el nombre exacto (sin espacios sobrantes ni mayúsculas distintas)", () => {
    expect(confirmTypedMatches("vps-demo.example", "vps-demo.example")).toBe(true);
    expect(confirmTypedMatches("VPS-demo.example", "vps-demo.example")).toBe(false);
    expect(confirmTypedMatches("vps-demo.example ", "vps-demo.example")).toBe(false);
    expect(confirmTypedMatches("", "")).toBe(false);
  });
});

describe("actionAvailability", () => {
  it("habilitado con allowActions y connector en línea", () => {
    expect(actionAvailability(caps(), "online")).toEqual({ enabled: true, reason: null });
  });
  it("sin allowActions explica cómo activarlo", () => {
    const r = actionAvailability(caps({ allowActions: false }), "online");
    expect(r.enabled).toBe(false);
    expect(r.reason).toContain("«Permisos»");
  });
  it("sin conexión del connector lo dice", () => {
    for (const status of ["offline", "pending", "revoked", null] as const) {
      const r = actionAvailability(caps(), status);
      expect(r.enabled).toBe(false);
      expect(r.reason).toMatch(/connector/i);
    }
  });
  it("sin capacidades (aún sin hello) tampoco se puede", () => {
    expect(actionAvailability(null, "online").enabled).toBe(false);
  });
});

describe("estados de acción", () => {
  it("finales y etiquetas en español", () => {
    expect(["ok", "failed", "timeout", "rejected"].every((s) => isFinalStatus(s as ActionRecord["status"]))).toBe(true);
    expect(isFinalStatus("pending")).toBe(false);
    expect(isFinalStatus("running")).toBe(false);
    expect(STATUS_INFO.ok.label).toBe("Correcta");
    expect(STATUS_INFO.timeout.label).toBe("Sin respuesta");
    expect(ACTION_LABELS.reboot).toBe("Reiniciar");
    expect(ACTION_LABELS.shutdown).toBe("Apagar");
    expect(ACTION_LABELS["proc.signal"]).toContain("proceso");
  });
});

const procs: ProcessInfo[] = [
  { pid: 10, name: "nginx", user: "www", cpuPercent: 5, memBytes: 100, cmd: "nginx -g daemon off" },
  { pid: 2, name: "postgres", user: "pg", cpuPercent: null, memBytes: 900, cmd: "postgres: main" },
  { pid: 33, name: "node", user: "app", cpuPercent: 40.5, memBytes: 500, cmd: "node server.js" },
];

describe("procesos", () => {
  it("filtra por nombre, usuario, comando o PID sin distinguir mayúsculas", () => {
    expect(filterProcesses(procs, "NGI").map((p) => p.pid)).toEqual([10]);
    expect(filterProcesses(procs, "app").map((p) => p.pid)).toEqual([33]);
    expect(filterProcesses(procs, "server.js").map((p) => p.pid)).toEqual([33]);
    expect(filterProcesses(procs, "2").map((p) => p.pid)).toEqual([2]);
    expect(filterProcesses(procs, "  ")).toHaveLength(3);
  });
  it("ordena por columna y sentido; null de CPU va siempre al final", () => {
    expect(sortProcesses(procs, "cpu", "desc").map((p) => p.pid)).toEqual([33, 10, 2]);
    expect(sortProcesses(procs, "cpu", "asc").map((p) => p.pid)).toEqual([10, 33, 2]);
    expect(sortProcesses(procs, "mem", "desc").map((p) => p.pid)).toEqual([2, 33, 10]);
    expect(sortProcesses(procs, "pid", "asc").map((p) => p.pid)).toEqual([2, 10, 33]);
    expect(sortProcesses(procs, "name", "asc").map((p) => p.name)).toEqual(["nginx", "node", "postgres"]);
    expect(procs.map((p) => p.pid)).toEqual([10, 2, 33]);
  });
});

describe("formato", () => {
  it("bytes legibles", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MiB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.0 GiB");
  });
  it("hora de actualización automática", () => {
    expect(autoUpdateHourLabel(4)).toBe("04:00");
    expect(autoUpdateHourLabel(23)).toBe("23:00");
  });
});

describe("advanceReboot", () => {
  const t0 = 1_000_000;
  it("solicitado → caído cuando el connector se desconecta → normal al reconectar", () => {
    let s = advanceReboot({ phase: "idle", startedAt: 0 }, { type: "requested", now: t0 });
    expect(s.phase).toBe("requested");
    s = advanceReboot(s, { type: "connector", online: true, now: t0 + 1000 });
    expect(s.phase).toBe("requested");
    s = advanceReboot(s, { type: "connector", online: false, now: t0 + 5000 });
    expect(s.phase).toBe("down");
    s = advanceReboot(s, { type: "connector", online: true, now: t0 + 60_000 });
    expect(s.phase).toBe("idle");
  });
  it("sin desconexión observada vuelve a normal pasado el plazo", () => {
    const s = advanceReboot({ phase: "requested", startedAt: t0 }, { type: "tick", now: t0 + 6 * 60_000 });
    expect(s.phase).toBe("idle");
    expect(advanceReboot({ phase: "requested", startedAt: t0 }, { type: "tick", now: t0 + 60_000 }).phase).toBe("requested");
  });
  it("un fallo del reinicio lo cancela", () => {
    expect(advanceReboot({ phase: "requested", startedAt: t0 }, { type: "failed", now: t0 }).phase).toBe("idle");
  });
});

describe("pestañas con teclado", () => {
  it("flechas, Home y End con vuelta circular", () => {
    expect(VIEW_TABS.map((t) => t.id)).toEqual(["updates", "monitoring", "security", "processes", "storage", "power", "permissions"]);
    expect(VIEW_TABS.find((t) => t.id === "monitoring")?.label).toBe("Monitoreo");
    expect(tabAfterKey("updates", "ArrowRight")).toBe("monitoring");
    expect(tabAfterKey("monitoring", "ArrowRight")).toBe("security");
    expect(tabAfterKey("permissions", "ArrowRight")).toBe("updates");
    expect(tabAfterKey("processes", "ArrowRight")).toBe("storage");
    expect(tabAfterKey("storage", "ArrowRight")).toBe("power");
    expect(tabAfterKey("updates", "ArrowLeft")).toBe("permissions");
    expect(tabAfterKey("security", "Home")).toBe("updates");
    expect(tabAfterKey("security", "End")).toBe("permissions");
    expect(tabAfterKey("security", "a")).toBeNull();
  });
});

describe("formulario de permisos", () => {
  const draft = { allowActions: true, allowPty: false, allowTasks: false, filesMode: "list", roots: " /srv/app \n\n/var/www/\n", filesWrite: true } as const;

  it("una carpeta por línea; ida y vuelta sin cambios", () => {
    const parsed = draftToPermissions(draft);
    expect(parsed).toEqual({ ok: true, value: { allowActions: true, allowPty: false, allowTasks: false, fileRoots: ["/srv/app", "/var/www"], filesWrite: true } });
    if (parsed.ok) expect(draftToPermissions(permissionsToDraft(parsed.value))).toEqual(parsed);
    const all = { allowActions: true, allowPty: true, allowTasks: false, fileRoots: ["/"], filesWrite: false };
    expect(draftToPermissions(permissionsToDraft(all))).toEqual({ ok: true, value: all });
  });

  it("apagar las acciones apaga ficheros y escritura; sin ficheros no hay escritura", () => {
    expect(draftToPermissions({ ...draft, allowActions: false })).toEqual({ ok: true, value: { allowActions: false, allowPty: false, allowTasks: false, fileRoots: [], filesWrite: false } });
    expect(draftToPermissions({ ...draft, filesMode: "none" })).toMatchObject({ ok: true, value: { fileRoots: [], filesWrite: false } });
  });

  it("no deja abrir todo el sistema con una barra en la lista, ni una lista vacía o no válida", () => {
    for (const roots of ["/", "", "srv/app", "/srv/../etc"]) expect(draftToPermissions({ ...draft, roots }).ok, roots).toBe(false);
  });

  it("la terminal solo cuenta como activa con las dos llaves", () => {
    expect(effectivePermissions(caps({ allowPty: true }), false).allowPty).toBe(false);
    expect(effectivePermissions(caps({ allowPty: true }), true).allowPty).toBe(true);
  });
});

describe("shutdownBlock", () => {
  it("un connector anterior a v0.11.0 no sabe apagar: el botón se bloquea con el motivo", () => {
    expect(shutdownBlock("v0.10.9")).toBe("Actualiza el connector a v0.11.0 para apagar desde el panel");
    expect(shutdownBlock("0.4.1")).toBe("Actualiza el connector a v0.11.0 para apagar desde el panel");
  });

  it("v0.11.0 o posterior, o una versión sin esa forma, no se bloquea (decide el connector)", () => {
    expect(shutdownBlock("v0.11.0")).toBeNull();
    expect(shutdownBlock("v1.0.0")).toBeNull();
    expect(shutdownBlock("dev")).toBeNull();
  });
});

describe("tasksToggleBlock", () => {
  it("un connector anterior a v0.10.0 no puede activar «Tareas»", () => {
    expect(tasksToggleBlock("v0.9.9")).toBe("Actualiza el connector a v0.10.0 para usar tareas");
    expect(tasksToggleBlock("0.4.0")).toBe("Actualiza el connector a v0.10.0 para usar tareas");
  });

  it("v0.10.0 o posterior, o una versión sin esa forma, no se bloquea (decide el connector)", () => {
    expect(tasksToggleBlock("v0.10.0")).toBeNull();
    expect(tasksToggleBlock("v1.2.3")).toBeNull();
    expect(tasksToggleBlock("dev")).toBeNull();
  });
});
