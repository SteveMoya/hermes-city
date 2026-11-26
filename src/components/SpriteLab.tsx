// Sprite lab: revisa a 8× todas las paletas × estados × frames y las texturas de ventanas y rótulos.
// Solo desarrollo (src/pages/debug.astro). Dibuja en canvas 2D: no necesita WebGL.
import { useEffect, useRef } from "react";
import type { CSSProperties } from "react";
import type { AgentState, SpritePaletteName, TimeOfDay } from "../lib/types";
import { AGENT_STATE_INFO, SERVER_STATE_INFO } from "../lib/types";
import {
  AGENT_STATES,
  ANIMATIONS,
  PALETTES,
  SPRITE_PALETTES,
  SPRITE_TILE,
  createGroundCanvas,
  createLabelCanvas,
  createWindowCanvas,
  drawAgentFrame,
} from "../game/sprites";

const SCALE = 8;

const styles = {
  page: {
    minHeight: "100vh",
    margin: 0,
    padding: "24px",
    background: "#0A1120",
    color: "#E2E8F0",
    fontFamily: 'ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace',
  },
  h1: { fontSize: "18px", letterSpacing: "0.16em", textTransform: "uppercase", margin: "0 0 4px" },
  h2: { fontSize: "13px", letterSpacing: "0.14em", textTransform: "uppercase", margin: "32px 0 12px", color: "#A3B3CC" },
  palette: { padding: "12px 0 20px", borderTop: "1px solid #2A3B5C" },
  th: {
    fontSize: "11px",
    letterSpacing: "0.12em",
    textTransform: "uppercase",
    textAlign: "left",
    padding: "6px 12px 6px 0",
    color: "#A3B3CC",
    fontWeight: 600,
  },
  td: { padding: "6px 16px 10px 0", verticalAlign: "top" },
  frames: { display: "flex", gap: "4px" },
  pixel: { imageRendering: "pixelated", background: "#16233B", border: "1px solid #2A3B5C", display: "block" },
  swatches: { display: "flex", gap: "4px", marginTop: "6px" },
  row: { display: "flex", flexWrap: "wrap", gap: "16px", alignItems: "flex-start" },
} satisfies Record<string, CSSProperties>;

/** Un frame de 16×24 dibujado a escala con nearest-neighbor. */
function FrameCanvas({ palette, state, frame }: { palette: SpritePaletteName; state: AgentState; frame: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawAgentFrame(ctx, PALETTES[palette], state, frame);
  }, [palette, state, frame]);
  return (
    <canvas
      ref={ref}
      width={SPRITE_TILE.width}
      height={SPRITE_TILE.height}
      style={{ ...styles.pixel, width: SPRITE_TILE.width * SCALE, height: SPRITE_TILE.height * SCALE }}
      role="img"
      aria-label={`${palette}, ${AGENT_STATE_INFO[state].label}, frame ${frame + 1}`}
    />
  );
}

/** Muestra un canvas ya dibujado (ventanas, suelo, rótulos) a la escala indicada. */
function CanvasPreview({ source, scale, label, pixelated }: { source: HTMLCanvasElement; scale: number; label: string; pixelated: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    source.style.width = `${Math.round(source.width * scale)}px`;
    source.style.height = `${Math.round(source.height * scale)}px`;
    source.style.imageRendering = pixelated ? "pixelated" : "auto";
    source.style.display = "block";
    source.setAttribute("role", "img");
    source.setAttribute("aria-label", label);
    host.replaceChildren(source);
    return () => {
      host.replaceChildren();
    };
  }, [source, scale, label, pixelated]);
  return (
    <figure style={{ margin: 0 }}>
      <div ref={ref} />
      <figcaption style={{ fontSize: "11px", color: "#A3B3CC", marginTop: "6px" }}>{label}</figcaption>
    </figure>
  );
}

