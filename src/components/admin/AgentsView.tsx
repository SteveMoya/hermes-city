// Pestaña «Agentes»: los agentes que el connector descubre en cada servidor (Hermes, OpenCode, Antigravity),
// qué hacen ahora y, para los perfiles de Hermes, sus tareas: enviar, seguir (sondeo cada 4 s) y cancelar.
// También el interruptor «Colaboración» del servidor (parte B) y el origen de las tareas que delegó otro servidor.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { cancelTask, createTask, getCollaboration, getServerAdmin, listTasks, setCollaboration } from "../../lib/admin-api";
import type { ServerCapabilities } from "../../lib/admin-protocol";
import { relativeTime } from "../../lib/notifications-model";
import { TASK_LIMITS, checkTaskRequest, isTerminalTask, type AgentTask, type TaskStatus } from "../../lib/tasks-protocol";
import { AGENT_STATE_INFO, type Agent, type Building, type StateInfo, type World } from "../../lib/types";
import { errorText, labelClass, primaryButton, secondaryButton, useTicker } from "../ConnectorPanel";
import {
  AGENT_RUNTIME_LABELS,
  TASK_STATUS_LABELS,
  agentActivity,
  agentTaskBlock,
  canCancelTask,
  groupTasks,
  isHermesProfile,
  listedAgents,
  runtimeOf,
  taskOrigin,
  taskSendBlock,
} from "./agents-model";
import { ErrorLine, inputClass, useAction } from "./parts";
import type { ViewTabId } from "./views/model";

/** Intervalo del sondeo de tareas mientras el detalle de un perfil está abierto. */
const TASK_POLL_MS = 4_000;

const TASK_STATUS_COLORS: Record<TaskStatus, string> = {
  sending: "#60A5FA",
  queued: "#CBD5E1",
  running: "#34D399",
  attention: "#FBBF24",
  done: "#34D399",
  cancelling: "#FBBF24",
  cancelled: "#94A3B8",
  failed: "#F87171",
};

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

function TaskItem({ task, origin, cancelling, onCancel }: { task: AgentTask; origin: string | null; cancelling: boolean; onCancel: () => void }) {
  return (
    <li data-testid="task-item" data-task-id={task.id} className="space-y-1 border border-line p-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p data-testid="task-title" className="min-w-0 break-words text-xs font-semibold text-ink">
          {task.title}
        </p>
        <Chip testId="task-status" info={{ label: TASK_STATUS_LABELS[task.status], color: TASK_STATUS_COLORS[task.status] }} />
      </div>
      {origin && (
        <p data-testid="task-origin" className="text-[11px] uppercase tracking-[0.12em] text-accent">
          {origin}
        </p>
      )}
      {/* El resultado se muestra siempre, también si falló o se canceló: el agente pudo hacer parte. */}
      <p data-testid="task-result" className="whitespace-pre-wrap break-words text-[11px] text-ink-dim">
        {task.result ?? (isTerminalTask(task.status) ? "Sin resultado." : "Sin resultado todavía.")}
      </p>
      {task.error && (
        <p data-testid="task-error" className="break-words text-[11px] text-alert">
          {task.error}
        </p>
      )}
      {canCancelTask(task) && (
        <button type="button" data-testid="task-cancel" className={`${secondaryButton} !min-h-7 !px-2 !py-0.5`} disabled={cancelling} onClick={onCancel}>
          Cancelar
        </button>
      )}
    </li>
  );
}

function NewTaskForm({ building, profile, onCreated }: { building: Building; profile: string; onCreated: (task: AgentTask) => void }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const action = useAction();
  const titleId = useId();
  const bodyId = useId();
  const submit = () => {
    const check = checkTaskRequest({ profile, title, body });
    if (!check.ok) {
      setInvalid(check.error);
      return;
    }
    setInvalid(null);
    void action.run(async () => {
      const task = await createTask(building.id, check.value);
      setTitle("");
      setBody("");
      onCreated(task);
    });
  };
  return (
    <form
      data-testid="task-form"
      className="space-y-2 border border-line p-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p className={labelClass}>Nueva tarea</p>
      <div>
        <label htmlFor={titleId} className={labelClass}>
          Título
        </label>
        <input id={titleId} data-testid="task-title-input" value={title} maxLength={TASK_LIMITS.titleMax} autoComplete="off" onChange={(event) => setTitle(event.target.value)} className={inputClass} />
      </div>
      <div>
        <label htmlFor={bodyId} className={labelClass}>
          Instrucciones
        </label>
        <textarea id={bodyId} data-testid="task-body-input" rows={4} value={body} maxLength={TASK_LIMITS.bodyMax} onChange={(event) => setBody(event.target.value)} className={inputClass} />
      </div>
      <ErrorLine message={invalid ?? action.error} />
      <button type="submit" data-testid="task-submit" className={primaryButton} disabled={action.pending}>
        {action.pending ? "Enviando…" : "Enviar tarea"}
      </button>
    </form>
  );
}

