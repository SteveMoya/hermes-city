// Pestaña «Permisos»: lo que el connector puede hacer en su servidor. Se aplica sin reinstalar y lo que se
// muestra es siempre lo que el connector confirmó. Abrir algo exige nombre y contraseña; cerrarlo, no.
import { useEffect, useId, useRef, useState } from "react";
import { savePermissions } from "../../../lib/admin-api";
import type { ConnectorPermissions, ServerCapabilities } from "../../../lib/admin-protocol";
import { permissionsExpand } from "../../../lib/permissions";
import type { Building } from "../../../lib/types";
import { labelClass, secondaryButton } from "../../ConnectorPanel";
import { reinstallCommand } from "../model";
import { ConfirmNameChip, ErrorLine, inputClass, useAction } from "../parts";
import { draftToPermissions, effectivePermissions, permissionsToDraft, type FilesMode, type PermissionsDraft } from "./model";
import { ActionButton, TypedConfirm } from "./parts";

function Toggle({ label, hint, checked, disabled, testId, onChange }: { label: string; hint: string; checked: boolean; disabled: boolean; testId: string; onChange: (checked: boolean) => void }) {
  const hintId = useId();
  return (
    <div className="border border-line px-3 py-2">
      <label className="flex items-center gap-2 text-sm text-ink">
        <input type="checkbox" data-testid={testId} checked={checked} disabled={disabled} aria-describedby={hintId} onChange={(event) => onChange(event.target.checked)} />
        {label}
      </label>
      <p id={hintId} className="mt-1 text-[11px] leading-relaxed text-ink-dim">
        {hint}
      </p>
    </div>
  );
}

/** Los permisos los fija el host: se explica y se da el comando exacto para pasar a gestionarlos desde aquí. */
function LockedNotice() {
  const command = reinstallCommand(window.location.origin);
  const codeRef = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied("Comando copiado");
    } catch {
      if (codeRef.current) window.getSelection()?.selectAllChildren(codeRef.current);
      setCopied("Selecciona el texto y cópialo con Ctrl+C");
    }
  };
  return (
    <div role="note" data-testid="permissions-locked" className="space-y-2 border border-line px-3 py-2 text-xs text-ink-dim">
      <p className="font-semibold uppercase tracking-[0.12em] text-ink">Bloqueado por el host</p>
      <p>
        Este servidor se instaló con <code>--locked</code> o con una versión anterior del connector, así que sus permisos solo se cambian desde
        el propio servidor. Para gestionarlos aquí, ejecuta allí esta línea una vez. Conserva el registro, y deja todos los permisos apagados
        hasta que los actives en esta pestaña. Si usaste <code>--run-as-service</code>, añádelo también: sin él, el connector pasa a correr con tu
        usuario.
      </p>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all border border-line bg-night p-2 text-[11px] text-ink">
        <code ref={codeRef} data-testid="permissions-reinstall">
          {command}
        </code>
      </pre>
      <div className="flex items-center gap-2">
        <button type="button" className={secondaryButton} onClick={() => void copy()}>
          Copiar comando
        </button>
        <span role="status" aria-live="polite" className="text-[11px] text-accent">
          {copied}
        </span>
      </div>
    </div>
  );
}

