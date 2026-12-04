// Home's widget-grid layout model — pure data and pure helpers, no DOM, no
// React. The server stores the whole document (fused_render/shell/home_layout.py
// validates the same vocabulary); every widget owns explicit cells (x, y) and
// array order is reading order (y, x). A widget may also carry an explicit
// `cols`/`rows` footprint (an edge-dragged size); without it dims(size) applies.
// The two bare sources (search, build) are the exception: their height is fixed
// in units (FIXED_ROWS) and the size presets only choose their width.

export type WidgetSource =
  | "search"
  | "build"
  | "apps"
  | "playground"
  | "sessions"
  | "recents"
  | "files"
  | "s3"
  | "canvases"
  | "marketplace"
  | "tasks"
  | "bots"
  | "folder"
  | "index"
  | "app";
export type WidgetSize = "1x1" | "2x1" | "1x2" | "1x3" | "2x2" | "2x3" | "4x1"; // cols x rows
export type WidgetFormat = "cards" | "list" | "icons" | "board" | "count" | "live" | "bar";

export type AppsSort = "opened" | "updated" | "name";

export const APPS_SORTS: { value: AppsSort; label: string }[] = [
  { value: "opened", label: "Recently opened" },
  { value: "updated", label: "Recently updated" },
  { value: "name", label: "Name" },
];

function isAppsSort(v: unknown): v is AppsSort {
  return APPS_SORTS.some((s) => s.value === v);
}

export type TasksShow = "open" | "open_done";

export const TASKS_SHOWS: { value: TasksShow; label: string }[] = [
  { value: "open", label: "Open only" },
  { value: "open_done", label: "Open + done" },
];

function isTasksShow(v: unknown): v is TasksShow {
  return TASKS_SHOWS.some((s) => s.value === v);
}

export interface Widget {
  id: string;
  source: WidgetSource;
  size: WidgetSize;
  format: WidgetFormat;
  /** Column of the top-left unit, 0..7 (half-cell units). */
  x: number;
  /** Row of the top-left unit (half-cell units). */
  y: number;
  /** Explicit footprint in half-cell units when the user dragged an edge; absent = dims(size). */
  cols?: number;
  rows?: number;
  /** source === "folder": a BookmarkFolder id (platform/lib/bookmarks.ts). */
  folderId?: string;
  /** source === "app": an app folder (AppInfo.path), any fs path the explorer renders, or an http(s) URL. */
  appPath?: string;
  /** source === "apps": card order; absent = "opened". */
  sort?: AppsSort;
  /** source === "tasks": whether done tasks show; absent = "open_done". */
  show?: TasksShow;
}

export interface HomeLayout {
  version: typeof LAYOUT_VERSION;
  widgets: Widget[];
}

/** Current document version. 1 predates the search widget: a version-1 layout
    gets a search widget prepended on load (normalizeLayout). 1 and 2 have no
    coordinates; they are packed densely on load. 3 stores whole-cell
    coordinates and is doubled on load; 4 stores half-cell units; 5 is 4 plus
    the fixed rows of the two bare sources (FIXED_ROWS). */
export const LAYOUT_VERSION = 5;

/** Units per whole cell: the grid's unit is half a cell. */
export const CELL = 2;

/** Storage coordinate space is always this wide (half-cell units: a 1x1 widget is 2 units wide). */
export const GRID_COLS = 8;

/** Sanity bound for y + rows, in units (rows are otherwise unbounded). */
export const MAX_ROWS = 128;

/** Tallest footprint, in units (4 cells). */
export const MAX_WIDGET_ROWS = 8;

/** Same ceiling the server enforces on PUT. */
export const MAX_WIDGETS = 48;

export interface SourceSpec {
  label: string;
  description: string;
  /** First entry is the default. */
  sizes: WidgetSize[];
  formats: WidgetFormat[];
}

export const SOURCES: Record<WidgetSource, SourceSpec> = {
  search: {
    label: "File search",
    description: "Search every file on this machine.",
    sizes: ["4x1", "2x1", "1x1"],
    formats: ["bar"],
  },
  build: {
    label: "Build an app",
    description: "Describe an app and Claude scaffolds it — the prompt box from the Apps page.",
    sizes: ["4x1", "2x1"],
    formats: ["bar"],
  },
  apps: {
    label: "Fused Apps",
    description: "Your apps, by recent use, last edit, or name.",
    sizes: ["4x1", "2x1", "1x2", "2x2", "1x3", "2x3"],
    formats: ["icons", "cards"],
  },
  app: {
    label: "Page",
    description: "Show one of your apps, any file the explorer can render, or a website, live on Home.",
    sizes: ["2x3", "2x2", "2x1", "1x3", "1x2", "4x1"],
    formats: ["live"],
  },
  playground: {
    label: "AI Playground",
    description: "Run AI models on this machine.",
    sizes: ["4x1", "2x1", "1x2", "2x2", "1x3", "2x3"],
    formats: ["cards", "list"],
  },
  sessions: {
    label: "Claude Sessions",
    description: "Folders where you recently used Claude Code.",
    sizes: ["4x1", "2x1", "1x2", "2x2", "1x3", "2x3"],
    formats: ["cards", "list"],
  },
  recents: {
    label: "Recent files",
    description: "Files you opened lately.",
    sizes: ["4x1", "2x1", "1x2", "2x2", "1x3", "2x3"],
    formats: ["cards", "list"],
  },
  files: {
    label: "Local files",
    description: "What's in your home folder on this machine.",
    sizes: ["2x2", "2x1", "1x2", "1x1", "4x1", "1x3", "2x3"],
    formats: ["list", "icons"],
  },
  s3: {
    label: "S3 files",
    description: "The S3 buckets indexed for you.",
    sizes: ["2x2", "2x1", "1x2", "1x1", "4x1", "1x3", "2x3"],
    formats: ["list", "icons"],
  },
  canvases: {
    label: "Canvases",
    description: "Your Fused canvases, most recently updated first.",
    sizes: ["2x2", "2x1", "1x2", "1x1", "4x1", "1x3", "2x3"],
    formats: ["list", "icons"],
  },
  marketplace: {
    label: "Community",
    description: "Apps from the community: featured first, then most installed.",
    sizes: ["2x2", "2x1", "1x2", "4x1", "1x3", "2x3"],
    formats: ["icons", "list"],
  },
  tasks: {
    label: "Tasks",
    description: "Open Claude tasks: queued, running, and waiting on you.",
    sizes: ["2x2", "2x1", "1x2", "4x1", "1x3", "2x3"],
    formats: ["list", "board", "count"],
  },
  bots: {
    label: "Bots",
    description: "What your bots are doing right now.",
    sizes: ["1x1", "2x1", "1x2", "2x2", "1x3", "2x3"],
    formats: ["list", "count"],
  },
  folder: {
    label: "Bookmark folder",
    description: "The contents of one of your bookmark folders.",
    sizes: ["2x1", "1x2", "1x1", "2x2", "4x1", "1x3", "2x3"],
    formats: ["list", "icons"],
  },
  index: {
    label: "File index",
    description: "How many files are searchable, and how fresh.",
    sizes: ["1x1", "2x1"],
    formats: ["count"],
  },
};

