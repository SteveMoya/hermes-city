// Pestaña «Agentes»: los agentes que el connector descubre en cada servidor (Hermes, OpenCode, Antigravity,
// Claude Code, Codex), qué hacen ahora y el botón que abre la terminal completa con ese agente: un perfil de Hermes
// con `hermes -p <perfil> --tui`; los demás con su binario fijo (`opencode`, `agy`, `claude`, `codex`). Los
// subagentes de Hermes no tienen botón. También el interruptor «Colaboración» del servidor (parte B).
import { useEffect, useId, useState } from "react";
import { getCollaboration, getServerAdmin, setCollaboration } from "../../lib/admin-api";
import type { ServerCapabilities } from "../../lib/admin-protocol";
import { relativeTime } from "../../lib/notifications-model";
import type { TerminalMode } from "../../lib/protocol";
import { AGENT_STATE_INFO, type Agent, type Building, type StateInfo, type World } from "../../lib/types";
import { errorText, labelClass, primaryButton, useTicker } from "../ConnectorPanel";
import { AGENT_RUNTIME_LABELS, agentActivity, agentLaunchCommand, agentTerminalBlock, listedAgents, runtimeOf, terminalBlock } from "./agents-model";
import { ErrorLine, inputClass, useAction } from "./parts";
import type { ViewTabId } from "./views/model";

export type OpenTerminal = (buildingId: string, mode: TerminalMode, trigger: HTMLElement | null, launch?: string) => void;

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Chip de estado: siempre texto + color, nunca solo color. */
function Chip({ info, testId }: { info: StateInfo; testId?: string }) {
  return (
    <span
      data-testid={testId}
      className="inline-flex shrink-0 items-center gap-1.5 border px-1.5 py-0.5 text-[11px] uppercase tracking-[0.12em]"
      style={{ borderColor: info.color, color: info.color }}
    >
      <span aria-hidden="true" className="inline-block size-2" style={{ backgroundColor: info.color }} />
      {info.label}
    </span>
  );
}

function RuntimeBadge({ agent }: { agent: Agent }) {
  const runtime = runtimeOf(agent);
  if (!runtime) return null;
  return (
    <span data-testid="agent-runtime" className="inline-flex shrink-0 items-center border border-accent px-1.5 py-0.5 text-[10px] uppercase tracking-[0.12em] text-accent">
      {AGENT_RUNTIME_LABELS[runtime]}
    </span>
  );
}

function AgentRow({ agent, selected, now, onSelect }: { agent: Agent; selected: boolean; now: number; onSelect: () => void }) {
  return (
    <li>
      <button
        type="button"
        data-testid="agent-row"
        aria-pressed={selected}
        onClick={onSelect}
        className={`block w-full border p-2.5 text-left motion-safe:transition-colors ${selected ? "border-accent bg-accent/10" : "border-line hover:border-accent"}`}
      >
        <span className="flex flex-wrap items-center gap-1.5">
          <RuntimeBadge agent={agent} />
          <span data-testid="agent-name" className="min-w-0 truncate text-sm font-semibold text-ink">
            {agent.name}
          </span>
          <Chip info={AGENT_STATE_INFO[agent.state]} />
        </span>
        <span data-testid="agent-activity" className="mt-1 block break-words text-[11px] text-ink">
          {agentActivity(agent)}
        </span>
        <span className="mt-0.5 block text-[11px] text-ink-dim">
          {agent.model || "modelo desconocido"} · <time dateTime={agent.lastSeenAt}>{relativeTime(agent.lastSeenAt, now)}</time>
        </span>
      </button>
    </li>
  );
}

function AgentDetail({
  agent,
  building,
  isApi,
  capabilities,
  onOpenTab,
  onOpenTerminal,
}: {
  agent: Agent;
  building: Building;
  isApi: boolean;
  capabilities: ServerCapabilities | null;
  /** Abre una pestaña de la ficha de este servidor. */
  onOpenTab: (tab: ViewTabId) => void;
  onOpenTerminal?: OpenTerminal | undefined;
}) {
  const reason = agentTerminalBlock(agent);
  const command = agentLaunchCommand(agent);
  const block = command ? terminalBlock(building, capabilities) : null;
  const canOpen = command !== null && block === null && isApi && onOpenTerminal !== undefined;

  return (
    <section data-testid="agent-detail" aria-label={`Detalle de ${agent.name}`} className="space-y-3 border-t border-line pt-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <RuntimeBadge agent={agent} />
        <h3 className="text-sm font-semibold text-ink">{agent.name}</h3>
        <span className="text-[11px] text-ink-dim">{agent.role}</span>
      </div>
      <div>
        <p className={labelClass}>Ahora</p>
        <p data-testid="agent-now" className="break-words text-xs text-ink">
          {agentActivity(agent)}
        </p>
      </div>

      {reason && (
        <p role="note" data-testid="agent-no-terminal" className="border border-line px-3 py-2 text-xs text-ink-dim">
          {reason}
        </p>
      )}

      {command && block && (
        <div role="note" data-testid="terminal-block" data-code={block.code} className="space-y-2 border border-line px-3 py-2 text-xs text-ink-dim">
          <p>{block.text}</p>
          {block.code === "permission" && (
            <button type="button" data-testid="open-permissions" className={primaryButton} onClick={() => onOpenTab("permissions")}>
              Abrir «Permisos»
            </button>
          )}
        </div>
      )}

      {canOpen && (
        <div className="space-y-1.5">
          <button
            type="button"
            data-testid="open-agent-terminal"
            className={primaryButton}
            onClick={(event) => onOpenTerminal(building.id, "pty", event.currentTarget, command)}
          >
            Abrir terminal con este agente
          </button>
          <p className="text-[11px] text-ink-dim">
            Abre la terminal completa del servidor y ejecuta <code data-testid="agent-launch-command" className="text-ink">{command}</code>. Todo queda en la auditoría.
          </p>
        </div>
      )}
    </section>
  );
}

