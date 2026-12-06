// A cloned canvas drawn on its catalog card the way the canvas page
// (fused_render/templates/canvas/template.html) draws it — the Fused
// workbench's look — at the zoom that fits the whole canvas in the 16:9
// thumb. Everything here is the page's own rule, read off its stylesheet and
// script, so a card and the opened canvas look alike:
//
//   - the #141414 ground, with a fixed dot grid (not the page's zoom-led
//     backgrounds: at card zoom their lines crowd the sketch);
//   - folders filled with their folderColor (default #9370DB40) and a 1.5
//     border 15% more opaque, radius 8, their name on a pill above;
//   - a node as a frame at 90% opacity (80% when hidden) around a body 2
//     units in, radius 4: #1f1f1f for a UDF, a widget's own background or
//     #2e2e2e; a note as its coloured card (gradient, per-colour border);
//   - edges as the page's bezier between box edges, a #afafaf line over a
//     #141414 outline, with its arrowhead, under the nodes;
//   - sizes that follow the zoom exactly as the page's do (edge width, the
//     folder pill's font and padding, the title's font), and stacking by
//     the page's `z` (edges on level 1).
//
// Text the page draws inside boxes (note prose, a node's stand-in) is
// sub-pixel at card size and left out; a title or folder name is drawn when
// its font would be at least 3 px.
import { memo, useId, useMemo } from "react";
import type { CanvasSketch as Sketch, SketchKind } from "./api";

export const SKETCH_W = 320;
const W = SKETCH_W;
export const SKETCH_H = 180;
const H = SKETCH_H;
const MAX_ZOOM = 2; // the page's clamp: a small canvas is not blown up
const NODE_TEXT_ZOOM_CAP = 0.7;
const MIN_TEXT_PX = 3;
const FOLDER_DEFAULT_COLOR = "#9370DB40";
const NOTE_DEFAULT_COLOR = "#FFF9C4";
export const SKETCH_FONT = '"Canvas Work Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
// A note's border, per card colour (the page's NOTE_BORDER).
const NOTE_BORDER: Record<string, string> = {
  "#FFF9C4": "#F9A825", "#FCE4EC": "#F06292", "#E3F2FD": "#42A5F5",
  "#FEF445": "#E6D400", "#FFD966": "#F4B400", "#FFA767": "#FF8C00",
  "#F5A3B8": "#E91E63", "#DCC4EB": "#9C27B0", "#E89BE6": "#D500F9",
  "#A8D5F7": "#2196F3", "#A3A3E0": "#5E35B1", "#7EA6E0": "#1976D2",
  "#A5DD6B": "#689F38", "#FFFFFF": "#E0E0E0", "#2D2D2D": "#1A1A1A",
};

type Rgba = { r: number; g: number; b: number; a: number };
type Rect = { x: number; y: number; width: number; height: number };

