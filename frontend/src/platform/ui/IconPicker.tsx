// Notion-style icon picker popover: an Icons tab first (the whole lucide set,
// written on pick as the bare glyph in one of five theme-following colours —
// icon-color.ts), then an Emoji tab (the whole Unicode set, from emojibase); the Notion
// swatch popover beside the shuffle button chooses, and the choice sticks
// across picks rather than being asked each time), a filter box, a shuffle
// button that picks at random from the active tab, a Recent row per tab, and
// a Remove action that restores the caller's default glyph.
//
// The picker owns when it closes, not the caller: a pick from the grid (or
// Enter, or Remove) applies and closes, while the shuffle button applies and
// stays open — a random draw is meant to be redrawn until one lands.
//
// A HOST'S OWN SET (`set`, 2026-11-11): the same popover over a fixed list
// the host supplies and draws — the task icons (shell/TaskIconPick) — in
// place of the two built-in tabs: one heading, no colour, the same filter,
// shuffle, Recent row and reset.
//
// Pure presentation — the caller owns positioning (anchor rect) and persists
// the pick. Both data sets load lazily on first open: `emojibase-data` and the
// vanilla `lucide` package are imported by nothing else in the shell, so they
// land in chunks of their own instead of the main bundle (a dynamic import of
// `lucide-react` would not — it is statically imported all over the shell).
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Search, Shuffle } from "lucide-react";

import {
  ICON_COLORS,
  ICON_COLOR_LABEL,
  iconPlateRect,
  iconStyleBlock,
  isIconColor,
  type IconColor,
} from "@platform/lib/icon-color";
import { cn } from "@platform/lib/utils";
import { Button } from "@platform/shadcn/ui/button";
import { Input } from "@platform/shadcn/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@platform/shadcn/ui/tabs";

export type IconPickerTab = "emoji" | "icon";

/** What a pick hands back. An icon pick carries the finished svg document so a
 *  caller that stores files (the Projects rows' icon.svg) writes it as is. */
export type IconPick =
  | { kind: "emoji"; emoji: string }
  | { kind: "icon"; name: string; svg: string };

/** A host's own set, offered in place of the built-in tabs. */
export interface IconPickerSet {
  /** The heading, where the tabs would stand ("Icons"). */
  label: string;
  /** Names the Recent row's storage, apart from the built-in tabs'. */
  recent: string;
  /** Every choice, in grid order. `title` is the hover title and what the
   *  filter matches. */
  cells: readonly { id: string; title: string }[];
  /** Draws one cell's glyph, on currentColor. */
  render: (id: string) => React.ReactNode;
  /** Called like `onPick`, with the cell's id. */
  onPick: (id: string) => void;
  /** The reset button's word and hover title (default "Remove"). */
  removeLabel?: string;
  removeTitle?: string;
}

interface IconPickerProps {
  /** Viewport rect of the glyph that opened the picker. */
  anchor: { top: number; left: number };
  /** The glyph itself, when the host has it: only a scroll that moves it
   *  closes the picker (a streaming chat's own scroll does not). */
  anchorEl?: Element | null;
  /** Called for every applied pick — a grid choice, Enter, or a shuffle. The
   *  picker calls `onClose` itself for the first two, so a host must NOT close
   *  from here: shuffle applies without closing. Not asked of a host that
   *  passes its own `set`. */
  onPick?: (pick: IconPick) => void;
  /** The reset button's action. Omitted, there is no button: a host with
   *  nothing to remove (a task wearing the plain ring — shell/TaskIconPick,
   *  2026-11-16) offers none. */
  onRemove?: () => void;
  onClose: () => void;
  /** CSS selector for the glyphs that toggle this picker. A mousedown on
   *  one of them is left to the host's click handler (the toggle), everything
   *  else closes. Each host must scope it to its own glyphs: two sections
   *  sharing a loose selector leave each other's pickers open (Bugbot,
   *  2026-08-31). Without one, every outside mousedown closes. */
  toggleSelector?: string;
  /** Which tabs to offer. Bookmarks store a single emoji string and can't take
   *  an svg, so they pass ["emoji"]; the Projects rows take both. */
  tabs?: IconPickerTab[];
  /** The host's own choices in place of the tabs (see `IconPickerSet`). */
  set?: IconPickerSet;
}

