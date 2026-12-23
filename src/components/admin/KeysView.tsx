// Vista «Claves»: claves de API y de MCP con las que un agente opera los servidores sin sesión de
// navegador. Lista corta con búsqueda y detalle al pulsar, alta (el secreto se muestra una sola vez),
// revocación, eliminación y, por servidor, la concesión de terminal completa. El secreto solo vive en
// el estado local de este componente: nunca en estado global, `localStorage` ni la URL, y se pierde al
// volver a la lista o cerrar.
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { createAgentKey, deleteAgentKey, listAgentKeys, revokeAgentKey, setAgentKeyPtyGrant } from "../../lib/keys-client";
import {
  AGENT_KEY_KINDS,
  AGENT_KEY_MAX_ACTIVE,
  AGENT_KEY_MAX_EXPIRY_DAYS,
  AGENT_KEY_NAME_MAX,
  AGENT_KEY_PTY_RECOMMENDED_EXPIRY_DAYS,
  AGENT_KEY_SCOPES,
  AGENT_KEY_SCOPE_LABELS,
  type AgentKeyInfo,
  type AgentKeyStatus,
} from "../../lib/keys-protocol";
import { filterByQuery } from "../../lib/text-search";
import type { World } from "../../lib/types";
import { CONNECTOR_STATUS_INFO, ConfirmDialog, StatusChip, dangerButton, errorText, labelClass, primaryButton, secondaryButton, useTicker } from "../ConnectorPanel";
import { ErrorLine, inputClass, useAction } from "./parts";
import SearchBox from "./SearchBox";
import { confirmTypedMatches } from "./views/model";
import { exactTime } from "./views/parts";
import {
  DEFAULT_KEY_DRAFT,
  KEY_KIND_LABELS,
  KEY_SCOPE_HINTS,
  KEY_STATUS_LABELS,
  activeKeyCount,
  displayPrefix,
  effectiveStatus,
  expiryLabel,
  hasErrors,
  keyCreateRequest,
  keySearchFields,
  keyServers,
  lastUsedLabel,
  ptyExpiryAboveRecommended,
  ptyGrantRows,
  removeKey,
  replaceKey,
  scopeLabels,
  sortKeys,
  toggleBuilding,
  toggleScope,
  usageExample,
  validateKeyDraft,
  type KeyBuilding,
  type KeyDraft,
  type KeyDraftErrors,
  type PtyGrantRow,
} from "./keys-model";

export interface KeysViewProps {
  world: World;
  /** Con datos reales (modo API); en demo no hay Worker que emita ni compruebe claves. */
  isApi: boolean;
}

type Mode = { kind: "list" } | { kind: "create" } | { kind: "secret"; key: AgentKeyInfo; secret: string };

// Colores de estado de siempre (los del connector): activa = en línea, caducada = ámbar, revocada = rojo.
const STATUS_COLOR: Record<AgentKeyStatus, string> = {
  active: CONNECTOR_STATUS_INFO.online.color,
  expired: CONNECTOR_STATUS_INFO.offline.color,
  revoked: CONNECTOR_STATUS_INFO.revoked.color,
};

// En móvil los objetivos táctiles suben a 40 px; en escritorio conservan los 32 px del sistema.
const touch = "max-[860px]:min-h-10";
const optionClass =
  "flex min-h-10 cursor-pointer items-start gap-2.5 border border-line px-2.5 py-2 text-xs text-ink hover:border-accent has-[:checked]:border-accent has-[:checked]:bg-accent/10 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent";
const boxClass = "mt-0.5 size-4 shrink-0 accent-accent";

const dateFormat = new Intl.DateTimeFormat("es-DO", { day: "2-digit", month: "2-digit", year: "numeric" });

