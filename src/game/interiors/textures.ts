// Texturas procedurales de los interiores (canvas, sin assets): suelo de cada departamento,
// pantallas con gráficas y rótulos de neón. Se cachean en sprites.ts (se liberan con la escena).
import type * as THREE from "three";
import type { FloorKind } from "../../lib/types";
import { cachedCanvasTexture, mixHex, seededRandom } from "../sprites";

function canvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D no disponible");
  return [c, ctx];
}

/** Repeticiones del suelo sobre la planta (≈ 4,2 × 2,8 unidades). */
const FLOOR_REPEAT: Readonly<Record<FloorKind, readonly [number, number]>> = {
  infra: [7, 5],
  workspace: [4, 3],
  marketing: [4, 3],
  management: [6, 4],
  bar: [5, 3],
  disco: [6, 4],
  recreation: [4, 3],
};

/** Suelo de cada tipo de piso: baldosa técnica, moqueta, hormigón, parqué, tablones, césped… */
export function floorTexture(kind: FloorKind, deptColor: string): THREE.CanvasTexture {
  return cachedCanvasTexture(
    `floor:${kind}:${deptColor}`,
    () => {
      const [c, ctx] = canvas(32, 32);
      const random = seededRandom(kind.length * 977 + 13);
      switch (kind) {
        case "infra": {
          // Suelo técnico elevado: baldosa gris con rejilla de ventilación.
          ctx.fillStyle = "#3A4558";
          ctx.fillRect(0, 0, 32, 32);
          ctx.fillStyle = "#2A3344";
          ctx.fillRect(0, 0, 32, 1);
          ctx.fillRect(0, 0, 1, 32);
          ctx.fillStyle = "#56627A";
          for (let y = 8; y < 24; y += 3) for (let x = 8; x < 24; x += 3) ctx.fillRect(x, y, 1, 1);
          break;
        }
        case "workspace": {
          // Moqueta en losetas alternas.
          for (let y = 0; y < 2; y++) {
            for (let x = 0; x < 2; x++) {
              ctx.fillStyle = (x + y) % 2 === 0 ? "#2F3B4E" : "#334257";
              ctx.fillRect(x * 16, y * 16, 16, 16);
            }
          }
          ctx.fillStyle = mixHex("#334257", deptColor, 0.25);
          for (let i = 0; i < 40; i++) ctx.fillRect(Math.floor(random() * 32), Math.floor(random() * 32), 1, 1);
          break;
        }
        case "marketing": {
          // Hormigón pulido claro con motas.
          ctx.fillStyle = "#5B6472";
          ctx.fillRect(0, 0, 32, 32);
          for (let i = 0; i < 60; i++) {
            ctx.fillStyle = random() < 0.5 ? "#666F7E" : "#525A67";
            ctx.fillRect(Math.floor(random() * 32), Math.floor(random() * 32), 1, 1);
          }
          ctx.fillStyle = "#4D5562";
          ctx.fillRect(0, 31, 32, 1);
          break;
        }
        case "management": {
          // Parqué en espiga simplificado.
          ctx.fillStyle = "#6B4426";
          ctx.fillRect(0, 0, 32, 32);
          for (let y = 0; y < 32; y += 8) {
            for (let x = 0; x < 32; x += 16) {
              const off = (y / 8) % 2 === 0 ? 0 : 8;
              ctx.fillStyle = "#7A4F2D";
              ctx.fillRect((x + off) % 32, y, 8, 8);
              ctx.fillStyle = "#5A381F";
              ctx.fillRect((x + off) % 32, y + 7, 8, 1);
            }
          }
          break;
        }
        case "bar": {
          // Tablones de madera oscura con vetas.
          ctx.fillStyle = "#4A2F1C";
          ctx.fillRect(0, 0, 32, 32);
          for (let y = 0; y < 32; y += 8) {
            ctx.fillStyle = "#3A2415";
            ctx.fillRect(0, y, 32, 1);
            ctx.fillStyle = "#57381F";
            ctx.fillRect(Math.floor(random() * 24), y + 3, 8, 1);
            ctx.fillStyle = "#3A2415";
            ctx.fillRect((y * 3) % 32, y, 1, 8);
          }
          break;
        }
        case "disco": {
          // Suelo negro brillante (las baldosas de colores van encima).
          ctx.fillStyle = "#14101F";
          ctx.fillRect(0, 0, 32, 32);
          ctx.fillStyle = "#221A33";
          ctx.fillRect(0, 0, 32, 1);
          ctx.fillRect(0, 0, 1, 32);
          break;
        }
        case "recreation": {
          // Césped artificial.
          ctx.fillStyle = "#2F7A3B";
          ctx.fillRect(0, 0, 32, 32);
          for (let i = 0; i < 120; i++) {
            ctx.fillStyle = random() < 0.5 ? "#3B8F47" : "#276B33";
            ctx.fillRect(Math.floor(random() * 32), Math.floor(random() * 32), 1, 2);
          }
          break;
        }
      }
      return c;
    },
    { repeat: FLOOR_REPEAT[kind] },
  );
}

