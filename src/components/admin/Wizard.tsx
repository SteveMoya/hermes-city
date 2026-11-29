// Asistente "Nuevo servidor" de 3 pasos + paso final de instalación.
// 1 Datos · 2 Aspecto · 3 Pisos → crea el edificio (y sus pisos) y termina en "Instalar".
import { useRef, useState } from "react";
import { createBuilding, createFloor } from "../../lib/api-client";
import { DEPARTMENTS, type ConnectorInfo } from "../../lib/types";
import { primaryButton, secondaryButton } from "../ConnectorPanel";
import InstallStep from "./InstallStep";
import { ColorField, ErrorLine, Field, Section, SkinPalettePicker, StylePicker, messageOf, useAction } from "./parts";
import { DEFAULT_DRAFT, FLOOR_TEMPLATES, buildingPayload, floorPayloads, validateServerStep, type ServerDraft } from "./model";

type Step = 1 | 2 | 3 | "install";

const STEP_LABELS = ["Datos", "Aspecto", "Pisos", "Instalar"] as const;

export interface WizardProps {
  /** Conector actual del edificio recién creado (del mundo en vivo). */
  connectorOf: (buildingId: string) => ConnectorInfo | null | undefined;
  isVisible: (buildingId: string) => boolean;
  /** Tras crear algo: pide el mundo de nuevo. */
  onMutated: () => void;
  onCancel: () => void;
  onFinish: () => void;
}

