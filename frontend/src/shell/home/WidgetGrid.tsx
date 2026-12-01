// The widget grid. Every widget owns explicit half-cell units (x, y) on an 8-unit grid.
// Edit mode does not move or resize anything: each tile can Change what it
// shows (Widget.tsx), every hole the layout has shows a "Choose what goes
// here" slot, and the row just below the last widget is an open row of dashed
// "+" cells, one per cell column, each adding a widget with its top-left there.
// Under NARROW_MAX the grid shows a 4-unit reflow of the same coordinates
// (derived, never stored) without slots, and the single "+ Add widget" tile stays.
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { WidgetFrame } from "./Widget";
import { ChangeTile } from "./ChangeTile";
import { useS3IndexFlag } from "@platform/lib/s3-flag";
import type { HomeLayoutApi } from "./useHomeLayout";
import {
  CELL,
  GRID_COLS,
  dimsOf,
  emptySlots,
  reflowToColumns,
  rectOf,
  S3_SOURCE,
  type Rect,
  type TileTarget,
  type WidgetSource,
} from "./layout";

/** First widget of each source carries the tour anchor the strips used to. */
const ANCHOR_SOURCES = new Set(["search", "apps", "playground", "sessions"]);

/** At or below this grid width the layout reflows to 2 columns. */
const NARROW_MAX = 640;

function placement(r: Rect): CSSProperties {
  return { gridColumn: `${r.x + 1} / span ${r.cols}`, gridRow: `${r.y + 1} / span ${r.rows}` };
}

export function WidgetGrid({
  api,
  edit,
  searching = false,
  onAdd,
  onAddAt,
  onRequestPanel,
}: {
  api: HomeLayoutApi;
  edit: boolean;
  /** A search query is live: only the search widget renders, full width. */
  searching?: boolean;
  onAdd: () => void;
  onAddAt: (x: number, y: number) => void;
  /** A folder or page pick from a Change popover: open the add sheet aimed at that tile or slot. */
  onRequestPanel: (target: TileTarget, source: WidgetSource) => void;
}) {
  const { layout } = api;
  const s3On = useS3IndexFlag();
  const [cols, setCols] = useState<number>(GRID_COLS);
  const [slotOpen, setSlotOpen] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  // JS owns the column count: it has to, to emit coordinates.
  useEffect(() => {
    const el = gridRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.clientWidth;
      setCols(width <= NARROW_MAX ? GRID_COLS / 2 : GRID_COLS);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pos = useMemo(
    () =>
      cols === GRID_COLS
        ? new Map<string, Rect>(layout.widgets.map((w) => [w.id, rectOf(w)]))
        : reflowToColumns(layout, GRID_COLS / 2),
    [layout, cols],
  );

  const showSlots = edit && !searching && cols === GRID_COLS;
  const slots = useMemo(() => (showSlots ? emptySlots(layout) : []), [layout, showSlots]);
  // A slot's id is its position, so an open popover survives unrelated edits.
  const slotKey = (r: Rect) => `${r.x},${r.y},${r.cols},${r.rows}`;
  useEffect(() => {
    if (slotOpen && !slots.some((r) => slotKey(r) === slotOpen)) setSlotOpen(null);
  }, [slots, slotOpen]);

  let used = 0;
  for (const r of pos.values()) used = Math.max(used, r.y + r.rows);
  // The narrow single add tile sits on a whole cell; the + cells start at `used`.
  const usedCells = Math.ceil(used / CELL) * CELL;

  const seen = new Set<string>();
  const showAdd = edit && !searching;

  return (
    <div
      className={
        "hw-grid" +
        (edit ? " is-edit" : "") +
        (searching ? " is-searching" : "") +
        (cols === GRID_COLS / 2 ? " is-narrow" : "")
      }
      style={{ "--hw-cols": cols } as CSSProperties}
      ref={gridRef}
    >
      {layout.widgets.map((w) => {
        // Keyed siblings: skipping the others keeps the search box mounted.
        if (searching && w.source !== "search") return null;
        // A placed S3 tile while the S3 index is off: not drawn (its cells
        // stay its own; the stored layout is never rewritten), except in edit
        // mode, where it says it is off and can be removed.
        if (w.source === S3_SOURCE && !s3On && !edit) return null;
        let anchorId: string | undefined;
        if (ANCHOR_SOURCES.has(w.source) && !seen.has(w.source)) anchorId = `home-sec-${w.source}`;
        seen.add(w.source);
        const rect = pos.get(w.id);
        const style: CSSProperties | undefined = searching || !rect ? undefined : placement(rect);
        return (
          <WidgetFrame
            key={w.id}
            widget={w}
            edit={edit}
            anchorId={anchorId}
            style={style}
            api={api}
            cols={rect?.cols ?? dimsOf(w).cols}
            full={(rect?.cols ?? dimsOf(w).cols) >= cols}
            onRemove={() => api.remove(w.id)}
            onRequestPanel={onRequestPanel}
          />
        );
      })}
      {slots.map((r) => {
        const key = slotKey(r);
        const open = slotOpen === key;
        return (
          <div key={`slot${key}`} className={"hw-slot-wrap" + (open ? " is-open" : "")} style={placement(r)}>
            <button
              type="button"
              className="hw-slot"
              aria-haspopup="dialog"
              aria-expanded={open}
              onClick={() => setSlotOpen(open ? null : key)}
            >
              + Choose what goes here
            </button>
            {open ? (
              <ChangeTile
                api={api}
                target={{ kind: "fill", rect: r }}
                title="empty slot"
                onClose={() => setSlotOpen(null)}
                onPick={(source) => {
                  setSlotOpen(null);
                  onRequestPanel({ kind: "fill", rect: r }, source);
                }}
              />
            ) : null}
          </div>
        );
      })}
      {showSlots
        ? Array.from({ length: GRID_COLS / CELL }, (_, i) => (
            <button
              key={`addcell${i}`}
              type="button"
              className="hw-add-tile hw-add-cell"
              style={placement({ x: i * CELL, y: used, cols: CELL, rows: CELL })}
              aria-label={`Add widget in column ${i + 1}`}
              onClick={() => onAddAt(i * CELL, used)}
            >
              <span className="hw-add-plus" aria-hidden="true">+</span>
            </button>
          ))
        : null}
      {showAdd && !showSlots ? (
        <button
          type="button"
          className="hw-add-tile"
          style={placement({ x: 0, y: usedCells, cols: CELL, rows: CELL })}
          onClick={onAdd}
        >
          <span className="hw-add-plus" aria-hidden="true">+</span>
          Add widget
        </button>
      ) : null}
    </div>
  );
}