function AgentDetail({
  agent,
  building,
  buildings,
  isApi,
  capabilities,
  onOpenTab,
}: {
  agent: Agent;
  building: Building;
  buildings: readonly Building[];
  isApi: boolean;
  capabilities: ServerCapabilities | null;
  /** Abre una pestaña de la ficha de este servidor. */
  onOpenTab: (tab: ViewTabId) => void;
}) {
  const profile = isHermesProfile(agent);
  const [tasks, setTasks] = useState<AgentTask[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const cancel = useAction();
  const alive = useRef(true);

  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        const next = await listTasks(building.id, { signal });
        if (!alive.current) return;
        setTasks(next);
        setLoadError(null);
      } catch (caught) {
        if (isAbort(caught) || !alive.current) return;
        setLoadError(errorText(caught));
      }
    },
    [building.id],
  );

  // Sondeo cada 4 s mientras el detalle del perfil está abierto; se corta al cerrarlo o cambiar de servidor.
  useEffect(() => {
    alive.current = true;
    if (!profile || !isApi) return;
    const controller = new AbortController();
    let busy = false;
    const tick = () => {
      if (busy) return;
      busy = true;
      void load(controller.signal).finally(() => {
        busy = false;
      });
    };
    tick();
    const id = window.setInterval(tick, TASK_POLL_MS);
    return () => {
      alive.current = false;
      window.clearInterval(id);
      controller.abort();
    };
  }, [profile, isApi, load]);

  const upsert = (task: AgentTask) => setTasks((prev) => [task, ...(prev ?? []).filter((t) => t.id !== task.id)]);
  const reason = agentTaskBlock(agent);
  const sendBlock = profile ? taskSendBlock(building, capabilities) : null;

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
        <p role="note" data-testid="agent-no-tasks" className="border border-line px-3 py-2 text-xs text-ink-dim">
          {reason}
        </p>
      )}

      {profile && sendBlock && (
        <div role="note" data-testid="task-send-block" data-code={sendBlock.code} className="space-y-2 border border-line px-3 py-2 text-xs text-ink-dim">
          <p>{sendBlock.text}</p>
          {sendBlock.code === "permission" && (
            <button type="button" data-testid="open-permissions" className={primaryButton} onClick={() => onOpenTab("permissions")}>
              Abrir «Permisos»
            </button>
          )}
          {sendBlock.code === "outdated" && (
            <button type="button" data-testid="open-connector-update" className={primaryButton} onClick={() => onOpenTab("updates")}>
              Actualizar el connector
            </button>
          )}
        </div>
      )}
      {profile && isApi && !sendBlock && <NewTaskForm building={building} profile={agent.name} onCreated={upsert} />}

      {profile && isApi && (
        <div className="space-y-3">
          <ErrorLine message={loadError ?? cancel.error} />
          {tasks === null && !loadError && (
            <p role="status" className="text-xs text-ink-dim">
              Cargando tareas…
            </p>
          )}
          {tasks !== null &&
            groupTasks(tasks, agent.name).map((group) => (
              <div key={group.id} data-testid={`task-group-${group.id}`} className="space-y-1.5">
                <h4 className={labelClass}>
                  {group.label} ({group.tasks.length})
                </h4>
                {group.tasks.length === 0 ? (
                  <p className="text-[11px] text-ink-dim">Ninguna.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {group.tasks.map((task) => (
                      <TaskItem
                        key={task.id}
                        task={task}
                        origin={taskOrigin(task, buildings)}
                        cancelling={cancel.pending}
                        onCancel={() => void cancel.run(async () => upsert(await cancelTask(building.id, task.id)))}
                      />
                    ))}
                  </ul>
                )}
              </div>
            ))}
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

export default function AgentsView({ world, isApi, onOpenTab }: { world: World; isApi: boolean; onOpenTab: (buildingId: string, tab: ViewTabId) => void }) {
  const [buildingId, setBuildingId] = useState(() => (world.buildings.find((b) => listedAgents(b).length > 0) ?? world.buildings[0])?.id ?? "");
  const [agentId, setAgentId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<ServerCapabilities | null>(null);
  const [capsError, setCapsError] = useState<string | null>(null);
  const selectId = useId();
  const now = useTicker(true, 15_000);
  const building = world.buildings.find((b) => b.id === buildingId) ?? null;
  const agents = building ? listedAgents(building) : [];
  const agent = agents.find((a) => a.id === agentId) ?? null;

  // Permisos confirmados del servidor: deciden si se pueden enviar tareas («Tareas»).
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
          El connector no ha encontrado agentes de Hermes, OpenCode ni Antigravity en este servidor.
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
        <AgentDetail key={`${building.id}:${agent.id}`} agent={agent} building={building} buildings={world.buildings} isApi={isApi} capabilities={capabilities} onOpenTab={(tab) => onOpenTab(building.id, tab)} />
      )}
    </div>
  );
}
