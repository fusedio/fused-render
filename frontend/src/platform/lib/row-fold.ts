// THE FOLD: WHICH ROWS OF A LONG TASK LIST ARE DRAWN IN FULL.
//
// Born in the Tasks page's List (2026-10-05, macOS 14 native windows) and
// lifted out of it (2026-12-03) when the Claude home's Recent chats turned out
// to be the same list without the fold: 281 full rows for `~/Fused`, ~7,800
// elements under a `container-type: size` box, so every layout touch anywhere
// in the home — the composer growing a line, the panel edge dragged — paid
// 25–50 ms of layout and 35–45 ms of style for rows nobody could see. Two
// lists, one mechanism: a copy of this would be a copy that drifts, and the
// rules below (what is pinned, what a placeholder is sized to, when the first
// report must render) were each paid for with a Bugbot round on #1384.
//
// Every `.tasks-node` stays in the DOM in the list's order — the peek walk,
// the end-row corner rules, the hairlines, scroll memory and the row-fit
// sample all read the list as a DOM and none of them has to change — but a
// node outside the band around the viewport renders one placeholder of its
// last measured height instead of its row (`FoldedNode`, ScheduleTaskViews).
// A hover on such a page is a style pass over everything mounted, and on
// Safari 17's engine 700 full rows cost 125 ms per pointer move; ~60 full
// rows and 640 one-element placeholders cost a tenth of that.
// `content-visibility: auto` would do this in one CSS line on engines that
// have it, and Safari 17 is not one of them (and its paint containment clips
// the count tooltip that hangs below the last ring).
//
// The band is one IntersectionObserver rooted on the SCROLLER, two viewports
// each way (REVEAL_MARGIN). Before it has reported once, the first
// REVEAL_SEED rows (from `seedStart`) are the band, so the first paint is a
// screen and a half of real rows and not a frame of placeholders.
//
// WHAT IS PINNED OPEN IS THE HOST'S CALL, except for one pin every host needs:
// the row the keyboard is on (`focusedKey`). The List adds its expanded,
// peeked and selected rows; the home adds its last-picked row. A row's
// transient state (a note under it, a confirm) goes with the row when it
// folds, which is why every row that can be mid-gesture is one of the pins.
//
// The pure half is exported so it can be proved without a browser
// (row-fold.test.ts); the hook owns the observer, the registry and the
// measurements.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type RefObject,
} from "react";

/** How many rows the first paint draws in full before the observer has said
 *  which are in view — a screen and a half of closed rows, starting a little
 *  above where the restored scroll offset lands (`REVEAL_SEED_ABOVE`). The
 *  rest paint as placeholders and are revealed by the observer's first
 *  report, which lands before the next frame.
 *
 *  It is also the home list's threshold: a list no longer than one seed is
 *  drawn in full from first paint to last, so folding it would buy nothing
 *  and an observer over it would be overhead for its own sake. */
export const REVEAL_SEED = 40;
export const REVEAL_SEED_ABOVE = 8;
/** A closed row's height before any has been measured, for turning the
 *  restored scroll offset into a row index. An estimate, used once: the
 *  observer's first report replaces it. */
export const REVEAL_ROW_GUESS_PX = 38;
/** How far past the viewport a row is still drawn in full: two viewports each
 *  way, so a wheel fling of ordinary speed never shows a placeholder and a
 *  row the reader is about to reach is already there. */
export const REVEAL_MARGIN = "200% 0px";

/** The first row of the seed band for a scroller that is about to sit at
 *  `scrollTop` — centred, by estimate, on the row the offset lands on, and a
 *  few rows above it. 0 for a list that opens at the top. */
export function seedStart(scrollTop: number): number {
  return Math.max(0, Math.floor(scrollTop / REVEAL_ROW_GUESS_PX) - REVEAL_SEED_ABOVE);
}

/**
 * Is the row at `ix` (React key `key`) outside the band? Before the observer's
 * first report the band is the seed's index range; after it, the set the
 * observer has reported in view. The host's pins come on top of this.
 */