const WINDOW_SAMPLES: { facade: string; accent: string; time: TimeOfDay }[] = [
  { facade: "#35435F", accent: "#38BDF8", time: "night" },
  { facade: "#3B3355", accent: "#A78BFA", time: "night" },
  { facade: "#5B6B86", accent: "#F472B6", time: "day" },
];

export default function SpriteLab() {
  const windows = WINDOW_SAMPLES.map((s, i) => ({
    key: `${s.facade}-${s.time}`,
    label: `Ventanas ${s.facade} · ${s.time === "night" ? "noche" : "día"}`,
    canvas: createWindowCanvas({ facadeColor: s.facade, accentColor: s.accent, timeOfDay: s.time, seed: i }),
  }));
  const labels = [
    { name: "dokploy-01", host: "49.13.80.117", state: "warning" as const, accent: "#38BDF8" },
    { name: "hermes-local", host: "cachyos.local", state: "healthy" as const, accent: "#A78BFA" },
    { name: "un-nombre-de-servidor-muy-largo", host: "2001:db8:85a3::8a2e:370:7334", state: "critical" as const, accent: "#F87171" },
  ].map((l) => ({
    key: l.name,
    label: `Rótulo ${l.name}`,
    canvas: createLabelCanvas(
      [
        { text: l.name, color: "#F1F5F9", size: 20, bold: true },
        { text: l.host, color: "#A3B3CC", size: 14 },
        { text: `● ${SERVER_STATE_INFO[l.state].label.toUpperCase()}`, color: SERVER_STATE_INFO[l.state].color, size: 13, bold: true },
      ],
      l.accent,
    ).canvas,
  }));
  const ground = createGroundCanvas();

  return (
    <main style={styles.page}>
      <h1 style={styles.h1}>Sprite lab</h1>
      <p style={{ margin: 0, fontSize: "12px", color: "#A3B3CC" }}>
        Texturas procedurales del pack core · {SPRITE_TILE.width}×{SPRITE_TILE.height} px por frame · escala {SCALE}×
      </p>

      <h2 style={styles.h2}>Personajes: paleta × estado × frames</h2>
      {SPRITE_PALETTES.map((palette) => (
        <section key={palette} aria-labelledby={`palette-${palette}`} style={styles.palette}>
          <h3 id={`palette-${palette}`} style={styles.th}>
            {palette}
          </h3>
          <div style={styles.swatches} aria-hidden="true">
            {Object.values(PALETTES[palette]).map((color, i) => (
              <span key={`${color}-${i}`} title={color} style={{ width: 12, height: 12, background: color, border: "1px solid #2A3B5C" }} />
            ))}
          </div>
          <div style={styles.row}>
            {AGENT_STATES.map((state) => (
              <figure key={state} style={{ margin: 0 }}>
                <figcaption style={styles.th}>
                  {AGENT_STATE_INFO[state].label} · {ANIMATIONS[state].frames} fr · {ANIMATIONS[state].fps} fps
                </figcaption>
                <div style={styles.frames}>
                  {Array.from({ length: ANIMATIONS[state].frames }, (_, frame) => (
                    <FrameCanvas key={frame} palette={palette} state={state} frame={frame} />
                  ))}
                </div>
              </figure>
            ))}
          </div>
        </section>
      ))}

      <h2 style={styles.h2}>Paredes con ventanas</h2>
      <div style={styles.row}>
        {windows.map((w) => (
          <CanvasPreview key={w.key} source={w.canvas} scale={3} label={w.label} pixelated />
        ))}
        <CanvasPreview source={ground} scale={3} label="Celda del suelo" pixelated />
      </div>

      <h2 style={styles.h2}>Rótulos (ancho medido: nunca se cortan)</h2>
      <div style={styles.row}>
        {labels.map((l) => (
          <CanvasPreview key={l.key} source={l.canvas} scale={1 / 3} label={l.label} pixelated={false} />
        ))}
      </div>
    </main>
  );
}