/** Pantalla con gráficas de estado (monitorización, sala de dirección). `variant` cambia el dibujo. */
export function chartTexture(variant: "status" | "charts", accent: string): THREE.CanvasTexture {
  return cachedCanvasTexture(
    `chart:${variant}:${accent}`,
    () => {
      const [c, ctx] = canvas(96, 48);
      const random = seededRandom(variant === "status" ? 41 : 97);
      ctx.fillStyle = "#06121F";
      ctx.fillRect(0, 0, 96, 48);
      if (variant === "status") {
        // Cuatro paneles: líneas de CPU/RAM y barras de disco con su color de estado.
        const colors = ["#34D399", "#38BDF8", "#FBBF24", "#34D399"];
        for (let p = 0; p < 4; p++) {
          const ox = (p % 2) * 48;
          const oy = Math.floor(p / 2) * 24;
          ctx.fillStyle = "#0E2236";
          ctx.fillRect(ox + 2, oy + 2, 44, 20);
          ctx.fillStyle = colors[p] ?? "#34D399";
          let y = oy + 12;
          for (let x = 0; x < 40; x += 2) {
            y = Math.max(oy + 4, Math.min(oy + 19, y + Math.round((random() - 0.5) * 6)));
            ctx.fillRect(ox + 4 + x, y, 2, 1);
          }
        }
      } else {
        // Barras de ingresos + línea de tendencia + KPI.
        ctx.fillStyle = "#0E2236";
        ctx.fillRect(2, 2, 92, 44);
        for (let i = 0; i < 8; i++) {
          const h = 8 + Math.round(random() * 22) + i * 1.5;
          ctx.fillStyle = i % 2 === 0 ? accent : mixHex(accent, "#FFFFFF", 0.4);
          ctx.fillRect(6 + i * 9, 42 - h, 6, h);
        }
        ctx.fillStyle = "#FBBF24";
        for (let x = 0; x < 72; x++) ctx.fillRect(6 + x, 30 - Math.round(x / 4 + Math.sin(x / 5) * 2), 1, 1);
        ctx.fillStyle = "#34D399";
        ctx.fillRect(82, 6, 8, 3);
        ctx.fillRect(82, 12, 6, 3);
      }
      return c;
    },
    { pixelated: true },
  );
}

/** Rótulo de neón (texto brillante sobre fondo transparente). */
export function neonTexture(text: string, color: string): THREE.CanvasTexture {
  return cachedCanvasTexture(
    `neon:${text}:${color}`,
    () => {
      const [c, ctx] = canvas(128, 48);
      ctx.clearRect(0, 0, 128, 48);
      ctx.font = "700 30px ui-monospace, Menlo, Consolas, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.shadowColor = color;
      ctx.shadowBlur = 10;
      ctx.fillStyle = mixHex(color, "#FFFFFF", 0.45);
      ctx.fillText(text, 64, 25);
      ctx.shadowBlur = 0;
      ctx.fillText(text, 64, 25);
      return c;
    },
    { pixelated: false },
  );
}
