// Edición de un servidor: datos, aspecto, pisos (renombrar, ordenar, añadir, borrar), agentes
// (renombrar / mover; los de Hermes solo se mueven) y connector/terminal (panel existente).
// Nada se pinta antes de que el servidor confirme: tras cada PATCH se pide el mundo de nuevo.
import { useEffect, useState } from "react";
import { createFloor, deleteFloor, moveAgent, patchAgent, patchBuilding, patchFloor } from "../../lib/api-client";
import { getSpriteRegistry } from "../../game/sprite-packs";
import { DEPARTMENTS, FLOOR_KINDS, SPRITE_PALETTES, type Agent, type Building, type BuildingStyle, type ConnectorInfo, type Floor, type FloorKind, type TimeOfDay } from "../../lib/types";
import type { TerminalMode, WorldSourceKind } from "../../lib/protocol";
import ConnectorPanel, { ConfirmDialog, primaryButton } from "../ConnectorPanel";
import { ColorField, ErrorLine, Field, Section, SkinPalettePicker, StylePicker, inputClass, useAction } from "./parts";
import { isHexColor, moveFloor, nextFloorPosition } from "./model";
import { formatRelative } from "./format";

export interface EditServerProps {
  building: Building;
  sourceKind: WorldSourceKind;
  onMutated: () => void;
  onOpenTerminal?: (buildingId: string, mode: TerminalMode, trigger: HTMLElement | null) => void;
  onConnectorChange?: (buildingId: string, connector: ConnectorInfo | null) => void;
  /** Abre la vista «Auditoría» del gestor con este servidor elegido. */
  onOpenAudit?: (buildingId: string) => void;
}

const smallButton =
  "inline-flex min-h-7 items-center justify-center border border-line px-2 py-0.5 text-[11px] text-ink hover:border-accent disabled:cursor-not-allowed disabled:opacity-45";

function BuildingDataForm({ building, onMutated }: { building: Building; onMutated: () => void }) {
  const action = useAction();
  const [name, setName] = useState(building.name);
  const [host, setHost] = useState(building.host);
  const [provider, setProvider] = useState(building.provider);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    setName(building.name);
    setHost(building.host);
    setProvider(building.provider);
  }, [building.name, building.host, building.provider]);
  const dirty = name !== building.name || host !== building.host || provider !== building.provider;
  const valid = name.trim().length > 0 && name.trim().length <= 64;
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!dirty || !valid) return;
        void action.run(async () => {
          await patchBuilding(building.id, { name: name.trim(), host: host.trim(), provider: provider.trim() });
          setSaved(true);
          onMutated();
        });
      }}
    >
      <div className="grid gap-2 min-[560px]:grid-cols-3">
        <Field label="Nombre" value={name} onChange={(v) => { setName(v); setSaved(false); }} disabled={action.pending} testId="edit-name" maxLength={64} />
        <Field label="Host" value={host} onChange={(v) => { setHost(v); setSaved(false); }} disabled={action.pending} testId="edit-host" maxLength={255} />
        <Field label="Proveedor" value={provider} onChange={(v) => { setProvider(v); setSaved(false); }} disabled={action.pending} testId="edit-provider" maxLength={64} />
      </div>
      <ErrorLine message={action.error} />
      <div className="flex items-center gap-2">
        <button type="submit" data-testid="edit-save-data" className={primaryButton} disabled={action.pending || !dirty || !valid}>
          {action.pending ? "Guardando…" : "Guardar datos"}
        </button>
        {saved && !dirty && <span role="status" className="text-[11px] text-[#34D399]">Guardado</span>}
      </div>
    </form>
  );
}