const SOURCE_KEYS = Object.keys(SOURCES) as WidgetSource[];

/** Sources that exist only with the Canvases switch on (the sidebar's rule: a
    machine that has not turned Canvases on is not shown it anywhere). The add
    sheet and the Change menu leave them out; a placed tile says it is off. */
export const CANVASES_SOURCES: ReadonlySet<WidgetSource> = new Set<WidgetSource>(["s3", "canvases"]);

export function newWidgetId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID().slice(0, 8);
  return Math.random().toString(36).slice(2, 10);
}

/** What a new widget can be created with beyond its source. */
export type AddOpts = { id?: string; folderId?: string; appPath?: string; format?: WidgetFormat; size?: WidgetSize; sort?: AppsSort; show?: TasksShow };

function makeWidget(
  source: WidgetSource,
  x: number,
  y: number,
  opts: AddOpts = {},
): Widget {
  const spec = SOURCES[source];
  const w: Widget = {
    id: opts.id ?? newWidgetId(),
    source,
    size: opts.size && spec.sizes.includes(opts.size) ? opts.size : spec.sizes[0],
    format: opts.format && spec.formats.includes(opts.format) ? opts.format : spec.formats[0],
    x,
    y,
  };
  if (opts.folderId) w.folderId = opts.folderId;
  if (source === "app" && opts.appPath) w.appPath = opts.appPath;
  if (source === "apps" && isAppsSort(opts.sort)) w.sort = opts.sort;
  if (source === "tasks" && isTasksShow(opts.show)) w.show = opts.show;
  return w;
}

/** The Builder preset, with stable `default-<source>` ids. Built from the same
    rows as presetLayout("builder"). */
export const DEFAULT_LAYOUT: HomeLayout = {
  version: LAYOUT_VERSION,
  widgets: sortByPosition(presetRows("builder").map((r) => widgetFromRow(r, `default-${r.source}`))),
};

export function defaultLayout(): HomeLayout {
  return { version: LAYOUT_VERSION, widgets: DEFAULT_LAYOUT.widgets.map((w) => ({ ...w })) };
}

/** Whatever came off the wire -> a layout the grid can render. Anything that
    is not a version-1/2/3/4/5 document with a widgets array yields the default;
    an empty array is kept (the user removed everything on purpose). A version-1
    document predates the search widget, so one is prepended. Versions 1 and 2
    carry no coordinates and are packed the way CSS `row dense` placed them;
    version 3 doubles its cell coordinates into units and versions 4 and 5 keep
    their unit coordinates (and may carry an explicit `cols`/`rows` footprint),
    re-placing any that are missing, out of bounds or overlapping. A fixed-row
    source (search, build) always gets its fixed rows; a version-4 document
    also loses the unit rows that shrink vacated (collapseShrunkRows). The
    result is stamped current. At most one search widget. */
