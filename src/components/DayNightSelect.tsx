// Desplegable de luz (Auto / Día / Noche) para el navbar de administración y la cabecera pública.
import { DAY_NIGHT_CHOICES, type DayNightChoice } from "../lib/day-night-pref";

const LABELS: Record<DayNightChoice, string> = { auto: "Auto", day: "Día", night: "Noche" };
const TITLES: Record<DayNightChoice, string> = {
  auto: "Según la hora local",
  day: "Siempre de día",
  night: "Siempre de noche",
};

interface DayNightSelectProps {
  value: DayNightChoice;
  onChange: (mode: DayNightChoice) => void;
  className?: string;
}

export default function DayNightSelect({ value, onChange, className = "" }: DayNightSelectProps) {
  return (
    <label className={`pointer-events-auto inline-flex shrink-0 items-center ${className}`} title={TITLES[value]}>
      <span className="sr-only">Ciclo día/noche</span>
      <select
        value={value}
        data-testid="daynight-select"
        onChange={(event) => {
          const next = DAY_NIGHT_CHOICES.find((choice) => choice === event.target.value);
          if (next) onChange(next);
        }}
        className="h-8 border border-line bg-panel px-1.5 text-[10px] uppercase tracking-[0.04em] text-ink hover:border-accent focus-visible:border-accent min-[480px]:px-2.5 min-[480px]:text-[11px] min-[480px]:tracking-[0.12em]"
      >
        {DAY_NIGHT_CHOICES.map((choice) => (
          <option key={choice} value={choice}>
            {LABELS[choice]}
          </option>
        ))}
      </select>
    </label>
  );
}
