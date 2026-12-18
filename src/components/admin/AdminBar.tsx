// Barra de administración (Fase 4): compacta, arriba, usable en móvil. Servidores, Conectores,
// Claves, Agentes, Auditoría, usuario y Cerrar sesión, más el aviso de caducidad de la sesión a 5 min.
import { useEffect, useState } from "react";
import DayNightSelect from "../DayNightSelect";
import NotificationBell from "../NotificationBell";
import type { DayNightChoice } from "../../lib/day-night-pref";
import { sessionExpiry } from "./model";

export interface AdminBarProps {
  username: string;
  /** ISO 8601; ausente en el modo demo. */
  expiresAt: string | null;
  demo: boolean;
  dayNight: DayNightChoice;
  onDayNight: (mode: DayNightChoice) => void;
  onOpenServers: () => void;
  onOpenConnectors: () => void;
  /** Abre la vista de claves de agente (API y MCP). */
  onOpenKeys: () => void;
  /** Abre la pestaña «Agentes»: agentes de cada servidor y sus tareas. */
  onOpenAgents: () => void;
  onOpenAudit: () => void;
  /** Abre la vista de administración de un servidor (desde una notificación). */
  onOpenServerAdmin: (buildingId: string) => void;
  onLogout: () => void;
}

// Por debajo de 480 px la barra se comprime (relleno, separación y tracking) para que sus cinco
// botones de gestión, el selector, la campanita y «Salir» sigan cabiendo en 414 px sin desplazarla.
const barButton =
  "inline-flex h-8 shrink-0 items-center border border-line bg-panel px-1 text-[10px] uppercase tracking-normal min-[480px]:px-2.5 min-[480px]:text-[11px] min-[480px]:tracking-[0.12em] text-ink hover:border-accent hover:text-accent motion-safe:transition-colors";

/**
 * Rótulo de un botón de la barra: por debajo de 480 px se ve abreviado para que quepan los cinco botones en
 * 414 px; el nombre accesible es siempre el completo (como «Salir» / «Cerrar sesión»).
 */
function BarLabel({ short, full }: { short: string; full: string }) {
  return (
    <>
      <span aria-hidden="true" className="min-[480px]:hidden">
        {short}
      </span>
      <span className="sr-only min-[480px]:not-sr-only">{full}</span>
    </>
  );
}

export default function AdminBar({ username, expiresAt, demo, dayNight, onDayNight, onOpenServers, onOpenConnectors, onOpenKeys, onOpenAgents, onOpenAudit, onOpenServerAdmin, onLogout }: AdminBarProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    const id = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [expiresAt]);
  const expiry = expiresAt ? sessionExpiry(expiresAt, now) : null;

  return (
    <nav
      aria-label="Administración"
      data-testid="admin-bar"
      className="absolute inset-x-0 top-0 z-30 flex h-11 items-center gap-0.5 overflow-x-auto border-b border-line bg-panel/95 px-1 min-[480px]:gap-1 min-[480px]:px-2 min-[861px]:px-3"
    >
      <span className="hidden shrink-0 pr-1 text-[10px] uppercase tracking-[0.2em] text-accent min-[480px]:inline">Admin</span>
      <button type="button" data-testid="admin-servers" className={barButton} onClick={onOpenServers}>
        <BarLabel short="Serv." full="Servidores" />
      </button>
      <button type="button" data-testid="admin-connectors" className={barButton} onClick={onOpenConnectors}>
        <BarLabel short="Conect." full="Conectores" />
      </button>
      <button type="button" data-testid="admin-keys" className={barButton} onClick={onOpenKeys}>
        Claves
      </button>
      <button type="button" data-testid="admin-audit" className={barButton} onClick={onOpenAudit}>
        <BarLabel short="Audit." full="Auditoría" />
      </button>
      <button type="button" data-testid="admin-agents" className={barButton} onClick={onOpenAgents}>
        Agentes
      </button>
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {expiry?.state === "soon" && (
          <span role="status" data-testid="session-warning" className="border border-[#FBBF24] px-1.5 py-1 text-[10px] uppercase tracking-[0.1em] text-[#FBBF24]">
            Sesión caduca en {expiry.minutesLeft} min
          </span>
        )}
        <DayNightSelect value={dayNight} onChange={onDayNight} />
        {/* Sin API (modo demo) no hay notificaciones que pedir. */}
        {!demo && <NotificationBell onOpenServer={onOpenServerAdmin} />}
        <span data-testid="admin-user" className="hidden max-w-32 truncate text-[11px] text-ink-dim min-[480px]:inline">
          {demo ? "demo" : username}
        </span>
        {!demo && (
          <button type="button" data-testid="admin-logout" className={barButton} onClick={onLogout}>
            <span aria-hidden="true" className="min-[480px]:hidden">Salir</span>
            <span className="sr-only min-[480px]:not-sr-only">Cerrar sesión</span>
          </button>
        )}
      </span>
    </nav>
  );
}
