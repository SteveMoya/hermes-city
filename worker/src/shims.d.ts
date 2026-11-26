// src/lib/types.ts (contrato compartido con el frontend) menciona HTMLElement en el contrato
// de la escena. El Worker no tiene DOM: basta una declaración vacía para compilar el tipo.
interface HTMLElement {}
