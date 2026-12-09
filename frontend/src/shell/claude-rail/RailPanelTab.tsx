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
import { useLayoutEffect, useRef, useState } from "react";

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
  /** The ring's row in the rail: the room round the ring, 2–10px over and
   *  under it (`useRingRow`). */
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
function useRingRow(rail: HTMLElement | null, ringKey: string | null): Measured | null {
  const [m, setM] = useState<Measured | null>(null);
  const was = useRef<Measured | null>(null);
  const ringRef = useRef<HTMLElement | null>(null);
  const measure = useRef<() => void>(() => {});
  measure.current = () => {
    const ring = ringIn(rail, ringKey);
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
    // THE TAB TAKES THE ROOM ROUND ITS RING, NOTHING MOVES (owner,
    // 2026-12-09: "the height of it should be bigger so there is no odd
    // spacing", then "occupy available height, don't shift it"): 2px past
    // the ring (the wash's reach) at least, up to row 2's 48px (10px past)
    // at most, stopping 2px short of the seat above and below. The list's
    // first ring has nothing over it but the header rule: its tab starts
    // there, where the panel's row 2 begins.
    const seat = ring.parentElement;
    const above = seat?.previousElementSibling;
    const below = seat?.nextElementSibling;
    const headH = parseFloat(getComputedStyle(rail).getPropertyValue("--chrome-head-h"));
    const firstInList = !above && !!ring.closest(".claude-rail-chats") && Number.isFinite(headH);
    const upTo = above ? above.getBoundingClientRect().bottom + 2 : firstInList ? b.top + headH : r.top - 2;
    const downTo = below ? below.getBoundingClientRect().top - 2 : r.bottom + 2;
    const rowTop = Math.min(r.top - 2, Math.max(r.top - 10, upTo));
    const rowBottom = Math.max(r.bottom + 2, Math.min(r.bottom + 10, downTo));
    // Cut to what its scrollport shows — only while the ring itself is cut
    // (a whole first ring's tab reaches past the list's top, into the gap
    // under the header rule); none when it shows none of it.
    const port = portOf(ring, rail);
    const cut = !!port && (r.top < port.top || r.bottom > port.bottom);
    const top = Math.max(rowTop, cut ? port.top : -Infinity);
    const bottom = Math.min(rowBottom, cut ? port.bottom : Infinity);
    if (bottom <= top) {
      if (was.current) {
        was.current = null;
        setM(null);
      }
      return;
    }
    const next: Measured = {
      top: Math.round(top - b.top),
      height: Math.round(bottom - top),
      // From the rail's outer edge to the wash's right edge (9px short of
      // the ring's box on each side, `inset: -2px -9px`).
      width: Math.round(r.right + 9 - b.left),
      fill: fillBeside(rail, b, r.top + r.height / 2),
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
  }, [rail, ringKey]);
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
 *  children); none while `ringKey` is null (the panel shut, or on no chat). */
export function RailPanelTab({ rail, ringKey }: { rail: HTMLElement | null; ringKey: string | null }) {
  const m = useRingRow(rail, ringKey);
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
