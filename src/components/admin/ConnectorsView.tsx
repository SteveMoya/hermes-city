// Vista «Conectores»: el connector instalado de cada servidor (estado, versión y último latido
// medidos) y su actualización en lote. El lote es un bucle en cliente sobre la acción
// `connector.update` de siempre: la misma petición, autorizada y auditada por servidor en el Worker.
// «Reinstalar» funciona igual, de uno en uno y con la contraseña (ver reinstall.ts).
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { getServerAdmin, pollAction, requestAction } from "../../lib/admin-api";
import type { World } from "../../lib/types";
import { relativeTime } from "../../lib/notifications-model";
import { CONNECTOR_STATUS_INFO, ConfirmDialog, StatusChip, errorText, labelClass, useTicker } from "../ConnectorPanel";
import { ActionButton, exactTime } from "./views/parts";
import {
  allUpdatableSelected,
  batchSummary,
  connectorRows,
  outcomeOfRecord,
  pruneSelection,
  runBatch,
  selectAllUpdatable,
  startBatch,
  toggleSelection,
  updatableIds,
  type BatchItem,
  type BatchKind,
  type BatchItemStatus,
  type ConnectorRow,
} from "./connectors-model";
import { inputClass } from "./parts";
import { REINSTALL_STEP_TEXT, reinstallServer, stopsBatch } from "./reinstall";

export interface ConnectorsViewProps {
  world: World;
  /** Con datos reales (modo API); en demo la lista se ve pero no se puede actualizar. */
  isApi: boolean;
  /** Abre la vista «Instalar connector» del servidor. */
  onInstall: (buildingId: string) => void;
}

const DEMO_REASON = "Modo demo: la actualización de connectors solo funciona con datos reales (modo API).";

const RESULT_INFO: Record<BatchItemStatus, { label: string; color: string }> = {
  pending: { label: "Pendiente", color: "#94A3B8" },
  running: { label: "En curso", color: "#60A5FA" },
  ok: { label: "Hecho", color: "#34D399" },
  error: { label: "Error", color: "#F87171" },
};

const smallButton =
  "inline-flex min-h-7 items-center justify-center border border-line px-2 py-0.5 text-[11px] text-ink hover:border-accent disabled:cursor-not-allowed disabled:opacity-45";
const checkboxClass = "size-4 shrink-0 accent-[#38BDF8] disabled:cursor-not-allowed disabled:opacity-45";

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function RowResult({ item }: { item: BatchItem }) {
  const info = RESULT_INFO[item.status];
  return (
    <p data-testid="connector-row-result" data-result={item.status} className="mt-2 break-words border-l-2 pl-2 text-[11px]" style={{ borderColor: info.color }}>
      <span className="font-semibold uppercase tracking-[0.1em]" style={{ color: info.color }}>
        {info.label}
        {item.status === "running" ? "…" : ""}
      </span>
      {item.message && <span className="text-ink-dim"> · {item.message}</span>}
    </p>
  );
}

function Row({
  row,
  now,
  checked,
  locked,
  isApi,
  result,
  onToggle,
  onInstall,
}: {
  row: ConnectorRow;
  now: number;
  checked: boolean;
  locked: boolean;
  isApi: boolean;
  result: BatchItem | undefined;
  onToggle: () => void;
  onInstall: () => void;
}) {
  const selectable = row.updatable && isApi && !locked;
  return (
    <li data-testid="connector-row" data-building-id={row.buildingId} data-status={row.status} className="border border-line p-3">
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          data-testid="connector-row-select"
          className={`${checkboxClass} mt-0.5`}
          aria-label={`Seleccionar ${row.name} para actualizar su connector`}
          checked={checked}
          disabled={!selectable}
          title={row.blockedReason ?? (isApi ? undefined : DEMO_REASON)}
          onChange={onToggle}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-ink" data-testid="connector-row-name">{row.name}</p>
              <p className="truncate text-[11px] text-ink-dim">{row.host || "sin host"}</p>
            </div>
            <span data-testid="connector-row-status">
              {row.status === "none" ? (
                <span className="inline-flex border border-line px-1.5 py-0.5 text-[11px] uppercase tracking-[0.12em] text-ink-dim">Sin connector</span>
              ) : (
                <StatusChip info={CONNECTOR_STATUS_INFO[row.status]} />
              )}
            </span>
          </div>
          <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <div className="min-w-0">
              <dt className={labelClass}>Versión instalada</dt>
              <dd className="break-words text-ink" data-testid="connector-row-version">
                {row.status === "none" ? "—" : (row.version ?? <span className="text-ink-dim">no declarada</span>)}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className={labelClass}>Último latido</dt>
              <dd className="text-ink" data-testid="connector-row-heartbeat">
                {row.lastHeartbeatAt ? (
                  <time dateTime={row.lastHeartbeatAt} title={exactTime(row.lastHeartbeatAt)}>{relativeTime(row.lastHeartbeatAt, now)}</time>
                ) : row.status === "none" ? (
                  "—"
                ) : (
                  <span className="text-ink-dim">sin latidos registrados</span>
                )}
              </dd>
            </div>
          </dl>
          {row.blockedReason && (
            <p className="mt-2 text-[11px] text-ink-dim" data-testid="connector-row-blocked">{row.blockedReason}</p>
          )}
          {row.status === "none" && (
            <div className="mt-2">
              <button type="button" data-testid="connector-row-install" className={smallButton} onClick={onInstall} disabled={!isApi}>
                Instalar connector
              </button>
            </div>
          )}
          {result && <RowResult item={result} />}
        </div>
      </div>
    </li>
  );
}