// ---- icon svg --------------------------------------------------------------

type IconNode = [tag: string, attrs: Record<string, string | number>][];

function escapeAttr(v: string | number): string {
  return String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** A lucide icon as a standalone icon.svg document: lucide's 24-unit
 *  viewBox with a square plate behind the glyph (the sidebar's `--bg-alt`
 *  pair — icon-color.ts ICON_BG_HEX) and the glyph inset so its strokes stay
 *  off the plate's edge, in the named colour.
 *
 *  The colours are written TWICE, for two readers. The root's
 *  `data-fused-color` plus `stroke="currentColor"` / `var(--fused-bg)` is the
 *  shell's contract (icon-color.ts): it swaps the hex for the live theme
 *  before the `<img>` sees the file, so the icon follows a pinned Light/Dark
 *  exactly as the AppStar fallback does. The `<style>` block is for everyone
 *  else — Finder, GitHub, a bare tab — where only the OS theme is knowable. */
export function glyphIconSvg(node: IconNode, color: IconColor = "default"): string {
  const inner = node
    .map(([tag, attrs]) => {
      const a = Object.entries(attrs)
        .filter(([k]) => k !== "key")
        .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
        .join("");
      return `<${tag}${a}/>`;
    })
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" data-fused-color="${color}">` +
    iconStyleBlock(color) +
    iconPlateRect(24) +
    // Inset 2.4 units a side (glyph drawn at 80%; owner, 2026-09-20, was
    // 75%) so the 24-unit lucide art sits inside the plate rather than
    // touching its edge.
    '<g transform="translate(2.4 2.4) scale(0.8)" fill="none" ' +
    // Lucide's own 2 (owner, 2026-09-20, was 3): the row now draws the file
    // at 24px and the glyph at 80%, so the stroke lands at ~1.6px and no
    // longer needs thickening to survive.
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    inner +
    "</g></svg>"
  );
}

// ---- data ------------------------------------------------------------------

interface Cell {
  /** Stable id: the emoji itself, or the icon's kebab name. */
  id: string;
  /** Lower-cased haystack the filter runs `includes` over. */
  search: string;
  /** Hover title. */
  title: string;
  node?: IconNode;
}

interface Section {
  name: string;
  cells: Cell[];
}

/** Keywords the emojibase tags don't carry — the old curated table's developer
 *  vocabulary, kept so "python" and "docker" still find their emoji. */
const EXTRA_KEYWORDS: Record<string, string> = {
  "🐍": "python",
  "🦀": "rust",
  "🐳": "docker",
  "🐙": "github",
  "🚀": "launch ship",
  "🐛": "debug",
  "🧪": "test lab",
  "📊": "analytics",
  "🗄️": "database",
  "💾": "database",
  "🖥️": "server",
  "💻": "code",
  "⚙️": "settings config",
  "📦": "release",
  "🔒": "private",
  "📤": "export",
  "📥": "import",
  "🌍": "world geo",
  "🗺️": "geo",
  "🛰️": "imagery",
  "🤖": "ai bot",
  "🧠": "ml intelligence",
  "✅": "done todo",
  "💡": "idea",
  "🔄": "refresh sync",
};

// emojibase group ids: 2 is "component" (skin swatches, hair) — not pickable
// icons. Regional indicators carry no group at all.
const COMPONENT_GROUP = 2;

/** Does this platform's emoji font draw the sequence as ONE glyph? emojibase
 *  carries every sequence Unicode defines, including ZWJ and modifier
 *  sequences newer than the installed font; those fall apart into their parts
 *  on screen — a bookmark saved with one showed two emoji in its single-glyph
 *  slot (owner, 2026-10-08). Measured, not listed: the width of the sequence
 *  against the width of one plain emoji at the same size. A split sequence is
 *  ~2× as wide; a drawn one is the same width. No canvas (tests, SSR) → keep
 *  everything. */
