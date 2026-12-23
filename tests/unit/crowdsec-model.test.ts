// CrowdSec (S6): lógica pura de la sección de la pestaña «Seguridad» (sin React ni red).
import { describe, expect, it } from "vitest";
import type { CrowdSecAlert, CrowdSecDecision, CrowdSecState } from "../../src/lib/admin-protocol";
import { filterByQuery } from "../../src/lib/text-search";
import {
  aggregateCrowdSec,
  alertSearchFields,
  decisionCounts,
  decisionSearchFields,
  enrollKeyProblem,
  mapWithLimit,
  sortAlertsNewestFirst,
} from "../../src/components/admin/views/crowdsec-model";
import { crowdsecBlock, describeAction } from "../../src/components/admin/views/model";

const alert = (id: number, createdAt: string, extra: Partial<CrowdSecAlert> = {}): CrowdSecAlert => ({
  id,
  scenario: "crowdsecurity/ssh-bf",
  sourceIp: `192.0.2.${id}`,
  sourceCountry: "DO",
  createdAt,
  eventsCount: 5,
  ...extra,
});
const decision = (id: number, extra: Partial<CrowdSecDecision> = {}): CrowdSecDecision => ({
  id,
  value: `198.51.100.${id}`,
  type: "ban",
  scope: "Ip",
  duration: "3h",
  origin: "crowdsec",
  scenario: "crowdsecurity/ssh-bf",
  ...extra,
});
const state = (alerts: CrowdSecAlert[], decisions: CrowdSecDecision[] = []): CrowdSecState => ({ installed: true, version: "v1.6.4", alerts, decisions, measuredAt: "2026-12-20T12:00:00.000Z" });

describe("versión mínima del connector", () => {
  it("bloquea por debajo de v0.11.0 y deja pasar desde ahí", () => {
    expect(crowdsecBlock("v0.10.3")).toBe("Actualiza el connector a v0.11.0 para usar CrowdSec desde el panel");
    // Sin versión declarada (compilación local) decide el connector, como en el resto de bloqueos por versión.
    expect(crowdsecBlock(null)).toBeNull();
    expect(crowdsecBlock("v0.11.0")).toBeNull();
    expect(crowdsecBlock("v0.12.1")).toBeNull();
  });
});

describe("clave de inscripción", () => {
  it("acepta la forma de la Console y explica por qué rechaza el resto", () => {
    expect(enrollKeyProblem("cl5r8zvzs000009l8bkf4e1fs")).toBeNull();
    expect(enrollKeyProblem("  cl5r8zvzs000009l8bkf4e1fs  ")).toBeNull();
    expect(enrollKeyProblem("")).toBe("Pega la clave de inscripción de la CrowdSec Console.");
    for (const bad of ["corta", "-cl5r8zvzs000009l8bkf4e1fs", "cl5r8 zvzs000009l8bkf4e1fs", "cl5r8zvzs;000009l8bkf4e1fs", "a".repeat(65)]) {
      expect(enrollKeyProblem(bad), bad).toMatch(/formato/);
    }
  });

  it("el historial muestra solo la forma redactada que guarda el Worker", () => {
    expect(describeAction({ action: "crowdsec.enroll", args: { key: "…e1fs" } })).toBe("Inscribir en CrowdSec Console (clave …e1fs)");
    // Nunca se pinta una clave que no venga redactada.
    expect(describeAction({ action: "crowdsec.enroll", args: { key: "cl5r8zvzs000009l8bkf4e1fs" } })).toBe("Inscribir en CrowdSec Console");
    expect(describeAction({ action: "crowdsec.refresh", args: null })).toBe("Actualizar CrowdSec");
  });
});

