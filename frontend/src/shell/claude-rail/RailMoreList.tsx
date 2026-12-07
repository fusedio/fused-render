// THE COUNT ITEM'S LIST (owner, 2026-12-07: "+3 it shows a small list like we
// have in tooltip … instead of projects filtered … on click it opens chat in
// expanded sidebar"). A workspace rail's section past its slots ends in a count
// item (claude-rail-lib `capSections`); the tasks it does not draw are listed
// here, beside it, with the rail ring's hover row's facts (hints.ts
// `renderRowHint`: the place pill, the title, the message count, the time) —
// in a plain list, not the hover row's dress (owner, 2026-12-07: "can UI be
// not tooltip kind just same elements … normal list view"): the rail
// window's card, the Tasks list's rows, hairlines between them, the columns
// lined up.
// A row's press opens that chat in the right panel (ClaudeRail `pickMore`).
//
// It was a door to the Tasks page on its Project view, filtered to the
// section's folders (PR #2557): a whole page for three rows.
//
// ONE LINE A ROW: unlike the hover row, whose one title wraps, a list of them
// keeps each to a line — the title is the row's slack and ends in an ellipsis
// (its whole words then in the app's own hint, left of the row — never the
// browser's late `title`), the pill keeps `.place-tag`'s 120px
// cap, the count and the time never shrink. Past the window's height the list
// scrolls inside its own box.
//
// WHERE: as the hover row stands — left of the rail's column, a gap of 8
// (hints.ts `placeBeside`) — its first row level with the count item, pushed
// up as far as the window's bottom edge asks, never past its top.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";

/** One hidden task, in the hover row's words. */
export interface MoreListItem {
  key: string;
  title: string;
  /** The task's folder or canvas (claude-rail-lib `placeLabel`); "" none. */
  place: string;
  /** Its message count, "" when none. */
  count: string;
  /** Its time, "" when none (a draft). */
  when: string;
}

/** The window's edge the list keeps clear of, and its gap from the rail —
 *  the hover row's (hints.ts `EDGE`, `placeBeside`). */
const EDGE = 8;
const GAP = 8;
/** The list's own cap: past it, it scrolls. */
const MAX_HEIGHT = 420;
const MAX_WIDTH = 420;
/** Half a row (claude-rail.css `.claude-rail-more-row`, 36px): where the
 *  first row's middle is. */
const FIRST_ROW_MID = 18;

/** The message glyph the count wears (hints.ts `ROW_COUNT_ICON`, the Tasks
 *  list's bubble). */
function CountIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}

/** Where the list stands, for an anchor and the list's own size. */
export function moreListBox(
  anchor: { top: number; height: number },
  edgeLeft: number,
  size: { height: number },
  view: { width: number; height: number },
): { top: number; right: number; maxWidth: number; maxHeight: number } {
  const maxHeight = Math.max(0, Math.min(MAX_HEIGHT, view.height - 2 * EDGE));
  const h = Math.min(size.height, maxHeight);
  const want = anchor.top + anchor.height / 2 - FIRST_ROW_MID;
  const top = Math.max(EDGE, Math.min(want, view.height - EDGE - h));
  return {
    top: Math.round(top),
    right: Math.round(view.width - edgeLeft + GAP),
    maxWidth: Math.max(160, Math.min(MAX_WIDTH, Math.round(edgeLeft - GAP - EDGE))),
    maxHeight,
  };
}