export function normalizeLayout(raw: unknown): HomeLayout {
  const r = raw as { version?: unknown; widgets?: unknown } | null;
  if (
    !r ||
    typeof r !== "object" ||
    (r.version !== 1 && r.version !== 2 && r.version !== 3 && r.version !== 4 && r.version !== LAYOUT_VERSION) ||
    !Array.isArray(r.widgets)
  ) {
    return defaultLayout();
  }
  const seen = new Set<string>();
  const cleaned: { w: Widget; rx: unknown; ry: unknown; rc: unknown; rr: unknown }[] = [];
  for (const item of r.widgets.slice(0, MAX_WIDGETS)) {
    if (!item || typeof item !== "object") continue;
    const x = item as Record<string, unknown>;
    const source = x.source as WidgetSource;
    if (!SOURCE_KEYS.includes(source)) continue;
    const folderId = typeof x.folderId === "string" && x.folderId ? x.folderId : undefined;
    if (source === "folder" && !folderId) continue;
    const appPath = typeof x.appPath === "string" && x.appPath ? x.appPath : undefined;
    if (source === "app" && !appPath) continue;
    if (source === "search" && cleaned.some((c) => c.w.source === "search")) continue;
    const spec = SOURCES[source];
    let id = typeof x.id === "string" && x.id ? x.id : "";
    if (!id || seen.has(id)) id = newWidgetId();
    seen.add(id);
    const w: Widget = {
      id,
      source,
      size: spec.sizes.includes(x.size as WidgetSize) ? (x.size as WidgetSize) : spec.sizes[0],
      format: spec.formats.includes(x.format as WidgetFormat)
        ? (x.format as WidgetFormat)
        : source === "apps"
          ? "cards" // saved tiles from before icons became the default
          : spec.formats[0],
      x: 0,
      y: 0,
    };
    if (source === "folder") w.folderId = folderId;
    if (source === "app") w.appPath = appPath;
    if (source === "apps" && isAppsSort(x.sort)) w.sort = x.sort;
    if (source === "tasks" && isTasksShow(x.show)) w.show = x.show;
    cleaned.push({ w, rx: x.x, ry: x.y, rc: x.cols, rr: x.rows });
  }
  if (r.version === 1 && !cleaned.some((c) => c.w.source === "search")) {
    cleaned.unshift({ w: makeWidget("search", 0, 0), rx: undefined, ry: undefined, rc: undefined, rr: undefined });
    if (cleaned.length > MAX_WIDGETS) cleaned.length = MAX_WIDGETS;
  }
  let widgets: Widget[];
  // id -> rows a fixed-row widget used to span (version 4 only), for the collapse.
  const oldRows = new Map<string, number>();
  if (r.version === 3 || r.version === 4 || r.version === LAYOUT_VERSION) {
    const k = r.version === 3 ? CELL : 1;
    widgets = [];
    if (r.version === LAYOUT_VERSION) growFixedRows(cleaned);
    for (const { w: w0, rx, ry, rc, rr } of cleaned) {
      let w = w0;
      let x = Number.isInteger(rx) ? (rx as number) * k : NaN;
      let y = Number.isInteger(ry) ? (ry as number) * k : NaN;
      const fixed = FIXED_ROWS[w.source];
      const stored = Number.isInteger(rc) && Number.isInteger(rr);
      if (r.version === 4 && fixed !== undefined) {
        oldRows.set(w.id, stored ? (rr as number) : dims(w.size).rows);
      }
      if ((r.version === 4 || r.version === LAYOUT_VERSION) && stored) {
        const c = rc as number;
        // A fixed-row source takes its rows from FIXED_ROWS, whatever was stored.
        const rw = fixed ?? (rr as number);
        // A stored tile too short for its format (an apps cards tile one cell tall) is switched first, so the footprint check does not move or resize it.
        const min = minFootprint(w.source, formatForRows(w.source, w.format, rw));
        if (
          c >= min.cols && c <= GRID_COLS && rw >= min.rows && rw <= MAX_WIDGET_ROWS &&
          Number.isInteger(x) && x + c <= GRID_COLS
        ) {
          const preset = presetFor(w.source, c, rw);
          w = preset ? { ...w, size: preset } : { ...w, size: contentSizeFor(w.source, c, rw), cols: c, rows: rw };
        }
      }
      // A stored tile too short for its format falls back to its source's first format that fits; it is not moved or resized.
      w = { ...w, format: formatForRows(w.source, w.format, dimsOf(w).rows) };
      const { cols, rows } = dimsOf(w);
      if (!Number.isInteger(x) || !Number.isInteger(y) || !canPlace(widgets, { x, y, cols, rows })) {
        ({ x, y } = firstFreeSlot(widgets, w.source, w.size));
        // Same bound addWidget enforces: a repaired slot past MAX_ROWS drops the widget.
        if (y + dimsOf(w).rows > MAX_ROWS) continue;
      }
      widgets.push({ ...w, x, y });
    }
    if (r.version === 4) {
      // Unit rows a shrunk search/build used to span and nothing covers now.
      const vacated = new Set<number>();
      for (const wd of widgets) {
        const was = oldRows.get(wd.id);
        if (was === undefined) continue;
        for (let y = wd.y + dimsOf(wd).rows; y < wd.y + was; y++) vacated.add(y);
      }
      widgets = collapseShrunkRows(widgets, vacated);
    }
  } else {
    widgets = packDense(cleaned.map((c) => c.w));
  }
  return { version: LAYOUT_VERSION, widgets: sortByPosition(widgets) };
}

/** The mirror image of collapseShrunkRows: a v5 build stored at 3 rows grows
    to 4; everything at or below its old bottom row moves down so nothing
    overlaps. Edits `entries` in place: each entry's `ry` shifts by the rows
    inserted at or above it by OTHER entries, all from the original `ry`s. */
export function growFixedRows(entries: { w: Widget; ry?: unknown; rr?: unknown }[]): void {
  const inserts: { entry: object; row: number; n: number }[] = [];
  for (const e of entries) {
    const fixed = FIXED_ROWS[e.w.source];
    if (fixed === undefined || !Number.isInteger(e.ry) || !Number.isInteger(e.rr)) continue;
    const rr = e.rr as number;
    if (rr < fixed) inserts.push({ entry: e, row: (e.ry as number) + rr, n: fixed - rr });
  }
  if (inserts.length === 0) return;
  const shifts = entries.map((e) =>
    Number.isInteger(e.ry) ? inserts.reduce((s, i) => (i.entry !== e && i.row <= (e.ry as number) ? s + i.n : s), 0) : 0,
  );
  entries.forEach((e, i) => {
    if (shifts[i]) e.ry = (e.ry as number) + shifts[i];
  });
}

/** Delete the `vacated` unit rows no widget covers: every widget below one
    moves up by one, highest row first so the remaining indexes stay valid.
    Rows left empty on purpose are not in `vacated` and stay. */
export function collapseShrunkRows(widgets: Widget[], vacated: Set<number>): Widget[] {
  let out = widgets;
  for (const y of [...vacated].sort((a, b) => b - a)) {
    const covered = out.some((w) => w.y <= y && y < w.y + dimsOf(w).rows);
    if (covered) continue;
    out = out.map((w) => (w.y > y ? { ...w, y: w.y - 1 } : w));
  }
  return out;
}