describe("orden, recuentos y búsqueda", () => {
  it("ordena las alertas de la más reciente a la más antigua sin mutar la lista", () => {
    const list = [alert(1, "2026-12-20T09:00:00.000Z"), alert(2, "2026-12-20T11:00:00.000Z"), alert(3, "2026-12-20T10:00:00.000Z")];
    expect(sortAlertsNewestFirst(list).map((a) => a.id)).toEqual([2, 3, 1]);
    expect(list.map((a) => a.id)).toEqual([1, 2, 3]);
  });

  it("cuenta las decisiones por tipo (de más a menos)", () => {
    expect(decisionCounts([decision(1), decision(2, { type: "captcha" }), decision(3)])).toEqual({ total: 3, byType: [{ type: "ban", count: 2 }, { type: "captcha", count: 1 }] });
    expect(decisionCounts([])).toEqual({ total: 0, byType: [] });
  });

  it("busca alertas por escenario, IP y país, y decisiones por IP, tipo, origen y escenario", () => {
    const alerts = [alert(1, "2026-12-20T09:00:00.000Z"), alert(2, "2026-12-20T09:00:00.000Z", { scenario: "crowdsecurity/http-probing", sourceCountry: "ES" })];
    expect(filterByQuery(alerts, "probing", alertSearchFields).map((a) => a.id)).toEqual([2]);
    expect(filterByQuery(alerts, "192.0.2.1", alertSearchFields).map((a) => a.id)).toEqual([1]);
    expect(filterByQuery(alerts, "es", alertSearchFields).map((a) => a.id)).toEqual([2]);
    const decisions = [decision(1), decision(2, { type: "captcha", origin: "cscli", scenario: null })];
    expect(filterByQuery(decisions, "captcha cscli", decisionSearchFields).map((d) => d.id)).toEqual([2]);
    expect(filterByQuery(decisions, "198.51.100.1", decisionSearchFields).map((d) => d.id)).toEqual([1]);
  });
});

describe("todos los servidores", () => {
  it("cuenta por servidor y mezcla las alertas por hora, con el servidor de cada una", () => {
    const view = aggregateCrowdSec([
      { buildingId: "a", name: "Alfa", state: state([alert(1, "2026-12-20T09:00:00.000Z")], [decision(1), decision(2)]), error: null },
      { buildingId: "b", name: "Beta", state: state([alert(7, "2026-12-20T11:00:00.000Z"), alert(8, "2026-12-20T08:00:00.000Z")]), error: null },
      { buildingId: "c", name: "Gamma", state: { installed: false, version: null, alerts: [], decisions: [], measuredAt: "2026-12-20T12:00:00.000Z" }, error: null },
      { buildingId: "d", name: "Delta", state: null, error: null },
      { buildingId: "e", name: "Épsilon", state: null, error: "Sin conexión" },
    ]);
    expect(view.servers).toEqual([
      { buildingId: "a", name: "Alfa", installed: true, alerts: 1, decisions: 2, measuredAt: "2026-12-20T12:00:00.000Z", error: null },
      { buildingId: "b", name: "Beta", installed: true, alerts: 2, decisions: 0, measuredAt: "2026-12-20T12:00:00.000Z", error: null },
      { buildingId: "c", name: "Gamma", installed: false, alerts: 0, decisions: 0, measuredAt: "2026-12-20T12:00:00.000Z", error: null },
      { buildingId: "d", name: "Delta", installed: null, alerts: 0, decisions: 0, measuredAt: null, error: null },
      { buildingId: "e", name: "Épsilon", installed: null, alerts: 0, decisions: 0, measuredAt: null, error: "Sin conexión" },
    ]);
    expect(view.alerts.map((a) => [a.serverName, a.id])).toEqual([["Beta", 7], ["Alfa", 1], ["Beta", 8]]);
    expect(view.totals).toEqual({ alerts: 3, decisions: 2 });
  });

  it("dos servidores con el mismo id de alerta no se confunden (clave por servidor)", () => {
    const view = aggregateCrowdSec([
      { buildingId: "a", name: "Alfa", state: state([alert(1, "2026-12-20T09:00:00.000Z")]), error: null },
      { buildingId: "b", name: "Beta", state: state([alert(1, "2026-12-20T10:00:00.000Z")]), error: null },
    ]);
    expect(new Set(view.alerts.map((a) => a.key)).size).toBe(2);
  });

  it("mapWithLimit respeta el límite de concurrencia y conserva el orden", async () => {
    let live = 0;
    let peak = 0;
    const out = await mapWithLimit([1, 2, 3, 4, 5], 2, async (n) => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, 5));
      live--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
  });
});
