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
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CanvasSketch as Sketch } from "./api";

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
  lift = false,
  top = -1,
}: {
  sketch: Sketch;
  uid: string;
  zoom: number;
  shimmer?: boolean;
  /** Draw each node's hover lift (a shadow under, a light edge over), both
   *  hidden until CanvasSketch's hover shows them. */
  lift?: boolean;
  /** A node drawn over every other (the hovered one), or -1. */
  top?: number;
}) {
  // Everything drawn depends on the sketch alone: built once per sketch, so a
  // hover (`top`) only re-stacks the same elements and React skips them all.
  const drawn = useMemo(() => drawWorld(sketch, uid, zoom, shimmer, lift), [sketch, uid, zoom, shimmer, lift]);
  const items = [...drawn.items];
  if (top >= 0) {
    const at = items.findIndex((it) => it.node === top);
    if (at !== -1) items.push(items.splice(at, 1)[0]);
  }
  return (
    <>
      {drawn.defs}
      {items.map((it) => it.el)}
      {drawn.tags}
    </>
  );
}

type WorldItem = { z: number; el: React.ReactNode; node?: number };

function drawWorld(sketch: Sketch, uid: string, zoom: number, shimmer: boolean, lift: boolean) {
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
    // `sk-mv` is what the hover scales and dims (CanvasSketch).
    return (
      <g key={`n${i}`} data-sk-node={i} opacity={flags & 1 ? 0.8 : 0.9}>
        <g className="sk-mv">
        {lift && (
          <rect
            className="sk-sh"
            x={bx}
            y={by + 6 / z}
            width={bw}
            height={bh}
            rx={6}
            fill="#000"
            opacity={0}
            // The blur goes on only while this shadow shows (useNodeHover):
            // a filter per node on every card is painted on every repaint of
            // the grid, opacity 0 or not.
            data-sk-filter={`url(#${uid}-blur)`}
          />
        )}
        {body}
        {lift && (
          <rect
            className="sk-hi"
            x={bx - 1 / z}
            y={by - 1 / z}
            width={bw + 2 / z}
            height={bh + 2 / z}
            rx={5}
            fill="rgba(255, 255, 255, 0.04)"
            stroke="rgba(255, 255, 255, 0.32)"
            strokeWidth={1 / z}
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
      </g>
    );
  };

  // Stacking: the page's `z`, edges on level 1; the page's DOM order
  // (edges, folders, nodes) breaks a tie.
  const edgeEls = edges.map(([a, b], i) => {
    const d = edgePath(rectOf(a), rectOf(b));
    return (
      <g key={`e${i}`} data-sk-edge={i}>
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
    ...nodes.map((n, i) => ({ z: n[5], el: nodeEl(n, i), node: i })),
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

  const defs = lift ? (
    <defs>
      <filter id={`${uid}-blur`} x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation={5 / z} />
      </filter>
    </defs>
  ) : null;
  return { defs, items, tags };
}

// The card's hover: the node under the pointer lifts (grows LIFT, a light
// edge and a soft shadow, drawn over the rest) and every other node steps
// back by DIM. Springs, run only while something moves.
const LIFT = 0.07;
const DIM = 0.15;
const SPRING_K = 260;
const SPRING_C = 2 * Math.sqrt(SPRING_K) * 0.82;
type NodeAnim = { s: number; vs: number; h: number; vh: number; o: number; vo: number };

function spring(a: NodeAnim, key: "s" | "h" | "o", target: number, dt: number, k: number, c: number): boolean {
  const vk = key === "s" ? "vs" : key === "h" ? "vh" : "vo";
  a[vk] += (k * (target - a[key]) - c * a[vk]) * dt;
  a[key] += a[vk] * dt;
  return Math.abs(target - a[key]) + Math.abs(a[vk]) > 1e-3;
}

function useNodeHover(
  svgRef: React.RefObject<SVGSVGElement | null>,
  sketch: Sketch,
  cam: SketchCamera,
  setTop: (i: number) => void,
) {
  const { z, tx, ty } = cam;
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    // The card's link lies over the thumb: listen on the card.
    const host: Element = svg.closest(".canvas-card") ?? svg;
    const { nodes, folders, edges } = sketch;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const anim: NodeAnim[] = nodes.map(() => ({ s: 1, vs: 0, h: 0, vh: 0, o: 1, vo: 0 }));
    const parts = nodes.map((_, i) => {
      const mv = svg.querySelector<SVGGElement>(`[data-sk-node="${i}"] > .sk-mv`);
      const sh = mv?.querySelector(".sk-sh") ?? null;
      // A re-run (a new sketch) may find a blur the last run left on.
      return { mv, sh, hi: mv?.querySelector(".sk-hi") ?? null, blurred: !!sh?.hasAttribute("filter") };
    });
    const edgePaths = edges.map((_, i) => [...svg.querySelectorAll(`[data-sk-edge="${i}"] > path`)]);
    let hover = -1;
    let raf = 0;
    let last = 0;

    const rectOf = (ref: number): Rect => {
      if (ref < 0) {
        const f = folders[-ref - 1];
        return { x: f[0], y: f[1], width: f[2], height: f[3] };
      }
      const [x, y, w, h] = nodes[ref];
      const k = anim[ref].s;
      return { x: x + (w - w * k) / 2, y: y + (h - h * k) / 2, width: w * k, height: h * k };
    };

    const frame = (now: number) => {
      const dt = Math.min(0.033, last ? (now - last) / 1000 : 0.016);
      last = now;
      let moving = false;
      nodes.forEach(([x, y, w, h], i) => {
        const a = anim[i];
        const on = i === hover;
        const ts = on ? 1 + LIFT : 1, th = on ? 1 : 0, to = hover >= 0 && !on ? 1 - DIM : 1;
        if (reduce) {
          a.s = ts; a.h = th; a.o = to; a.vs = a.vh = a.vo = 0;
        } else {
          moving = spring(a, "s", ts, dt, SPRING_K * 1.3, SPRING_C * 1.1) || moving;
          moving = spring(a, "h", th, dt, SPRING_K, SPRING_C) || moving;
          moving = spring(a, "o", to, dt, SPRING_K, SPRING_C) || moving;
        }
        const p = parts[i];
        if (!p.mv) return;
        const cx = x + w / 2, cy = y + h / 2;
        p.mv.setAttribute("transform", `translate(${cx} ${cy}) scale(${a.s}) translate(${-cx} ${-cy})`);
        p.mv.style.opacity = String(a.o);
        const hl = clamp(a.h, 0, 1);
        if (p.sh) {
          const blur = hl > 0.01;
          if (blur !== p.blurred) {
            p.blurred = blur;
            if (blur) p.sh.setAttribute("filter", p.sh.getAttribute("data-sk-filter") ?? "");
            else p.sh.removeAttribute("filter");
          }
        }
        p.sh?.setAttribute("opacity", String(0.55 * hl));
        p.hi?.setAttribute("opacity", String(hl));
      });
      edges.forEach(([a, b], i) => {
        const d = edgePath(rectOf(a), rectOf(b));
        edgePaths[i].forEach((path) => path.setAttribute("d", d));
      });
      if (moving) {
        raf = requestAnimationFrame(frame);
      } else {
        raf = 0;
        last = 0;
        if (hover < 0) setTop(-1);
      }
    };
    const kick = () => {
      if (!raf) raf = requestAnimationFrame(frame);
    };
    const setHover = (i: number) => {
      if (i === hover) return;
      hover = i;
      if (i >= 0) setTop(i);
      kick();
    };

    // The thumb's box, read once per visit: reading it on every move, right
    // after the springs wrote their transforms, forced a layout of the whole
    // grid per pointer event.
    let box: DOMRect | null = null;
    const onEnter = () => {
      box = null;
    };
    const onMove = (e: Event) => {
      const ev = e as PointerEvent;
      if (ev.pointerType === "touch") return;
      const r = (box ??= svg.getBoundingClientRect());
      const vx = ((ev.clientX - r.left) / r.width) * W;
      const vy = ((ev.clientY - r.top) / r.height) * H;
      if (vx < 0 || vy < 0 || vx > W || vy > H) return setHover(-1);
      const px = (vx - tx) / z, py = (vy - ty) / z, slop = 3 / z;
      let best = -1, bestZ = -Infinity;
      nodes.forEach(([x, y, w, h, , nz], i) => {
        if (px >= x - slop && px <= x + w + slop && py >= y - slop && py <= y + h + slop && nz >= bestZ) {
          best = i;
          bestZ = nz;
        }
      });
      setHover(best);
    };
    const onLeave = () => {
      box = null;
      setHover(-1);
    };
    host.addEventListener("pointerenter", onEnter);
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerleave", onLeave);
    // A scroll under a resting pointer moves the thumb.
    window.addEventListener("scroll", onEnter, { capture: true, passive: true });
    // A re-run (the listing's poll hands a new sketch) starts at rest: draw
    // that once, so a lift left on the DOM by the last run is put back.
    kick();
    return () => {
      host.removeEventListener("pointerenter", onEnter);
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("scroll", onEnter, { capture: true });
      cancelAnimationFrame(raf);
    };
  }, [svgRef, sketch, z, tx, ty, setTop]);
}

// The card's ground: a calm dot grid fixed to the thumb (every 10 viewBox
// units), not the page's backgrounds — those follow the zoom, and at card
// zoom their 500-unit lines crowd the sketch.
export const CARD_DOT_GAP = 10;
export const CARD_DOT_COLOR = "#2a2c31";

/** Memoised: the card re-renders on its own hover (title marquee, count),
 *  and that must not walk the whole drawing. */
export const CanvasSketch = memo(function CanvasSketch({ sketch }: { sketch: Sketch }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const cam = useMemo(() => sketchCardCamera(sketch), [sketch]);
  const svgRef = useRef<SVGSVGElement>(null);
  // The hovered node, drawn over the rest until its lift has settled back.
  const [top, setTop] = useState(-1);
  useNodeHover(svgRef, sketch, cam, setTop);
  return (
    <svg ref={svgRef} className="canvas-card-sketch" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden>
      <defs>
        <pattern id={`${uid}-d`} width={CARD_DOT_GAP} height={CARD_DOT_GAP} patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.8" fill={CARD_DOT_COLOR} />
        </pattern>
        <SketchDefs uid={uid} />
      </defs>
      <rect width={W} height={H} fill={`url(#${uid}-d)`} />
      <g transform={`translate(${cam.tx} ${cam.ty}) scale(${cam.z})`} fontFamily={SKETCH_FONT}>
        <SketchWorld sketch={sketch} uid={uid} zoom={cam.z} lift top={top} />
      </g>
    </svg>
  );
});