function SkinForm({ building, onMutated }: { building: Building; onMutated: () => void }) {
  const action = useAction();
  const [style, setStyle] = useState<BuildingStyle | null>(building.skin.style ?? null);
  const [facade, setFacade] = useState(building.skin.facadeColor);
  const [accent, setAccent] = useState(building.skin.accentColor);
  const [tod, setTod] = useState<TimeOfDay>(building.skin.timeOfDay);
  const [saved, setSaved] = useState(false);
  const dirty = style !== (building.skin.style ?? null) || facade !== building.skin.facadeColor || accent !== building.skin.accentColor || tod !== building.skin.timeOfDay;
  const valid = isHexColor(facade) && isHexColor(accent);
  const touch = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setSaved(false);
  };
  return (
    <div className="space-y-2">
      <StylePicker value={style} onChange={touch(setStyle)} facade={facade} accent={accent} disabled={action.pending} />
      <SkinPalettePicker facade={facade} accent={accent} disabled={action.pending} onPick={(f, a) => { touch(setFacade)(f); touch(setAccent)(a); }} />
      <div className="grid gap-2 min-[480px]:grid-cols-2">
        <ColorField label="Color de fachada" value={facade} onChange={touch(setFacade)} disabled={action.pending} testId="edit-facade" />
        <ColorField label="Color de acento" value={accent} onChange={touch(setAccent)} disabled={action.pending} testId="edit-accent" />
      </div>
      <div role="radiogroup" aria-label="Iluminación del edificio" className="flex gap-1.5">
        {(["night", "day"] as const).map((value) => (
          <label key={value} className={`flex cursor-pointer items-center border px-3 py-1.5 text-[11px] uppercase tracking-[0.12em] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${tod === value ? "border-accent text-accent" : "border-line text-ink"}`}>
            <input type="radio" name="edit-tod" className="sr-only" checked={tod === value} disabled={action.pending} onChange={() => touch(setTod)(value)} />
            {value === "night" ? "Fachada de noche" : "Fachada de día"}
          </label>
        ))}
      </div>
      <ErrorLine message={valid ? action.error : "Los colores deben ser #RRGGBB"} />
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="edit-save-skin"
          className={primaryButton}
          disabled={action.pending || !dirty || !valid}
          onClick={() =>
            void action.run(async () => {
              // style null = automático: se envía el skin sin estilo y el Worker conserva el valor vigente; por eso solo se manda si hay uno.
              await patchBuilding(building.id, { skin: { facadeColor: facade, accentColor: accent, timeOfDay: tod, ...(style ? { style } : {}) } });
              setSaved(true);
              onMutated();
            })
          }
        >
          {action.pending ? "Guardando…" : "Guardar aspecto"}
        </button>
        {saved && !dirty && <span role="status" className="text-[11px] text-[#34D399]">Guardado</span>}
      </div>
    </div>
  );
}

function FloorRow({
  floor,
  floors,
  onMutated,
  onAskDelete,
}: {
  floor: Floor;
  floors: Floor[];
  onMutated: () => void;
  onAskDelete: (floor: Floor) => void;
}) {
  const action = useAction();
  const [name, setName] = useState(floor.name);
  useEffect(() => setName(floor.name), [floor.name]);
  const dirty = name.trim() !== floor.name && name.trim().length > 0;
  const swap = (direction: "up" | "down") => {
    const changes = moveFloor(floors, floor.id, direction);
    if (!changes) return;
    void action.run(async () => {
      for (const change of changes) await patchFloor(change.id, { position: change.position });
      onMutated();
    });
  };
  const sorted = [...floors].sort((a, b) => a.position - b.position);
  const index = sorted.findIndex((f) => f.id === floor.id);
  return (
    <li className="space-y-1 border border-line p-2" data-testid="edit-floor">
      <div className="flex flex-wrap items-center gap-1.5">
        <span aria-hidden="true" className="inline-block size-2.5 shrink-0" style={{ backgroundColor: DEPARTMENTS[floor.kind].color }} />
        <input
          aria-label={`Nombre del piso (${DEPARTMENTS[floor.kind].label})`}
          value={name}
          maxLength={64}
          disabled={action.pending}
          onChange={(event) => setName(event.target.value)}
          className={`${inputClass} mt-0 min-w-0 flex-1 py-1 text-xs`}
        />
        <select
          aria-label="Departamento"
          value={floor.kind}
          disabled={action.pending}
          onChange={(event) => {
            const kind = FLOOR_KINDS.find((k) => k === event.target.value);
            if (kind && kind !== floor.kind) void action.run(async () => { await patchFloor(floor.id, { kind }); onMutated(); });
          }}
          className={`${inputClass} mt-0 w-auto py-1 text-xs`}
        >
          {FLOOR_KINDS.map((kind) => (
            <option key={kind} value={kind}>{DEPARTMENTS[kind].label}</option>
          ))}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" className={smallButton} disabled={action.pending || !dirty} onClick={() => void action.run(async () => { await patchFloor(floor.id, { name: name.trim() }); onMutated(); })}>
          Renombrar
        </button>
        <button type="button" className={smallButton} aria-label={`Subir el piso ${floor.name}`} disabled={action.pending || index === sorted.length - 1} onClick={() => swap("up")}>
          ↑ Subir
        </button>
        <button type="button" className={smallButton} aria-label={`Bajar el piso ${floor.name}`} disabled={action.pending || index === 0} onClick={() => swap("down")}>
          ↓ Bajar
        </button>
        <button type="button" className={`${smallButton} border-alert text-alert`} disabled={action.pending} onClick={() => onAskDelete(floor)}>
          Eliminar
        </button>
      </div>
      <ErrorLine message={action.error} />
    </li>
  );
}