/** True when the layout already has a search widget (only one is allowed). */
export function hasSearch(layout: HomeLayout): boolean {
  return layout.widgets.some((w) => w.source === "search");
}

export function addWidget(
  layout: HomeLayout,
  source: WidgetSource,
  opts: AddOpts = {},
): HomeLayout {
  if (layout.widgets.length >= MAX_WIDGETS) return layout;
  if (source === "search" && hasSearch(layout)) return layout;
  if ((source === "folder" && !opts.folderId) || (source === "app" && !opts.appPath)) return layout;
  // A format with no explicit size starts at the first size that can show it.
  const size = opts.size ?? (opts.format ? sizesFor(source, opts.format)[0] : undefined);
  const probe = makeWidget(source, 0, 0, size ? { ...opts, size } : opts);
  const { x, y } = firstFreeSlot(layout.widgets, source, probe.size);
  if (y + dimsOf(probe).rows > MAX_ROWS) return layout;
  return { ...layout, widgets: sortByPosition([...layout.widgets, { ...probe, x, y }]) };
}

/** Add `source` with its top-left at (x, y). The same object when the layout
    is full, a second search would be added, or the footprint is off-grid or not free. */
export function addWidgetAt(
  layout: HomeLayout,
  source: WidgetSource,
  x: number,
  y: number,
  opts: AddOpts = {},
): HomeLayout {
  if (layout.widgets.length >= MAX_WIDGETS) return layout;
  if (source === "search" && hasSearch(layout)) return layout;
  if ((source === "folder" && !opts.folderId) || (source === "app" && !opts.appPath)) return layout;
  const size = opts.size ?? (opts.format ? sizesFor(source, opts.format)[0] : undefined);
  const w = { ...makeWidget(source, 0, 0, size ? { ...opts, size } : opts), x, y };
  const { cols, rows } = dimsOf(w);
  if (x + cols > GRID_COLS || y + rows > MAX_ROWS) return layout;
  if (!canPlace(layout.widgets, { x, y, cols, rows })) return layout;
  return { ...layout, widgets: sortByPosition([...layout.widgets, w]) };
}

export function removeWidget(layout: HomeLayout, id: string): HomeLayout {
  if (!layout.widgets.some((w) => w.id === id)) return layout;
  return { ...layout, widgets: layout.widgets.filter((w) => w.id !== id) };
}

function patch(layout: HomeLayout, id: string, fn: (w: Widget) => Widget | null): HomeLayout {
  const idx = layout.widgets.findIndex((w) => w.id === id);
  if (idx < 0) return layout;
  const next = fn(layout.widgets[idx]);
  if (!next) return layout;
  const widgets = layout.widgets.slice();
  widgets[idx] = next;
  return { ...layout, widgets };
}

/** Resize keeps the top-left anchor; x is clamped left only as far as the new
    width needs. Refused (same object) when the new footprint is not free. */
export function setSize(layout: HomeLayout, id: string, size: WidgetSize): HomeLayout {
  const w = layout.widgets.find((x) => x.id === id);
  if (!w || (w.size === size && w.cols === undefined) || !sizesFor(w.source, w.format).includes(size)) return layout;
  const { cols, rows } = dimsFor(w.source, size);
  const x = Math.min(w.x, GRID_COLS - cols);
  if (!canPlace(layout.widgets, { x, y: w.y, cols, rows }, id)) return layout;
  const widgets = layout.widgets.map((o) => {
    if (o.id !== id) return o;
    const { cols: _c, rows: _r, ...rest } = o;
    return { ...rest, size, x };
  });
  return { ...layout, widgets: sortByPosition(widgets) };
}

/** Sizes this widget could take right now (feeds the size chips). */
export function allowedSizes(layout: HomeLayout, id: string): WidgetSize[] {
  const w = layout.widgets.find((x) => x.id === id);
  if (!w) return [];
  const occ = occupancy(layout.widgets, id);
  return sizesFor(w.source, w.format).filter((s) => {
    if (s === w.size) return true;
    const { cols, rows } = dimsFor(w.source, s);
    return canPlace(layout.widgets, { x: Math.min(w.x, GRID_COLS - cols), y: w.y, cols, rows }, id, occ);
  });
}

export function setFormat(layout: HomeLayout, id: string, format: WidgetFormat): HomeLayout {
  return patch(layout, id, (w) =>
    SOURCES[w.source].formats.includes(format) && w.format !== format && dimsOf(w).rows >= formatMinRows(w.source, format)
      ? { ...w, format }
      : null,
  );
}

export function setSort(layout: HomeLayout, id: string, sort: AppsSort): HomeLayout {
  return patch(layout, id, (w) =>
    w.source === "apps" && (w.sort ?? "opened") !== sort ? { ...w, sort } : null,
  );
}

export function setTasksShow(layout: HomeLayout, id: string, show: TasksShow): HomeLayout {
  return patch(layout, id, (w) =>
    w.source === "tasks" && (w.show ?? "open_done") !== show ? { ...w, show } : null,
  );
}

/** Columns and rows a size spans, in half-cell units (a 1x1 is 2 x 2). */
export function dims(size: WidgetSize): { cols: number; rows: number } {
  const [c, r] = size.split("x");
  return { cols: Number(c) * CELL, rows: Number(r) * CELL };
}

/** Sources whose height is their content's, in units, whatever the preset or an edge drag says. */
export const FIXED_ROWS: Partial<Record<WidgetSource, number>> = { search: 1, build: 4 };

/** dims() for a source's preset: a fixed-row source keeps its fixed height. */
export function dimsFor(source: WidgetSource, size: WidgetSize): { cols: number; rows: number } {
  const d = dims(size);
  const fixed = FIXED_ROWS[source];
  return fixed === undefined ? d : { cols: d.cols, rows: fixed };
}