export default function ConnectorsView({ world, isApi, onInstall }: ConnectorsViewProps) {
  const rows = useMemo(() => connectorRows(world.buildings), [world.buildings]);
  const [selected, setSelected] = useState<string[]>([]);
  const [batch, setBatch] = useState<BatchItem[] | null>(null);
  const [running, setRunning] = useState(false);
  const [confirming, setConfirming] = useState<BatchKind | null>(null);
  const [kind, setKind] = useState<BatchKind>("update");
  const [password, setPassword] = useState("");
  const passwordId = useId();
  const now = useTicker(true, 15_000);
  const selectAllId = useId();
  const alive = useRef(true);
  const controller = useRef(new AbortController());

  useEffect(() => {
    alive.current = true;
    const ctl = new AbortController();
    controller.current = ctl;
    return () => {
      alive.current = false;
      ctl.abort();
    };
  }, []);

  // La selección efectiva nunca incluye a quien dejó de ser actualizable (p. ej. el connector se cayó).
  const effective = pruneSelection(selected, rows);
  const targets = startBatch(rows, effective);
  const updatableCount = updatableIds(rows).length;
  const installed = rows.filter((row) => row.status !== "none").length;
  const canSelect = isApi && !running && updatableCount > 0;
  const canUpdate = isApi && !running && targets.length > 0;
  const reason = !isApi
    ? DEMO_REASON
    : running
      ? "Hay un lote en curso."
      : updatableCount === 0
        ? "No hay ningún connector en línea que actualizar."
        : targets.length === 0
          ? "Selecciona al menos un connector en línea."
          : null;
  const summary = batch ? batchSummary(batch, kind) : null;

  const closeDialog = (): void => {
    setConfirming(null);
    setPassword("");
  };

  const launch = (next: BatchKind): void => {
    const items = startBatch(rows, effective);
    const secret = password;
    closeDialog();
    if (items.length === 0) return;
    setRunning(true);
    setKind(next);
    setBatch(items);
    const signal = controller.current.signal;
    // Contraseña incorrecta: los demás no se intentan, o el lote agotaría los intentos de la cuenta.
    let stopped: unknown = null;
    const update = async (item: BatchItem) => {
      // Misma petición que la acción individual: el Worker exige el nombre del servidor en `confirm`.
      const record = await requestAction(item.buildingId, { action: "connector.update", confirm: item.name }, { signal });
      return outcomeOfRecord(await pollAction(item.buildingId, record.id, { signal }));
    };
    const reinstall = async (item: BatchItem) => {
      if (stopped !== null) throw stopped;
      try {
        const { capabilities } = await getServerAdmin(item.buildingId, { signal });
        if (capabilities.managed) return { status: "ok" as const, message: "Ya se gestionaba desde el panel" };
        await reinstallServer({ id: item.buildingId, name: item.name }, secret, {
          signal,
          onStep: (step) => {
            if (alive.current) setBatch((prev) => prev?.map((row) => (row.buildingId === item.buildingId ? { ...row, message: REINSTALL_STEP_TEXT[step] } : row)) ?? null);
          },
        });
        return { status: "ok" as const, message: "Sus permisos se cambian ahora en la pestaña «Permisos»" };
      } catch (error) {
        if (stopsBatch(error)) stopped = error;
        throw error;
      }
    };
    void runBatch(
      items,
      next === "update" ? update : reinstall,
      (state) => {
        if (alive.current) setBatch(state);
      },
      (error) => (isAbort(error) ? "Seguimiento cancelado: revisa el historial del servidor." : errorText(error)),
      // De uno en uno: si algo va mal en el primero, se ve antes de que le toque al siguiente.
      next === "update" ? undefined : 1,
    ).then(() => {
      if (!alive.current) return;
      setRunning(false);
      setSelected([]);
    });
  };

  if (rows.length === 0) {
    return (
      <p className="border border-line p-4 text-center text-xs text-ink-dim" data-testid="connectors-empty">
        Aún no hay servidores. Crea uno en «Servidores» para instalar su connector.
      </p>
    );
  }

  return (
    <div className="space-y-3" data-testid="connectors-view">
      <p className="text-xs text-ink-dim" data-testid="connectors-count">
        {installed} de {rows.length} {rows.length === 1 ? "servidor" : "servidores"} con connector · {updatableCount} en línea
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2 border border-line p-2">
        <label htmlFor={selectAllId} className="inline-flex min-w-0 items-center gap-2 text-xs text-ink">
          <input
            id={selectAllId}
            type="checkbox"
            data-testid="connectors-select-all"
            className={checkboxClass}
            checked={allUpdatableSelected(rows, effective)}
            disabled={!canSelect}
            onChange={() => setSelected(selectAllUpdatable(rows, effective))}
          />
          Seleccionar todos los actualizables ({updatableCount})
        </label>
        <div className="flex flex-wrap gap-2">
          <ActionButton testId="connectors-reinstall-selected" enabled={canUpdate} reason={reason} onClick={() => setConfirming("reinstall")}>
            Reinstalar seleccionados ({targets.length})
          </ActionButton>
          <ActionButton testId="connectors-update-selected" variant="primary" enabled={canUpdate} reason={reason} onClick={() => setConfirming("update")}>
            Actualizar seleccionados ({targets.length})
          </ActionButton>
        </div>
      </div>
      {!isApi && (
        <p className="text-[11px] text-ink-dim" data-testid="connectors-demo-note">{DEMO_REASON}</p>
      )}

      {summary && (
        <p
          role="status"
          data-testid="connectors-batch-summary"
          className={`border px-3 py-1.5 text-xs ${!summary.done ? "border-accent text-accent" : summary.failed > 0 ? "border-[#FBBF24] text-[#FBBF24]" : "border-[#34D399] text-[#34D399]"}`}
        >
          {summary.text}
        </p>
      )}

      <ul className="space-y-2" data-testid="connectors-list">
        {rows.map((row) => (
          <Row
            key={row.buildingId}
            row={row}
            now={now}
            checked={effective.includes(row.buildingId)}
            locked={running}
            isApi={isApi}
            result={batch?.find((item) => item.buildingId === row.buildingId)}
            onToggle={() => setSelected(toggleSelection(effective, rows, row.buildingId))}
            onInstall={() => onInstall(row.buildingId)}
          />
        ))}
      </ul>

      {confirming && (
        <ConfirmDialog
          title={confirming === "update" ? "Actualizar connectors" : "Reinstalar connectors"}
          testId="connectors-batch-dialog"
          confirmLabel={`${confirming === "update" ? "Actualizar" : "Reinstalar"} ${targets.length} ${targets.length === 1 ? "connector" : "connectors"}`}
          busy={false}
          error={null}
          confirmDisabled={targets.length === 0}
          onCancel={closeDialog}
          onConfirm={() => launch(confirming)}
        >
          {confirming === "update" ? (
            <p>
              Se instalará la última Release firmada y se reiniciará el servicio del connector en {targets.length === 1 ? "este servidor" : `estos ${targets.length} servidores`}:
            </p>
          ) : (
            <p>
              Los permisos de {targets.length === 1 ? "este servidor" : `estos ${targets.length} servidores`} pasarán a cambiarse desde el panel, conservando los que tienen. Después,
              quien tenga tu contraseña podrá activar también la terminal o los ficheros:
            </p>
          )}
          <ul className="max-h-40 list-inside list-disc overflow-y-auto border border-line p-2" data-testid="connectors-batch-targets">
            {targets.map((item) => (
              <li key={item.buildingId} className="break-words">
                <span data-testid="connectors-batch-target" className="font-semibold text-ink">{item.name}</span>
              </li>
            ))}
          </ul>
          {confirming === "update" ? (
            <p>
              Cada servidor pierde la conexión con el panel unos segundos. Si una Release no tiene firma válida, en ese servidor no se toca
              nada; un fallo no detiene al resto.
            </p>
          ) : (
            <>
              <p>
                Se hace de uno en uno y cada servidor pierde la conexión unos segundos. Los que ya se gestionan desde el panel no se tocan, y el
                que no arranque vuelve solo a su configuración anterior.
              </p>
              <label htmlFor={passwordId} className={labelClass}>
                Tu contraseña del panel
              </label>
              <input
                id={passwordId}
                type="password"
                autoComplete="current-password"
                data-testid="connectors-reinstall-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className={inputClass}
              />
              <p className="text-[11px] text-ink-dim">Si entras con Cloudflare Access, déjala vacía.</p>
            </>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