function AgentRow({ agent, floor, floors, onMutated }: { agent: Agent; floor: Floor; floors: Floor[]; onMutated: () => void }) {
  const action = useAction();
  const [name, setName] = useState(agent.name);
  useEffect(() => setName(agent.name), [agent.name]);
  const [role, setRole] = useState(agent.role);
  useEffect(() => setRole(agent.role), [agent.role]);
  const packs = getSpriteRegistry().packs;
  // Los agentes de Hermes los descubre el connector: solo se pueden mover de piso.
  const readOnly = agent.source === "hermes";
  const dirty = (name.trim() !== agent.name && name.trim().length > 0) || role.trim() !== agent.role;
  return (
    <li className="space-y-1 border border-line p-2" data-testid="edit-agent">
      <div className="flex flex-wrap items-center gap-1.5">
        {readOnly ? (
          <span className="min-w-0 flex-1 truncate text-xs text-ink">
            {agent.name} <span className="text-[10px] uppercase text-ink-dim">· Hermes (solo mover y sprite)</span>
          </span>
        ) : (
          <>
            <input aria-label={`Nombre del agente ${agent.name}`} value={name} maxLength={64} disabled={action.pending} onChange={(event) => setName(event.target.value)} className={`${inputClass} mt-0 min-w-0 flex-1 py-1 text-xs`} />
            <input aria-label={`Rol del agente ${agent.name}`} value={role} maxLength={64} disabled={action.pending} onChange={(event) => setRole(event.target.value)} className={`${inputClass} mt-0 w-32 py-1 text-xs`} />
            <button type="button" className={smallButton} disabled={action.pending || !dirty} onClick={() => void action.run(async () => { await patchAgent(agent.id, { name: name.trim(), role: role.trim() }); onMutated(); })}>
              Guardar
            </button>
          </>
        )}
        <select
          aria-label={`Mover a ${agent.name} a otro piso`}
          value={floor.id}
          disabled={action.pending}
          onChange={(event) => {
            const target = event.target.value;
            if (target !== floor.id) void action.run(async () => { await moveAgent(agent.id, target); onMutated(); });
          }}
          className={`${inputClass} mt-0 w-auto max-w-40 py-1 text-xs`}
        >
          {floors.map((f) => (
            <option key={f.id} value={f.id}>{f.name} · {DEPARTMENTS[f.kind].label}{f.agents.length >= f.capacity && f.id !== floor.id ? " (lleno)" : ""}</option>
          ))}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="flex items-center gap-1">
          <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">Pack</span>
          <select
            aria-label={`Pack de sprites de ${agent.name}`}
            value={packs.some((p) => p.id === agent.sprite.pack) ? agent.sprite.pack : "core"}
            disabled={action.pending}
            onChange={(event) => void action.run(async () => { await patchAgent(agent.id, { sprite: { pack: event.target.value, palette: agent.sprite.palette } }); onMutated(); })}
            className={`${inputClass} mt-0 w-auto py-1 text-xs`}
            data-testid="agent-pack"
          >
            {packs.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">Paleta</span>
          <select
            aria-label={`Paleta de ${agent.name}`}
            value={agent.sprite.palette}
            disabled={action.pending}
            onChange={(event) => {
              const palette = SPRITE_PALETTES.find((p) => p === event.target.value);
              if (palette) void action.run(async () => { await patchAgent(agent.id, { sprite: { pack: agent.sprite.pack, palette } }); onMutated(); });
            }}
            className={`${inputClass} mt-0 w-auto py-1 text-xs`}
            data-testid="agent-palette"
          >
            {SPRITE_PALETTES.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </label>
      </div>
      <ErrorLine message={action.error} />
    </li>
  );
}

function AddFloor({ building, onMutated }: { building: Building; onMutated: () => void }) {
  const action = useAction();
  const [kind, setKind] = useState<FloorKind>("workspace");
  const [name, setName] = useState("");
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const finalName = name.trim() || DEPARTMENTS[kind].label;
        void action.run(async () => {
          await createFloor({ buildingId: building.id, name: finalName, kind, position: nextFloorPosition(building.floors) });
          setName("");
          onMutated();
        });
      }}
    >
      <label className="text-[11px] uppercase tracking-[0.14em] text-ink-dim">
        Departamento
        <select value={kind} onChange={(event) => { const next = FLOOR_KINDS.find((k) => k === event.target.value); if (next) setKind(next); }} disabled={action.pending} data-testid="add-floor-kind" className={`${inputClass} w-auto`}>
          {FLOOR_KINDS.map((k) => (
            <option key={k} value={k}>{DEPARTMENTS[k].label}</option>
          ))}
        </select>
      </label>
      <div className="min-w-32 flex-1">
        <Field label="Nombre (opcional)" value={name} onChange={setName} disabled={action.pending} maxLength={64} testId="add-floor-name" />
      </div>
      <button type="submit" data-testid="add-floor" className={primaryButton} disabled={action.pending}>
        {action.pending ? "Añadiendo…" : "Añadir piso"}
      </button>
      <div className="basis-full"><ErrorLine message={action.error} /></div>
    </form>
  );
}

