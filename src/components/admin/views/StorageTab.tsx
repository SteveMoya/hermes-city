// Pestaña «Almacenamiento»: resumen con anillo usado/libre, directorios y archivos más grandes (S4a,
// gráficos de S8), explorador con descarga y subida (S4b) y editor rápido con copia .bak (S4c). Todo por el canal síncrono del connector: cada cifra lleva su
// hora de medición y, si no hay carpetas abiertas, se dice dónde se abren.
import { useId, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { arrayBufferToBase64, base64ToBytes, requestStorage } from "../../../lib/admin-api";
import {
  STORAGE_MAX_READ_BYTES,
  STORAGE_MAX_TEXT_BYTES,
  type StorageAudit,
  type StorageDirSize,
  type StorageEntry,
  type StorageListing,
  type StorageText,
  type StorageWritten,
} from "../../../lib/admin-protocol";
import { labelClass, secondaryButton } from "../../ConnectorPanel";
import { ErrorLine, messageOf, useAction } from "../parts";
import { formatBytes, type Availability } from "./model";
import { GaugeIcon } from "./icons";
import { ActionButton, MeasuredAt, TypedConfirm, exactTime, tableWrap } from "./parts";
import { barWidths, donutDash, fractionPercent, shareOf, usageSummary } from "./storage-charts";
import type { TabActions } from "./types";

/** Une una ruta de la raíz con un nombre nuevo sin duplicar la barra. */
function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/** true si el error del Worker habla de los permisos de ficheros (409 sin --allow-files). */
function filesPermissionError(error: unknown): string | null {
  const text = messageOf(error);
  return text.includes("--allow-files") ? text : null;
}

function FolderIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0 text-accent" fill="none" stroke="currentColor" strokeWidth="1.4">
      <path d="M1.5 4.5h4l1.2 1.6h7.8v6.6h-13z" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0 text-ink-dim" fill="none" stroke="currentColor" strokeWidth="1.4">
      <path d="M3.5 1.8h6l3 3v9.4h-9z" />
      <path d="M9.5 1.8v3h3" />
    </svg>
  );
}

/** Tarjeta de cada apartado: borde y cabecera propios para no perderse al bajar por la pestaña. */
const sectionCard = "scroll-mt-4 border border-line bg-panel";

interface SectionLink {
  id: string;
  index: number;
  title: string;
}

function sectionNumber(index: number): string {
  return String(index).padStart(2, "0");
}

/** Cabecera numerada de un apartado; el título recibe el foco al saltar desde el índice. */
function SectionHeader({ id, index, title, children }: SectionLink & { children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-panel-2 px-3 py-2">
      <h3 id={id} tabIndex={-1} className="flex items-baseline gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-ink">
        <span aria-hidden="true" className="tabular-nums text-ink-dim">
          {sectionNumber(index)}
        </span>
        {title}
      </h3>
      {children}
    </div>
  );
}