/** The widget's footprint in units: its explicit cols/rows, else its preset's dims
    (a fixed-row source always has its fixed rows). */
export function dimsOf(w: Pick<Widget, "source" | "size" | "cols" | "rows">): { cols: number; rows: number } {
  return w.cols !== undefined && w.rows !== undefined
    ? { cols: w.cols, rows: FIXED_ROWS[w.source] ?? w.rows }
    : dimsFor(w.source, w.size);
}

/** Fewest unit rows a format can be drawn in, per source. Home is one fixed
    grid, so a format that cannot fit a size is not offered at that size. Apps
    cards need two cells, and icon tiles (folder, files, s3, canvases,
    marketplace) draw 82px tiles that clip in one cell; every other source's cards render header-only at one. */
export const FORMAT_MIN_ROWS: Partial<Record<WidgetSource, Partial<Record<WidgetFormat, number>>>> = {
  apps: { cards: 2 * CELL },
  folder: { icons: 2 * CELL },
  files: { icons: 2 * CELL },
  s3: { icons: 2 * CELL },
  canvases: { icons: 2 * CELL },
  marketplace: { icons: 2 * CELL },
};

export function formatMinRows(source: WidgetSource, format?: WidgetFormat): number {
  return (format && FORMAT_MIN_ROWS[source]?.[format]) || 0;
}

/** The source's presets that can show `format`: fixed-row sources are unaffected. */
export function sizesFor(source: WidgetSource, format?: WidgetFormat): WidgetSize[] {
  const min = formatMinRows(source, format);
  return SOURCES[source].sizes.filter((s) => dimsFor(source, s).rows >= min);
}

/** Smallest footprint a source allows: its smallest preset on each axis, and
    tall enough for `format` when one is given. */
export function minFootprint(source: WidgetSource, format?: WidgetFormat): { cols: number; rows: number } {
  const ds = SOURCES[source].sizes.map(dims);
  const rows = FIXED_ROWS[source] ?? Math.min(...ds.map((d) => d.rows));
  return { cols: Math.min(...ds.map((d) => d.cols)), rows: Math.max(rows, formatMinRows(source, format)) };
}

/** `format` unless the footprint is too short for it; then the source's first format that fits. */
export function formatForRows(source: WidgetSource, format: WidgetFormat, rows: number): WidgetFormat {
  if (rows >= formatMinRows(source, format)) return format;
  return SOURCES[source].formats.find((f) => rows >= formatMinRows(source, f)) ?? format;
}

/** The source's preset whose dims equal (cols, rows) exactly, else null; a
    fixed-row source matches on cols only. */
export function presetFor(source: WidgetSource, cols: number, rows: number): WidgetSize | null {
  const fixed = FIXED_ROWS[source] !== undefined;
  return SOURCES[source].sizes.find((s) => dims(s).cols === cols && (fixed || dims(s).rows === rows)) ?? null;
}

/** The preset that drives a custom footprint's content: the largest (by area,
    ties -> more columns) that fits inside it. */
export function contentSizeFor(source: WidgetSource, cols: number, rows: number): WidgetSize {
  let best: WidgetSize | null = null;
  const fixed = FIXED_ROWS[source] !== undefined;
  for (const s of SOURCES[source].sizes) {
    const d = dims(s);
    if (d.cols > cols || (!fixed && d.rows > rows)) continue;
    if (!best) {
      best = s;
      continue;
    }
    const b = dims(best);
    // A fixed-row source's presets differ in width only: the widest fitting one.
    const a1 = fixed ? d.cols : d.cols * d.rows;
    const a2 = fixed ? b.cols : b.cols * b.rows;
    if (a1 > a2 || (a1 === a2 && d.cols > b.cols)) best = s;
  }
  return best ?? SOURCES[source].sizes[0];
}

/** First-paint guess of how many list rows / icon tiles a widget of this size
    draws before it says "+N more". The grid is fixed but row heights, fonts and
    headers vary, so lists and board lanes re-measure after layout (useFitCount)
    and settle on what really fits. A full-row list runs in two columns. */
export function itemCapacity(size: WidgetSize, format: WidgetFormat): number {
  // Only list/icon widgets are counted here, never the fixed-row search/build,
  // so plain dims() (in units; capacity counts whole cells) is right.
  const d = dims(size);
  const cols = d.cols / CELL;
  const rows = d.rows / CELL;
  if (format === "icons") return cols * 3 * rows;
  // Two list rows per cell row: 1x2 (cols 1, rows 2) is list 4, icons 6; 2x3 is list 6.
  const perColumn = rows * 2;
  return perColumn * (cols >= 4 ? 2 : 1);
}

/** Menu labels for formats. */
export const FORMAT_LABELS: Record<WidgetFormat, string> = {
  cards: "Cards",
  list: "List",
  icons: "Icons",
  board: "Board",
  count: "Count",
  live: "Live",
  bar: "Search bar",
};

/** Menu labels for sizes. */
export const SIZE_LABELS: Record<WidgetSize, string> = {
  "1x1": "Small",
  "2x1": "Half",
  "1x2": "Tall",
  "1x3": "Extra tall",
  "2x2": "Large",
  "2x3": "Extra large",
  "4x1": "Full row",
};

// ---- Placement helpers -----------------------------------------------------

export interface Rect {
  x: number;
  y: number;
  cols: number;
  rows: number;
}

export function rectOf(w: Widget): Rect {
  return { x: w.x, y: w.y, ...dimsOf(w) };
}

/** Rows the widgets reach down to (max of y + rows); 0 when empty. */
export function rowsUsed(widgets: Widget[]): number {
  let n = 0;
  for (const w of widgets) n = Math.max(n, w.y + dimsOf(w).rows);
  return n;
}

