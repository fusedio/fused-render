// THE PANEL'S CHAT RING AS A TAB OF THE PANEL (owner, 2026-12-07: "if the
// chat is active on the rail side, it should have a border … just bg change
// is not prominent enough", then: "we had a custom css for expanded sidebar
// where the chat and the task item [join] so it looks like from rail the chat
// opens"; the side panel half of #2560's attached windows, always on).
//
// While the workspace's side panel is OPEN on a task's chat, that task's ring
// sits in a tab: filled with the background of what stands beside it at that
// row (the panel chat's), edged over, round and under the ring, and open on
// its left, where it covers the rail's left border. The panel's background
// runs on into the ring's row, so panel and ring read as one shape.
//
// The tab is drawn INSIDE the rail, first among its children, so the ring
// paints over it (a ring is positioned, the tab earlier in tree order) and
// keeps every hover and press. The ring's own wash steps aside while it is
// the tab (`data-attached`, claude-rail.css).
//
// A RAIL ON THE LEFT HAS NO PANEL TAB (platform/lib rail-side; the "Tasks on
// the left" preference): its panel stands across the window, on the right
// edge, so there is no shape for ring and panel to make together — and that
// rail drives no panel (rail-panel.ts `railDrives`), so ClaudeRail hands this
// no ring.
//
// …AND THE COUNT ITEM'S LIST, the same tab (owner, 2026-12-11: the 9+ list
// "floats with a gap left of the rail and no connector" — make it look like
// part of the rail): while its list stands flush against the rail
// (ClaudeRail `moreBox`), the count item sits in this tab in the list's own
// ground (`fill`), so list and item read as one shape, as panel and ring do.
// On a rail on the left that list stands to the rail's RIGHT, so the count
// item's tab is the mirror's — open on its right, from the item's wash to the
// rail's right edge (workspace.css `#sidebar .sidebar-rail-seat
// .claude-rail-attach-tab`).
//
// …AND EVERY WINDOW OF A RAIL ON THE LEFT THAT STANDS AGAINST IT (D1645;
// owner, 2026-12-13: "have the C section thing i had when we had the right
// sidebar that attached it to expanded sidebar — so like for floating windows
// as well, but when they pin they don't have C section"): a task's window, a
// favourite's, a bot's each stand flush against the bar (rail-peek-lib
// `railGap`) and their item wears this tab in the window's ground; a pinned
// window stands where the reader put it and wears none. The + and Settings,
// which are not this rail's items, draw the same shape in CSS (workspace.css
// "THE DOOR'S TAB").
import { useLayoutEffect, useRef, useState } from "react";
import { railOnLeft } from "@platform/lib/rail-side";

/** The ring of `key` in `rail`: the list's ring first, else the favourites'
 *  (the same chat can stand in both). */
export function ringIn(rail: HTMLElement | null, key: string | null): HTMLElement | null {
  if (!rail || !key) return null;
  const sel = `a.claude-rail-chat[data-task-key="${CSS.escape(key)}"]`;
  return rail.querySelector<HTMLElement>(`.claude-rail-chats ${sel}`) ?? rail.querySelector<HTMLElement>(sel);
}

/** The background of what stands just left of the rail at height `y`: the
 *  first painted background up from the element there. Null when nothing
 *  paints one (the tab keeps its default, the rail's own).
 *  …READ IN THE PANEL'S OWN HEIGHT: the rail's foot runs down over the
 *  status bar and an open terminal drawer, which stop at its edge, so a
 *  favourite ring there would take their fill (Bugbot on #2764). */
function fillBeside(rail: HTMLElement, box: DOMRect, y: number): string | null {
  const panel = rail.parentElement?.querySelector<HTMLElement>(":scope > .ws-panel");
  if (panel) {
    const p = panel.getBoundingClientRect();
    if (p.height > 2) y = Math.min(Math.max(y, p.top + 1), p.bottom - 1);
  }
  let el = document.elementFromPoint(box.left - 3, y);
  while (el) {
    const bg = getComputedStyle(el).backgroundColor;
    if (bg && bg !== "transparent" && !/^rgba\(.*,\s*0\)$/.test(bg)) return bg;
    el = el.parentElement;
  }
  return null;
}

/** The box `ring` is seen through: the nearest scrolling box between it and
 *  the rail (the list's, the favourites'), else none. The tab stands in the
 *  rail, outside that box's clip, so it clips itself to it (Bugbot on
 *  #2764: a ring scrolled under the clip left its tab over the + and the
 *  other section). */
function portOf(ring: HTMLElement, rail: HTMLElement): DOMRect | null {
  for (let el = ring.parentElement; el && el !== rail; el = el.parentElement) {
    if (getComputedStyle(el).overflowY !== "visible") return el.getBoundingClientRect();
  }
  return null;
}

interface Measured {
  /** The ring's row in the rail: 2px over and under the ring (its wash's
   *  box, `.claude-rail-chat::after`). */
  top: number;
  height: number;
  width: number;
  fill: string | null;
}

function same(a: Measured | null, b: Measured): boolean {
  return !!a && a.top === b.top && a.height === b.height && a.width === b.width && a.fill === b.fill;
}