export function outOfBand(
  observed: boolean,
  revealed: ReadonlySet<string>,
  key: string,
  ix: number,
  seedFrom: number,
): boolean {
  return observed
    ? !revealed.has(key)
    : ix < seedFrom || ix >= seedFrom + REVEAL_SEED;
}

/**
 * One observer report folded into the revealed set. Returns `cur` itself when
 * nothing moved, so React bails out of the render — EXCEPT on the first
 * report, which always returns a fresh Set (Bugbot, #1384): `observed` is a
 * ref, so flipping it is invisible to React, and a first report that happened
 * to match the set already held would bail out and leave the seed paint on
 * screen for good.
 */
export function nextRevealed(
  cur: ReadonlySet<string>,
  came: readonly string[],
  went: readonly string[],
  first: boolean,
): ReadonlySet<string> {
  let next: Set<string> | null = first ? new Set(cur) : null;
  for (const key of came) {
    if (cur.has(key)) continue;
    next ??= new Set(cur);
    next.add(key);
  }
  for (const key of went) {
    if (!cur.has(key)) continue;
    next ??= new Set(cur);
    next.delete(key);
  }
  return next ?? cur;
}

/**
 * THE BOX THAT SCROLLS A BORROWED LIST: the nearest ancestor whose vertical
 * overflow scrolls, or null for "the viewport" (an IntersectionObserver's own
 * meaning of a null root).
 *
 * Found rather than handed in because the home's list is mounted by more than
 * one host — the Claude landing (`.c-home-scroll`), the New task card's
 * landing lists — and each owns a different scroller several components
 * above `Lists`; a ref threaded down through all of them would be a prop every
 * host has to remember for a list that can find its own. Asked once, when the
 * observer is built, not per scroll.
 */
export function scrollerOf(
  el: Element,
  styleOf: (el: Element) => { overflowY: string } = (e) => getComputedStyle(e),
): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = styleOf(p).overflowY;
    if (y === "auto" || y === "scroll" || y === "overlay") return p;
  }
  return null;
}

/**
 * THE KEYBOARD'S NEXT ROW over a list some of whose rows are placeholders.
 *
 * `stops` are the indexes of the rows that HAVE a tab stop, in list order — a
 * row with nowhere to go is inert and the walk passes it by, exactly as the
 * old document-order query over the drawn tab stops did. That query cannot be
 * asked of a folded row (a placeholder has no tab stop until it is drawn), so
 * the host answers from the rows' DATA instead, and this is the arithmetic:
 * one step down or up from `at`, wrapping at either end. Null when `at` is not
 * a stop or there is nowhere else to go — the cases the old walk left to the
 * browser without a `preventDefault`.
 */
export function nextStop(stops: readonly number[], at: number, down: boolean): number | null {
  const from = stops.indexOf(at);
  if (from < 0 || stops.length < 2) return null;
  return stops[(from + (down ? 1 : stops.length - 1)) % stops.length] ?? null;
}

export interface RowFold {
  /** Has the observer reported at least once? Before it has, the seed range is
   *  the band. Read at render, like the ref it mirrors. */
  observed: boolean;
  /** The row the keyboard is on — pinned open (see `folds`). */
  focusedKey: string | null;
  /** A row's `.tasks-node` arriving (or leaving, with null) — the registry the
   *  observer and the focus tracking read. Identity-stable for the life of the
   *  host, so a memoised row is not re-rendered for it. */
  onNode: (key: string, el: HTMLDivElement | null) => void;
  /** Out of the band and not the focused row. The host adds its own pins. */
  folds: (key: string, ix: number, seedFrom: number) => boolean;
  /** What a folded node is sized to, or null for "never measured". */
  heightOf: (key: string) => number | null;
  /** The list's focus handlers, which keep `focusedKey` current. */
  onFocus: (e: FocusEvent<HTMLElement>) => void;
  onBlur: (e: FocusEvent<HTMLElement>) => void;
  /** Pin a row open BEFORE focus reaches it — the keyboard walk onto a row
   *  that is still a placeholder. The pin is the same one focus sets, so the
   *  focus event that follows changes nothing. */
  pin: (key: string) => void;
  /** The registered node for a row, for focusing it once it is drawn. */
  nodeOf: (key: string) => Element | undefined;
  /** …and the other way: which row a node is. */
  keyOf: (el: Element) => string | undefined;
}