export default function RailMoreList({
  id,
  anchor,
  label,
  items,
  focusFirst,
  onPick,
  onPointerEnter,
  onPointerLeave,
  onClose,
}: {
  id: string;
  /** The count item it stands beside. */
  anchor: HTMLElement;
  label: string;
  items: readonly MoreListItem[];
  /** Opened from the keyboard: its first row takes the focus. */
  focusFirst: boolean;
  onPick: (key: string) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  /** `refocus`: give the keyboard back to the count item (Escape, Tab out). */
  onClose: (refocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  // What the rows say, as one value: the rail hands a new array each render
  // (every pulse), the measures below need to run only when this moves.
  const rowsSig = items.map((i) => `${i.key}\u0000${i.title}\u0000${i.place}\u0000${i.count}\u0000${i.when}`).join("\u0001");
  const [box, setBox] = useState<ReturnType<typeof moreListBox> | null>(null);

  // Measured before the paint, on every render (the rail re-renders when its
  // items move — a count item a seat lower keeps its element and its rows)
  // and on a resize: drawn hidden first (no box yet), so it never shows where
  // it does not stand. A box that did not move sets nothing.
  useLayoutEffect(() => {
    const place = () => {
      const el = ref.current;
      if (!el || !anchor.isConnected) return;
      const r = anchor.getBoundingClientRect();
      const edge = (anchor.closest("[data-hint-edge]") ?? anchor).getBoundingClientRect().left;
      const next = moreListBox(r, edge, { height: el.scrollHeight }, { width: window.innerWidth, height: window.innerHeight });
      setBox((was) =>
        was && was.top === next.top && was.right === next.right && was.maxWidth === next.maxWidth && was.maxHeight === next.maxHeight
          ? was
          : next,
      );
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  });

  // A CUT TITLE SAYS ITSELF WHOLE in the app's hint (platform/lib/hints),
  // beside the row; a title that fits says nothing more.
  useLayoutEffect(() => {
    if (!box) return;
    for (const row of Array.from(ref.current?.querySelectorAll<HTMLElement>("[role='menuitem']") ?? [])) {
      const t = row.querySelector<HTMLElement>(".claude-rail-more-title");
      if (t && t.scrollWidth > t.clientWidth + 1) {
        row.setAttribute("data-hint", t.textContent ?? "");
        row.setAttribute("data-hint-side", "left");
      } else {
        row.removeAttribute("data-hint");
        row.removeAttribute("data-hint-side");
      }
    }
  }, [box, rowsSig]);

  // FROM THE KEYBOARD, THE FIRST ROW (once it stands).
  const focused = useRef(false);
  useEffect(() => {
    if (!focusFirst || !box || focused.current) return;
    focused.current = true;
    ref.current?.querySelector<HTMLButtonElement>("[role='menuitem']")?.focus();
  }, [focusFirst, box]);

  // ITS COUNT ITEM MOVED (the rail's list, or anything holding it, scrolled):
  // it goes — it would stand beside nothing. A scroll elsewhere (a chat
  // following its reply, its own rows) leaves it be.
  useEffect(() => {
    const onScroll = (e: Event) => {
      const at = e.target as Node | Document | null;
      if (!at) return;
      if (at !== document && !(typeof (at as Node).contains === "function" && (at as Node).contains(anchor))) return;
      onClose(false);
    };
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [anchor, onClose]);

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const rows = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']") ?? []);
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => {
      e.preventDefault();
      rows[(i + rows.length) % rows.length]?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at < 0 ? rows.length - 1 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(rows.length - 1);
    else if (e.key === "Escape" || e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    } else if (e.key === "Tab") {
      e.preventDefault();
      onClose(true);
    }
  };

  return createPortal(
    <div
      ref={ref}
      id={id}
      role="menu"
      aria-label={label}
      className="claude-rail-more-list"
      style={
        box
          ? { top: box.top, right: box.right, maxWidth: box.maxWidth, minWidth: Math.min(200, box.maxWidth), maxHeight: box.maxHeight }
          : { top: 0, right: 0, visibility: "hidden" }
      }
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onKeyDown={onKey}
    >
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className="claude-rail-more-row"
          data-task-key={it.key}
          onClick={() => onPick(it.key)}
        >
          {/* Every row draws all four cells, empty or not: the columns line
              up down the list (claude-rail.css, a subgrid). */}
          <span className="claude-rail-more-place">{it.place ? <span className="place-tag">{it.place}</span> : null}</span>
          <span className="claude-rail-more-title">{it.title}</span>
          <span className="tasks-row-msgs">
            {it.count ? (
              <>
                {it.count}
                <CountIcon />
              </>
            ) : null}
          </span>
          <span className="tasks-row-time">{it.when}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
