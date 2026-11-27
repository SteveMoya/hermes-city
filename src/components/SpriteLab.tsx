// Sprite lab: revisa a 8× todas las paletas × estados × frames, las acciones de personaje
// (caminatas, saludos, gestos…) con varios looks, la recepción, los peatones y las texturas de
// ventanas y rótulos. Solo desarrollo (src/pages/debug.astro). Dibuja en canvas 2D: no necesita WebGL.
import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { AgentState, SpritePaletteName, TimeOfDay } from "../lib/types";
import { AGENT_STATE_INFO, SERVER_STATE_INFO } from "../lib/types";
import {
  AGENT_STATES,
  ANIMATIONS,
  CHARACTER_ACTIONS,
  CHARACTER_ACTION_NAMES,
  PALETTES,
  RECEPTIONIST_ACTIONS,
  RECEPTIONIST_LOOK,
  SECURITY_LOOK,
  SPRITE_PALETTES,
  SPRITE_TILE,
  STATE_ACTIONS,
  createCharacterSheetCanvas,
  createGroundCanvas,
  createLabelCanvas,
  createWindowCanvas,
  drawAgentFrame,
  lookForAgent,
  plainLook,
  randomPedestrianLook,
} from "../game/sprites";
import type { BottomStyle, CharacterAction, CharacterLook, HairStyle, Headwear, TopStyle } from "../game/sprites";

const SCALE = 8;
const SMALL_SCALE = 4;
const TILE_W = SPRITE_TILE.width;
const TILE_H = SPRITE_TILE.height;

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
  note: { margin: "0 0 12px", fontSize: "12px", color: "#A3B3CC", maxWidth: "72ch", lineHeight: 1.5 },
  caption: { fontSize: "11px", color: "#A3B3CC", marginTop: "6px", maxWidth: "20ch", lineHeight: 1.4 },
  button: {
    font: "inherit",
    fontSize: "12px",
    color: "#E2E8F0",
    background: "#16233B",
    border: "1px solid #3B5078",
    borderRadius: "4px",
    padding: "6px 12px",
    cursor: "pointer",
  },
} satisfies Record<string, CSSProperties>;

/* ------------------------------------------------------------------ */
/* Reloj de animación compartido (un solo requestAnimationFrame)        */
/* ------------------------------------------------------------------ */

type Tick = (now: number) => void;
const tickers = new Set<Tick>();
let rafId = 0;

function runTickers(now: number): void {
  for (const tick of tickers) tick(now);
  rafId = requestAnimationFrame(runTickers);
}

function subscribeTick(tick: Tick): () => void {
  tickers.add(tick);
  if (tickers.size === 1) rafId = requestAnimationFrame(runTickers);
  return () => {
    tickers.delete(tick);
    if (tickers.size === 0) cancelAnimationFrame(rafId);
  };
}

/** Ticks que el lab mantiene el último frame de una acción sin bucle antes de repetirla. */
const HOLD_TICKS = 4;

function labFrame(action: CharacterAction, seconds: number): number {
  const { frames, fps, loop } = CHARACTER_ACTIONS[action];
  const tick = Math.max(0, Math.floor(seconds * fps));
  return loop ? tick % frames : Math.min(tick % (frames + HOLD_TICKS), frames - 1);
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (): void => setReduced(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

/* ------------------------------------------------------------------ */
/* Lienzos                                                              */
/* ------------------------------------------------------------------ */

function pixelStyle(scale: number): CSSProperties {
  return { ...styles.pixel, width: TILE_W * scale, height: TILE_H * scale };
}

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
      width={TILE_W}
      height={TILE_H}
      style={pixelStyle(SCALE)}
      role="img"
      aria-label={`${palette}, ${AGENT_STATE_INFO[state].label}, frame ${frame + 1}`}
    />
  );
}

/** Copia la celda `frame` de una hoja (convención: offset.x = frame / frames). */
function blitFrame(ctx: CanvasRenderingContext2D, sheet: HTMLCanvasElement, frame: number): void {
  ctx.clearRect(0, 0, TILE_W, TILE_H);
  ctx.drawImage(sheet, frame * TILE_W, 0, TILE_W, TILE_H, 0, 0, TILE_W, TILE_H);
}

/** Frame fijo de una hoja de acción. */
function SheetFrame({ sheet, frame, scale, label }: { sheet: HTMLCanvasElement; frame: number; scale: number; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (ctx) blitFrame(ctx, sheet, frame);
  }, [sheet, frame]);
  return <canvas ref={ref} width={TILE_W} height={TILE_H} style={pixelStyle(scale)} role="img" aria-label={label} />;
}