export default function PermissionsTab({ building, capabilities, onSaved }: { building: Building; capabilities: ServerCapabilities; onSaved: (capabilities: ServerCapabilities) => void }) {
  const current = effectivePermissions(capabilities, building.connector?.terminalEnabled === true);
  const currentKey = JSON.stringify(current);
  const [draft, setDraft] = useState<PermissionsDraft>(() => permissionsToDraft(current));
  const [confirming, setConfirming] = useState<ConnectorPermissions | null>(null);
  const [password, setPassword] = useState("");
  const [saved, setSaved] = useState(false);
  const action = useAction();
  const passwordId = useId();
  const rootsId = useId();

  // Cambió lo confirmado (al guardar aquí, otra persona, una reinstalación): el formulario parte de ahí.
  useEffect(() => {
    setDraft(permissionsToDraft(JSON.parse(currentKey) as ConnectorPermissions));
  }, [currentKey]);

  const online = building.connector?.status === "online";
  const editable = capabilities.managed && online && !action.pending;
  const next = draftToPermissions(draft);
  const changed = !next.ok || JSON.stringify(next.value) !== currentKey;
  const edit = (patch: Partial<PermissionsDraft>) => {
    setSaved(false);
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const save = async (permissions: ConnectorPermissions, proof: { confirm?: string; password?: string } = {}) => {
    const result = await savePermissions(building.id, { permissions, ...proof });
    onSaved(result);
    setSaved(true);
  };
  const submit = () => {
    if (!next.ok) return;
    if (permissionsExpand(current, next.value)) {
      setPassword("");
      setConfirming(next.value);
    } else void action.run(() => save(next.value));
  };

  return (
    <div className="space-y-3" data-testid="permissions-tab">
      {!capabilities.managed && <LockedNotice />}
      {capabilities.managed && !online && (
        <p role="note" data-testid="permissions-offline" className="border border-line px-3 py-2 text-xs text-ink-dim">
          El connector no está en línea: estos son los últimos permisos que confirmó. Se podrán cambiar cuando vuelva a conectarse.
        </p>
      )}

      <Toggle
        testId="perm-actions"
        label="Acciones de administración"
        hint="Ver y detener procesos, actualizar paquetes, escanear con el antivirus, liberar caché y reiniciar."
        checked={draft.allowActions}
        disabled={!editable}
        onChange={(allowActions) => edit({ allowActions })}
      />
      <Toggle
        testId="perm-pty"
        label="Terminal completa"
        hint="Una consola real con el usuario del connector. Apagada, la terminal solo admite los comandos de lectura. Al apagarla se cortan las sesiones abiertas."
        checked={draft.allowPty}
        disabled={!editable}
        onChange={(allowPty) => edit({ allowPty })}
      />

      <fieldset className="space-y-2 border border-line px-3 py-2" disabled={!editable || !draft.allowActions}>
        <legend className="px-1 text-sm text-ink">Ficheros del servidor</legend>
        <select
          data-testid="perm-files-mode"
          aria-label="Ficheros abiertos al panel"
          value={draft.allowActions ? draft.filesMode : "none"}
          onChange={(event) => edit({ filesMode: event.target.value as FilesMode })}
          className={inputClass}
        >
          <option value="none">sin ficheros</option>
          <option value="list">carpetas concretas</option>
          <option value="all">todo el sistema</option>
        </select>
        {!draft.allowActions && <p className="text-[11px] text-ink-dim">Los ficheros exigen las acciones de administración.</p>}
        {draft.allowActions && draft.filesMode === "list" && (
          <div>
            <label htmlFor={rootsId} className={labelClass}>
              Carpetas, una por línea
            </label>
            <textarea
              id={rootsId}
              data-testid="perm-roots"
              rows={3}
              spellCheck={false}
              value={draft.roots}
              placeholder={"/var/www\n/srv/app"}
              onChange={(event) => edit({ roots: event.target.value })}
              className={inputClass}
            />
          </div>
        )}
        {draft.allowActions && draft.filesMode !== "none" && (
          <>
            <label className="flex items-center gap-2 text-xs text-ink">
              <input type="checkbox" data-testid="perm-files-write" checked={draft.filesWrite} onChange={(event) => edit({ filesWrite: event.target.checked })} />
              Permitir escribir y borrar
            </label>
            <p className="text-[11px] leading-relaxed text-ink-dim">Sigue mandando el usuario del connector: lo que él no puede leer o escribir, el panel tampoco.</p>
          </>
        )}
      </fieldset>

      {capabilities.managed && (
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton testId="perm-save" variant="primary" enabled={editable && changed && next.ok} reason={!online ? "El connector no está en línea." : !next.ok ? next.error : "No hay cambios que guardar."} onClick={submit}>
            {action.pending ? "Guardando…" : "Guardar permisos"}
          </ActionButton>
          <span role="status" aria-live="polite" data-testid="perm-status" className="text-[11px] text-accent">
            {saved && !changed ? "Permisos aplicados en el servidor" : ""}
          </span>
        </div>
      )}
      {editable && !next.ok && <ErrorLine message={next.error} />}
      <ErrorLine message={action.error} />

      {confirming && (
        <TypedConfirm
          title="Activar permisos"
          serverName={building.name}
          confirmLabel="Activar"
          onCancel={() => setConfirming(null)}
          onConfirm={async (typed) => {
            await save(confirming, { confirm: typed, ...(password === "" ? {} : { password }) });
            setConfirming(null);
          }}
        >
          <p>
            Vas a dar más permisos al panel sobre <ConfirmNameChip name={building.name} />. Quien entre en el panel podrá usarlos en ese servidor.
          </p>
          <label htmlFor={passwordId} className={labelClass}>
            Tu contraseña del panel
          </label>
          <input
            id={passwordId}
            type="password"
            autoComplete="current-password"
            data-testid="perm-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className={inputClass}
          />
          <p className="text-[11px] text-ink-dim">Si entras con Cloudflare Access, déjala vacía.</p>
        </TypedConfirm>
      )}
    </div>
  );
}