/**
 * The fold's band for one list.
 *
 * `listRef` is the element the list's focus handlers are bound on (and the
 * scroller itself on the Tasks page). The observer is rebuilt whenever `live`
 * changes, and only exists while it is truthy: the List passes "has rows"
 * because its scroller mounts with the first row and unmounts with the last;
 * the home passes its list ELEMENT, because a tab switch unmounts and remounts
 * that element under the same rows. `rootOf` turns the list element into the
 * observer's root (default: the element itself — the List IS its scroller).
 */
export function useRowFold(
  listRef: RefObject<HTMLElement | null>,
  live: unknown,
  rootOf?: (list: HTMLElement) => Element | null,
  /** Place a row the observer has never reported by its index instead of
   *  folding it (`known`, below). The Tasks List with `task_search_enabled`
   *  on (D1608); every other list folds it, as before. */
  placeUnseen = false,
): RowFold {
  // KEYED BY THE ROW'S REACT KEY, NOT `task.key` (Bugbot, #1384): the List's
  // `rowKeys` stay on the task's number through the `pending:<entry>` →
  // session-id handoff so the row does not remount, and a fold keyed on the
  // name would have folded that row for a frame at the exact moment
  // `taskListKeys` was added to stop it blinking.
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(() => new Set());
  const observed = useRef(false);
  // The registry both the observer and the focus tracking read: which node
  // element is which task, and back.
  const nodesByEl = useRef(new Map<Element, string>());
  const elsByKey = useRef(new Map<string, Element>());
  // What a folded node is sized to: the height its row had when it left the
  // band (`clientHeight`, so the hairline the stylesheet adds between nodes is
  // not counted twice), or the closed-row height read off the first closed row
  // seen, for a row that has never been drawn. Measured, never typed: the row
  // is a flex line centred on the ring slot, so its height is the tallest
  // child's, not line-height plus padding — and Safari has no scroll anchoring
  // to hide a two-pixel guess when rows above the viewport reveal.
  const heights = useRef(new Map<string, number>());
  const closedHeight = useRef<number | null>(null);
  const io = useRef<IntersectionObserver | null>(null);
  // THE ROW THE KEYBOARD IS ON, pinned open: a focused row that folded would
  // blur to the document and the next Tab would start from the top of the
  // page. Set from the list's own focus events, so no row has to report.
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  // Every row the observer has reported, either way. A row it has NEVER
  // reported — one a new filter answer just put in the list — is placed by
  // its index from where the list is scrolled, like the first paint's seed,
  // rather than folded: folded, a whole new result list painted as
  // placeholders for the frame before the observer's report (the Tasks
  // search's "0 rows for 20 ms" when its answer landed).
  const known = useRef(new Set<string>());

  const onNode = useCallback((key: string, el: HTMLDivElement | null) => {
    const prev = elsByKey.current.get(key);
    if (prev && prev !== el) {
      nodesByEl.current.delete(prev);
      io.current?.unobserve(prev);
    }
    if (el) {
      nodesByEl.current.set(el, key);
      elsByKey.current.set(key, el);
      io.current?.observe(el);
    } else {
      elsByKey.current.delete(key);
    }
  }, []);

  // `rootOf` is read when the observer is built and at no other time, so it
  // is held rather than listed as a dependency: a host handing a fresh arrow
  // each render must not rebuild the observer for it.
  const rootOfRef = useRef(rootOf);
  rootOfRef.current = rootOf;

  useEffect(() => {
    const list = listRef.current;
    if (!live || !list || typeof IntersectionObserver === "undefined") return;
    const find = rootOfRef.current;
    const root = find ? find(list) : list;
    const obs = new IntersectionObserver(
      (entries) => {
        const first = !observed.current;
        observed.current = true;
        const came: string[] = [];
        const went: string[] = [];
        // THE LAST WORD PER ROW (CodeRabbit, #2650): the observer queues every
        // crossing, so a row that left and came back before this ran is in
        // the batch twice — and read entry by entry it was both "came" and
        // "went", which folds a row that is on screen. Its final entry is
        // where it is now.
        const last = new Map<Element, IntersectionObserverEntry>();
        for (const entry of entries) last.set(entry.target, entry);
        for (const entry of last.values()) {
          const el = entry.target as HTMLElement;
          const key = nodesByEl.current.get(el);
          if (!key) continue;
          known.current.add(key);
          const full = !el.classList.contains("is-folded");
          if (entry.isIntersecting) {
            came.push(key);
            // A closed row in full — its row and nothing under it — is the
            // closed-row height every never-drawn placeholder is sized to.
            if (closedHeight.current === null && full && el.childElementCount === 1) {
              closedHeight.current = el.clientHeight;
            }
          } else {
            // NOT A ZERO (2026-12-03): a list whose host is hidden with
            // `display: none` — a pane kept mounted behind another — reports
            // every row leaving at once, each measuring 0. Kept, that 0 would
            // be the height the row came back as, and the list would reopen
            // as a column of collapsed placeholders re-measuring themselves
            // frame by frame. The last real measurement stands instead.
            if (full && el.clientHeight > 0) heights.current.set(key, el.clientHeight);
            went.push(key);
          }
        }
        if (!first && !came.length && !went.length) return;
        setRevealed((cur) => nextRevealed(cur, came, went, first));
      },
      { root, rootMargin: REVEAL_MARGIN },
    );
    io.current = obs;
    for (const el of nodesByEl.current.keys()) obs.observe(el);
    return () => {
      obs.disconnect();
      io.current = null;
      // The scroller is going; when it comes back (a stale empty, see the
      // List's `staleEmptied`, a filter that emptied and refilled, or the
      // home's Recent tab shown again) the seed applies again until the new
      // observer speaks — over a cleared set, so the new observer's report is
      // news and not a repeat (Bugbot, #1384).
      observed.current = false;
      known.current = new Set();
      setRevealed(new Set());
    };
    // `listRef` is a ref and `rootOf` is held above; `live` is the whole
    // lifecycle (see the hook's note).
  }, [live]);

  return {
    observed: observed.current,
    focusedKey,
    onNode,
    folds: (key, ix, seedFrom) => {
      if (focusedKey === key) return false;
      if (placeUnseen && observed.current && !known.current.has(key)) {
        const list = listRef.current;
        const root = list ? (rootOfRef.current ? rootOfRef.current(list) : list) : null;
        const top = root ? root.scrollTop : typeof window !== "undefined" ? window.scrollY : 0;
        return outOfBand(false, revealed, key, ix, seedStart(top));
      }
      return outOfBand(observed.current, revealed, key, ix, seedFrom);
    },
    heightOf: (key) => heights.current.get(key) ?? closedHeight.current,
    // Which node the focus is in, resolved through the registry, and cleared
    // when focus leaves the list.
    onFocus: (e) => {
      const node = (e.target as HTMLElement).closest(".tasks-node");
      setFocusedKey(node ? nodesByEl.current.get(node) ?? null : null);
    },
    onBlur: (e) => {
      const to = e.relatedTarget as Node | null;
      if (!to || !listRef.current?.contains(to)) setFocusedKey(null);
    },
    pin: setFocusedKey,
    nodeOf: (key) => elsByKey.current.get(key),
    keyOf: (el) => nodesByEl.current.get(el),
  };
}