/** Hoja de acción animada con el reloj compartido; solo redibuja cuando cambia el frame. */
function AnimatedSheet({ sheet, action, scale, label }: { sheet: HTMLCanvasElement; action: CharacterAction; scale: number; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    const start = performance.now();
    let last = -1;
    const draw = (frame: number): void => {
      if (frame === last) return;
      last = frame;
      blitFrame(ctx, sheet, frame);
    };
    draw(0);
    return subscribeTick((now) => draw(labFrame(action, (now - start) / 1000)));
  }, [sheet, action]);
  return <canvas ref={ref} width={TILE_W} height={TILE_H} style={pixelStyle(scale)} role="img" aria-label={label} />;
}

/** Acción de un look: animada, o todos sus frames en fila si el movimiento está reducido. */
function ActionPreview({
  look,
  action,
  flip = false,
  scale,
  animate,
  name,
}: {
  look: CharacterLook;
  action: CharacterAction;
  flip?: boolean;
  scale: number;
  animate: boolean;
  name: string;
}) {
  const sheet = useMemo(() => createCharacterSheetCanvas(look, action, flip), [look, action, flip]);
  const info = CHARACTER_ACTIONS[action];
  const label = `${name}: ${info.label}${flip ? " (izquierda)" : ""}`;
  if (animate) return <AnimatedSheet sheet={sheet} action={action} scale={scale} label={`${label}, animado`} />;
  return (
    <div style={styles.frames}>
      {Array.from({ length: info.frames }, (_, frame) => (
        <SheetFrame key={frame} sheet={sheet} frame={frame} scale={scale} label={`${label}, frame ${frame + 1} de ${info.frames}`} />
      ))}
    </div>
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

/* ------------------------------------------------------------------ */
/* Datos de muestra                                                     */
/* ------------------------------------------------------------------ */

const WINDOW_SAMPLES: { facade: string; accent: string; time: TimeOfDay }[] = [
  { facade: "#35435F", accent: "#38BDF8", time: "night" },
  { facade: "#3B3355", accent: "#A78BFA", time: "night" },
  { facade: "#5B6B86", accent: "#F472B6", time: "day" },
];

const HAIR_LABEL: Record<HairStyle, string> = { short: "pelo corto", long: "pelo largo", bun: "moño", bald: "calvo", afro: "afro" };
const HEADWEAR_LABEL: Record<Headwear, string | null> = { none: null, cap: "gorra", beanie: "gorro" };
const TOP_LABEL: Record<TopStyle, string> = { tee: "camiseta", stripes: "rayas", jacket: "chaqueta", uniform: "uniforme" };
const BOTTOM_LABEL: Record<BottomStyle, string> = { pants: "pantalón", shorts: "pantalón corto", skirt: "falda" };

function describeLook(look: CharacterLook): string {
  return [
    HAIR_LABEL[look.hair],
    HEADWEAR_LABEL[look.headwear],
    look.glasses ? "gafas" : null,
    look.beard ? "barba" : null,
    look.headset ? "auriculares" : null,
    TOP_LABEL[look.top],
    BOTTOM_LABEL[look.bottom],
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

interface LookSample {
  id: string;
  name: string;
  look: CharacterLook;
}

/** Looks de agente para el catálogo de acciones: el base y cuatro ids con variantes distintas. */
const ACTION_LOOKS: LookSample[] = [
  { id: "plain-cobalt", name: "Agente cobalt (look base)", look: plainLook(PALETTES.cobalt) },
  { id: "ember-seo-bot", name: "Agente ember «seo-bot»", look: lookForAgent("ember", "seo-bot") },
  { id: "violet-db-backup", name: "Agente violet «db-backup»", look: lookForAgent("violet", "db-backup") },
  { id: "amber-blog-writer", name: "Agente amber «blog-writer»", look: lookForAgent("amber", "blog-writer") },
  { id: "teal-manager-01", name: "Agente teal «manager-01»", look: lookForAgent("teal", "manager-01") },
];

const STAFF_LOOKS: LookSample[] = [
  { id: "receptionist", name: "Recepcionista", look: RECEPTIONIST_LOOK },
  { id: "security", name: "Seguridad / portero", look: SECURITY_LOOK },
];

const SIDE_ACTIONS = CHARACTER_ACTION_NAMES.filter((action) => CHARACTER_ACTIONS[action].facing === "side");

/** Actividades especiales de cada piso (T11): qué puede hacer un agente según dónde esté. */
const FLOOR_ACTIVITIES: { id: string; name: string; actions: CharacterAction[] }[] = [
  { id: "disco", name: "Discoteca", actions: ["dance_a", "dance_b", "dance_c", "dj", "celebrate"] },
  { id: "bar", name: "Bar", actions: ["drink", "cheers", "coffee", "talk", "laugh"] },
  { id: "recreation", name: "Recreación", actions: ["sit_relax", "nap", "read", "yoga", "stretch", "play_pingpong", "play_arcade"] },
  { id: "management", name: "Management", actions: ["present", "sit_chat", "phone", "point"] },
  { id: "marketing", name: "Marketing", actions: ["phone", "talk", "type_standing", "present"] },
  { id: "workspace", name: "Workspace", actions: ["sit_type", "type_standing", "coffee", "think_pace"] },
  { id: "infra", name: "Infraestructura", actions: ["inspect", "type_standing", "carry", "point"] },
];

/** Acciones de pareja: se muestran enfrentadas (la de la derecha con la hoja espejada). */
const PAIR_ACTIONS: CharacterAction[] = ["high_five", "play_pingpong", "cheers", "sit_chat", "talk", "laugh"];

const PEDESTRIANS = Array.from({ length: 24 }, (_, i) => ({ seed: i, look: randomPedestrianLook(i) }));

function actionCaption(action: CharacterAction): string {
  const info = CHARACTER_ACTIONS[action];
  return `${info.label} · ${info.frames} fr · ${info.fps} fps · ${info.loop ? "bucle" : "una vez"}${info.facing === "side" ? " · lateral" : ""}`;
}

/* ------------------------------------------------------------------ */
/* Página                                                               */
/* ------------------------------------------------------------------ */

export default function SpriteLab() {
  const reducedMotion = usePrefersReducedMotion();
  const [staticFrames, setStaticFrames] = useState(false);
  const animate = !reducedMotion && !staticFrames;

  const windows = WINDOW_SAMPLES.map((s, i) => ({
    key: `${s.facade}-${s.time}`,
    label: `Ventanas ${s.facade} · ${s.time === "night" ? "noche" : "día"}`,
    canvas: createWindowCanvas({ facadeColor: s.facade, accentColor: s.accent, timeOfDay: s.time, seed: i }),
  }));
  const labels = [
    { name: "dokploy-01", host: "vps-demo.example", state: "warning" as const, accent: "#38BDF8" },
    { name: "hermes-local", host: "workstation.local", state: "healthy" as const, accent: "#A78BFA" },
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
        Texturas procedurales del pack core · {TILE_W}×{TILE_H} px por frame · escala {SCALE}×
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

      <section id="acciones" aria-labelledby="acciones-titulo">
        <h2 id="acciones-titulo" style={styles.h2}>
          Acciones de personaje × looks
        </h2>
        <p style={styles.note}>
          Caminatas, saludos, gestos y vida de oficina a {SCALE}×. Las acciones laterales miran a la derecha; las acciones sin
          bucle se repiten aquí tras una pausa. {reducedMotion ? "Movimiento reducido activo: se muestran los frames sueltos." : null}
        </p>
        <button
          type="button"
          style={styles.button}
          aria-pressed={staticFrames}
          disabled={reducedMotion}
          onClick={() => setStaticFrames((value) => !value)}
        >
          {staticFrames || reducedMotion ? "Ver animado" : "Ver frames sueltos"}
        </button>
        {ACTION_LOOKS.map((sample) => (
          <section key={sample.id} id={`look-${sample.id}`} aria-labelledby={`look-${sample.id}-titulo`} style={styles.palette}>
            <h3 id={`look-${sample.id}-titulo`} style={styles.th}>
              {sample.name} — {describeLook(sample.look)}
            </h3>
            <div style={styles.row}>
              {CHARACTER_ACTION_NAMES.map((action) => (
                <figure key={action} style={{ margin: 0 }}>
                  <ActionPreview look={sample.look} action={action} scale={SCALE} animate={animate} name={sample.name} />
                  <figcaption style={styles.caption}>{actionCaption(action)}</figcaption>
                </figure>
              ))}
            </div>
          </section>
        ))}
      </section>

      <section id="direcciones" aria-labelledby="direcciones-titulo">
        <h2 id="direcciones-titulo" style={styles.h2}>
          Direcciones: derecha e izquierda (hoja espejada con flip)
        </h2>
        <div style={styles.row}>
          {SIDE_ACTIONS.flatMap((action) =>
            [false, true].map((flip) => (
              <figure key={`${action}-${flip ? "l" : "r"}`} style={{ margin: 0 }}>
                <ActionPreview
                  look={ACTION_LOOKS[1]?.look ?? RECEPTIONIST_LOOK}
                  action={action}
                  flip={flip}
                  scale={SCALE}
                  animate={animate}
                  name={ACTION_LOOKS[1]?.name ?? "Agente"}
                />
                <figcaption style={styles.caption}>
                  {CHARACTER_ACTIONS[action].label} · {flip ? "← izquierda" : "derecha →"}
                </figcaption>
              </figure>
            )),
          )}
        </div>
      </section>

      <section id="actividades" aria-labelledby="actividades-titulo">
        <h2 id="actividades-titulo" style={styles.h2}>
          Actividades por piso (S11)
        </h2>
        <p style={styles.note}>
          Lo que hace un agente según el piso en el que está: bailar en la discoteca, brindar en el bar, relajarse en recreación,
          presentar en dirección… Un agente en error nunca baila ni celebra; offline solo duerme en el vestíbulo.
        </p>
        {FLOOR_ACTIVITIES.map((group) => (
          <section key={group.id} id={`actividades-${group.id}`} aria-labelledby={`actividades-${group.id}-titulo`} style={styles.palette}>
            <h3 id={`actividades-${group.id}-titulo`} style={styles.th}>
              {group.name}
            </h3>
            <div style={styles.row}>
              {group.actions.map((action) => (
                <figure key={action} style={{ margin: 0 }}>
                  <ActionPreview look={ACTION_LOOKS[2]?.look ?? RECEPTIONIST_LOOK} action={action} scale={SCALE} animate={animate} name={group.name} />
                  <figcaption style={styles.caption}>{actionCaption(action)}</figcaption>
                </figure>
              ))}
            </div>
          </section>
        ))}
      </section>

      <section id="parejas" aria-labelledby="parejas-titulo">
        <h2 id="parejas-titulo" style={styles.h2}>
          Parejas: cara a cara (la de la derecha, espejada)
        </h2>
        <div style={styles.row}>
          {PAIR_ACTIONS.map((action) => (
            <figure key={action} style={{ margin: 0 }}>
              <div style={styles.frames}>
                <ActionPreview look={ACTION_LOOKS[1]?.look ?? RECEPTIONIST_LOOK} action={action} scale={SCALE} animate={animate} name="Agente A" />
                <ActionPreview look={ACTION_LOOKS[4]?.look ?? SECURITY_LOOK} action={action} flip scale={SCALE} animate={animate} name="Agente B" />
              </div>
              <figcaption style={styles.caption}>{CHARACTER_ACTIONS[action].label}</figcaption>
            </figure>
          ))}
        </div>
      </section>

      <section id="recepcion" aria-labelledby="recepcion-titulo">
        <h2 id="recepcion-titulo" style={styles.h2}>
          Recepción del vestíbulo
        </h2>
        {STAFF_LOOKS.map((sample) => (
          <section key={sample.id} id={`staff-${sample.id}`} aria-labelledby={`staff-${sample.id}-titulo`} style={styles.palette}>
            <h3 id={`staff-${sample.id}-titulo`} style={styles.th}>
              {sample.name} — {describeLook(sample.look)}
            </h3>
            <div style={styles.row}>
              {RECEPTIONIST_ACTIONS.map((action) => (
                <figure key={action} style={{ margin: 0 }}>
                  <ActionPreview look={sample.look} action={action} scale={SCALE} animate={animate} name={sample.name} />
                  <figcaption style={styles.caption}>{actionCaption(action)}</figcaption>
                </figure>
              ))}
            </div>
          </section>
        ))}
      </section>

      <section id="peatones" aria-labelledby="peatones-titulo">
        <h2 id="peatones-titulo" style={styles.h2}>
          Peatones (randomPedestrianLook, semillas 0–{PEDESTRIANS.length - 1}) · {SMALL_SCALE}×
        </h2>
        <div style={styles.row}>
          {PEDESTRIANS.map(({ seed, look }) => (
            <figure key={seed} style={{ margin: 0 }}>
              <div style={styles.frames}>
                <ActionPreview look={look} action="idle" scale={SMALL_SCALE} animate={animate} name={`Peatón ${seed}`} />
                <ActionPreview look={look} action="walk" scale={SMALL_SCALE} animate={animate} name={`Peatón ${seed}`} />
              </div>
              <figcaption style={styles.caption}>
                #{seed} · {describeLook(look)}
              </figcaption>
            </figure>
          ))}
        </div>
      </section>

      <section id="estados" aria-labelledby="estados-titulo">
        <h2 id="estados-titulo" style={styles.h2}>
          Estado del agente → acciones (la primera es la de por defecto)
        </h2>
        <table style={{ borderCollapse: "collapse", fontSize: "12px" }}>
          <thead>
            <tr>
              <th scope="col" style={styles.th}>
                Estado
              </th>
              <th scope="col" style={styles.th}>
                Acciones
              </th>
            </tr>
          </thead>
          <tbody>
            {AGENT_STATES.map((state) => (
              <tr key={state}>
                <th scope="row" style={{ ...styles.td, textAlign: "left", fontWeight: 600 }}>
                  {AGENT_STATE_INFO[state].label}
                </th>
                <td style={styles.td}>
                  {STATE_ACTIONS[state].map((action, i) => (
                    <span key={action} style={{ marginRight: "12px", fontWeight: i === 0 ? 700 : 400, color: i === 0 ? "#F1F5F9" : "#A3B3CC" }}>
                      {CHARACTER_ACTIONS[action].label}
                    </span>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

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