function parseHex(hex: string): Rgba | null {
  const c = String(hex || "").trim().replace("#", "");
  if (!/^(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(c)) return null;
  return {
    r: parseInt(c.slice(0, 2), 16),
    g: parseInt(c.slice(2, 4), 16),
    b: parseInt(c.slice(4, 6), 16),
    a: c.length === 8 ? parseInt(c.slice(6, 8), 16) / 255 : 1,
  };
}
const rgba = (p: Rgba, a: number) => `rgba(${p.r}, ${p.g}, ${p.b}, ${a})`;
const isLight = (p: Rgba) => (p.r * 299 + p.g * 587 + p.b * 114) / 1000 > 128;
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

function truncateFromMiddle(str: string, len: number): string {
  if (str.length < len) return str;
  const show = len - 3;
  return str.slice(0, Math.ceil(show / 2)) + "..." + str.slice(str.length - Math.floor(show / 2));
}

// The page's edge: from where the line between the two centres leaves each
// box, with React Flow's bezier controls pushed out of that side.
function intersection(a: Rect, b: Rect) {
  const w = a.width / 2, h = a.height / 2;
  const x2 = a.x + w, y2 = a.y + h;
  const x1 = b.x + b.width / 2, y1 = b.y + b.height / 2;
  const xx1 = (x1 - x2) / (2 * w || 1) - (y1 - y2) / (2 * h || 1);
  const yy1 = (x1 - x2) / (2 * w || 1) + (y1 - y2) / (2 * h || 1);
  const a0 = 1 / (Math.abs(xx1) + Math.abs(yy1) || 1);
  const xx3 = a0 * xx1, yy3 = a0 * yy1;
  return { x: w * (xx3 + yy3) + x2, y: h * (-xx3 + yy3) + y2 };
}
function sideOf(r: Rect, p: { x: number; y: number }) {
  const nx = Math.round(r.x), ny = Math.round(r.y);
  const qx = Math.round(p.x), qy = Math.round(p.y);
  if (qx <= nx + 1) return "left";
  if (qx >= nx + r.width - 1) return "right";
  if (qy <= ny + 1) return "top";
  if (qy >= ny + r.height - 1) return "bottom";
  return "top";
}
const controlOffset = (d: number) => (d >= 0 ? 0.5 * d : 0.25 * 25 * Math.sqrt(-d));
function control(side: string, x1: number, y1: number, x2: number, y2: number) {
  if (side === "left") return [x1 - controlOffset(x1 - x2), y1];
  if (side === "right") return [x1 + controlOffset(x2 - x1), y1];
  if (side === "top") return [x1, y1 - controlOffset(y1 - y2)];
  return [x1, y1 + controlOffset(y2 - y1)];
}
function edgePath(src: Rect, dst: Rect) {
  const s = intersection(src, dst), t = intersection(dst, src);
  const c1 = control(sideOf(src, s), s.x, s.y, t.x, t.y);
  const c2 = control(sideOf(dst, t), t.x, t.y, s.x, s.y);
  return `M${s.x},${s.y} C${c1[0]},${c1[1]} ${c2[0]},${c2[1]} ${t.x},${t.y}`;
}

// The page's zoom-led sizes, in canvas units.
function sizes(z: number) {
  const tz = 0.1 + 1 / Math.min(z, NODE_TEXT_ZOOM_CAP);
  const zf = 0.1 + 1 / z;
  const tagFont = clamp(30 * tz * 0.5 + 1, 16, 49);
  const pad = clamp(6 * zf, 4, 14);
  const edge = Math.min(5, 2 / z);
  return {
    barFont: clamp(24 * tz * 0.6 + 1, 16, 33),
    tagFont,
    pad,
    tagRadius: clamp(6 * zf, 4, 10),
    tagHeight: tagFont * 1.17 + 2 * pad,
    edge,
    outline: edge + Math.max(1, 1 / z),
  };
}

// React Flow's getViewportForBounds with the page's 0.1 fit padding, on a
// `w` x `h` view, the zoom kept in [minZoom, MAX_ZOOM].
function fitIn(w: number, h: number, minX: number, minY: number, maxX: number, maxY: number, minZoom = 0) {
  const px2 = Math.floor((w - w / 1.1) * 0.5) * 2;
  const py2 = Math.floor((h - h / 1.1) * 0.5) * 2;
  const z = Math.max(
    minZoom,
    Math.min((w - px2) / Math.max(1, maxX - minX), (h - py2) / Math.max(1, maxY - minY), MAX_ZOOM),
  );
  return { z, tx: w / 2 - ((minX + maxX) / 2) * z, ty: h / 2 - ((minY + maxY) / 2) * z };
}

export type SketchCamera = { z: number; tx: number; ty: number };

function boundsOf(sketch: Sketch) {
  const boxes = [...sketch.nodes, ...sketch.folders];
  return {
    minX: Math.min(...boxes.map((b) => b[0])),
    minY: Math.min(...boxes.map((b) => b[1])),
    maxX: Math.max(...boxes.map((b) => b[0] + b[2])),
    maxY: Math.max(...boxes.map((b) => b[1] + b[3])),
  };
}

/** The card's camera, in its 320 x 180 viewBox: fit once, then again with
 *  room for the folder pills above their boxes. */
export function sketchCardCamera(sketch: Sketch): SketchCamera {
  const { minX, minY, maxX, maxY } = boundsOf(sketch);
  let cam = fitIn(W, H, minX, minY, maxX, maxY);
  if (sketch.folders.length) {
    const top = Math.min(minY, ...sketch.folders.map((f) => f[1] - 2 - sizes(cam.z).tagHeight));
    cam = fitIn(W, H, minX, top, maxX, maxY);
  }
  return cam;
}

/** The camera the canvas page's ghost opens with on a `w` x `h` stage (its
 *  fitCam: the boxes' bounds, padding 0.1, zoom in [0.1, 2]). */
export function sketchGhostCamera(sketch: Sketch, w: number, h: number): SketchCamera {
  const { minX, minY, maxX, maxY } = boundsOf(sketch);
  return fitIn(w || 1, h || 1, minX, minY, maxX, maxY, 0.1);
}

/** The two backgrounds' numbers for a camera, in screen units. */
export function gridFor(cam: SketchCamera) {
  const gap = 50 * cam.z || 1;
  const lineGap = 500 * cam.z || 1;
  return {
    dx: cam.tx % gap,
    dy: cam.ty % gap,
    gap,
    dotR: (8 * cam.z) / 2,
    dotOff: 1 + gap / 2,
    lx: cam.tx % lineGap,
    ly: cam.ty % lineGap,
    lineGap,
    lineOff: 1 + lineGap / 2,
  };
}

/** Defs the drawing refers to: the arrowhead, a note's gradient and (ghost)
 *  the body shimmer. */
export function SketchDefs({ uid, shimmer = false }: { uid: string; shimmer?: boolean }) {
  return (
    <>
      <marker
        id={`${uid}-a`}
        viewBox="0 0 10 10"
        refX={9}
        refY={5}
        markerUnits="strokeWidth"
        markerWidth={6}
        markerHeight={6}
        orient="auto"
      >
        <path d="M 0 0 L 10 5 L 0 10 z" fill="#AFAFAF" stroke="#141414" strokeWidth={1} strokeLinejoin="round" />
      </marker>
      <linearGradient id={`${uid}-g`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#ffffff" stopOpacity={0.4} />
        <stop offset="1" stopColor="#000000" stopOpacity={0.02} />
      </linearGradient>
      {shimmer && (
        // The ghost's `background: linear-gradient(100deg, #1f1f1f 30%,
        // #2a2a2a 50%, #1f1f1f 70%)` at 300% width, its position running
        // 100% -> 0 over 1.4 s: the gradient line spans three box widths and
        // slides from -2 to 0 box widths.
        <linearGradient id={`${uid}-s`} x1="-2" y1="0" x2="1" y2="0.18">
          <stop offset="0.3" stopColor="#1f1f1f" />
          <stop offset="0.5" stopColor="#2a2a2a" />
          <stop offset="0.7" stopColor="#1f1f1f" />
          <animate attributeName="x1" values="-2;0" dur="1.4s" repeatCount="indefinite" />
          <animate attributeName="x2" values="1;3" dur="1.4s" repeatCount="indefinite" />
        </linearGradient>
      )}
    </>
  );
}

/** Everything drawn in canvas units (put it under the camera's transform):
 *  edges, folders and nodes stacked by `z`, then the folder pills. `zoom`
 *  sets the zoom-led sizes. `shimmer`: each non-note body also gets the
 *  ghost's shimmer over its own fill, at the opacity of the CSS variable
 *  `--sketch-shimmer` (1 when unset). */
export function SketchWorld({
  sketch,
  uid,
  zoom,
  shimmer = false,
  nodeIds = false,
}: {
  sketch: Sketch;
  uid: string;
  zoom: number;
  shimmer?: boolean;
  /** Give each hoverable node the id `${uid}-n${index}` (the card's tips
   *  key their show rule on it). */
  nodeIds?: boolean;
}) {
  const drawn = useMemo(
    () => drawWorld(sketch, uid, zoom, shimmer, nodeIds),
    [sketch, uid, zoom, shimmer, nodeIds],
  );
  return (
    <>
      {drawn.items.map((it) => it.el)}
      {drawn.tags}
    </>
  );
}

type WorldItem = { z: number; el: React.ReactNode };

function drawWorld(sketch: Sketch, uid: string, zoom: number, shimmer: boolean, nodeIds: boolean) {
  const { nodes, folders, edges } = sketch;
  const z = zoom;
  const S = sizes(z);
  const textOk = (font: number) => font * z >= MIN_TEXT_PX;

  const rectOf = (ref: number): Rect => {
    const b = ref >= 0 ? nodes[ref] : folders[-ref - 1];
    return { x: b[0], y: b[1], width: b[2], height: b[3] };
  };
  const folderEl = (f: Sketch["folders"][number], i: number) => {
    const raw = f[4].trim() || FOLDER_DEFAULT_COLOR;
    if (raw === "transparent") return null;
    const p = parseHex(raw) ?? parseHex(FOLDER_DEFAULT_COLOR)!;
    return (
      <rect
        key={`f${i}`}
        x={f[0] + 0.75}
        y={f[1] + 0.75}
        width={Math.max(0, f[2] - 1.5)}
        height={Math.max(0, f[3] - 1.5)}
        rx={8}
        fill={rgba(p, p.a)}
        stroke={rgba(p, Math.min(1, p.a + 0.15))}
        strokeWidth={1.5}
      />
    );
  };

  const nodeEl = (n: Sketch["nodes"][number], i: number) => {
    const [x, y, w, h, kind, , color, flags, title] = n;
    const bx = x + 2, by = y + 2, bw = Math.max(0, w - 4), bh = Math.max(0, h - 4);
    let body: React.ReactNode;
    if (kind === "n") {
      const raw = color.trim() || NOTE_DEFAULT_COLOR;
      if (raw === "transparent") {
        body = null;
      } else {
        const own = parseHex(raw);
        const p = own ?? parseHex(NOTE_DEFAULT_COLOR)!;
        const key = "#" + (own ? raw : NOTE_DEFAULT_COLOR).replace("#", "").slice(0, 6).toUpperCase();
        body = (
          <>
            <rect x={bx} y={by} width={bw} height={bh} rx={6} fill={rgba(p, p.a)} />
            {!(flags & 2) && <rect x={bx} y={by} width={bw} height={bh} rx={6} fill={`url(#${uid}-g)`} />}
            <rect
              x={bx + 0.5}
              y={by + 0.5}
              width={Math.max(0, bw - 1)}
              height={Math.max(0, bh - 1)}
              rx={6}
              fill="none"
              stroke={NOTE_BORDER[key] ?? "rgba(0, 0, 0, 0.15)"}
              strokeWidth={1}
            />
          </>
        );
      }
    } else {
      let fill = "#1f1f1f";
      if (kind !== "u") {
        const wbg = color.trim();
        const p = parseHex(wbg);
        fill = wbg === "transparent" ? "none" : p ? rgba(p, p.a) : "#2e2e2e";
      }
      body = (
        <>
          <rect x={bx} y={by} width={bw} height={bh} rx={4} fill={fill} />
          {shimmer && (
            <rect
              x={bx}
              y={by}
              width={bw}
              height={bh}
              rx={4}
              fill={`url(#${uid}-s)`}
              style={{ opacity: "var(--sketch-shimmer, 1)" }}
            />
          )}
        </>
      );
    }
    // The title above the box (not on a note), cut to the box's width.
    const showTitle = kind !== "n" && title && textOk(S.barFont);
    const chars = Math.max(4, Math.floor(bw / (S.barFont * 0.5)));
    // `sk-n` / `sk-hl` / `--sk-o`: the card's node hover (canvases.css) —
    // the node grows a touch and its outline fades in. Elsewhere (the
    // ghost) the outline stays at opacity 0. Not a note: one is often a
    // backdrop under other nodes (or has no body at all), so it is left to
    // the card's link.
    const o = flags & 1 ? 0.8 : 0.9;
    const hoverable = kind !== "n";
    return (
      <g
        key={`n${i}`}
        id={hoverable && nodeIds ? `${uid}-n${i}` : undefined}
        className={hoverable ? "sk-n" : undefined}
        opacity={o}
        style={hoverable ? ({ "--sk-o": o } as React.CSSProperties) : undefined}
      >
        {body}
        {hoverable && (
          <rect
            className="sk-hl"
            x={bx}
            y={by}
            width={bw}
            height={bh}
            rx={4}
            fill="none"
            stroke="rgba(255, 255, 255, 0.75)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
            opacity={0}
          />
        )}
        {showTitle && (
          <text
            x={bx}
            y={y - Math.max(2, S.pad * 0.5) - S.pad * 0.5 - S.barFont * 0.22}
            fontSize={S.barFont}
            fontWeight={300}
            letterSpacing="-0.01em"
            fill="rgba(255, 255, 255, 0.85)"
          >
            {title.length > chars ? title.slice(0, chars - 1) + "…" : title}
          </text>
        )}
      </g>
    );
  };

  // Stacking: the page's `z`, edges on level 1; the page's DOM order
  // (edges, folders, nodes) breaks a tie.
  const edgeEls = edges.map(([a, b], i) => {
    const d = edgePath(rectOf(a), rectOf(b));
    return (
      <g key={`e${i}`}>
        <path d={d} fill="none" stroke="#141414" strokeWidth={S.outline} opacity={0.8} />
        <path
          d={d}
          fill="none"
          stroke="#afafaf"
          strokeWidth={S.edge}
          opacity={0.75}
          markerEnd={`url(#${uid}-a)`}
        />
      </g>
    );
  });
  const items: WorldItem[] = [
    { z: 1, el: <g key="edges">{edgeEls}</g> },
    ...folders.map((f, i) => ({ z: f[5], el: folderEl(f, i) })),
    ...nodes.map((n, i) => ({ z: n[5], el: nodeEl(n, i) })),
  ];
  items.sort((p, q) => p.z - q.z);

  // Folder names: a pill just above each folder, over everything.
  const tags = folders.map((f, i) => {
    const raw = f[4].trim() || FOLDER_DEFAULT_COLOR;
    const clear = raw === "transparent";
    const p = clear ? null : (parseHex(raw) ?? parseHex(FOLDER_DEFAULT_COLOR)!);
    const name = f[6] || "Folder";
    const per = S.tagFont * 0.56;
    const avail = Math.max(0, f[2] - 10);
    const label =
      name.length * per <= avail ? name : truncateFromMiddle(name, Math.max(5, Math.floor((avail - 3 * per) / per)));
    const tw = Math.min(f[2], label.length * per + 2 * S.pad);
    const top = f[1] - 2 - S.tagHeight;
    return (
      <g key={`t${i}`}>
        {p && <rect x={f[0]} y={top} width={tw} height={S.tagHeight} rx={S.tagRadius} fill={rgba(p, 0.88)} />}
        {textOk(S.tagFont) && (
          <text
            x={f[0] + S.pad}
            y={top + S.tagHeight / 2}
            dominantBaseline="central"
            fontSize={S.tagFont}
            fontWeight={500}
            fill={p ? (isLight(p) ? "#1a1a1a" : "#ffffff") : "#ffffff"}
          >
            {label}
          </text>
        )}
      </g>
    );
  });

  return { items, tags };
}

// The card's ground: a calm dot grid fixed to the thumb (every 10 viewBox
// units), not the page's backgrounds — those follow the zoom, and at card
// zoom their 500-unit lines crowd the sketch.
export const CARD_DOT_GAP = 10;
export const CARD_DOT_COLOR = "#2a2c31";

// A node's tip on the card: its udfName and its kind's icon (the workbench's
// own glyphs, as templates/canvas draws them), on a pill over the whole
// drawing. Shown by CSS alone, at once: every tip is `display: none`
// (canvases.css) and a per-card rule `#node:hover ~ #tip` shows its own —
// the tips are the nodes' later siblings, so they paint over every node and
// folder pill. Laid out once, here, in the thumb's 320 x 180 units (constant
// type at any zoom), inside the thumb's clip even with the card's 1.04 zoom.
const TIP_ICONS: Record<Exclude<SketchKind, "n">, { box: string; d: string }> = {
  u: { box: "0 0 448 512", d: "M439.8 200.5c-7.7-30.9-22.3-54.2-53.4-54.2h-40.1v47.4c0 36.8-31.2 67.8-66.8 67.8H172.7c-29.2 0-53.4 25-53.4 54.3v101.8c0 29 25.2 46 53.4 54.3 33.8 9.9 66.3 11.7 106.8 0 26.9-7.8 53.4-23.5 53.4-54.3v-40.7H226.2v-13.6h160.2c31.1 0 42.6-21.7 53.4-54.2 11.2-33.5 10.7-65.7 0-108.6zM286.2 404c11.1 0 20.1 9.1 20.1 20.3 0 11.3-9 20.4-20.1 20.4-11 0-20.1-9.2-20.1-20.4.1-11.3 9.1-20.3 20.1-20.3zM167.8 248.1h106.8c29.7 0 53.4-24.5 53.4-54.3V91.9c0-29-24.4-50.7-53.4-55.6-35.8-5.9-74.7-5.6-106.8.1-45.2 8-53.4 24.7-53.4 55.6v40.7h106.9v13.6h-147c-31.1 0-58.3 18.7-66.8 54.2-9.8 40.7-10.2 66.1 0 108.6 7.6 31.6 25.7 54.2 56.8 54.2H101v-48.8c0-35.3 30.5-66.4 66.8-66.4zm-6.7-142.6c-11.1 0-20.1-9.1-20.1-20.3.1-11.3 9-20.4 20.1-20.4 11 0 20.1 9.2 20.1 20.4s-9 20.3-20.1 20.3z" },
  w: { box: "0 0 512 512", d: "M0 416c0 17.7 14.3 32 32 32l54.7 0c12.3 28.3 40.5 48 73.3 48s61-19.7 73.3-48L480 448c17.7 0 32-14.3 32-32s-14.3-32-32-32l-246.7 0c-12.3-28.3-40.5-48-73.3-48s-61 19.7-73.3 48L32 384c-17.7 0-32 14.3-32 32zm128 0a32 32 0 1 1 64 0 32 32 0 1 1 -64 0zM320 256a32 32 0 1 1 64 0 32 32 0 1 1 -64 0zm32-80c-32.8 0-61 19.7-73.3 48L32 224c-17.7 0-32 14.3-32 32s14.3 32 32 32l246.7 0c12.3 28.3 40.5 48 73.3 48s61-19.7 73.3-48l54.7 0c17.7 0 32-14.3 32-32s-14.3-32-32-32l-54.7 0c-12.3-28.3-40.5-48-73.3-48zM192 128a32 32 0 1 1 0-64 32 32 0 1 1 0 64zm73.3-64C253 35.7 224.8 16 192 16s-61 19.7-73.3 48L32 64C14.3 64 0 78.3 0 96s14.3 32 32 32l86.7 0c12.3 28.3 40.5 48 73.3 48s61-19.7 73.3-48L480 128c17.7 0 32-14.3 32-32s-14.3-32-32-32L265.3 64z" },
  h: { box: "0 0 256 256", d: "M44,128H212a4,4,0,0,0,4-4V88a8,8,0,0,0-2.34-5.66l-56-56A8,8,0,0,0,152,24H56A16,16,0,0,0,40,40v84A4,4,0,0,0,44,128ZM152,44l44,44H152ZM68,160v48a8,8,0,0,1-16,0V192H32v16a8,8,0,0,1-16,0V160a8,8,0,0,1,16,0v16H52V160a8,8,0,0,1,16,0Zm56,0a8,8,0,0,1-8,8h-8v40a8,8,0,0,1-16,0V168H84a8,8,0,0,1,0-16h32A8,8,0,0,1,124,160Zm72,0v48a8,8,0,0,1-16,0V184l-9.6,12.8a8,8,0,0,1-12.8,0L148,184v24a8,8,0,0,1-16,0V160a8,8,0,0,1,14.4-4.8L164,178.67l17.6-23.47A8,8,0,0,1,196,160Zm56,48a8,8,0,0,1-8,8H216a8,8,0,0,1-8-8V160a8,8,0,0,1,16,0v40h20A8,8,0,0,1,252,208Z" },
};
const TIP_FONT_PX = 9.5;
const TIP_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const TIP_H = 17;
const TIP_PAD = 6;
const TIP_ICON = 9;
const TIP_GAP = 4; // icon to name
const TIP_OFF = 3; // pill to node
const TIP_MAX_TEXT = 170;
// Off the thumb's edges, past what the card's 1.04 hover zoom pushes out.
const TIP_MX = 9;
const TIP_MY = 6;
const HOVER_GROW = 1.05; // the node's own hover scale (canvases.css)

let measureCtx: CanvasRenderingContext2D | null | undefined;
function textWidth(s: string): number {
  if (measureCtx === undefined) {
    try {
      measureCtx = document.createElement("canvas").getContext("2d");
      if (measureCtx) measureCtx.font = `500 ${TIP_FONT_PX}px ${TIP_FONT}`;
    } catch {
      measureCtx = null;
    }
  }
  return measureCtx ? measureCtx.measureText(s).width : s.length * TIP_FONT_PX * 0.56;
}

/** The name cut in the middle (the workbench's way) to fit `max`. */
function fitName(name: string, max: number): { text: string; w: number } {
  let w = textWidth(name);
  if (w <= max) return { text: name, w };
  let len = Math.max(5, Math.floor((name.length * max) / w));
  let text = truncateFromMiddle(name, len);
  while ((w = textWidth(text)) > max && len > 5) text = truncateFromMiddle(name, --len);
  return { text, w };
}

function drawTips(sketch: Sketch, uid: string, cam: SketchCamera) {
  const els: React.ReactNode[] = [];
  const rules: string[] = [];
  const kinds = new Set<Exclude<SketchKind, "n">>();
  const inv = 1 / cam.z;
  sketch.nodes.forEach(([x, y, w, h, kind, , , , title, udfName], i) => {
    const label = (udfName ?? title).trim();
    if (kind === "n" || !label) return;
    kinds.add(kind);
    // The grown body's height, in thumb units.
    const bh = Math.max(0, h - 4) * cam.z * HOVER_GROW;
    const cx = (x + w / 2) * cam.z + cam.tx;
    const cy = (y + h / 2) * cam.z + cam.ty;
    const name = fitName(label, TIP_MAX_TEXT);
    const tw = TIP_PAD + TIP_ICON + TIP_GAP + name.w + TIP_PAD;
    const sx = clamp(cx - tw / 2, TIP_MX, Math.max(TIP_MX, W - TIP_MX - tw));
    let sy = cy - bh / 2 - TIP_OFF - TIP_H; // above
    if (sy < TIP_MY) sy = cy + bh / 2 + TIP_OFF; // else below
    sy = clamp(sy, TIP_MY, H - TIP_MY - TIP_H); // else over the node
    const id = `${uid}-t${i}`;
    rules.push(`#${uid}-n${i}:hover~#${id}{display:inline}`);
    els.push(
      <g
        key={id}
        id={id}
        className="sk-tip"
        transform={`translate(${(sx - cam.tx) * inv} ${(sy - cam.ty) * inv}) scale(${inv})`}
      >
        <rect
          x={0.5}
          y={0.5}
          width={tw - 1}
          height={TIP_H - 1}
          rx={4.5}
          fill="#2b2b2b"
          fillOpacity={0.96}
          stroke="rgba(255, 255, 255, 0.16)"
          strokeWidth={1}
        />
        <use
          href={`#${uid}-i${kind}`}
          x={TIP_PAD}
          y={(TIP_H - TIP_ICON) / 2}
          width={TIP_ICON}
          height={TIP_ICON}
          fill="rgba(255, 255, 255, 0.7)"
        />
        <text
          x={TIP_PAD + TIP_ICON + TIP_GAP}
          y={TIP_H / 2}
          dominantBaseline="central"
          fontFamily={TIP_FONT}
          fontSize={TIP_FONT_PX}
          fontWeight={500}
          fill="rgba(255, 255, 255, 0.92)"
        >
          {name.text}
        </text>
      </g>,
    );
  });
  const symbols = [...kinds].map((k) => (
    <symbol key={k} id={`${uid}-i${k}`} viewBox={TIP_ICONS[k].box}>
      <path d={TIP_ICONS[k].d} />
    </symbol>
  ));
  return { els, symbols, css: rules.join("") };
}

/** Memoised: the card re-renders on its own hover (title marquee, count),
 *  and that must not walk the whole drawing. The card's hover zoom, a
 *  node's hover and its tip are CSS (`.canvas-card-sketch`, canvases.css). */
export const CanvasSketch = memo(function CanvasSketch({ sketch }: { sketch: Sketch }) {
  // `sk` first: an id selector cannot start with a digit.
  const uid = "sk" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const cam = useMemo(() => sketchCardCamera(sketch), [sketch]);
  const tips = useMemo(() => drawTips(sketch, uid, cam), [sketch, uid, cam]);
  return (
    <svg className="canvas-card-sketch" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden>
      <defs>
        <pattern id={`${uid}-d`} width={CARD_DOT_GAP} height={CARD_DOT_GAP} patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.8" fill={CARD_DOT_COLOR} />
        </pattern>
        <SketchDefs uid={uid} />
        {tips.symbols}
      </defs>
      {tips.css && <style>{tips.css}</style>}
      <rect width={W} height={H} fill={`url(#${uid}-d)`} />
      {/* The tips are the nodes' later siblings (their show rule is `~`). */}
      <g transform={`translate(${cam.tx} ${cam.ty}) scale(${cam.z})`} fontFamily={SKETCH_FONT}>
        <SketchWorld sketch={sketch} uid={uid} zoom={cam.z} nodeIds />
        {tips.els}
      </g>
    </svg>
  );
});
