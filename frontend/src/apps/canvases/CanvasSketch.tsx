// A cloned canvas drawn on its catalog card the way the canvas page
// (fused_render/templates/canvas/template.html) draws it — the Fused
// workbench's look — at the zoom that fits the whole canvas in the 16:9
// thumb. Everything here is the page's own rule, read off its stylesheet and
// script, so a card and the opened canvas look alike:
//
//   - the #141414 ground with React Flow's two backgrounds: dots every 50
//     canvas units (white 15%) and lines every 500 (white 10%);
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
import { useId } from "react";
import type { CanvasSketch as Sketch } from "./api";

const W = 320;
const H = 180;
const MAX_ZOOM = 2; // the page's clamp: a small canvas is not blown up
const NODE_TEXT_ZOOM_CAP = 0.7;
const MIN_TEXT_PX = 3;
const FOLDER_DEFAULT_COLOR = "#9370DB40";
const NOTE_DEFAULT_COLOR = "#FFF9C4";
const FONT = '"Canvas Work Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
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

// React Flow's getViewportForBounds with the page's 0.1 fit padding.
function fit(minX: number, minY: number, maxX: number, maxY: number) {
  const px2 = Math.floor((W - W / 1.1) * 0.5) * 2;
  const py2 = Math.floor((H - H / 1.1) * 0.5) * 2;
  const z = Math.min((W - px2) / Math.max(1, maxX - minX), (H - py2) / Math.max(1, maxY - minY), MAX_ZOOM);
  return { z, tx: W / 2 - ((minX + maxX) / 2) * z, ty: H / 2 - ((minY + maxY) / 2) * z };
}

export function CanvasSketch({ sketch }: { sketch: Sketch }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const { nodes, folders, edges } = sketch;

  const boxes = [...nodes, ...folders];
  const minX = Math.min(...boxes.map((b) => b[0]));
  const minY = Math.min(...boxes.map((b) => b[1]));
  const maxX = Math.max(...boxes.map((b) => b[0] + b[2]));
  const maxY = Math.max(...boxes.map((b) => b[1] + b[3]));
  // Fit once, then again with room for the folder pills above their boxes.
  let cam = fit(minX, minY, maxX, maxY);
  if (folders.length) {
    const top = Math.min(minY, ...folders.map((f) => f[1] - 2 - sizes(cam.z).tagHeight));
    cam = fit(minX, top, maxX, maxY);
  }
  const { z, tx, ty } = cam;
  const S = sizes(z);
  const textOk = (font: number) => font * z >= MIN_TEXT_PX;

  const rectOf = (ref: number): Rect => {
    const b = ref >= 0 ? nodes[ref] : folders[-ref - 1];
    return { x: b[0], y: b[1], width: b[2], height: b[3] };
  };

  const gap = 50 * z || 1;
  const dotR = (8 * z) / 2;
  const dotOff = 1 + gap / 2;
  const lineGap = 500 * z || 1;
  const lineOff = 1 + lineGap / 2;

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
      body = <rect x={bx} y={by} width={bw} height={bh} rx={4} fill={fill} />;
    }
    // The title above the box (not on a note), cut to the box's width.
    const showTitle = kind !== "n" && title && textOk(S.barFont);
    const chars = Math.max(4, Math.floor(bw / (S.barFont * 0.5)));
    return (
      <g key={`n${i}`} opacity={flags & 1 ? 0.8 : 0.9}>
        {body}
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
  type Item = { z: number; el: React.ReactNode };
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
  const items: Item[] = [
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

  return (
    <svg className="canvas-card-sketch" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden>
      <defs>
        <pattern
          id={`${uid}-d`}
          patternUnits="userSpaceOnUse"
          x={tx % gap}
          y={ty % gap}
          width={gap}
          height={gap}
          patternTransform={`translate(-${dotOff},-${dotOff})`}
        >
          <circle cx={dotR} cy={dotR} r={dotR} fill="rgba(255,255,255,0.15)" />
        </pattern>
        <pattern
          id={`${uid}-l`}
          patternUnits="userSpaceOnUse"
          x={tx % lineGap}
          y={ty % lineGap}
          width={lineGap}
          height={lineGap}
          patternTransform={`translate(-${lineOff},-${lineOff})`}
        >
          <path
            d={`M${lineGap / 2} 0 V${lineGap} M0 ${lineGap / 2} H${lineGap}`}
            stroke="rgba(255,255,255,0.10)"
            strokeWidth={1}
            fill="none"
          />
        </pattern>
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
      </defs>
      <rect width={W} height={H} fill={`url(#${uid}-d)`} />
      <rect width={W} height={H} fill={`url(#${uid}-l)`} />
      <g transform={`translate(${tx} ${ty}) scale(${z})`} fontFamily={FONT}>
        {items.map((it) => it.el)}
        {tags}
      </g>
    </svg>
  );
}