function singleGlyphProbe(): (unicode: string) => boolean {
  if (typeof document === "undefined") return () => true;
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return () => true;
  ctx.font = "32px system-ui, 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif";
  const one = ctx.measureText("\u{1F600}").width;
  if (!one) return () => true;
  return (unicode) => ctx.measureText(unicode).width <= one * 1.5;
}

let emojiCache: Promise<Section[]> | null = null;
function loadEmoji(): Promise<Section[]> {
  if (!emojiCache) {
    emojiCache = Promise.all([
      import("emojibase-data/en/compact.json"),
      import("emojibase-data/en/messages.json"),
    ]).then(([compact, messages]) => {
      type Compact = { group?: number; label: string; order: number; tags?: string[]; unicode: string };
      const drawsAsOne = singleGlyphProbe();
      const list = (compact.default as Compact[])
        .filter((e) => e.group !== undefined && e.group !== COMPONENT_GROUP)
        .filter((e) => drawsAsOne(e.unicode))
        .sort((a, b) => a.order - b.order);
      const groups = (messages.default as { groups: { key: string; message: string; order: number }[] })
        .groups;
      const byGroup = new Map<number, Cell[]>();
      for (const e of list) {
        const extra = EXTRA_KEYWORDS[e.unicode] ?? "";
        const cell: Cell = {
          id: e.unicode,
          title: e.label,
          search: [e.label, ...(e.tags ?? []), extra].join(" ").toLowerCase(),
        };
        const arr = byGroup.get(e.group!) ?? [];
        arr.push(cell);
        byGroup.set(e.group!, arr);
      }
      return groups
        .slice()
        .sort((a, b) => a.order - b.order)
        .filter((g) => byGroup.has(g.order))
        .map((g) => ({
          name: g.message.replace(/^\w/, (c) => c.toUpperCase()),
          cells: byGroup.get(g.order)!,
        }));
    });
  }
  return emojiCache;
}

let iconCache: Promise<Section[]> | null = null;
function loadIcons(): Promise<Section[]> {
  if (!iconCache) {
    iconCache = import("lucide").then((m) => {
      // `icons` includes aliases re-exporting the same node array — keep the
      // first (canonical) name per array.
      const seen = new Set<IconNode>();
      const cells: Cell[] = [];
      for (const [pascal, node] of Object.entries(m.icons as Record<string, IconNode>)) {
        if (seen.has(node)) continue;
        seen.add(node);
        const words = pascal
          .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
          .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
          .toLowerCase();
        cells.push({ id: words.replace(/ /g, "-"), title: words, search: words, node });
      }
      cells.sort((a, b) => a.id.localeCompare(b.id));
      return [{ name: "Icons", cells }];
    });
  }
  return iconCache;
}

function useSections(tab: IconPickerTab, skip: boolean): Section[] | null {
  const [state, setState] = useState<Partial<Record<IconPickerTab, Section[]>>>({});
  useEffect(() => {
    // A host's own set: neither built-in data set is wanted, so neither loads.
    if (skip || state[tab]) return;
    let live = true;
    (tab === "emoji" ? loadEmoji() : loadIcons()).then((sections) => {
      if (live) setState((cur) => ({ ...cur, [tab]: sections }));
    });
    return () => {
      live = false;
    };
  }, [tab, state, skip]);
  return state[tab] ?? null;
}

// ---- recent ----------------------------------------------------------------

const RECENT_MAX = 16;
// `tab` is a built-in tab's name, or a host set's `recent`.
const recentKey = (tab: string) => `fused-render:icon-picker-recent:${tab}`;