export default function Wizard({ connectorOf, isVisible, onMutated, onCancel, onFinish }: WizardProps) {
  const [step, setStep] = useState<Step>(1);
  const [draft, setDraft] = useState<ServerDraft>(DEFAULT_DRAFT);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const create = useAction();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Pisos ya creados (por posición): un reintento tras un fallo parcial no duplica los que sí salieron.
  const createdFloors = useRef(new Set<number>());

  const patch = (change: Partial<ServerDraft>) => {
    setDraft((prev) => ({ ...prev, ...change }));
    setFieldError(null);
  };

  const go = (next: Step) => {
    setStep(next);
    // El foco al título del paso: quien usa teclado o lector sabe dónde está.
    window.setTimeout(() => headingRef.current?.focus(), 0);
  };

  const next = () => {
    if (step === 1 || step === 2) {
      const problem = validateServerStep(draft, step);
      if (problem) {
        setFieldError(problem);
        return;
      }
      go(step === 1 ? 2 : 3);
    }
  };

  /** Crea el edificio y sus pisos. Si un piso falla, el edificio ya existe: se sigue en "Instalar" avisando. */
  const submit = async (withConnector: boolean) => {
    const ok = await create.run(async () => {
      let id = createdId;
      if (id === null) {
        id = (await createBuilding(buildingPayload(draft))).id;
        setCreatedId(id);
      }
      const failures: string[] = [];
      for (const floor of floorPayloads(id, draft.templateId)) {
        if (createdFloors.current.has(floor.position)) continue;
        try {
          await createFloor(floor);
          createdFloors.current.add(floor.position);
        } catch (error) {
          failures.push(`${floor.name}: ${messageOf(error)}`);
        }
      }
      onMutated();
      if (failures.length > 0) throw new Error(`Servidor creado, pero fallaron pisos: ${failures.join("; ")}`);
    });
    if (ok) {
      if (withConnector) go("install");
      else onFinish();
    }
  };

  const stepNumber = step === "install" ? 4 : step;

  return (
    <div data-testid="wizard" className="space-y-4">
      <ol aria-label="Progreso" className="flex flex-wrap gap-1.5 text-[10px] uppercase tracking-[0.12em]">
        {STEP_LABELS.map((label, index) => (
          <li
            key={label}
            aria-current={stepNumber === index + 1 ? "step" : undefined}
            className={`border px-2 py-1 ${stepNumber === index + 1 ? "border-accent text-accent" : stepNumber > index + 1 ? "border-line text-ink" : "border-line text-ink-dim"}`}
          >
            {index + 1}. {label}
          </li>
        ))}
      </ol>

      {step === 1 && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            next();
          }}
        >
          <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-ink">
            ¿Qué servidor vas a añadir?
          </h3>
          <Field label="Nombre" value={draft.name} onChange={(name) => patch({ name })} testId="wizard-name" placeholder="p. ej. dokploy-02" maxLength={64} autoFocus />
          <Field label="Host o etiqueta (opcional)" value={draft.host} onChange={(host) => patch({ host })} testId="wizard-host" placeholder="p. ej. 10.0.0.5 o app.midominio.com" maxLength={255} />
          <Field label="Proveedor (opcional)" value={draft.provider} onChange={(provider) => patch({ provider })} testId="wizard-provider" placeholder="p. ej. Hetzner" maxLength={64} />
          <ErrorLine message={fieldError} />
          <button type="submit" className="sr-only" tabIndex={-1}>
            Siguiente
          </button>
        </form>
      )}

      {step === 2 && (
        <div className="space-y-3">
          <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-ink">
            Aspecto del edificio
          </h3>
          <Section title="Estilo">
            <StylePicker value={draft.style} onChange={(style) => patch({ style })} facade={draft.facadeColor} accent={draft.accentColor} />
          </Section>
          <div className="grid gap-3 min-[480px]:grid-cols-2">
            <SkinPalettePicker facade={draft.facadeColor} accent={draft.accentColor} onPick={(facadeColor, accentColor) => patch({ facadeColor, accentColor })} />
            <ColorField label="Color de fachada" value={draft.facadeColor} onChange={(facadeColor) => patch({ facadeColor })} testId="wizard-facade" />
            <ColorField label="Color de acento" value={draft.accentColor} onChange={(accentColor) => patch({ accentColor })} testId="wizard-accent" />
          </div>
          <div role="radiogroup" aria-label="Iluminación del edificio" className="flex gap-1.5">
            {(["night", "day"] as const).map((tod) => (
              <label key={tod} className={`flex cursor-pointer items-center border px-3 py-1.5 text-[11px] uppercase tracking-[0.12em] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${draft.timeOfDay === tod ? "border-accent text-accent" : "border-line text-ink"}`}>
                <input type="radio" name="skin-tod" className="sr-only" checked={draft.timeOfDay === tod} onChange={() => patch({ timeOfDay: tod })} data-testid={`wizard-tod-${tod}`} />
                {tod === "night" ? "Fachada de noche" : "Fachada de día"}
              </label>
            ))}
          </div>
          <ErrorLine message={fieldError} />
        </div>
      )}

      {step === 3 && (
        <div className="space-y-3">
          <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-ink">
            Pisos iniciales
          </h3>
          <div role="radiogroup" aria-label="Plantilla de pisos" className="space-y-1.5">
            {FLOOR_TEMPLATES.map((template) => (
              <label key={template.id} className={`block cursor-pointer border px-3 py-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${draft.templateId === template.id ? "border-accent bg-accent/10" : "border-line hover:border-accent"}`}>
                <input type="radio" name="floor-template" className="sr-only" checked={draft.templateId === template.id} disabled={create.pending || createdId !== null} onChange={() => patch({ templateId: template.id })} data-testid={`template-${template.id}`} />
                <span className="flex items-center justify-between gap-2 text-xs text-ink">
                  <span className="font-semibold">{template.label}</span>
                  <span className="flex gap-0.5" aria-hidden="true">
                    {template.kinds.map((kind) => (
                      <span key={kind} className="inline-block size-2" style={{ backgroundColor: DEPARTMENTS[kind].color }} />
                    ))}
                  </span>
                </span>
                <span className="mt-0.5 block text-[11px] text-ink-dim">{template.description}</span>
              </label>
            ))}
          </div>
          <ErrorLine message={create.error} />
        </div>
      )}

      {step === "install" && createdId !== null && (
        <div className="space-y-3">
          <h3 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-ink">
            Servidor creado: instala el connector
          </h3>
          <InstallStep buildingId={createdId} connector={connectorOf(createdId)} buildingVisible={isVisible(createdId)} autoGenerate />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        {step === "install" ? (
          <button type="button" data-testid="wizard-finish" className={primaryButton} onClick={onFinish}>
            Terminar
          </button>
        ) : (
          <>
            <button type="button" className={secondaryButton} onClick={step === 1 ? onCancel : () => go(step === 2 ? 1 : 2)} disabled={create.pending}>
              {step === 1 ? "Cancelar" : "Atrás"}
            </button>
            {step === 3 ? (
              <span className="flex flex-wrap gap-2">
                <button type="button" data-testid="wizard-create-offline" className={secondaryButton} onClick={() => void submit(false)} disabled={create.pending}>
                  Crear sin connector
                </button>
                <button type="button" data-testid="wizard-create" className={primaryButton} onClick={() => void submit(true)} disabled={create.pending}>
                  {create.pending ? "Creando…" : createdId ? "Reintentar pisos" : "Crear e instalar"}
                </button>
              </span>
            ) : (
              <button type="button" data-testid="wizard-next" className={primaryButton} onClick={next}>
                Siguiente
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