/** Índice de la pestaña: enlaces a cada apartado (sin animación si se pide menos movimiento). */
function SectionIndex({ sections }: { sections: readonly SectionLink[] }) {
  const jump = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
    const target = document.getElementById(id);
    if (!target) return;
    event.preventDefault();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    target.focus({ preventScroll: true });
  };
  return (
    <nav aria-label="Apartados de almacenamiento" data-testid="storage-index">
      <ol className="flex flex-wrap gap-1.5 text-[11px]">
        {sections.map((section) => (
          <li key={section.id}>
            <a
              href={`#${section.id}`}
              onClick={(event) => jump(event, section.id)}
              data-testid="storage-index-link"
              className="inline-flex min-h-7 items-center gap-1.5 border border-line px-2 uppercase tracking-[0.1em] text-ink-dim hover:border-accent hover:text-ink motion-safe:transition-colors"
            >
              <span aria-hidden="true" className="tabular-nums">
                {sectionNumber(section.index)}
              </span>
              {section.title}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** Anillo usado/libre con el porcentaje en el centro; el aria-label resume las cifras. */
function UsageDonut({ fraction, percent, label }: { fraction: number; percent: number; label: string }) {
  const radius = 40;
  const dash = donutDash(fraction, radius);
  return (
    <svg viewBox="0 0 100 100" role="img" aria-label={label} data-testid="storage-donut" className="size-28 shrink-0">
      <circle cx="50" cy="50" r={radius} fill="none" strokeWidth="12" className="stroke-line" />
      <circle
        cx="50"
        cy="50"
        r={radius}
        fill="none"
        strokeWidth="12"
        transform="rotate(-90 50 50)"
        style={{ strokeDasharray: dash.dashArray }}
        className="stroke-accent motion-safe:transition-[stroke-dasharray] motion-safe:duration-500"
        data-testid="storage-donut-used"
      />
      <text x="50" y="49" textAnchor="middle" dominantBaseline="middle" className="fill-ink text-[17px] font-semibold tabular-nums">
        {percent} %
      </text>
      <text x="50" y="64" textAnchor="middle" dominantBaseline="middle" className="fill-ink-dim text-[8px] uppercase tracking-[0.12em]">
        usado
      </text>
    </svg>
  );
}

/** Barras horizontales de los directorios más grandes: longitud relativa al mayor y etiqueta con su parte del usado. */
function DirBars({ dirs, usedBytes }: { dirs: readonly StorageDirSize[]; usedBytes: number }) {
  const widths = barWidths(dirs.map((dir) => dir.bytes));
  const rows = dirs.map((dir, i) => {
    const share = shareOf(dir.bytes, usedBytes);
    return { dir, width: widths[i] ?? 0, shareText: share === null ? "—" : `${fractionPercent(share)} %` };
  });
  const label = `Directorios más grandes sobre el espacio usado: ${rows.map((row) => `${row.dir.path} ${formatBytes(row.dir.bytes)} (${row.shareText})`).join("; ")}`;
  return (
    <figure className="space-y-2">
      <ul role="img" aria-label={label} data-testid="storage-dirs" className="space-y-2">
        {rows.map((row) => (
          <li key={row.dir.path} data-testid="storage-dir-bar" className="space-y-1 text-[11px]">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 break-all font-mono text-ink">{row.dir.path}</span>
              <span className="shrink-0 tabular-nums text-ink-dim">
                {formatBytes(row.dir.bytes)} · {row.shareText}
              </span>
            </div>
            <svg viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true" focusable="false" className="block h-1.5 w-full">
              <rect x="0" y="0" width="100" height="4" className="fill-line" />
              <rect x="0" y="0" width={row.width} height="4" className="fill-accent" />
            </svg>
          </li>
        ))}
      </ul>
      <figcaption className="text-[11px] text-ink-dim">La barra se mide contra el directorio mayor; el porcentaje es su parte del espacio usado.</figcaption>
    </figure>
  );
}

/** Hora de la auditoría para los apartados que reutilizan sus datos. */
function SameMeasurement({ iso }: { iso: string }) {
  return (
    <p className="text-[11px] text-ink-dim">
      De la medición del <time dateTime={iso}>{exactTime(iso)}</time>.
    </p>
  );
}

/** El servidor no tiene carpetas abiertas: el mensaje del connector tal cual y dónde se abren. */
function FilesHint({ message }: { message: string }) {
  return (
    <div role="note" data-testid="storage-needs-files" className="space-y-1.5 border border-alert px-2.5 py-2 text-xs text-alert">
      <p className="break-words">{message}</p>
      <p className="text-ink-dim">Las carpetas que el panel puede ver, y si puede escribir en ellas, se eligen en la pestaña «Permisos» de este servidor.</p>
    </div>
  );
}

export default function StorageTab({
  buildingId,
  availability,
  busy,
  serverName,
}: TabActions & { buildingId: string; availability: Availability }) {
  const [audit, setAudit] = useState<StorageAudit | null>(null);
  const [listing, setListing] = useState<StorageListing | null>(null);
  const [editor, setEditor] = useState<{ file: StorageText; draft: string } | null>(null);
  const [written, setWritten] = useState<StorageWritten | null>(null);
  const [saving, setSaving] = useState(false);
  const [upload, setUpload] = useState<{ path: string; name: string; base64: string; sizeBytes: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filesHint, setFilesHint] = useState<string | null>(null);
  const rangeId = useId();
  const editorId = useId();

  const measureAction = useAction();
  const browseAction = useAction();
  const removeAction = useAction();
  // Selección múltiple del explorador (como una bandeja de archivos): rutas absolutas ya listadas.
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const openAction = useAction();
  const downloadAction = useAction();
  const uploadAction = useAction();

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const toggleSelected = (path: string) =>
    setSelected((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]));

  const gated = availability.enabled && !busy;
  const gatedReason = availability.reason ?? (busy ? "Hay otra acción en curso en este servidor." : null);
  const blockedByFiles = filesHint !== null;

  /** Pasa el error por el detector de `--allow-files` y lo relanza para que lo muestre la acción. */
  const guard = async (task: () => Promise<void>): Promise<void> => {
    try {
      await task();
    } catch (caught) {
      const hint = filesPermissionError(caught);
      if (hint) setFilesHint(hint);
      throw caught;
    }
  };

  const openPath = (path: string) =>
    browseAction.run(() =>
      guard(async () => {
        setListing(await requestStorage(buildingId, { op: "list", path }));
        setFilesHint(null);
      }),
    );

  /** Navegar (clic en carpeta o subir un nivel) cierra el editor: el fichero abierto es otro contexto. */
  const navigate = (path: string) => {
    setEditor(null);
    setWritten(null);
    setNotice(null);
    void openPath(path);
  };

  const measure = () =>
    void measureAction.run(() =>
      guard(async () => {
        const next = await requestStorage(buildingId, { op: "audit" });
        setAudit(next);
        setFilesHint(null);
        const root = next.roots[0];
        if (root !== undefined) await openPath(root);
      }),
    );

  const openEditor = (entry: StorageEntry) =>
    void openAction.run(() =>
      guard(async () => {
        setWritten(null);
        setNotice(null);
        const file = await requestStorage(buildingId, { op: "text", path: entry.path });
        setEditor({ file, draft: file.text });
      }),
    );

  const download = (entry: StorageEntry) => {
    void downloadAction.run(() =>
      guard(async () => {
        const file = await requestStorage(buildingId, { op: "read", path: entry.path });
        const bytes = base64ToBytes(file.base64);
        const buffer = new ArrayBuffer(bytes.length);
        new Uint8Array(buffer).set(bytes);
        const url = URL.createObjectURL(new Blob([buffer], { type: "application/octet-stream" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = entry.name;
        link.rel = "noopener";
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }),
    );
  };

  /** Lee el fichero elegido y pide confirmación antes de escribir: nada sube sin el nombre exacto. */
  const pickFile = (file: File) => {
    setNotice(null);
    setWritten(null);
    if (file.size > STORAGE_MAX_READ_BYTES) {
      setNotice(`«${file.name}» ocupa ${formatBytes(file.size)} y el límite por fichero es ${formatBytes(STORAGE_MAX_READ_BYTES)}.`);
      return;
    }
    void file
      .arrayBuffer()
      .then((buffer) => arrayBufferToBase64(buffer))
      .then((base64) => {
        if (!listing) return;
        setUpload({ path: joinPath(listing.path, file.name), name: file.name, base64, sizeBytes: file.size });
      })
      .catch(() => setNotice("No se pudo leer el fichero elegido."));
  };

  const uploadNow = async (typed: string) => {
    if (!upload) return;
    try {
      const result = await requestStorage(buildingId, { op: "write", path: upload.path, base64: upload.base64, backup: false, confirm: typed });
      setWritten(result);
      setUpload(null);
      await openPath(listing?.path ?? result.path.slice(0, result.path.lastIndexOf("/")));
    } catch (caught) {
      const hint = filesPermissionError(caught);
      if (hint) setFilesHint(hint);
      throw caught;
    }
  };

  const saveNow = async (typed: string) => {
    if (!editor) return;
    const bytes = new TextEncoder().encode(editor.draft);
    try {
      const result = await requestStorage(buildingId, { op: "write", path: editor.file.path, base64: arrayBufferToBase64(bytes.buffer), backup: true, confirm: typed });
      setWritten(result);
      setEditor({ file: { ...editor.file, text: editor.draft, sizeBytes: result.bytesWritten, modifiedAt: result.writtenAt }, draft: editor.draft });
      setSaving(false);
      if (listing) await openPath(listing.path);
    } catch (caught) {
      const hint = filesPermissionError(caught);
      if (hint) setFilesHint(hint);
      throw caught;
    }
  };

  const usage = audit?.usage ?? null;
  const usedFraction = usage ? (shareOf(usage.usedBytes, usage.totalBytes) ?? 0) : 0;
  const percent = fractionPercent(usedFraction);
  const summary = usage ? usageSummary(usage) : null;
  const sections: SectionLink[] = [
    { id: `${rangeId}-summary`, index: 1, title: "Resumen" },
    { id: `${rangeId}-dirs`, index: 2, title: "Directorios más grandes" },
    { id: `${rangeId}-files`, index: 3, title: "Archivos más grandes" },
    { id: `${rangeId}-browser`, index: 4, title: "Explorador" },
    { id: `${rangeId}-editor`, index: 5, title: "Editor" },
  ];
  const entries = useMemo(() => {
    const list = listing?.entries ?? [];
    return [...list].sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, "es") : a.dir ? -1 : 1));
  }, [listing]);
  const selectedEntry = entries.find((entry) => entry.path === selected[0]);
  const draftBytes = editor ? new TextEncoder().encode(editor.draft).length : 0;

  /** Borrado definitivo (ficheros y carpetas con su contenido): confirma el nombre y recarga la carpeta. */
  const removeSelected = (typed: string): Promise<void> =>
    removeAction.run(async () => {
      const result = await requestStorage(buildingId, { op: "remove", paths: selected, confirm: typed });
      setConfirmRemove(false);
      setSelected([]);
      setEditor((current) => (current && selected.includes(current.file.path) ? null : current));
      setNotice(
        `${result.removed.length} elemento${result.removed.length === 1 ? "" : "s"} eliminado${result.removed.length === 1 ? "" : "s"}: ${result.removed.join(", ")}`,
      );
      if (listing) setListing(await requestStorage(buildingId, { op: "list", path: listing.path }));
    }).then(() => undefined);
  const upReason = listing === null ? "Abre una carpeta para poder subir de nivel." : listing.parent === null ? "Ya estás en la raíz declarada." : null;
  const uploadBlocked = !gated || listing === null || blockedByFiles;

  return (
    <div className="space-y-5" data-testid="storage-panel">
      {filesHint && <FilesHint message={filesHint} />}

      <SectionIndex sections={sections} />

      {/* S8 — resumen: anillo usado/libre */}
      <section className={sectionCard} aria-labelledby={`${rangeId}-summary`} data-testid="storage-section-summary">
        <SectionHeader id={`${rangeId}-summary`} index={1} title="Resumen">
          <ActionButton testId="btn-storage-audit" enabled={gated && !measureAction.pending} reason={gatedReason} onClick={measure}>
            <GaugeIcon />
            {measureAction.pending ? "Midiendo…" : audit ? "Volver a medir" : "Medir el uso de disco"}
          </ActionButton>
        </SectionHeader>
        <div className="space-y-2 p-3">
          <ErrorLine message={filesHint ? null : measureAction.error} />
          {!audit || !usage ? (
            <p className="text-xs text-ink-dim" data-testid="storage-empty">
              Aún no se ha medido el almacenamiento de este servidor.
              {availability.enabled ? " Pulsa «Medir el uso de disco» para pedir el dato al connector." : ""}
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-4" data-testid="storage-audit">
              {summary !== null && <UsageDonut fraction={usedFraction} label={summary} percent={percent} />}
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-sm text-ink">
                    <span data-testid="storage-percent">{percent} %</span> usado de <span className="font-mono text-ink-dim">{usage.mount}</span>
                  </p>
                  <MeasuredAt iso={audit.measuredAt} />
                </div>
                <dl className="grid grid-cols-3 gap-2 text-[11px]">
                  <div>
                    <dt className={labelClass}>Total</dt>
                    <dd className="tabular-nums text-ink" data-testid="storage-total">{formatBytes(usage.totalBytes)}</dd>
                  </div>
                  <div>
                    <dt className={`${labelClass} flex items-center gap-1.5`}>
                      <span aria-hidden="true" className="inline-block size-2 bg-accent" />
                      Usado
                    </dt>
                    <dd className="tabular-nums text-ink" data-testid="storage-used">{formatBytes(usage.usedBytes)}</dd>
                  </div>
                  <div>
                    <dt className={`${labelClass} flex items-center gap-1.5`}>
                      <span aria-hidden="true" className="inline-block size-2 border border-ink-dim bg-line" />
                      Libre
                    </dt>
                    <dd className="tabular-nums text-ink" data-testid="storage-free">{formatBytes(usage.freeBytes)}</dd>
                  </div>
                </dl>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* S8 — directorios más grandes: barras sobre el espacio usado */}
      <section className={sectionCard} aria-labelledby={`${rangeId}-dirs`} data-testid="storage-section-dirs">
        <SectionHeader id={`${rangeId}-dirs`} index={2} title="Directorios más grandes" />
        <div className="space-y-2 p-3">
          {!audit || !usage ? (
            <p className="text-xs text-ink-dim">Se muestran después de medir el uso de disco.</p>
          ) : audit.topDirs.length === 0 ? (
            <p className="text-xs text-ink-dim">El connector no devolvió directorios en esta medición.</p>
          ) : (
            <>
              <DirBars dirs={audit.topDirs} usedBytes={usage.usedBytes} />
              <SameMeasurement iso={audit.measuredAt} />
            </>
          )}
        </div>
      </section>

      {/* S8 — archivos más grandes */}
      <section className={sectionCard} aria-labelledby={`${rangeId}-files`} data-testid="storage-section-files">
        <SectionHeader id={`${rangeId}-files`} index={3} title="Archivos más grandes" />
        <div className="space-y-2 p-3">
          {!audit ? (
            <p className="text-xs text-ink-dim">Se muestran después de medir el uso de disco.</p>
          ) : audit.biggestFiles.length === 0 ? (
            <p className="text-xs text-ink-dim">El connector no devolvió ficheros en esta medición.</p>
          ) : (
            <>
              <div className={`${tableWrap} max-h-56 overflow-y-auto`} data-testid="storage-top-files">
                <table className="w-full min-w-[360px] text-left text-[11px]">
                  <caption className="sr-only">Ficheros más grandes</caption>
                  <thead className="sticky top-0 bg-panel text-ink-dim">
                    <tr>
                      <th scope="col" className="px-2 py-1 font-normal">Fichero</th>
                      <th scope="col" className="px-2 py-1 text-right font-normal">Tamaño</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audit.biggestFiles.map((file) => (
                      <tr key={file.path} className="border-t border-line" data-testid="storage-file-row">
                        <td className="px-2 py-1 font-mono text-ink">{file.path}</td>
                        <td className="px-2 py-1 text-right tabular-nums text-ink-dim">{file.sizeBytes === null ? "—" : formatBytes(file.sizeBytes)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <SameMeasurement iso={audit.measuredAt} />
            </>
          )}
        </div>
      </section>

      {/* S4b — explorador */}
      <section className={sectionCard} aria-labelledby={`${rangeId}-browser`} data-testid="storage-section-browser">
        <SectionHeader id={`${rangeId}-browser`} index={4} title="Explorador" />
        <div className="space-y-2 p-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1">
              <span className={labelClass}>Ruta actual</span>
              <p data-testid="storage-path" className="mt-1 break-all border border-line bg-night px-2.5 py-1.5 font-mono text-[11px] text-ink">
                {listing?.path ?? "—"}
              </p>
            </div>
            <ActionButton
              testId="btn-storage-up"
              enabled={gated && !blockedByFiles && listing !== null && listing.parent !== null && !browseAction.pending}
              reason={gatedReason ?? upReason}
              onClick={() => {
                if (listing?.parent) navigate(listing.parent);
              }}
            >
              Subir un nivel
            </ActionButton>
          </div>
          <ErrorLine message={filesHint ? null : browseAction.error} />

          {!listing ? (
            <p className="border border-line p-3 text-xs text-ink-dim" data-testid="storage-browser-empty">
              {audit && audit.roots.length === 0
                ? "El connector no declaró ninguna carpeta: no se puede explorar nada."
                : "Abre una carpeta para ver su contenido. La auditoría de arriba muestra las carpetas declaradas al instalar."}
            </p>
          ) : (
            <div data-testid="storage-listing">
              {browseAction.pending && (
                <p role="status" className="text-[11px] text-ink-dim">
                  Leyendo la carpeta…
                </p>
              )}
              {entries.length === 0 ? (
                <p className="border border-line p-3 text-xs text-ink-dim" data-testid="storage-listing-empty">
                  La carpeta está vacía.
                </p>
              ) : (
                <>
                  <div className="mb-2 flex flex-wrap items-center gap-2 border border-line bg-night px-2 py-1.5" data-testid="storage-actions">
                    <label className="flex items-center gap-1.5 text-[11px] text-ink">
                      <input
                        type="checkbox"
                        data-testid="storage-select-all"
                        checked={entries.length > 0 && entries.every((entry) => selectedSet.has(entry.path))}
                        onChange={() =>
                          setSelected(entries.every((entry) => selectedSet.has(entry.path)) ? [] : entries.map((entry) => entry.path))
                        }
                        disabled={entries.length === 0}
                      />
                      Seleccionar todo
                    </label>
                    <span className="text-[11px] text-ink-dim" data-testid="storage-selected-count">
                      {selected.length === 0 ? "Nada seleccionado" : `${selected.length} seleccionado${selected.length === 1 ? "" : "s"}`}
                    </span>
                    <span className="ml-auto flex gap-1">
                      <ActionButton
                        compact
                        testId="btn-storage-download-selected"
                        enabled={gated && !blockedByFiles && selected.length === 1 && selectedEntry?.dir === false && !downloadAction.pending}
                        reason={gatedReason ?? (selected.length === 1 ? "Selecciona un fichero (no una carpeta) para descargarlo" : "Selecciona un fichero")}
                        onClick={() => {
                          if (selectedEntry) download(selectedEntry);
                        }}
                      >
                        Descargar
                      </ActionButton>
                      <ActionButton
                        compact
                        testId="btn-storage-remove"
                        enabled={gated && !blockedByFiles && selected.length > 0 && !removeAction.pending}
                        reason={gatedReason ?? "Selecciona algo para eliminar"}
                        onClick={() => setConfirmRemove(true)}
                      >
                        Eliminar
                      </ActionButton>
                    </span>
                  </div>
                  <div className="grid max-h-[46dvh] grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-3 lg:grid-cols-4" data-testid="storage-grid">
                    {entries.map((entry) => {
                      const isSelected = selectedSet.has(entry.path);
                      return (
                        <div
                          key={entry.path}
                          data-testid="storage-entry"
                          data-dir={entry.dir ? "true" : "false"}
                          data-selected={isSelected ? "true" : "false"}
                          className={`min-w-0 border p-2 ${isSelected ? "border-accent bg-accent/10" : "border-line bg-night"}`}
                        >
                          <div className="flex items-start gap-2">
                            <input
                              type="checkbox"
                              data-testid={`storage-select-${entry.name}`}
                              checked={isSelected}
                              onChange={() => toggleSelected(entry.path)}
                              aria-label={`Seleccionar ${entry.name}`}
                              className="mt-1"
                            />
                            <button
                              type="button"
                              data-testid={entry.dir ? `btn-storage-open-${entry.name}` : `btn-storage-open-file-${entry.name}`}
                              onClick={() => (entry.dir ? navigate(entry.path) : openEditor(entry))}
                              className="min-w-0 flex-1 text-left"
                            >
                              <span className="flex items-center gap-1.5 text-ink">
                                {entry.dir ? <FolderIcon /> : <FileIcon />}
                                <span className="truncate text-[11px]" title={entry.name}>
                                  {entry.name}
                                </span>
                              </span>
                              <span className="mt-0.5 block truncate text-[10px] text-ink-dim">
                                {entry.dir ? "Carpeta" : formatBytes(entry.sizeBytes ?? 0)}
                                {entry.modifiedAt ? ` · ${exactTime(entry.modifiedAt)}` : ""}
                              </span>
                            </button>
                          </div>
                          {!entry.dir && (
                            <div className="mt-1.5 flex gap-1">
                              <ActionButton
                                compact
                                testId={`btn-storage-download-${entry.name}`}
                                enabled={gated && !blockedByFiles && !downloadAction.pending}
                                reason={gatedReason}
                                onClick={() => download(entry)}
                              >
                                Descargar
                              </ActionButton>
                              <ActionButton
                                compact
                                testId={`btn-storage-edit-${entry.name}`}
                                enabled={gated && !blockedByFiles && !openAction.pending}
                                reason={gatedReason}
                                onClick={() => openEditor(entry)}
                              >
                                Editar
                              </ActionButton>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              <div className="mt-2 flex flex-wrap items-center gap-2">
                <label className={`${secondaryButton} ${uploadBlocked ? "pointer-events-none opacity-45" : "cursor-pointer"}`}>
                  Subir un fichero
                  <input
                    type="file"
                    data-testid="storage-upload"
                    className="sr-only"
                    disabled={uploadBlocked}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = "";
                      if (file) pickFile(file);
                    }}
                  />
                </label>
                <span className="text-[11px] text-ink-dim" data-testid="storage-upload-limit">
                  Máximo {formatBytes(STORAGE_MAX_READ_BYTES)} por fichero; se sube a <span className="font-mono">{listing.path}</span>.
                </span>
                {uploadAction.pending && (
                  <span role="status" className="text-[11px] text-ink-dim">
                    Subiendo…
                  </span>
                )}
              </div>
              <ErrorLine message={uploadAction.error} />
              {notice && (
                <p role="alert" className="border border-alert px-2 py-1.5 text-xs text-alert" data-testid="storage-notice">
                  {notice}
                </p>
              )}
              {written && !editor && (
                <p role="status" className="text-[11px] text-[#34D399]" data-testid="storage-upload-ok">
                  Subido: {formatBytes(written.bytesWritten)} en {written.path}.
                </p>
              )}
            </div>
          )}
          {confirmRemove && (
            <TypedConfirm
              title="Eliminar definitivamente"
              serverName={serverName}
              confirmLabel="Eliminar"
              onCancel={() => setConfirmRemove(false)}
              onConfirm={removeSelected}
            >
              <p className="text-xs leading-relaxed text-ink">
                Se van a eliminar <strong>{selected.length}</strong> elemento{selected.length === 1 ? "" : "s"} en{" "}
                <strong>{serverName}</strong>. Una carpeta se borra con TODO su contenido y no hay papelera: esto no se puede deshacer.
              </p>
              <ul className="max-h-32 overflow-y-auto border border-line bg-night p-2 font-mono text-[11px] text-ink-dim" data-testid="storage-remove-list">
                {selected.map((path) => (
                  <li key={path} className="break-all">
                    {path}
                  </li>
                ))}
              </ul>
            </TypedConfirm>
          )}
        </div>
      </section>

      {/* S4c — editor rápido */}
      <section className={sectionCard} aria-labelledby={`${rangeId}-editor`} data-testid="storage-section-editor">
        <SectionHeader id={`${rangeId}-editor`} index={5} title="Editor" />
        <div className="space-y-2 p-3">
          <ErrorLine message={openAction.error} />
          {!editor ? (
            <p className="border border-line p-3 text-xs text-ink-dim" data-testid="storage-editor-empty">
              Elige un fichero de texto en el explorador y pulsa «Abrir en el editor». Como mucho {formatBytes(STORAGE_MAX_TEXT_BYTES)}.
            </p>
          ) : (
            <div className="space-y-2" data-testid="storage-editor">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="break-all font-mono text-[11px] text-ink" data-testid="storage-editor-path">
                  {editor.file.path}
                </p>
                <button type="button" className={secondaryButton} data-testid="btn-storage-close-editor" onClick={() => setEditor(null)}>
                  Cerrar
                </button>
              </div>
              {editor.file.binary ? (
                <p className="border border-alert px-2 py-1.5 text-xs text-alert" data-testid="storage-editor-binary">
                  Es un fichero binario: no se puede editar como texto. Descárgalo si lo necesitas.
                </p>
              ) : (
                <>
                  <label htmlFor={editorId} className="sr-only">
                    Contenido de {editor.file.path}
                  </label>
                  <textarea
                    id={editorId}
                    data-testid="storage-textarea"
                    value={editor.draft}
                    onChange={(event) => {
                      setEditor({ file: editor.file, draft: event.target.value });
                      setWritten(null);
                    }}
                    spellCheck={false}
                    rows={14}
                    className="block w-full resize-y border border-line bg-night px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-ink focus:border-accent"
                  />
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-ink-dim">
                    <span className="tabular-nums" data-testid="storage-bytes">
                      {formatBytes(draftBytes)} de {formatBytes(STORAGE_MAX_TEXT_BYTES)}
                    </span>
                    <span>Guardar deja una copia .bak con marca de tiempo antes de sobrescribir.</span>
                    <ActionButton
                      testId="btn-storage-save"
                      enabled={gated && !blockedByFiles && !saving && editor.draft !== editor.file.text}
                      reason={gatedReason ?? (editor.draft === editor.file.text ? "No hay cambios que guardar." : null)}
                      onClick={() => setSaving(true)}
                    >
                      Guardar
                    </ActionButton>
                  </div>
                  {written && written.path === editor.file.path && (
                    <p role="status" className="text-[11px] text-[#34D399]" data-testid="storage-saved">
                      Guardado {formatBytes(written.bytesWritten)}
                      {written.backupPath && (
                        <>
                          {" · "}copia previa en <code className="font-mono" data-testid="storage-backup">{written.backupPath}</code>
                        </>
                      )}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </section>

      {saving && editor && !editor.file.binary && (
        <TypedConfirm
          title="Guardar el fichero"
          serverName={serverName}
          confirmLabel="Guardar"
          onCancel={() => setSaving(false)}
          onConfirm={async (typed) => {
            await saveNow(typed);
          }}
        >
          <p>
            Se sobrescribirá <strong className="font-mono">{editor.file.path}</strong> en <strong>{serverName}</strong>. Antes quedará una copia{" "}
            <code>.bak</code> con marca de tiempo.
          </p>
        </TypedConfirm>
      )}

      {upload && (
        <TypedConfirm
          title="Subir un fichero"
          serverName={serverName}
          confirmLabel="Subir"
          onCancel={() => setUpload(null)}
          onConfirm={async (typed) => {
            await uploadNow(typed);
          }}
        >
          <p>
            Se escribirá <strong className="font-mono">{upload.path}</strong> ({formatBytes(upload.sizeBytes)}) en <strong>{serverName}</strong>.
            Si ya existía, se sobrescribe sin copia previa.
          </p>
        </TypedConfirm>
      )}
    </div>
  );
}
