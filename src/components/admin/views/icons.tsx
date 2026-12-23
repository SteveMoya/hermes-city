// Iconos de línea de los botones de acción de las vistas de administración. Decorativos: el texto del
// botón ya dice qué hace, así que van con aria-hidden y sin foco. Mismo trazo que BellIcon.
import type { ReactNode } from "react";

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 20 20"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="square"
      aria-hidden="true"
      focusable="false"
      className="mr-1.5 shrink-0"
    >
      {children}
    </svg>
  );
}

/** Reiniciar: flecha circular. */
export function RestartIcon() {
  return (
    <Icon>
      <path d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9" />
      <path d="M14.5 2.8v3.7h-3.7" />
    </Icon>
  );
}

/** Apagar: símbolo de encendido (arco abierto con barra vertical). */
export function PowerIcon() {
  return (
    <Icon>
      <path d="M6.2 5.4a6 6 0 1 0 7.6 0" />
      <path d="M10 2.5v7" />
    </Icon>
  );
}

/** Buscar actualizaciones: lupa. */
export function SearchIcon() {
  return (
    <Icon>
      <circle cx="8.5" cy="8.5" r="5" />
      <path d="m12.3 12.3 4.2 4.2" />
    </Icon>
  );
}

/** Aplicar actualizaciones o actualizar el connector: flecha hacia abajo sobre una bandeja. */
export function DownloadIcon() {
  return (
    <Icon>
      <path d="M10 3v9M6.5 8.5 10 12l3.5-3.5" />
      <path d="M3.5 13.5v3h13v-3" />
    </Icon>
  );
}

/** Liberar caché: escoba. */
export function SweepIcon() {
  return (
    <Icon>
      <path d="M13.5 2.5 9 9" />
      <path d="M6.5 9h5l1.5 7.5h-8z" />
      <path d="M8 16.5 8.6 12M10.5 16.5V12" />
    </Icon>
  );
}

/** Escanear: escudo. */
export function ShieldIcon() {
  return (
    <Icon>
      <path d="M10 2.5 4 4.8v4.6c0 3.6 2.5 6.3 6 8.1 3.5-1.8 6-4.5 6-8.1V4.8z" />
      <path d="m7.5 10 1.8 1.8 3.2-3.4" />
    </Icon>
  );
}

/** Instalar: paquete. */
export function PackageIcon() {
  return (
    <Icon>
      <path d="M3 6.2 10 3l7 3.2v7.6L10 17l-7-3.2z" />
      <path d="M3 6.2 10 9.4l7-3.2M10 9.4V17" />
    </Icon>
  );
}

/** Medir el disco: indicador de anillo. */
export function GaugeIcon() {
  return (
    <Icon>
      <path d="M3.5 13.5a6.5 6.5 0 1 1 13 0" />
      <path d="m10 13.5 3-4" />
    </Icon>
  );
}