/** Where the ring of `ringKey` stands in `rail`, and that ring marked
 *  `data-attached` meanwhile. The ring is found AFTER the commit, never in
 *  render (a ring that arrives in the same update as its key is not in the
 *  DOM yet; #2560's CodeRabbit fix): on any scroll (the list scrolls its
 *  rings), any resize, two frames after the key lands (the panel beside it
 *  has painted), and after every render of the rail; set only when moved. */
function useRingRow(
  rail: HTMLElement | null,
  ringKey: string | null,
  selector?: string,
  fixedFill?: string,
  beside?: string,
): Measured | null {
  const [m, setM] = useState<Measured | null>(null);
  const was = useRef<Measured | null>(null);
  const ringRef = useRef<HTMLElement | null>(null);
  const measure = useRef<() => void>(() => {});
  measure.current = () => {
    const ring = selector ? (ringKey ? (rail?.querySelector<HTMLElement>(selector) ?? null) : null) : ringIn(rail, ringKey);
    if (ring !== ringRef.current) {
      ringRef.current?.removeAttribute("data-attached");
      ring?.setAttribute("data-attached", "");
      ringRef.current = ring;
    }
    if (!ring || !rail) {
      if (was.current) {
        was.current = null;
        setM(null);
      }
      return;
    }
    const r = ring.getBoundingClientRect();
    const b = rail.getBoundingClientRect();
    // The ring's row, cut to what its scrollport shows; none when it shows
    // none of it.
    const port = portOf(ring, rail);
    // A RAIL ON THE LEFT: the item's own 30px seat, no more (D1645) — its
    // windows hang from the seat's top or stand on its bottom (rail-peek-lib
    // `peekPlacement`), so the tab's edge is the window's there, one line.
    const over = railOnLeft() ? 0 : 2;
    // …AND ONLY ALONG THE WINDOW'S OWN EDGE (`beside`; Bugbot on #2918): a
    // window stands at its section's height, not always its item's (window
    // A at the list's top, a favourite's or bot's on the rail's foot), so an
    // item past its window's top or bottom wears no tab, or the part of one
    // the window reaches. No window found yet: no tab.
    const win = beside ? (document.querySelector<HTMLElement>(beside)?.getBoundingClientRect() ?? null) : null;
    const top = Math.max(r.top - over, port ? port.top : -Infinity, win ? win.top : -Infinity);
    const bottom = Math.min(r.bottom + over, port ? port.bottom : Infinity, win ? win.bottom : Infinity);
    if (bottom <= top || (beside && !win)) {
      if (was.current) {
        was.current = null;
        setM(null);
      }
      return;
    }
    const next: Measured = {
      top: Math.round(top - b.top),
      height: Math.round(bottom - top),
      // From the rail's outer edge to the wash's far edge (9px short of
      // the ring's box on each side, `inset: -2px -9px`): its right edge
      // from the rail's left one, or the mirror's (a rail on the left — only
      // the count item's tab stands there: its box runs over the left bar's
      // line, workspace.css "ITS BOX RUNS TO THE BAR'S OUTER EDGE").
      width: Math.round(railOnLeft() ? b.right - (r.left - 9) : r.right + 9 - b.left),
      fill: fixedFill ?? fillBeside(rail, b, r.top + r.height / 2),
    };
    if (same(was.current, next)) return;
    was.current = next;
    setM(next);
  };
  useLayoutEffect(() => {
    if (!rail || !ringKey) return;
    const run = () => measure.current();
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(run);
    });
    window.addEventListener("scroll", run, { capture: true, passive: true });
    window.addEventListener("resize", run);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(run);
    ro?.observe(rail);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", run, { capture: true });
      window.removeEventListener("resize", run);
      ro?.disconnect();
    };
  }, [rail, ringKey, selector, beside]);
  // The rail re-rendered: the ring may have come, gone or moved (a re-sort).
  useLayoutEffect(() => measure.current());
  // Unmounted: the mark goes with it.
  useLayoutEffect(
    () => () => {
      ringRef.current?.removeAttribute("data-attached");
      ringRef.current = null;
    },
    [],
  );
  return ringKey ? m : null;
}

/** THE TAB, in the rail (ClaudeRail draws it first among the rail's
 *  children); none while `ringKey` is null (the panel shut, or on no chat).
 *  `selector`: the seat is that element of the rail rather than a task's
 *  ring (the count item); `fill`: its ground as given, not read beside it;
 *  `beside`: the window it joins (a selector in the document), whose top and
 *  bottom bound the tab. */
export function RailPanelTab({
  rail,
  ringKey,
  selector,
  fill,
  beside,
}: {
  rail: HTMLElement | null;
  ringKey: string | null;
  selector?: string;
  fill?: string;
  beside?: string;
}) {
  const m = useRingRow(rail, ringKey, selector, fill, beside);
  if (!m) return null;
  return (
    <span
      className="claude-rail-attach-tab"
      aria-hidden="true"
      style={{
        top: m.top,
        height: m.height,
        width: m.width,
        ...(m.fill ? { background: m.fill } : {}),
      }}
    />
  );
}