/** Reading order (y, x); stable. */
export function sortByPosition(widgets: Widget[]): Widget[] {
  return widgets.slice().sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Calls `fn` with the "x,y" key of every cell a rect covers. */
function eachCell(r: Rect, fn: (key: string) => void): void {
  for (let j = 0; j < r.rows; j++) for (let i = 0; i < r.cols; i++) fn(`${r.x + i},${r.y + j}`);
}

function cellsOf(rects: Rect[]): Set<string> {
  const taken = new Set<string>();
  for (const r of rects) eachCell(r, (k) => taken.add(k));
  return taken;
}

/** "x,y" -> widget id for every occupied cell, optionally ignoring one widget. */
export function occupancy(widgets: Widget[], except?: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const w of widgets) {
    if (w.id === except) continue;
    eachCell(rectOf(w), (k) => m.set(k, w.id));
  }
  return m;
}

/** Whole footprint in bounds and every cell free (ignoring `except`'s own). */
export function canPlace(
  widgets: Widget[],
  rect: Rect,
  except?: string,
  /** Prebuilt `occupancy(widgets, except)`, to reuse across several candidates. */
  occ: Map<string, string> = occupancy(widgets, except),
): boolean {
  if (rect.x < 0 || rect.x + rect.cols > GRID_COLS || rect.y < 0 || rect.y + rect.rows > MAX_ROWS) return false;
  for (let j = 0; j < rect.rows; j++) {
    for (let i = 0; i < rect.cols; i++) if (occ.has(`${rect.x + i},${rect.y + j}`)) return false;
  }
  return true;
}

/** First free footprint scanning row-major over the rects; a miss opens a new
    row at x = 0. */
export function firstFreeRect(rects: Rect[], cols: number, rows: number, gridCols = GRID_COLS): { x: number; y: number } {
  const taken = cellsOf(rects);
  let used = 0;
  for (const r of rects) used = Math.max(used, r.y + r.rows);
  for (let y = 0; y <= used; y++) {
    for (let x = 0; x + cols <= gridCols; x++) {
      let free = true;
      for (let j = 0; free && j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          if (taken.has(`${x + i},${y + j}`)) {
            free = false;
            break;
          }
        }
      }
      if (free) return { x, y };
    }
  }
  return { x: 0, y: used };
}

export function firstFreeSlot(
  widgets: Widget[],
  source: WidgetSource,
  size: WidgetSize,
): { x: number; y: number } {
  const { cols, rows } = dimsFor(source, size);
  return firstFreeRect(widgets.map(rectOf), cols, rows);
}

/** CSS `grid-auto-flow: row dense` on `cols` columns with every item
    auto-placed: each item restarts at (0,0) and takes the first free spot,
    columns left to right then rows top to bottom. Callers clamp widths to
    `cols` first. */
export function packDense<T extends Pick<Widget, "source" | "size" | "cols" | "rows">>(items: T[], cols = GRID_COLS): (T & { x: number; y: number })[] {
  const placed: Rect[] = [];
  return items.map((it) => {
    const { cols: c, rows } = dimsOf(it);
    const { x, y } = firstFreeRect(placed, c, rows, cols);
    placed.push({ x, y, cols: c, rows });
    return { ...it, x, y };
  });
}

/** Narrow-screen projection of the 8-unit coordinates (4 units = 2 cells): reading order, widths
    clamped to `cols`, packed densely. Derived, never stored. */
export function reflowToColumns(layout: HomeLayout, cols: number): Map<string, Rect> {
  const placed: Rect[] = [];
  const out = new Map<string, Rect>();
  for (const w of sortByPosition(layout.widgets)) {
    const d = dimsOf(w);
    const c = Math.min(d.cols, cols);
    const { x, y } = firstFreeRect(placed, c, d.rows, cols);
    const rect = { x, y, cols: c, rows: d.rows };
    placed.push(rect);
    out.set(w.id, rect);
  }
  return out;
}

// ---- Presets and tile swap -------------------------------------------------

export type PresetId = "legacy" | "builder" | "studio" | "mission" | "files" | "focus" | "canvasfocus" | "canvasmid" | "canvas";

/** `canvases`: the preset places CANVASES_SOURCES tiles, so the layout bar
    offers it only with the Canvases switch on. */
export const PRESETS: { id: PresetId; name: string; blurb: string; canvases?: true }[] = [
  { id: "legacy", name: "Legacy", blurb: "Search, then your apps, sessions and recent files." },
  { id: "builder", name: "Builder", blurb: "A big prompt box with your bots beside it." },
  { id: "studio", name: "Studio", blurb: "Builder, then your Claude sessions and recent files." },
  { id: "mission", name: "Mission control", blurb: "Tasks board first, bots and the index at a glance." },
  { id: "files", name: "Files", blurb: "Search and recent files lead; bookmarks beside them." },
  { id: "focus", name: "Focus", blurb: "Just search and the build box." },
  { id: "canvasfocus", name: "Canvas focus", blurb: "Search and one wide row of canvases.", canvases: true },
  { id: "canvasmid", name: "Canvas essentials", blurb: "Canvases beside your S3 files, then tasks and apps.", canvases: true },
  { id: "canvas", name: "Canvas", blurb: "Canvases and community apps first, then your files, bots and tasks.", canvases: true },
];

type PresetRow = {
  source: WidgetSource;
  x: number;
  y: number;
  size: WidgetSize;
  format?: WidgetFormat;
  /** Explicit footprint in units, for tiles no size preset describes. */
  custom?: { cols: number; rows: number };
  folderId?: string;
};

function widgetFromRow(r: PresetRow, id?: string): Widget {
  const w = makeWidget(r.source, r.x, r.y, { id, size: r.size, format: r.format, folderId: r.folderId });
  if (r.custom) {
    w.size = contentSizeFor(r.source, r.custom.cols, r.custom.rows);
    w.cols = r.custom.cols;
    w.rows = r.custom.rows;
  }
  return w;
}