function readRecent(tab: string): string[] {
  try {
    const raw = localStorage.getItem(recentKey(tab));
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function pushRecent(tab: string, id: string) {
  try {
    const next = [id, ...readRecent(tab).filter((x) => x !== id)].slice(0, RECENT_MAX);
    localStorage.setItem(recentKey(tab), JSON.stringify(next));
  } catch {
    // Storage full or blocked: Recent is a convenience, the pick still lands.
  }
}

// ---- colour ----------------------------------------------------------------
// The Icons tab's colour is a setting, not a per-pick question: it sticks
// (localStorage) until the swatch popover changes it — Notion's "Ask every
// time" is off here by design.

const COLOR_KEY = "fused-render:icon-picker-color";

function readColor(): IconColor {
  try {
    const v = localStorage.getItem(COLOR_KEY);
    // A colour saved before the palette shrank falls back to default.
    return isIconColor(v) && (ICON_COLORS as readonly string[]).includes(v) ? v : "default";
  } catch {
    return "default";
  }
}

function saveColor(color: IconColor) {
  try {
    localStorage.setItem(COLOR_KEY, color);
  } catch {
    // Storage blocked: the colour still applies for this open picker.
  }
}

const colorVar = (color: IconColor) => `var(--app-icon-${color})`;

// ---- component -------------------------------------------------------------

const GRID_COLS = 8;
const CHUNK_ROWS = 8;
const TAB_LABEL: Record<IconPickerTab, string> = { emoji: "Emoji", icon: "Icons" };

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** One lucide glyph drawn inline from its node data, on currentColor. */
function LucideGlyph({ node, className }: { node: IconNode; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {node.map(([tag, attrs], i) => React.createElement(tag, { ...attrs, key: i }))}
    </svg>
  );
}

export default function IconPicker({
  anchor,
  anchorEl = null,
  onPick,
  onRemove,
  onClose,
  toggleSelector,
  tabs = ["icon", "emoji"],
  set,
}: IconPickerProps) {
  const [tab, setTab] = useState<IconPickerTab>(tabs[0] ?? "icon");
  const [query, setQuery] = useState("");
  // The keyboard highlight. null until an arrow key moves it: the picker
  // opens with NO cell marked — a ring on the first cell read as "this is the
  // current icon", which it never was (the picker doesn't know the current
  // icon). Typing or switching tabs drops back to null; Enter with nothing
  // highlighted takes the first match, so type-and-Enter still works.
  const [active, setActive] = useState<number | null>(null);
  const [color, setColor] = useState<IconColor>(readColor);
  const [colorOpen, setColorOpen] = useState(false);
  const baseId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  // The shadcn Input is a plain function component (no forwardRef under React
  // 18), so a `ref` on it would be dropped — find the box through the root.
  const searchInput = () => rootRef.current?.querySelector<HTMLInputElement>("input");
  // `preventScroll`: the popover is placed on screen by hand (below), and a
  // focus that scrolls a host's box to "reveal" it would be an outside scroll
  // — the very thing that closes the picker (the Tasks side peek's host did
  // exactly that the moment the picker opened, 2026-11-11).
  const focusSearch = () => searchInput()?.focus({ preventScroll: true });
  const restoreRef = useRef<Element | null>(null);
  const builtIn = useSections(tab, !!set);
  const setCells = set?.cells;
  const setLabel = set?.label;
  const sections = useMemo<Section[] | null>(
    () =>
      setCells && setLabel !== undefined
        ? [
            {
              name: setLabel,
              cells: setCells.map((c) => ({ id: c.id, title: c.title, search: c.title.toLowerCase() })),
            },
          ]
        : builtIn,
    [setCells, setLabel, builtIn],
  );
  // Whose Recent row: the host set's own, or the tab's.
  const recentOf = set ? set.recent : tab;
  // What one choice is called ("Random icon").
  const noun = set || tab === "icon" ? "icon" : "emoji";
  const heading = set ? set.label : TAB_LABEL[tab];

  // Capture the opener on mount and restore focus to it on unmount (Esc or a
  // pick), so focus never drops to <body> when the autofocused search unmounts.
  useEffect(() => {
    restoreRef.current = document.activeElement;
    return () => {
      (restoreRef.current as HTMLElement | null)?.focus?.({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    focusSearch();
    const onDocMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (rootRef.current && rootRef.current.contains(target)) return;
      // Clicks on this picker's own trigger glyphs are the toggle — let the
      // host's click handler decide (closing here would make it reopen the
      // picker immediately after). Anything else — another section's glyphs
      // included — closes.
      if (toggleSelector && target.closest(toggleSelector)) return;
      onClose();
    };
    // Capture phase + stopPropagation so Escape closes only the picker — a
    // host Modal's document-level (bubble) Esc handler must never see it.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    // The popover is position:fixed against a one-shot anchor rect; a scroll
    // that MOVES its glyph would detach it, so close instead. Only one that
    // moves it (owner, 2026-12-07: "when I click the ring and the response is
    // streaming in it closes the icon selector"): a streaming chat scrolls its
    // own transcript, which does not hold the head's ring — that scroll leaves
    // the picker up. The opener is the host's glyph (`anchorEl`), else the
    // element focused at mount; with none known, any outside scroll closes.
    const onScroll = (e: Event) => {
      if (rootRef.current && rootRef.current.contains(e.target as Node)) return;
      const opener = anchorEl ?? restoreRef.current;
      const scroller = e.target as Node | null;
      if (opener instanceof HTMLElement && opener !== document.body && scroller && scroller !== document && typeof scroller.contains === "function" && !scroller.contains(opener)) return;
      onClose();
    };
    document.addEventListener("mousedown", onDocMouseDown);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose, toggleSelector, anchorEl]);

  // Keep the popover on-screen: it opens below the glyph, flips above when it
  // would overflow the bottom edge. Query, tab and data arrival all change the
  // height, so reposition on each.
  const loaded = sections !== null;
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let top = anchor.top + 20;
    if (top + el.offsetHeight > window.innerHeight - 8) {
      top = Math.max(8, anchor.top - el.offsetHeight - 6);
    }
    el.style.top = `${top}px`;
    el.style.left = `${Math.min(anchor.left, window.innerWidth - el.offsetWidth - 8)}px`;
  }, [anchor, query, tab, loaded]);

  const all = useMemo(() => (sections ?? []).flatMap((s) => s.cells), [sections]);
  const byId = useMemo(() => new Map(all.map((c) => [c.id, c])), [all]);

  const q = query.trim().toLowerCase();
  const visible = useMemo<Section[]>(() => {
    if (!sections) return [];
    if (q) {
      const hits = all.filter((c) => c.search.includes(q));
      return hits.length ? [{ name: "Results", cells: hits }] : [];
    }
    const recent = readRecent(recentOf)
      .map((id) => byId.get(id))
      .filter((c): c is Cell => !!c);
    return recent.length ? [{ name: "Recent", cells: recent }, ...sections] : sections;
  }, [sections, all, byId, q, recentOf]);

  // Flat order of the visible grid, for arrow-key navigation. `active` indexes
  // into this list; the search input keeps focus and exposes the highlighted
  // cell via aria-activedescendant. Sections start each grid row fresh, but a
  // single flat ±GRID_COLS Up/Down is predictable enough across them.
  const flat = useMemo(() => visible.flatMap((s) => s.cells), [visible]);
  const activeIdx =
    active === null || flat.length === 0 ? null : Math.min(active, flat.length - 1);
  const cellId = (i: number) => `${baseId}-cell-${i}`;

  const setPick = set?.onPick;
  const pick = useCallback(
    (cell: Cell) => {
      pushRecent(recentOf, cell.id);
      if (setPick) setPick(cell.id);
      else if (cell.node) onPick?.({ kind: "icon", name: cell.id, svg: glyphIconSvg(cell.node, color) });
      else onPick?.({ kind: "emoji", emoji: cell.id });
    },
    [recentOf, color, onPick, setPick],
  );

  const chooseColor = (next: IconColor) => {
    setColor(next);
    saveColor(next);
    setColorOpen(false);
    focusSearch();
  };

  // Choosing from the grid is the deliberate pick: apply it and close.
  const pickAndClose = useCallback(
    (cell: Cell) => {
      pick(cell);
      onClose();
    },
    [pick, onClose],
  );

  // Random draws from the whole tab, not the filtered view: "surprise me"
  // shouldn't depend on what happens to be typed in the box. It applies the
  // draw and leaves the popover open so it can be pressed again — the one
  // action here that doesn't close. The Recent row deliberately doesn't grow
  // under the cursor mid-shuffle (it is re-read on a tab or query change).
  const random = () => {
    if (all.length === 0) return;
    pick(all[Math.floor(Math.random() * all.length)]);
    // A mouse click puts focus on the button; hand it back to the filter box
    // so arrow-key navigation and typing keep working after a shuffle.
    focusSearch();
  };

  const moveActive = (delta: number) => {
    if (flat.length === 0) return;
    // First arrow press lands on the first cell (Right/Down) or stays put
    // (Left/Up) rather than jumping a row from a phantom origin.
    const next =
      activeIdx === null ? 0 : Math.max(0, Math.min(flat.length - 1, activeIdx + delta));
    setActive(next);
    document.getElementById(cellId(next))?.scrollIntoView({ block: "nearest" });
  };

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case "ArrowRight":
        e.preventDefault();
        moveActive(1);
        break;
      case "ArrowLeft":
        e.preventDefault();
        moveActive(-1);
        break;
      case "ArrowDown":
        e.preventDefault();
        moveActive(GRID_COLS);
        break;
      case "ArrowUp":
        e.preventDefault();
        moveActive(-GRID_COLS);
        break;
      case "Enter":
        e.preventDefault();
        {
          const cell = flat[activeIdx ?? 0];
          if (cell) pickAndClose(cell);
        }
        break;
      // Escape is handled by the document-level listener (closes the popover).
    }
  };

  const switchTab = (next: IconPickerTab) => {
    setTab(next);
    setQuery("");
    setActive(null);
    setColorOpen(false);
    focusSearch();
  };

  // Track the flat position while rendering the grouped sections.
  let flatIdx = 0;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="Choose icon"
      // data-slot: the shell re-declares Tailwind's shadow tokens on [data-slot]
      // elements only (tokens.css stores bare colours in --shadow-*).
      data-slot="icon-picker"
      className="fixed z-[1001] flex w-[292px] flex-col gap-2 rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-md"
      // Drawn in place, not portalled: inside the Tasks side peek's frame a
      // click on this popover must not read as a click on blank page
      // (shell/task-peek-store.ts `PEEK_FRAME_KEEPS_OPEN`).
      data-peek-keep="1"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border pb-1">
        {!set && tabs.length > 1 ? (
          <Tabs value={tab} onValueChange={(v) => switchTab(v as IconPickerTab)}>
            <TabsList variant="line" className="h-7">
              {tabs.map((t) => (
                <TabsTrigger key={t} value={t} className="px-2 text-[13px]">
                  {TAB_LABEL[t]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        ) : (
          // A one-tab picker (Bookmarks, a host's own set) shows the name as
          // a plain heading — a single underlined tab would suggest a choice
          // that isn't there.
          <div className="px-2 text-[13px] font-medium">{heading}</div>
        )}
        {onRemove && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            title={set?.removeTitle ?? "Reset to the default glyph"}
            onClick={() => {
              onRemove();
              onClose();
            }}
          >
            {set?.removeLabel ?? "Remove"}
          </Button>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            type="text"
            className="h-7 pl-7 text-[13px] md:text-[13px]"
            placeholder="Filter…"
            aria-label={`Filter ${heading.toLowerCase()}`}
            role="combobox"
            aria-expanded="true"
            aria-controls={`${baseId}-grid`}
            aria-activedescendant={activeIdx !== null ? cellId(activeIdx) : undefined}
            value={query}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
              setQuery(e.target.value);
              setActive(null);
            }}
            onKeyDown={onSearchKeyDown}
          />
        </div>
        <Button
          variant="outline"
          size="icon-sm"
          title={`Random ${noun}`}
          aria-label={`Random ${noun}`}
          disabled={!loaded}
          onClick={random}
        >
          <Shuffle />
        </Button>
        {tab === "icon" && !set && (
          // The colour every icon pick is written in — a dot in that colour,
          // and under it Notion's two rows of five swatches. Inside the
          // picker's root, so the document-level outside-click closer treats
          // it as the picker's own.
          <div className="relative">
            <Button
              variant="outline"
              size="icon-sm"
              title={`Icon colour: ${ICON_COLOR_LABEL[color]}`}
              aria-label={`Icon colour: ${ICON_COLOR_LABEL[color]}`}
              aria-haspopup="listbox"
              aria-expanded={colorOpen}
              onClick={() => setColorOpen((v) => !v)}
            >
              <span
                className="block size-3 rounded-full"
                style={{ background: colorVar(color) }}
                aria-hidden="true"
              />
            </Button>
            {colorOpen && (
              <div
                role="listbox"
                aria-label="Icon colour"
                data-slot="icon-picker-colors"
                // Fixed tracks, not grid-cols-5: an absolutely positioned box
                // shrinks to fit, and 1fr tracks contribute no intrinsic width,
                // so the swatches piled onto one another.
                className="absolute top-full right-0 z-10 mt-1 grid w-max grid-cols-[repeat(5,1.75rem)] gap-1.5 rounded-lg border border-border bg-popover p-2 shadow-md"
              >
                {ICON_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="option"
                    aria-selected={c === color}
                    title={ICON_COLOR_LABEL[c]}
                    aria-label={ICON_COLOR_LABEL[c]}
                    onClick={() => chooseColor(c)}
                    className={cn(
                      "flex size-7 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 hover:bg-muted",
                      c === color && "ring-2 ring-ring",
                    )}
                  >
                    <span
                      className="block size-4 rounded-full"
                      style={{ background: colorVar(c) }}
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div
        id={`${baseId}-grid`}
        role="listbox"
        aria-label={heading}
        className="max-h-[288px] overflow-y-auto"
        // The Icons grid previews in the chosen colour (its glyphs draw on
        // currentColor), so the swatch is seen before it is committed.
        style={tab === "icon" && !set ? { color: colorVar(color) } : undefined}
      >
        {!loaded && <div className="px-1 py-3 text-xs text-muted-foreground">Loading…</div>}
        {loaded && visible.length === 0 && (
          <div className="px-1 py-3 text-xs text-muted-foreground">No match</div>
        )}
        {visible.flatMap((section) =>
          // Each section is cut into blocks of CHUNK_ROWS grid rows, each with
          // its own content-visibility: the browser then skips laying out the
          // blocks below the fold. One block per section would skip nothing —
          // the Icons tab is a single ~1800-cell section whose top edge is
          // always on screen.
          chunk(section.cells, GRID_COLS * CHUNK_ROWS).map((cells, c) => (
          <div
            key={`${section.name}-${c}`}
            className="[content-visibility:auto] [contain-intrinsic-size:auto_270px]"
          >
            {c === 0 && (
              <div className="px-1 pt-2 pb-1 text-[11px] font-medium text-muted-foreground">
                {section.name}
              </div>
            )}
            <div className="grid grid-cols-8 gap-0.5">
              {cells.map((cell) => {
                const i = flatIdx++;
                const isActive = i === activeIdx;
                return (
                  <button
                    key={cell.id}
                    id={cellId(i)}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    tabIndex={-1}
                    data-slot="icon-picker-cell"
                    title={cell.title}
                    onClick={() => pickAndClose(cell)}
                    className={cn(
                      "flex size-8 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent p-0 text-[19px] leading-none hover:bg-muted",
                      // Emoji carry their own colours; a lucide cell inherits
                      // the grid's tint (the chosen icon colour, above).
                      cell.node ? "text-inherit" : "text-foreground",
                      isActive && "bg-muted ring-2 ring-ring ring-inset",
                    )}
                  >
                    {set ? (
                      set.render(cell.id)
                    ) : cell.node ? (
                      <LucideGlyph node={cell.node} className="size-[18px]" />
                    ) : (
                      cell.id
                    )}
                  </button>
                );
              })}
            </div>
          </div>
          )),
        )}
      </div>
    </div>
  );
}