export default function EditServer({ building, sourceKind, onMutated, onOpenTerminal, onConnectorChange, onOpenAudit }: EditServerProps) {
  const [floorToDelete, setFloorToDelete] = useState<Floor | null>(null);
  const deletion = useAction();
  const floors = [...building.floors].sort((a, b) => b.position - a.position);
  const allFloors = building.floors;
  const connectorActions = {
    ...(onOpenTerminal ? { onOpenTerminal } : {}),
    ...(onConnectorChange ? { onConnectorChange } : {}),
    ...(onOpenAudit ? { onOpenAudit } : {}),
  };

  return (
    <div className="space-y-4" data-testid="edit-server">
      <Section title="Datos">
        <BuildingDataForm building={building} onMutated={onMutated} />
      </Section>
      <Section title="Aspecto">
        <SkinForm building={building} onMutated={onMutated} />
      </Section>
      <Section title={`Pisos (${building.floors.length})`}>
        {floors.length === 0 && <p className="text-xs text-ink-dim">Este servidor no tiene pisos.</p>}
        <ul className="space-y-1.5">
          {floors.map((floor) => (
            <FloorRow key={floor.id} floor={floor} floors={allFloors} onMutated={onMutated} onAskDelete={(f) => { deletion.clearError(); setFloorToDelete(f); }} />
          ))}
        </ul>
        <AddFloor building={building} onMutated={onMutated} />
      </Section>
      {allFloors.some((f) => f.agents.length > 0) && (
        <Section title="Agentes">
          <ul className="space-y-1.5">
            {floors.flatMap((floor) => floor.agents.map((agent) => <AgentRow key={agent.id} agent={agent} floor={floor} floors={floors} onMutated={onMutated} />))}
          </ul>
        </Section>
      )}
      <Section title="Connector y terminal">
        <ConnectorPanel building={building} sourceKind={sourceKind} relativeTime={formatRelative} {...connectorActions} />
      </Section>

      {floorToDelete && (
        <ConfirmDialog
          title="Eliminar piso"
          testId="floor-delete-dialog"
          confirmLabel="Eliminar piso"
          danger
          busy={deletion.pending}
          error={deletion.error}
          onCancel={() => setFloorToDelete(null)}
          onConfirm={() =>
            void deletion.run(async () => {
              await deleteFloor(floorToDelete.id);
              setFloorToDelete(null);
              onMutated();
            })
          }
        >
          <p>
            Se eliminará el piso <strong>{floorToDelete.name}</strong>
            {floorToDelete.agents.length > 0 ? ` y sus ${floorToDelete.agents.length} agentes` : ""}. Esta acción no se puede deshacer.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