function presetRows(id: PresetId, folderId?: string): PresetRow[] {
  switch (id) {
    case "legacy":
      return [
        { source: "search", x: 0, y: 0, size: "4x1" },
        { source: "apps", x: 0, y: 1, size: "4x1", format: "cards", custom: { cols: 8, rows: 4 } },
        { source: "sessions", x: 0, y: 5, size: "4x1", custom: { cols: 8, rows: 4 } },
        { source: "recents", x: 0, y: 9, size: "4x1", custom: { cols: 8, rows: 4 } },
      ];
    case "builder":
      return [
        { source: "search", x: 0, y: 0, size: "4x1" },
        { source: "build", x: 0, y: 1, size: "2x1" },
        // Bots top right, apps bottom left (owner, 2026-11-09).
        { source: "bots", x: 4, y: 1, size: "2x2", format: "list" },
        { source: "apps", x: 0, y: 5, size: "2x2", format: "icons" },
        { source: "tasks", x: 4, y: 5, size: "2x2", format: "list" },
      ];
    case "studio":
      // Builder's five tiles as they are, and a row of what was worked on.
      return [
        ...presetRows("builder"),
        { source: "sessions", x: 0, y: 9, size: "2x2", format: "list" },
        { source: "recents", x: 4, y: 9, size: "2x2", format: "cards" },
      ];
    case "mission":
      return [
        { source: "search", x: 0, y: 0, size: "4x1" },
        { source: "tasks", x: 0, y: 1, size: "2x2", format: "board", custom: { cols: 6, rows: 4 } },
        { source: "index", x: 6, y: 1, size: "1x1" },
        { source: "bots", x: 6, y: 3, size: "1x1", format: "count" },
        { source: "sessions", x: 0, y: 5, size: "2x2", format: "list" },
        { source: "recents", x: 4, y: 5, size: "2x2", format: "cards" },
      ];
    case "files":
      return [
        { source: "search", x: 0, y: 0, size: "4x1" },
        { source: "recents", x: 0, y: 1, size: "2x2", format: "cards", custom: { cols: 6, rows: 4 } },
        { source: "index", x: 6, y: 1, size: "1x1" },
        folderId
          ? { source: "folder", x: 6, y: 3, size: "1x1", format: "list", folderId }
          : { source: "bots", x: 6, y: 3, size: "1x1" },
        { source: "apps", x: 0, y: 5, size: "2x2", format: "icons" },
        { source: "tasks", x: 4, y: 5, size: "2x2" },
      ];
    case "focus":
      return [
        { source: "search", x: 0, y: 0, size: "4x1" },
        { source: "build", x: 0, y: 1, size: "4x1" },
      ];
    case "canvasfocus":
      return [
        { source: "search", x: 0, y: 0, size: "4x1" },
        { source: "canvases", x: 0, y: 1, size: "4x1", format: "icons", custom: { cols: 8, rows: 4 } },
      ];
    case "canvasmid":
      return [
        { source: "search", x: 0, y: 0, size: "4x1" },
        { source: "canvases", x: 0, y: 1, size: "2x2", format: "icons" },
        { source: "s3", x: 4, y: 1, size: "2x2", format: "list" },
        { source: "tasks", x: 0, y: 5, size: "2x2", format: "list" },
        { source: "apps", x: 4, y: 5, size: "2x2", format: "icons" },
      ];
    case "canvas":
      return [
        { source: "search", x: 0, y: 0, size: "4x1" },
        { source: "canvases", x: 0, y: 1, size: "2x2", format: "icons" },
        { source: "marketplace", x: 4, y: 1, size: "2x2", format: "icons" },
        { source: "s3", x: 0, y: 5, size: "2x2", format: "list" },
        { source: "files", x: 4, y: 5, size: "2x2", format: "list" },
        { source: "bots", x: 0, y: 9, size: "2x2", format: "list" },
        { source: "tasks", x: 4, y: 9, size: "2x2", format: "list" },
      ];
  }
}

/** A preset as a plain layout document with fresh ids, or stable
    `<idPrefix>-<source>` ids (DEFAULT_LAYOUT's are `default-`), which mark a
    layout written for the user rather than picked. Files shows a bookmark
    folder when it is given one, else bots in that slot. */
export function presetLayout(id: PresetId, opts: { folderId?: string; idPrefix?: string } = {}): HomeLayout {
  const widgets = presetRows(id, opts.folderId).map((r) => widgetFromRow(r, opts.idPrefix ? `${opts.idPrefix}-${r.source}` : undefined));
  return { version: LAYOUT_VERSION, widgets: sortByPosition(widgets) };
}

function shapeOf(layout: HomeLayout): string {
  return layout.widgets
    .map((w) => {
      const d = dimsOf(w);
      return `${w.source}|${w.x}|${w.y}|${d.cols}|${d.rows}|${w.format}`;
    })
    .sort()
    .join("\n");
}

/** The preset whose tiles (source, position, footprint, format) this layout has
    exactly; ids, sort, folder and page choices do not matter. Null = custom. */
export function matchPreset(layout: HomeLayout): PresetId | null {
  const mine = shapeOf(layout);
  for (const { id } of PRESETS) {
    if (shapeOf(presetLayout(id, { folderId: "x" })) === mine) return id;
    if (id === "files" && shapeOf(presetLayout(id)) === mine) return id;
  }
  return null;
}

/** View-mode Focus posture: a search on row 0 (any width, any column) and a
    full-width build directly under it lead the layout. Any tiles below keep
    their placement. */
export function hasFocusPosture(layout: HomeLayout): boolean {
  const full = (w: Widget) => dimsOf(w).cols === GRID_COLS && w.x === 0;
  return (
    layout.widgets.some((w) => w.source === "search" && w.y === 0) &&
    layout.widgets.some((w) => w.source === "build" && w.y === 1 && full(w))
  );
}

