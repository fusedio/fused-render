// A Home layout DRAWN, for the Home step: the right half's large preview
// (`HomePreview`, the placeholder under the real Home, HomeLive.tsx) and each
// row's thumbnail (`LayoutThumb`). Both are drawn
// from a real layout document — a preset's own `presetLayout` rows or the
// saved Home — on Home's own 8-unit grid, so the picture cannot drift from
// what Home will show. Schematic: each tile is its title over a skeleton of
// its format (list bars, icon squares, cards, board lanes); the build box is
// lime-edged. Styles: styles/onboarding.css `.ob-home*`.
import { memo } from "react";

import { GRID_COLS, SOURCES, dimsOf, rowsUsed, sortByPosition, type HomeLayout, type Widget } from "@shell/home/layout";

import { LiveHomes } from "./HomeLive";

/** A tile's title: the source's label, the two bare sources their own words. */
function title(w: Widget): string {
  if (w.source === "search") return "Search your files";
  if (w.source === "build") return "What do you want to build?";
  return SOURCES[w.source].label;
}

// The preview grid's unit column and gap, in cqw (onboarding.css `.ob-home-grid`).
const GAP_W = 1.8;
const UNIT_W = (100 - (GRID_COLS - 1) * GAP_W) / GRID_COLS;

/** The skeleton under a tile's title, sized to the tile (units: 8 across). */
function Body({ w }: { w: Widget }) {
  const { cols, rows } = dimsOf(w);
  if (w.source === "search") return null;
  if (w.source === "build") return <span className="ob-home-send" />;
  switch (w.format) {
    case "icons": {
      // As many squares as the tile's width holds (onboarding.css: 5.2cqw
      // squares 1.6cqw apart, 2cqw padding), a line per four unit rows.
      const inner = cols * UNIT_W + (cols - 1) * GAP_W - 4;
      const n = Math.max(1, Math.floor((inner + 1.6) / 6.8)) * Math.max(1, Math.floor(rows / 4));
      return (
        <span className="ob-home-icons">
          {Array.from({ length: n }, (_, i) => (
            <i key={i} />
          ))}
        </span>
      );
    }
    case "cards":
    case "board":
      return (
        <span className="ob-home-cols">
          {Array.from({ length: w.format === "board" ? 3 : cols >= 6 ? 3 : 2 }, (_, i) => (
            <i key={i} />
          ))}
        </span>
      );
    case "count":
      return <span className="ob-home-num" />;
    case "live":
      return <span className="ob-home-cols"><i /></span>;
    default: {
      const n = rows >= 4 ? 3 : rows >= 2 ? 1 : 0;
      return (
        <>
          {["86%", "64%", "74%"].slice(0, n).map((width) => (
            <span key={width} className="ob-home-bar" style={{ width }} />
          ))}
        </>
      );
    }
  }
}

/** The tallest preset's rows (Studio, Canvas). A saved Home taller than that
 *  (the Keep row) is drawn to that height and fades out, so no pick ever
 *  grows the preview past the presets'. */
const MAX_ROWS = 13;

const HomeSketch = memo(function HomeSketch({ layout }: { layout: HomeLayout }) {
  return (
    <div className="ob-home">
      <div className="ob-home-grid" data-clipped={rowsUsed(layout.widgets) > MAX_ROWS || undefined}>
        {sortByPosition(layout.widgets).map((w) => {
          const { cols, rows } = dimsOf(w);
          return (
            <div
              key={w.id}
              className="ob-home-tile"
              data-src={w.source}
              style={{ gridColumn: `${w.x + 1} / span ${cols}`, gridRow: `${w.y + 1} / span ${rows}` }}
            >
              <b>{title(w)}</b>
              <Body w={w} />
            </div>
          );
        })}
      </div>
    </div>
  );
});

/** The right half on the Home step: every row's layout stacked in one cell,
 *  the selected one shown. A new selection CROSSFADES (`.ob-home-layer`,
 *  350ms like the clips; off under reduced motion), and the layers share a
 *  top edge, so the search bar every layout starts with holds still. The
 *  box is the clips' own window (`.ob-window`): same size, same place. The
 *  schematic is the instant picture; the real Home (HomeLive) fades in over
 *  it once its widgets have loaded. */
export function HomePreview({ layers, shown }: { layers: readonly { key: string; layout: HomeLayout }[]; shown: string }) {
  return (
    <div className="ob-window ob-home-stage">
      {layers.map((l) => (
        <div key={l.key} className="ob-home-layer" data-shown={l.key === shown || undefined}>
          <HomeSketch layout={l.layout} />
        </div>
      ))}
      <LiveHomes layers={layers} shown={shown} />
    </div>
  );
}

// The thumbnail's geometry, in viewBox units: a unit column, a unit row, the
// gap between, and the frame's padding.
const COL = 10;
const ROW = 4.4;
const GAP = 1.8;
const PAD = 4;

/** A row's thumbnail: the layout's tiles as blocks in a small framed Home,
 *  fitted into one fixed box so every row is the same height. */
export const LayoutThumb = memo(function LayoutThumb({ layout, on }: { layout: HomeLayout; on: boolean }) {
  const rows = Math.max(1, rowsUsed(layout.widgets));
  const w = GRID_COLS * COL + (GRID_COLS - 1) * GAP + 2 * PAD;
  const h = rows * ROW + (rows - 1) * GAP + 2 * PAD;
  return (
    <svg
      aria-hidden
      className="ob-home-thumb"
      data-on={on || undefined}
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="xMidYMid meet"
    >
      <rect className="ob-home-thumb-frame" x={0.5} y={0.5} width={w - 1} height={h - 1} rx={4} />
      {layout.widgets.map((t) => {
        const d = dimsOf(t);
        return (
          <rect
            key={t.id}
            data-src={t.source}
            x={PAD + t.x * (COL + GAP)}
            y={PAD + t.y * (ROW + GAP)}
            width={d.cols * COL + (d.cols - 1) * GAP}
            height={d.rows * ROW + (d.rows - 1) * GAP}
            rx={t.source === "search" ? 2.2 : 1.6}
          />
        );
      })}
    </svg>
  );
});