function dateOnly(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "fecha desconocida" : dateFormat.format(at);
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/* ------------------------------------------------------------------ */
/* Fila de la lista                                                     */
/* ------------------------------------------------------------------ */

function Datum({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className={labelClass}>{label}</dt>
      <dd className="break-words text-ink" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

function PtyGrants({ keyInfo, rows, onChanged }: { keyInfo: AgentKeyInfo; rows: PtyGrantRow[]; onChanged: (next: AgentKeyInfo) => void }) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<PtyGrantRow | null>(null);
  const action = useAction();
  const panelId = useId();
  const granted = rows.filter((row) => row.granted).length;

  const change = (row: PtyGrantRow, enabled: boolean): void => {
    void action.run(async () => {
      onChanged(await setAgentKeyPtyGrant(keyInfo.id, row.buildingId, enabled));
      setConfirming(null);
    });
  };

  return (
    <section className="mt-3 border-t border-line pt-3" data-testid="key-pty">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-ink">
          <span className={labelClass}>Terminal completa</span>
          <span className="ml-2 tabular-nums" data-testid="key-pty-summary">
            {rows.length === 0 ? "sin servidores" : `permitida en ${granted} de ${rows.length} ${rows.length === 1 ? "servidor" : "servidores"}`}
          </span>
        </p>
        <button type="button" data-testid="key-pty-open" aria-expanded={open} aria-controls={panelId} className={`${secondaryButton} ${touch}`} onClick={() => setOpen(!open)}>
          {open ? "Ocultar servidores" : "Gestionar por servidor"}
        </button>
      </div>
      {open && (
        <div id={panelId} className="mt-2 space-y-2">
          <p className="text-[11px] leading-relaxed text-ink-dim">
            El alcance no basta: la clave solo abre un shell en los servidores que permitas aquí, y solo si tienen activada la
            terminal completa (pestaña «Permisos» del servidor).
          </p>
          <ErrorLine message={confirming ? null : action.error} />
          {rows.length === 0 ? (
            <p className="text-xs text-ink-dim" data-testid="key-pty-empty">Los servidores de esta clave ya no existen.</p>
          ) : (
            <ul className="divide-y divide-line border border-line">
              {rows.map((row) => (
                <li key={row.buildingId} className="flex items-center justify-between gap-3 px-2.5 py-1.5" data-testid="key-pty-row" data-building-id={row.buildingId}>
                  <span className="min-w-0 truncate text-xs text-ink">{row.name}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={row.granted}
                    aria-label={`Permitir terminal completa a «${keyInfo.name}» en ${row.name}`}
                    data-testid="key-pty-toggle"
                    disabled={action.pending}
                    onClick={() => (row.granted ? change(row, false) : setConfirming(row))}
                    className={`inline-flex min-h-8 shrink-0 items-center gap-2 border px-2.5 py-1 text-[11px] uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-colors ${touch} ${row.granted ? "border-accent bg-accent/15 text-accent" : "border-line text-ink-dim hover:border-accent"}`}
                  >
                    <span aria-hidden="true" className={`inline-block size-2 border ${row.granted ? "border-accent bg-accent" : "border-ink-dim"}`} />
                    {row.granted ? "Permitida" : "No permitida"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {confirming && (
        <ConfirmDialog
          title="Permitir terminal completa"
          testId="key-pty-dialog"
          confirmLabel="Permitir en este servidor"
          danger
          busy={action.pending}
          error={action.error}
          onCancel={() => {
            action.clearError();
            setConfirming(null);
          }}
          onConfirm={() => change(confirming, true)}
        >
          <p>
            La clave <strong className="break-words font-semibold" data-testid="key-pty-dialog-key">{keyInfo.name}</strong> podrá abrir un shell en{" "}
            <strong className="break-words font-semibold" data-testid="key-pty-dialog-server">{confirming.name}</strong>.
          </p>
          <p>
            Quien tenga esa clave ejecutará cualquier comando en ese servidor hasta que la clave caduque ({dateOnly(keyInfo.expiresAt)}), la revoques o
            retires este permiso.
          </p>
        </ConfirmDialog>
      )}
    </section>
  );
}

function KeyRow({
  keyInfo,
  buildings,
  now,
  open,
  onToggle,
  onRevoke,
  onDelete,
  onChanged,
}: {
  keyInfo: AgentKeyInfo;
  buildings: readonly KeyBuilding[];
  now: number;
  /** Solo una fila muestra su detalle a la vez: lo decide la vista. */
  open: boolean;
  onToggle: () => void;
  onRevoke: () => void;
  onDelete: () => void;
  onChanged: (next: AgentKeyInfo) => void;
}) {
  const detailId = useId();
  const status = effectiveStatus(keyInfo, now);
  const live = status === "active";
  return (
    <li data-testid="key-row" data-key-id={keyInfo.id} data-status={status} data-open={open ? "true" : "false"} className={`border ${open ? "border-accent" : "border-line"} ${live ? "bg-panel-2/40" : ""}`}>
      {/* Vista corta: nombre, tipo, prefijo y estado. Pulsarla abre el detalle debajo. */}
      <button
        type="button"
        data-testid="key-row-toggle"
        aria-expanded={open}
        aria-controls={open ? detailId : undefined}
        onClick={onToggle}
        className={`flex w-full flex-wrap items-center justify-between gap-2 p-3 text-left hover:bg-panel-2/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent ${touch}`}
      >
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span aria-hidden="true" className="w-3 shrink-0 text-[11px] text-ink-dim">{open ? "▾" : "▸"}</span>
          <span className={`break-words text-sm font-semibold ${live ? "text-ink" : "text-ink-dim"}`} data-testid="key-row-name">{keyInfo.name}</span>
          <span className="border border-line px-1.5 py-0.5 text-[11px] uppercase tracking-[0.12em] text-ink-dim" data-testid="key-row-kind">
            <span className="sr-only">Tipo: </span>
            {KEY_KIND_LABELS[keyInfo.kind]}
          </span>
          <code className="break-all text-[11px] text-ink-dim" data-testid="key-row-prefix" title="Prefijo de la clave: el resto no se guarda">{displayPrefix(keyInfo.prefix)}</code>
        </span>
        <span data-testid="key-row-status" className="shrink-0">
          {/* El chip compartido antepone un texto oculto pensado para connectors: aquí se lee el propio. */}
          <span aria-hidden="true">
            <StatusChip info={{ label: KEY_STATUS_LABELS[status], color: STATUS_COLOR[status] }} />
          </span>
          <span className="sr-only">Estado: {KEY_STATUS_LABELS[status]}</span>
        </span>
      </button>
      {open && <KeyDetail id={detailId} keyInfo={keyInfo} buildings={buildings} now={now} status={status} onRevoke={onRevoke} onDelete={onDelete} onChanged={onChanged} />}
    </li>
  );
}

function KeyDetail({
  id,
  keyInfo,
  buildings,
  now,
  status,
  onRevoke,
  onDelete,
  onChanged,
}: {
  id: string;
  keyInfo: AgentKeyInfo;
  buildings: readonly KeyBuilding[];
  now: number;
  status: AgentKeyStatus;
  onRevoke: () => void;
  onDelete: () => void;
  onChanged: (next: AgentKeyInfo) => void;
}) {
  const servers = keyServers(keyInfo, buildings);
  const grants = ptyGrantRows(keyInfo, buildings, now);
  return (
    <div id={id} data-testid="key-detail" className="border-t border-line p-3">
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs min-[480px]:grid-cols-2">
        <Datum label="Alcances" testId="key-row-scopes">
          <ul className="flex flex-wrap gap-1">
            {scopeLabels(keyInfo.scopes).map((label) => (
              <li key={label} className="border border-line px-1.5 py-0.5 text-[11px]">{label}</li>
            ))}
          </ul>
        </Datum>
        <Datum label="Servidores" testId="key-row-servers">
          {servers.all ? (
            "Todos"
          ) : (
            <ul className="flex flex-wrap gap-1">
              {servers.items.map((item) => (
                <li key={item.buildingId} className={`border border-line px-1.5 py-0.5 text-[11px] ${item.known ? "" : "text-ink-dim"}`}>
                  {item.name}
                  {!item.known && " (eliminado)"}
                </li>
              ))}
            </ul>
          )}
        </Datum>
        {keyInfo.scopes.includes("tasks:delegate") && (
          <Datum label="Delega desde" testId="key-row-origin">
            {keyInfo.originBuildingId === null ? (
              <span className="text-ink-dim">Ningún servidor (se borró): crea otra clave</span>
            ) : (
              (buildings.find((b) => b.id === keyInfo.originBuildingId)?.name ?? keyInfo.originBuildingId)
            )}
          </Datum>
        )}
        <Datum label={status === "expired" ? "Caducó" : "Caduca"} testId="key-row-expires">
          <time dateTime={keyInfo.expiresAt} title={exactTime(keyInfo.expiresAt)} className="tabular-nums">
            {dateOnly(keyInfo.expiresAt)} · {expiryLabel(keyInfo.expiresAt, now)}
          </time>
        </Datum>
        <Datum label="Último uso" testId="key-row-last-used">
          {keyInfo.lastUsedAt ? (
            <time dateTime={keyInfo.lastUsedAt} title={exactTime(keyInfo.lastUsedAt)} className="tabular-nums">{lastUsedLabel(keyInfo.lastUsedAt, now)}</time>
          ) : (
            <span className="text-ink-dim">{lastUsedLabel(null, now)}</span>
          )}
        </Datum>
        <Datum label="Creada por" testId="key-row-created">
          {keyInfo.createdBy} ·{" "}
          <time dateTime={keyInfo.createdAt} title={exactTime(keyInfo.createdAt)} className="tabular-nums">{dateOnly(keyInfo.createdAt)}</time>
        </Datum>
        {keyInfo.revokedAt && (
          <Datum label="Revocada" testId="key-row-revoked">
            <time dateTime={keyInfo.revokedAt} title={exactTime(keyInfo.revokedAt)} className="tabular-nums">{dateOnly(keyInfo.revokedAt)}</time>
          </Datum>
        )}
      </dl>

      {grants && <PtyGrants keyInfo={keyInfo} rows={grants} onChanged={onChanged} />}

      <div className="mt-3 flex flex-wrap justify-end gap-2 border-t border-line pt-3">
        {status !== "revoked" && (
          <button type="button" data-testid="key-row-revoke" className={`${dangerButton} ${touch}`} onClick={onRevoke}>
            Revocar
          </button>
        )}
        <button type="button" data-testid="key-row-delete" className={`${dangerButton} ${touch}`} onClick={onDelete}>
          Eliminar
        </button>
      </div>
    </div>
  );
}

/** Eliminar exige escribir el nombre exacto de la clave (mismo criterio que la confirmación por nombre de servidor). */
function DeleteKeyDialog({ keyInfo, onCancel, onDeleted }: { keyInfo: AgentKeyInfo; onCancel: () => void; onDeleted: (id: string) => void }) {
  const action = useAction();
  const [typed, setTyped] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  return (
    <ConfirmDialog
      title="Eliminar clave"
      testId="key-delete-dialog"
      confirmLabel="Eliminar clave"
      danger
      busy={action.pending}
      error={action.error}
      confirmDisabled={!confirmTypedMatches(typed, keyInfo.name)}
      initialFocus={inputRef}
      onCancel={onCancel}
      onConfirm={() =>
        void action.run(async () => {
          onDeleted(await deleteAgentKey(keyInfo.id));
        })
      }
    >
      <p>
        Vas a eliminar <strong className="break-words font-semibold" data-testid="key-delete-name">{keyInfo.name}</strong>{" "}
        <code className="break-all text-ink-dim">({displayPrefix(keyInfo.prefix)})</code>.
      </p>
      <p>
        Si sigue activa, los agentes que la usen pierden el acceso al instante y sus terminales abiertas se cierran. La clave desaparece de la lista; la
        auditoría conserva el registro. No se puede deshacer.
      </p>
      <label htmlFor={inputId} className={labelClass}>
        Escribe el nombre exacto de la clave para confirmar
      </label>
      <input
        ref={inputRef}
        id={inputId}
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        disabled={action.pending}
        autoComplete="off"
        spellCheck={false}
        data-testid="key-delete-input"
        placeholder={keyInfo.name}
        className={inputClass}
      />
    </ConfirmDialog>
  );
}

/* ------------------------------------------------------------------ */
/* Alta                                                                 */
/* ------------------------------------------------------------------ */

function FieldError({ field, message }: { field: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p role="alert" id={`key-error-${field}`} data-testid={`key-error-${field}`} className="mt-1.5 border border-alert px-2 py-1.5 text-xs text-alert">
      {message}
    </p>
  );
}

function CreateForm({ buildings, onCancel, onCreated }: { buildings: readonly KeyBuilding[]; onCancel: () => void; onCreated: (key: AgentKeyInfo, secret: string) => void }) {
  const [draft, setDraft] = useState<KeyDraft>(DEFAULT_KEY_DRAFT);
  const [submitted, setSubmitted] = useState(false);
  const action = useAction();
  const nameId = useId();
  const expiryId = useId();
  const originId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const knownIds = useMemo(() => buildings.map((b) => b.id), [buildings]);
  // Los errores aparecen tras el primer intento de envío y se corrigen en vivo.
  const errors: KeyDraftErrors = submitted ? validateKeyDraft(draft, knownIds) : {};
  const withPty = draft.scopes.includes("terminal:pty");

  useEffect(() => {
    nameRef.current?.focus({ preventScroll: true });
  }, []);

  const submit = (event: SyntheticEvent<HTMLFormElement, SubmitEvent>): void => {
    event.preventDefault();
    setSubmitted(true);
    if (hasErrors(validateKeyDraft(draft, knownIds))) return;
    void action.run(async () => {
      const created = await createAgentKey(keyCreateRequest(draft, knownIds));
      onCreated(created.key, created.secret);
    });
  };

  return (
    <form className="space-y-4" data-testid="key-form" noValidate onSubmit={submit}>
      <div>
        <label htmlFor={nameId} className={labelClass}>Nombre</label>
        <input
          ref={nameRef}
          id={nameId}
          type="text"
          value={draft.name}
          maxLength={AGENT_KEY_NAME_MAX + 20}
          disabled={action.pending}
          autoComplete="off"
          spellCheck={false}
          placeholder="p. ej. agente de despliegue"
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? "key-error-name" : undefined}
          data-testid="key-name"
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          className={`${inputClass} ${touch}`}
        />
        <p className="mt-1 text-[11px] text-ink-dim">Para reconocerla en la lista y en la auditoría. Máximo {AGENT_KEY_NAME_MAX} caracteres.</p>
        <FieldError field="name" message={errors.name} />
      </div>

      <fieldset className="border-t border-line pt-3" disabled={action.pending}>
        <legend className={`${labelClass} float-left mb-2 w-full`}>Tipo</legend>
        <div className="clear-both grid grid-cols-1 gap-1.5 min-[480px]:grid-cols-2">
          {AGENT_KEY_KINDS.map((kind) => (
            <label key={kind} className={optionClass}>
              <input type="radio" name="key-kind" className={boxClass} checked={draft.kind === kind} data-testid={`key-kind-${kind}`} onChange={() => setDraft({ ...draft, kind })} />
              <span>
                <span className="block font-semibold">Clave de {KEY_KIND_LABELS[kind]}</span>
                <span className="block text-[11px] text-ink-dim">{kind === "api" ? "Peticiones REST con cabecera Authorization." : "Para un cliente MCP (servidor de herramientas)."}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="border-t border-line pt-3" disabled={action.pending} aria-describedby={errors.scopes ? "key-error-scopes" : undefined}>
        <legend className={`${labelClass} float-left mb-2 w-full`}>Alcances</legend>
        <div className="clear-both space-y-1.5">
          {AGENT_KEY_SCOPES.map((scope) => (
            <label key={scope} className={optionClass}>
              <input type="checkbox" className={boxClass} checked={draft.scopes.includes(scope)} data-testid={`key-scope-${scope}`} onChange={() => setDraft({ ...draft, scopes: toggleScope(draft.scopes, scope) })} />
              <span>
                <span className="block font-semibold">{AGENT_KEY_SCOPE_LABELS[scope]}</span>
                <span className="block text-[11px] text-ink-dim">{KEY_SCOPE_HINTS[scope]}</span>
              </span>
            </label>
          ))}
        </div>
        <FieldError field="scopes" message={errors.scopes} />
        {withPty && (
          <div role="note" data-testid="key-pty-warning" className="mt-2 space-y-1.5 border border-alert px-2.5 py-2 text-xs leading-relaxed text-ink">
            <p className="font-semibold uppercase tracking-[0.12em] text-alert">Equivale a un shell en el servidor</p>
            <p>Quien obtenga esta clave podrá ejecutar cualquier comando en los servidores donde la permitas, hasta que caduque o la revoques.</p>
            <p>Crear la clave no abre ninguna terminal: después tendrás que permitirla servidor a servidor desde la lista.</p>
            <p>
              Caducidad recomendada con este alcance: {AGENT_KEY_PTY_RECOMMENDED_EXPIRY_DAYS} días.
              {ptyExpiryAboveRecommended(draft) && (
                <button
                  type="button"
                  data-testid="key-pty-use-recommended"
                  className={`${secondaryButton} ${touch} ml-2`}
                  onClick={() => setDraft({ ...draft, expiryDays: String(AGENT_KEY_PTY_RECOMMENDED_EXPIRY_DAYS) })}
                >
                  Usar {AGENT_KEY_PTY_RECOMMENDED_EXPIRY_DAYS} días
                </button>
              )}
            </p>
          </div>
        )}
      </fieldset>

      {draft.scopes.includes("tasks:delegate") && (
        <div className="border-t border-line pt-3">
          <label htmlFor={originId} className={labelClass}>
            Servidor de origen
          </label>
          <select
            id={originId}
            value={draft.originBuildingId}
            disabled={action.pending}
            aria-invalid={errors.origin ? true : undefined}
            aria-describedby={errors.origin ? "key-error-origin" : undefined}
            data-testid="key-origin"
            onChange={(event) => setDraft({ ...draft, originBuildingId: event.target.value })}
            className={`${inputClass} ${touch}`}
          >
            <option value="">Elige un servidor…</option>
            {buildings.map((building) => (
              <option key={building.id} value={building.id}>
                {building.name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-ink-dim">
            Las tareas que delegue la clave saldrán siempre de este servidor. Origen y destino necesitan «Colaboración» activa en la pestaña «Agentes».
          </p>
          <FieldError field="origin" message={errors.origin} />
        </div>
      )}

      <fieldset className="border-t border-line pt-3" disabled={action.pending} aria-describedby={errors.servers ? "key-error-servers" : undefined}>
        <legend className={`${labelClass} float-left mb-2 w-full`}>Servidores</legend>
        <div className="clear-both grid grid-cols-1 gap-1.5 min-[480px]:grid-cols-2">
          <label className={optionClass}>
            <input type="radio" name="key-servers" className={boxClass} checked={draft.allServers} data-testid="key-servers-all" onChange={() => setDraft({ ...draft, allServers: true })} />
            <span>
              <span className="block font-semibold">Todos</span>
              <span className="block text-[11px] text-ink-dim">Incluye los que añadas más adelante.</span>
            </span>
          </label>
          <label className={optionClass}>
            <input type="radio" name="key-servers" className={boxClass} checked={!draft.allServers} data-testid="key-servers-some" onChange={() => setDraft({ ...draft, allServers: false })} />
            <span>
              <span className="block font-semibold">Solo los que elija</span>
              <span className="block text-[11px] text-ink-dim">Limita acciones y terminal; las lecturas globales no se filtran.</span>
            </span>
          </label>
        </div>
        {!draft.allServers &&
          (buildings.length === 0 ? (
            <p className="mt-2 text-xs text-ink-dim">Aún no hay servidores que elegir.</p>
          ) : (
            <ul className="mt-1.5 grid grid-cols-1 gap-1.5 min-[480px]:grid-cols-2" data-testid="key-server-list">
              {buildings.map((building) => (
                <li key={building.id}>
                  <label className={`${optionClass} items-center`}>
                    <input
                      type="checkbox"
                      className={`${boxClass} mt-0`}
                      checked={draft.buildingIds.includes(building.id)}
                      data-testid={`key-server-${building.id}`}
                      onChange={() => setDraft({ ...draft, buildingIds: toggleBuilding(draft.buildingIds, building.id) })}
                    />
                    <span className="min-w-0 truncate">{building.name}</span>
                  </label>
                </li>
              ))}
            </ul>
          ))}
        <FieldError field="servers" message={errors.servers} />
      </fieldset>

      <div className="border-t border-line pt-3">
        <label htmlFor={expiryId} className={labelClass}>Caducidad (días)</label>
        <input
          id={expiryId}
          type="text"
          inputMode="numeric"
          value={draft.expiryDays}
          disabled={action.pending}
          autoComplete="off"
          aria-invalid={errors.expiry ? true : undefined}
          aria-describedby={errors.expiry ? "key-error-expiry" : undefined}
          data-testid="key-expiry"
          onChange={(event) => setDraft({ ...draft, expiryDays: event.target.value })}
          className={`${inputClass} ${touch} max-w-32 tabular-nums`}
        />
        <p className="mt-1 text-[11px] text-ink-dim">Toda clave caduca. Entre 1 y {AGENT_KEY_MAX_EXPIRY_DAYS} días.</p>
        <FieldError field="expiry" message={errors.expiry} />
      </div>

      <ErrorLine message={action.error} />
      <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-3">
        <button type="button" data-testid="key-cancel" className={`${secondaryButton} ${touch}`} onClick={onCancel} disabled={action.pending}>
          Cancelar
        </button>
        <button type="submit" data-testid="key-submit" className={`${primaryButton} ${touch}`} disabled={action.pending}>
          {action.pending ? "Creando…" : "Crear clave"}
        </button>
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------ */
/* Secreto (una sola vez)                                               */
/* ------------------------------------------------------------------ */

function SecretPanel({ keyInfo, secret, onDone }: { keyInfo: AgentKeyInfo; secret: string; onDone: () => void }) {
  const [note, setNote] = useState<"copied" | "selected" | null>(null);
  const secretRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const example = usageExample(keyInfo.kind, window.location.origin, keyInfo.scopes);

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  const copy = async (): Promise<void> => {
    let copied = true;
    try {
      await navigator.clipboard.writeText(secret);
    } catch {
      // Sin permiso de portapapeles: el secreto queda seleccionado para copiarlo a mano.
      copied = false;
      const node = secretRef.current;
      if (node) window.getSelection()?.selectAllChildren(node);
    }
    setNote(copied ? "copied" : "selected");
  };

  return (
    <div className="space-y-4" data-testid="key-secret-panel">
      <div>
        <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold uppercase tracking-[0.18em] text-ink outline-none">
          Clave creada
        </h3>
        <p className="mt-1 break-words text-xs text-ink-dim">
          {keyInfo.name} · {KEY_KIND_LABELS[keyInfo.kind]} · caduca el {dateOnly(keyInfo.expiresAt)}
        </p>
      </div>

      <div className="border border-accent p-3">
        <p className={labelClass}>Secreto</p>
        <code ref={secretRef} data-testid="key-secret" className="mt-1.5 block select-all break-all border border-line bg-night px-2.5 py-2 text-sm text-ink">
          {secret}
        </code>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" data-testid="key-secret-copy" className={`${primaryButton} ${touch}`} onClick={() => void copy()}>
            Copiar
          </button>
          <span role="status" aria-live="polite" data-testid="key-secret-copy-status" className="text-[11px] text-ink-dim">
            {note === "copied" ? "Copiado" : note === "selected" ? "No se pudo copiar: el secreto quedó seleccionado" : ""}
          </span>
        </div>
        <p data-testid="key-secret-warning" className="mt-2 text-xs leading-relaxed text-ink">
          <strong className="font-semibold text-alert">No volverás a verlo.</strong> Guárdalo ahora en el gestor de secretos del agente: el panel solo conserva su huella
          y, si lo pierdes, tendrás que revocar la clave y crear otra.
        </p>
      </div>

      <div>
        <p className={labelClass}>{example.title}</p>
        <pre data-testid="key-usage" className="mt-1.5 max-w-full overflow-x-auto whitespace-pre-wrap break-all border border-line bg-night px-2.5 py-2 text-xs leading-relaxed text-ink">
          {example.code}
        </pre>
        {example.note && (
          <p className="mt-1.5 text-[11px] text-ink-dim" data-testid="key-usage-note">{example.note}</p>
        )}
      </div>

      {keyInfo.scopes.includes("terminal:pty") && (
        <p className="border border-line px-2.5 py-2 text-xs leading-relaxed text-ink" data-testid="key-secret-pty-next">
          Esta clave aún no abre ninguna terminal completa: permítela servidor a servidor desde su detalle en la lista.
        </p>
      )}

      <div className="flex justify-end border-t border-line pt-3">
        <button type="button" data-testid="key-secret-done" className={`${primaryButton} ${touch}`} onClick={onDone}>
          Ya lo guardé: volver a la lista
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Vista                                                                */
/* ------------------------------------------------------------------ */

export default function KeysView({ world, isApi }: KeysViewProps) {
  const [keys, setKeys] = useState<AgentKeyInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [toRevoke, setToRevoke] = useState<AgentKeyInfo | null>(null);
  const [toDelete, setToDelete] = useState<AgentKeyInfo | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const revoke = useAction();
  const now = useTicker(true, 30_000);
  const buildings: readonly KeyBuilding[] = world.buildings;

  useEffect(() => {
    if (!isApi) return;
    const controller = new AbortController();
    setKeys(null);
    setLoadError(null);
    listAgentKeys({ signal: controller.signal })
      .then(setKeys)
      .catch((caught: unknown) => {
        if (!controller.signal.aborted && !isAbort(caught)) setLoadError(errorText(caught));
      });
    return () => controller.abort();
  }, [isApi, attempt]);

  if (!isApi) {
    return (
      <div className="space-y-2 border border-line p-4 text-xs leading-relaxed" data-testid="keys-demo-note">
        <p className="font-semibold uppercase tracking-[0.14em] text-ink">Las claves requieren el Worker</p>
        <p className="text-ink-dim">
          Una clave de agente la emite y la comprueba el Worker, que solo guarda su huella. En el modo demo no hay Worker, así que aquí no se pueden crear ni listar
          claves. Despliega tu instancia e inicia sesión para gestionarlas.
        </p>
      </div>
    );
  }

  if (mode.kind === "create") {
    return (
      <div data-testid="keys-view" data-mode="create">
        <CreateForm
          buildings={buildings}
          onCancel={() => setMode({ kind: "list" })}
          onCreated={(key, secret) => {
            setKeys((current) => replaceKey(current ?? [], key));
            setMode({ kind: "secret", key, secret });
          }}
        />
      </div>
    );
  }

  if (mode.kind === "secret") {
    return (
      <div data-testid="keys-view" data-mode="secret">
        <SecretPanel keyInfo={mode.key} secret={mode.secret} onDone={() => setMode({ kind: "list" })} />
      </div>
    );
  }

  const sorted = keys ? sortKeys(keys, now) : [];
  // Filtro solo en el cliente: la lista ya está cargada, ninguna pulsación pide nada al Worker.
  const shown = filterByQuery(sorted, query, (k) => keySearchFields(k, buildings, now));
  const active = keys ? activeKeyCount(keys, now) : 0;
  const full = active >= AGENT_KEY_MAX_ACTIVE;
  const update = (next: AgentKeyInfo): void => setKeys((current) => replaceKey(current ?? [], next));

  return (
    <div className="space-y-3" data-testid="keys-view" data-mode="list">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs tabular-nums text-ink-dim" data-testid="keys-count">
          {keys ? `${active} ${active === 1 ? "clave activa" : "claves activas"} de ${AGENT_KEY_MAX_ACTIVE} · ${keys.length} en total` : "Claves de API y de MCP para agentes"}
        </p>
        <button type="button" data-testid="keys-new" className={`${primaryButton} ${touch}`} disabled={keys === null || full} onClick={() => setMode({ kind: "create" })}>
          + Nueva clave
        </button>
      </div>
      {full && (
        <p className="text-[11px] text-ink-dim" data-testid="keys-full-note">
          Límite de {AGENT_KEY_MAX_ACTIVE} claves activas alcanzado: revoca alguna antes de crear otra.
        </p>
      )}

      {loadError && (
        <div className="space-y-2" data-testid="keys-error">
          <ErrorLine message={`No se pudieron cargar las claves: ${loadError}`} />
          <button type="button" data-testid="keys-retry" className={`${secondaryButton} ${touch}`} onClick={() => setAttempt((n) => n + 1)}>
            Reintentar
          </button>
        </div>
      )}
      {!loadError && keys === null && (
        <p role="status" className="border border-line p-4 text-center text-xs text-ink-dim" data-testid="keys-loading">
          Cargando claves…
        </p>
      )}
      {keys && keys.length === 0 && (
        <div className="space-y-1 border border-line p-4 text-center text-xs" data-testid="keys-empty">
          <p className="text-ink">Aún no hay claves.</p>
          <p className="text-ink-dim">Crea una para que un agente lea el estado de tus servidores o actúe sobre ellos sin tu sesión.</p>
        </div>
      )}
      {sorted.length > 0 && (
        <SearchBox
          value={query}
          onChange={setQuery}
          label="Buscar claves"
          placeholder="Nombre, prefijo, tipo, alcance, estado, servidor o autor"
          testId="keys-search"
          shown={shown.length}
          total={sorted.length}
        />
      )}
      {shown.length > 0 && (
        <ul className="space-y-2" data-testid="keys-list">
          {shown.map((keyInfo) => (
            <KeyRow
              key={keyInfo.id}
              keyInfo={keyInfo}
              buildings={buildings}
              now={now}
              open={openId === keyInfo.id}
              onToggle={() => setOpenId((current) => (current === keyInfo.id ? null : keyInfo.id))}
              onRevoke={() => {
                revoke.clearError();
                setToRevoke(keyInfo);
              }}
              onDelete={() => setToDelete(keyInfo)}
              onChanged={update}
            />
          ))}
        </ul>
      )}

      {toRevoke && (
        <ConfirmDialog
          title="Revocar clave"
          testId="key-revoke-dialog"
          confirmLabel="Revocar clave"
          danger
          busy={revoke.pending}
          error={revoke.error}
          onCancel={() => setToRevoke(null)}
          onConfirm={() =>
            void revoke.run(async () => {
              update(await revokeAgentKey(toRevoke.id));
              setToRevoke(null);
            })
          }
        >
          <p>
            Vas a revocar <strong className="break-words font-semibold" data-testid="key-revoke-name">{toRevoke.name}</strong>{" "}
            <code className="break-all text-ink-dim">({displayPrefix(toRevoke.prefix)})</code>.
          </p>
          <p>Los agentes que la usen pierden el acceso al instante y sus terminales abiertas se cierran. No se puede deshacer: habría que crear otra clave.</p>
        </ConfirmDialog>
      )}

      {toDelete && (
        <DeleteKeyDialog
          keyInfo={toDelete}
          onCancel={() => setToDelete(null)}
          onDeleted={(id) => {
            setKeys((current) => removeKey(current ?? [], id));
            setOpenId((current) => (current === id ? null : current));
            setToDelete(null);
          }}
        />
      )}
    </div>
  );
}