/** Whether `source` can fill `rect` as a tile; `replacingId` is the tile being swapped out. */
export function sourceFits(
  layout: HomeLayout,
  rect: Rect,
  source: WidgetSource,
  replacingId?: string,
): { ok: true } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  const min = minFootprint(source);
  if (source === "search") {
    if (layout.widgets.some((w) => w.source === "search" && w.id !== replacingId)) return no("Already on Home");
    return rect.rows === 1 && rect.cols >= min.cols ? { ok: true } : no("Needs a one-row strip");
  }
  if (source === "build") {
    return rect.rows === FIXED_ROWS.build && rect.cols >= 4 ? { ok: true } : no("Needs a bigger tile");
  }
  if (rect.rows === 1) return no("Needs a taller tile");
  // Rows are content-sized, so a source must have a size that fits the rect outright.
  const some = SOURCES[source].sizes.some((sz) => {
    const d = dims(sz);
    return d.cols <= rect.cols && d.rows <= rect.rows;
  });
  if (!some) return no("Needs a bigger tile");
  if (rect.rows > MAX_WIDGET_ROWS) return no("Too tall");
  return { ok: true };
}

/** Where a Change pick lands: an existing tile, or an empty slot. */
export type TileTarget = { kind: "swap"; widget: Widget } | { kind: "fill"; rect: Rect };

export type TileOpts = { folderId?: string; appPath?: string; format?: WidgetFormat; sort?: AppsSort; show?: TasksShow };

/** A widget of `source` covering exactly `rect`: a matching size preset when
    there is one, else an explicit footprint. Null when the source's required
    field (folder / page) is missing. */
/** The format a source opens with in a tile `cols` units wide: card strips
    narrower than a full row show as their compact format (list, or icons for
    apps) — cards need the full width. */
export function defaultFormat(source: WidgetSource, cols: number): WidgetFormat {
  const fs = SOURCES[source].formats;
  return fs[0] === "cards" && cols < GRID_COLS && fs[1] ? fs[1] : fs[0];
}

function tileFor(id: string, source: WidgetSource, rect: Rect, opts: TileOpts, format?: WidgetFormat): Widget | null {
  if (source === "folder" && !opts.folderId) return null;
  if (source === "app" && !opts.appPath) return null;
  const spec = SOURCES[source];
  const f = opts.format ?? format;
  const w: Widget = {
    id,
    source,
    size: spec.sizes[0],
    format: formatForRows(source, f && spec.formats.includes(f) ? f : defaultFormat(source, rect.cols), rect.rows),
    x: rect.x,
    y: rect.y,
  };
  const preset = presetFor(source, rect.cols, rect.rows);
  if (preset) w.size = preset;
  else {
    w.size = contentSizeFor(source, rect.cols, rect.rows);
    w.cols = rect.cols;
    w.rows = rect.rows;
  }
  if (source === "folder") w.folderId = opts.folderId;
  if (source === "app") w.appPath = opts.appPath;
  if (source === "apps" && isAppsSort(opts.sort)) w.sort = opts.sort;
  if (source === "tasks" && isTasksShow(opts.show)) w.show = opts.show;
  return w;
}

/** Show `source` in the tile `id`, keeping its id and rectangle. The same
    object when it does not fit or nothing would change. */
export function swapSource(layout: HomeLayout, id: string, source: WidgetSource, opts: TileOpts = {}): HomeLayout {
  const old = layout.widgets.find((w) => w.id === id);
  if (!old) return layout;
  const rect = rectOf(old);
  if (!sourceFits(layout, rect, source, id).ok) return layout;
  const next = tileFor(id, source, rect, opts, old.source === source ? old.format : undefined);
  if (!next) return layout;
  const keys = new Set([...Object.keys(old), ...Object.keys(next)]) as Set<keyof Widget>;
  if ([...keys].every((k) => old[k] === next[k])) return layout;
  return { ...layout, widgets: layout.widgets.map((w) => (w.id === id ? next : w)) };
}

/** Holes inside the used rows that could hold a tile (at least one cell
    square), as the largest rectangles found scanning in reading order. */
export function emptySlots(layout: HomeLayout): Rect[] {
  const used = rowsUsed(layout.widgets);
  const taken = new Set(occupancy(layout.widgets).keys());
  const free = (x: number, y: number) => !taken.has(`${x},${y}`);
  const out: Rect[] = [];
  for (let y = 0; y < used; y++) {
    for (let x = 0; x < GRID_COLS; x++) {
      if (!free(x, y)) continue;
      let cols = 1;
      while (x + cols < GRID_COLS && free(x + cols, y)) cols++;
      let rows = 1;
      while (y + rows < used && Array.from({ length: cols }, (_, i) => free(x + i, y + rows)).every(Boolean)) rows++;
      for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) taken.add(`${x + i},${y + j}`);
      if (cols < CELL || rows < CELL) continue;
      // A hole taller than a tile can hold is offered as stacked slots.
      for (let r = 0; r < rows; r += MAX_WIDGET_ROWS) out.push({ x, y: y + r, cols, rows: Math.min(MAX_WIDGET_ROWS, rows - r) });
    }
  }
  return out;
}

/** Add a tile of `source` covering exactly `rect`. The same object when it does
    not fit, the footprint is not free, or the layout is full. */
export function fillSlot(layout: HomeLayout, rect: Rect, source: WidgetSource, opts: TileOpts = {}): HomeLayout {
  if (layout.widgets.length >= MAX_WIDGETS) return layout;
  if (!sourceFits(layout, rect, source).ok || !canPlace(layout.widgets, rect)) return layout;
  const next = tileFor(newWidgetId(), source, rect, opts);
  if (!next) return layout;
  return { ...layout, widgets: sortByPosition([...layout.widgets, next]) };
}