/**
 * Interruptor «Colaboración» del servidor: agentes de otros servidores pueden encargarle tareas y los suyos delegar en
 * otros (con una clave `tasks:delegate`). Apagado por defecto. Apagarlo cancela lo que aún no se envió.
 */
function CollaborationSwitch({ buildingId }: { buildingId: string }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const save = useAction();

  useEffect(() => {
    const controller = new AbortController();
    getCollaboration(buildingId, { signal: controller.signal })
      .then((state) => setEnabled(state.enabled))
      .catch((caught: unknown) => {
        if (!isAbort(caught)) setLoadError(errorText(caught));
      });
    return () => controller.abort();
  }, [buildingId]);

  return (
    <div data-testid="collaboration" className="space-y-1.5 border border-line px-3 py-2">
      <label className="flex cursor-pointer items-start gap-2.5 text-xs text-ink">
        <input
          type="checkbox"
          data-testid="collaboration-toggle"
          className="mt-0.5 size-4 accent-[var(--color-accent)]"
          checked={enabled === true}
          disabled={enabled === null || save.pending}
          onChange={(event) => {
            const next = event.target.checked;
            void save.run(async () => setEnabled((await setCollaboration(buildingId, next)).enabled));
          }}
        />
        <span>
          <span className="block font-semibold">Colaboración</span>
          <span className="block text-[11px] text-ink-dim">
            Otros servidores con «Colaboración» activa pueden encargar tareas a los agentes de este, y los de este delegar en ellos con una clave «Delegar tareas a otros servidores». Recibir también exige el permiso «Tareas». Al apagarla se cancela lo que aún no se envió.
          </span>
        </span>
      </label>
      <ErrorLine message={loadError ?? save.error} />
    </div>
  );
}

export default function AgentsView({
  world,
  isApi,
  onOpenTab,
  onOpenTerminal,
}: {
  world: World;
  isApi: boolean;
  onOpenTab: (buildingId: string, tab: ViewTabId) => void;
  onOpenTerminal?: OpenTerminal;
}) {
  const [buildingId, setBuildingId] = useState(() => (world.buildings.find((b) => listedAgents(b).length > 0) ?? world.buildings[0])?.id ?? "");
  const [agentId, setAgentId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<ServerCapabilities | null>(null);
  const [capsError, setCapsError] = useState<string | null>(null);
  const selectId = useId();
  const now = useTicker(true, 15_000);
  const building = world.buildings.find((b) => b.id === buildingId) ?? null;
  const agents = building ? listedAgents(building) : [];
  const agent = agents.find((a) => a.id === agentId) ?? null;

  // Permisos confirmados del servidor: deciden si se puede abrir la terminal completa.
  useEffect(() => {
    setCapabilities(null);
    setCapsError(null);
    if (!buildingId || !isApi) return;
    const controller = new AbortController();
    getServerAdmin(buildingId, { signal: controller.signal })
      .then((bundle) => setCapabilities(bundle.capabilities))
      .catch((caught: unknown) => {
        if (!isAbort(caught)) setCapsError(errorText(caught));
      });
    return () => controller.abort();
  }, [buildingId, isApi]);

  if (world.buildings.length === 0) return <p className="text-xs text-ink-dim">No hay servidores.</p>;

  return (
    <div className="space-y-3" data-testid="agents-view">
      <label htmlFor={selectId} className={labelClass}>
        Servidor
      </label>
      <select
        id={selectId}
        data-testid="agents-server"
        value={buildingId}
        onChange={(event) => {
          setBuildingId(event.target.value);
          setAgentId(null);
        }}
        className={inputClass}
      >
        {world.buildings.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      <ErrorLine message={capsError} />
      {building && isApi && <CollaborationSwitch key={building.id} buildingId={building.id} />}

      {building && agents.length === 0 && (
        <p data-testid="agents-empty" className="border border-line p-4 text-center text-xs text-ink-dim">
          El connector no ha encontrado agentes de Hermes, OpenCode, Antigravity, Claude Code ni Codex en este servidor.
        </p>
      )}
      {agents.length > 0 && (
        <ul className="space-y-1.5" data-testid="agents-list">
          {agents.map((a) => (
            <AgentRow key={a.id} agent={a} now={now} selected={a.id === agentId} onSelect={() => setAgentId(a.id === agentId ? null : a.id)} />
          ))}
        </ul>
      )}

      {building && agent && (
        <AgentDetail
          key={`${building.id}:${agent.id}`}
          agent={agent}
          building={building}
          isApi={isApi}
          capabilities={capabilities}
          onOpenTab={(tab) => onOpenTab(building.id, tab)}
          onOpenTerminal={onOpenTerminal}
        />
      )}
    </div>
  );
}
