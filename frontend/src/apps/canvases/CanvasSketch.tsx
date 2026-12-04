// A cloned canvas drawn as a calm minimap on its catalog card: every node at
// its true place and size (from canvas.toml, via the listing's `sketch`),
// coloured by type, folders as a soft tint in the colour their author picked,
// edges as faint right-to-left curves under the nodes, on the canvas's dot
// grid.
//
// What it leaves out is deliberate — an earlier, fuller version read as noise
// at card size: sticky notes (prose, not data; they are drawn only when a
// canvas has nothing else), folder borders and names, node outlines and title
// strips. App, media and other widgets share one slate so the palette stays
// at five colours.
import { useId } from "react";
import type { CanvasSketch as Sketch, SketchKind } from "./api";

const W = 320;
const H = 180;
const PAD = 12;

const KIND_VAR: Record<SketchKind, string> = {
  u: "var(--canvas-sketch-udf)",
  m: "var(--canvas-sketch-map)",
  c: "var(--canvas-sketch-chart)",
  i: "var(--canvas-sketch-input)",
  w: "var(--canvas-sketch-other)",
  n: "var(--canvas-sketch-note)",
};

type Box = { x: number; y: number; w: number; h: number };

const f1 = (v: number) => v.toFixed(1);

export function CanvasSketch({ sketch }: { sketch: Sketch }) {
  const dotsId = "cs-dots-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");

  const all = sketch.nodes.map(([x, y, w, h, k, f], i) => ({ x, y, w, h, k, f, i }));
  let nodes = all.filter((n) => n.k !== "n");
  if (!nodes.length) nodes = all;
  const keep = new Set(nodes.map((n) => n.i));
  const folders = sketch.folders
    .map(([x, y, w, h, color], i) => ({ x, y, w, h, color, i }))
    .filter((F) => nodes.some((n) => n.f === F.i));

  // Fit every drawn box (nodes and the folders around them) into the 16:9 frame.
  const boxes: Box[] = [...nodes, ...folders];
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w));
  const y1 = Math.max(...boxes.map((b) => b.y + b.h));
  const s = Math.min((W - 2 * PAD) / Math.max(1, x1 - x0), (H - 2 * PAD) / Math.max(1, y1 - y0));
  const ox = (W - (x1 - x0) * s) / 2 - x0 * s;
  const oy = (H - (y1 - y0) * s) / 2 - y0 * s;
  const X = (v: number) => v * s + ox;
  const Y = (v: number) => v * s + oy;

  // Projected node rects; a floor keeps a tiny node visible.
  const rect = new Map<number, { X: number; Y: number; W: number; H: number; k: SketchKind }>();
  for (const n of nodes) {
    rect.set(n.i, { X: X(n.x), Y: Y(n.y), W: Math.max(4, n.w * s), H: Math.max(3, n.h * s), k: n.k });
  }

  return (
    <svg
      className="canvas-card-sketch"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden
    >
      <defs>
        <pattern id={dotsId} width="10" height="10" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.8" fill="var(--canvas-sketch-dot)" />
        </pattern>
      </defs>
      <rect width={W} height={H} fill={`url(#${dotsId})`} />
      {folders.map((F) => (
        <rect
          key={`f${F.i}`}
          x={f1(X(F.x))}
          y={f1(Y(F.y))}
          width={f1(F.w * s)}
          height={f1(F.h * s)}
          rx={f1(Math.min(5, (F.w * s) / 8, (F.h * s) / 8))}
          fill={F.color}
          fillOpacity={0.13}
        />
      ))}
      {sketch.edges.map(([a, b]) => {
        if (!keep.has(a) || !keep.has(b)) return null;
        const A = rect.get(a)!;
        const B = rect.get(b)!;
        const ax = A.X + A.W;
        const ay = A.Y + A.H / 2;
        const bx = B.X;
        const by = B.Y + B.H / 2;
        const dx = Math.max(14, Math.abs(bx - ax) / 2);
        return (
          <path
            key={`e${a}-${b}`}
            d={`M${f1(ax)},${f1(ay)} C${f1(ax + dx)},${f1(ay)} ${f1(bx - dx)},${f1(by)} ${f1(bx)},${f1(by)}`}
            fill="none"
            stroke="var(--canvas-sketch-edge)"
            strokeOpacity={0.5}
            strokeWidth={1}
          />
        );
      })}
      {/* Big nodes first, so a small one overlapping a big one stays on top.
          The thumb-coloured stroke keeps touching neighbours apart. */}
      {[...rect.entries()]
        .sort(([, p], [, q]) => q.W * q.H - p.W * p.H)
        .map(([i, n]) => {
          const g = Math.min(0.6, n.W / 8, n.H / 8);
          const w = n.W - 2 * g;
          const h = n.H - 2 * g;
          return (
            <rect
              key={`n${i}`}
              x={f1(n.X + g)}
              y={f1(n.Y + g)}
              width={f1(w)}
              height={f1(h)}
              rx={f1(Math.min(3, w / 4, h / 4))}
              fill={KIND_VAR[n.k]}
              fillOpacity={0.9}
              stroke="var(--canvas-sketch-bg)"
              strokeWidth={1.2}
              paintOrder="stroke"
            />
          );
        })}
    </svg>
  );
}
