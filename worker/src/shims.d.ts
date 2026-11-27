// src/lib/types.ts (contrato compartido con el frontend) menciona HTMLElement en el contrato
// de la escena. El Worker no tiene DOM: basta una declaración vacía para compilar el tipo.
interface HTMLElement {}

declare module "node:fs" {
  export function readFileSync(path: string | URL, encoding: "utf8"): string;
  export function readdirSync(path: string | URL): string[];
}
interface ImportMeta {
  url: string;
}
