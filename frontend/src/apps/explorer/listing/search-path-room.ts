// HOW MUCH OF THE PATH BAR IS EMPTY — the width the mode switcher may take in
// tabs mode (BarMenu.tsx's ModeTabs) before the path starts to truncate.
//
// The path is mostly empty: the box grows to fill the row (explorer.css,
// `.crumb-search-slot .listing-search-box`), and a resting path of a few
// segments uses a fraction of it. That unused stretch is the switcher's to
// spend, and nothing else is: the moment a wider switcher would cut the path
// (or squeeze the box under its own floor), the switcher steps down a view
// instead.
//
// "Room" is a signed number of pixels: how much wider the switcher could be
// than it is now with the whole path still showing. Negative means the path is
// already cut by that much. It is the box's spare (its crumbs' unused width,
// capped by how far the box sits above its min-width) plus any width the row
// itself leaves over — the latter is zero whenever the box is growing, and is
// what an unclaimed bar's plain `.crumbs` strip (no box) has instead.
//
// Pure arithmetic (pickModeView, rowFreeFromRects) is split from the DOM reads
// so search-path-room.test.ts can prove the ladder without a browser.

/** The switcher's three views, widest first: every segment worded, only the
 *  active one worded, and the plain dropdown. */
export type ModeView = "roomy" | "compact" | "menu";

/** How much MORE than a view's need the room must be before the switcher
 *  steps UP to it. Stepping down happens the moment a view no longer fits, so
 *  a resize that crosses one threshold flips once, not back and forth. */
export const MODE_VIEW_HYSTERESIS_PX = 8;

// Sub-pixel slop: widths are fractional and the layout rounds.
const EPSILON_PX = 0.5;

const RANK: Record<ModeView, number> = { roomy: 0, compact: 1, menu: 2 };

/**
 * The widest view whose natural width fits `available` (the switcher's current
 * width plus the row's room). A view wider than `current` must fit with
 * MODE_VIEW_HYSTERESIS_PX to spare; `current` itself, or a narrower one, only
 * has to fit. An unmeasured need (0 or less) never fits. The dropdown is the
 * floor and always "fits" — it is today's row, path truncation included.
 */
export function pickModeView(
  need: { roomy: number; compact: number },
  available: number,
  current: ModeView,
): ModeView {
  for (const view of ["roomy", "compact"] as const) {
    const n = need[view];
    if (!(n > 0)) continue;
    const margin = RANK[view] < RANK[current] ? MODE_VIEW_HYSTERESIS_PX : 0;
    if (n + margin <= available + EPSILON_PX) return view;
  }
  return "menu";
}

export interface Span {
  left: number;
  right: number;
}

/**
 * Width a flex row leaves unused: before its first item, after its last, and
 * between neighbours beyond the row's own `gap`. Read from positions rather
 * than as "width minus the items" because the free width hides in AUTO MARGINS
 * here (the slot's and the crumbs' — explorer.css), which a sum of margins
 * would count as used. A gap narrower than `gap` (a negative margin, the star's)
 * counts as zero, never as negative room.
 */
export function rowFreeFromRects(innerLeft: number, innerRight: number, gap: number, items: Span[]): number {
  if (!items.length) return Math.max(0, innerRight - innerLeft);
  const sorted = [...items].sort((a, b) => a.left - b.left);
  let free = Math.max(0, sorted[0].left - innerLeft);
  for (let i = 1; i < sorted.length; i += 1) {
    free += Math.max(0, sorted[i].left - sorted[i - 1].right - gap);
  }
  free += Math.max(0, innerRight - sorted[sorted.length - 1].right);
  return free;
}

// The row's flex items: `display: contents` wrappers (.crumb-search-slot) are
// see-through, out-of-flow and undisplayed children are not items at all.
function flexItems(el: Element, out: Element[]): Element[] {
  for (const child of Array.from(el.children)) {
    const cs = getComputedStyle(child);
    if (cs.display === "contents") flexItems(child, out);
    else if (cs.display !== "none" && cs.position !== "absolute" && cs.position !== "fixed") out.push(child);
  }
  return out;
}

function rowFree(bar: HTMLElement): number {
  const cs = getComputedStyle(bar);
  const r = bar.getBoundingClientRect();
  const innerLeft = r.left + bar.clientLeft + (parseFloat(cs.paddingLeft) || 0);
  const innerRight = innerLeft + bar.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  const items = flexItems(bar, []).map((el) => {
    const b = el.getBoundingClientRect();
    return { left: b.left, right: b.right };
  });
  return rowFreeFromRects(innerLeft, innerRight, parseFloat(cs.columnGap) || 0, items);
}

// What the crumbs strip's pieces actually occupy. The strip itself is stretched
// across the box (`.listing-search-crumbs` is inset: 0), so its own width says
// nothing about the path; its first and last pieces do — and they move together
// under the strip's tail-pinned scroll, so their distance is scroll-proof.
function crumbsContentWidth(strip: HTMLElement): number {
  const first = strip.firstElementChild;
  const last = strip.lastElementChild;
  if (!first || !last) return 0;
  const cs = getComputedStyle(strip);
  return (
    last.getBoundingClientRect().right -
    first.getBoundingClientRect().left +
    (parseFloat(cs.paddingLeft) || 0) +
    (parseFloat(cs.paddingRight) || 0)
  );
}

/**
 * The bar's room, as above, or null when there is no resting path to read —
 * the box is open or holds a query (its crumbs are not rendered), or the plain
 * strip is being edited. The caller holds its current view through those.
 */
export function measurePathRoom(bar: HTMLElement): number | null {
  if (bar.querySelector(".crumb-edit")) return null;
  const box = bar.querySelector<HTMLElement>(".crumb-search-slot .listing-search-box");
  let spare: number;
  if (box) {
    const strip = box.querySelector<HTMLElement>(".listing-search-crumbs");
    if (!strip) return null;
    const floor = parseFloat(getComputedStyle(box).minWidth) || 0;
    spare = Math.min(
      strip.getBoundingClientRect().width - crumbsContentWidth(strip),
      box.getBoundingClientRect().width - floor,
    );
  } else {
    // An unclaimed bar's strip sits at its natural width; all it can report is
    // how far it is already cut.
    const strip = bar.querySelector<HTMLElement>(".crumbs");
    if (!strip) return null;
    spare = Math.min(0, strip.clientWidth - strip.scrollWidth);
  }
  return spare + rowFree(bar);
}
