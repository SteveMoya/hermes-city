// Formato compartido de la administración.
import { formatRelativeTime } from "../Inspector";

/** "hace X" con el reloj actual. */
export function formatRelative(iso: string): string {
  return formatRelativeTime(iso);
}
