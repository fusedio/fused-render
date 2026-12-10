// THE LIST ROW'S META, DROPPED RIGHT-TO-LEFT WHEN THERE IS NO ROOM FOR IT.
//
// A task row is a title that shrinks and a right-hand cluster that does not:
// the age, the message count, the folder chip and the Draft chip are all
// `nowrap` and `flex: 0 0 auto`, so once the title has ellipsised to nothing
// the row simply gets wider than the list — and the list grows a horizontal
// scrollbar, which design-principles §0 forbids outright. It was invisible
// until the side peek gave the frame a reason to be narrow (Akshil, 2026-09-13:
// scrollWidth 533 against clientWidth 504, with the bar under the rows).
//
// MEASURED, NEVER A BREAKPOINT — the rule this app already follows for the
// chat's control strip and its composer row (apps/claude/ui/fit.ts, useFitStrip
// .ts, and the reasons stated at length there). A width is not a proxy for a
// collision: the folder chip carries a folder NAME, the age carries words, and
// a number that fits one workspace's rows clips the next one's.
//
// ── WHY THE NEED IS RECONSTRUCTED RATHER THAN RE-MEASURED ───────────────────
//
// The obvious loop — hide something, look again, hide more — oscillates: the
// row fits *because* something is hidden, so the next measurement says there is
// room, so it comes back, so the row overflows again. `useFitStrip` solves this
// by measuring the natural width once and comparing against a constant; this
// does the same thing from the other end. Each droppable item's own width is
// remembered the last time it was on screen, so the NATURAL need is always
// recoverable from what is rendered now:
//
//     natural = (what the rows need at this level) + (what is hidden costs)
//
// The verdict is then a pure function of two numbers and a list of costs, with
// no feedback into the thing it measures.
//
// The pure half is here so it can be proved without a browser (row-fit.test.ts);
// the hook underneath owns the ResizeObserver and the cache.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

/**
 * THE ORDER THE WIDTH IS SPENT IN, right to left across the row's meta cluster
 * (design.md, Round 3). The age goes first — it is the one fact the row's own
 * tooltip repeats in full — then the message count, then the folder chip, and
 * the Draft chip last, because it is the rarest and the only one of the four
 * that says something is UNSENT. The title ellipsises throughout and is never
 * dropped: it is the row.
 */
export const ROW_DROPS = ["age", "count", "project", "draft"] as const;
export type RowDrop = (typeof ROW_DROPS)[number];

/** Which element each drop is, by class. One place, read by the hook's
 *  measurement and by the stylesheet's rules (styles/tasks.css). */
export const ROW_DROP_SELECTOR: Record<RowDrop, string> = {
  age: ".tasks-row-time",
  count: ".tasks-row-msgs",
  // The folder chip and the Draft chip share one wrapper class
  // (`.schedule-tv-id-shield` — the band that keeps a small pill's hover wash
  // off the row's stretched link), so they are told apart by the pill INSIDE
  // it. `:has()` rather than a new class on either: the wrapper is one
  // component's, used by both, and giving it a second name per caller would be
  // a distinction that exists only for this file.
  //
  // NEVER ON THE A/B ROW (owner, 2026-11-16: "it hides folder tag why, don't
  // hide that"): there the rung keeps its number and folds nothing — measured
  // as costing nothing, so the ladder does not spend a level on it — and the
  // title gives instead. The stylesheet's rule carries the same guard.
  project: ".tasks-row:not(.tasks-row--ab) .schedule-tv-id-shield:has(.schedule-tv-id)",
  draft: ".schedule-tv-id-shield:has(.tasks-draft-pill), .tasks-row .tasks-draft-pill",
};

/**
 * NO TOLERATED OVERFLOW — and this is where this ladder parts company with
 * `useFitStrip`'s, which spends a few pixels on the fold so a strip sitting a
 * fraction inside its own boundary does not flip on every jitter of a drag.
 *
 * That band is affordable there because the row it guards CLIPS: a couple of
 * pixels over is a couple of pixels nobody sees. Here the toolbar deliberately
 * does not clip (a hidden control is the defect this whole ladder exists to
 * prevent), so tolerated overflow is overflow the reader can see — measured at
 * 2px past the edge, with the New task button's border poking out of the row.
 *
 * Kept as a named constant at zero rather than deleted: what stops this
 * oscillating is the fixed point (`naturalNeed` reconstructs the same need from
 * any level, so the verdict is a function of the width alone), not a band, and
 * the next reader deserves to be told that in the place they would come looking
 * for the band.
 */
export const FIT_HYSTERESIS = 0;

/**
 * The width a shrinkable text seat is charged however long its words are.
 *
 * A task title ellipsises and has `min-width: 0`, so on its own it can never
 * make a row overflow — which means it must not be what decides that one has.
 * What it IS worth is a floor: below about this much a title is one word and an
 * ellipsis, and only THEN are the marks at the row's other end worth giving up.
 *
 * DELIBERATELY LOW — the spec's order of loss is age → count → project → draft,
 * with "title ellipsises last" (design.md, Round 3), and the floor is what
 * decides how much title has to go before a mark does. At 140 a row whose title
 * had room was charged 140 whatever it was showing, and three marks came off a
 * list that still had 47px of slack in its tightest row (measured at frame 558,
 * 2026-09-13). 72 is about one word and an ellipsis: enough to tell two rows
 * apart, little enough that the marks outlive it.
 */
export const FIT_TEXT_FLOOR = 72;

/**
 * How many of `ROW_DROPS` to hide: 0 keeps every mark, 4 keeps none.
 *
 * `costs[i]` is what dropping `ROW_DROPS[i]` gives back — its own width plus
 * the gap it was charged. Missing or zero costs are skipped rather than
 * treated as progress, so a row that has no Draft chip cannot spend a level on
 * it and arrive at "still too wide, and nothing left to drop".
 */
export function pickRowLevel(
  available: number,
  natural: number,
  costs: readonly number[],
): number {
  if (!(available > 0)) return 0;
  let need = natural;
  let lastUseful = -1;
  for (let level = 0; level < costs.length; level += 1) {
    if (need <= available + FIT_HYSTERESIS) return level;
    const cost = costs[level] ?? 0;
    if (cost > 0) lastUseful = level;
    need -= cost;
  }
  // Out of room and out of marks. The answer is the level that hides everything
  // there is to hide — NOT `costs.length`, because a list with no Draft chips
  // anywhere would otherwise sit one level past the last thing it can spend,
  // which is a state that says "and the draft is folded too" about nothing.
  return lastUseful + 1;
}

/**
 * THE SMALLEST LEVEL WHOSE MEASURED NEED ACTUALLY FITS.
 *
 * `needAt[L]` is `rowNeed` as it was OBSERVED while the row was rendered at
 * level L — not a reconstruction. That is the whole difference, and it is what
 * makes this a fixed point: the answer for a level no longer depends on which
 * level the row happens to be in when the question is asked.
 *
 * ── WHY THE RECONSTRUCTION HAD TO GO ────────────────────────────────────────
 *
 * `naturalNeed` rebuilt level 0's need by adding back a per-rung COST, and each
 * cost was measured as the width of the thing the rung hides. For the list rows
 * that is honest — a folded chip is a chip that is gone. For the TOOLBAR it is
 * not: folding rung 0 hides four label spans (147px measured) *and* takes 8px
 * of horizontal padding off each of the four view buttons, so the seat actually
 * gives back 219px. The reconstruction was 72px short at every folded level,
 * which meant `pickRowLevel` said "level 1" while the row was at 0 and "level
 * 0" while the row was at 1 — a two-cycle. It settled on whichever the last
 * observer callback produced, and in the 736-776px band it settled on 0, with
 * the New task button hanging 26px past the toolbar's right edge and under the
 * peek (measured live, 2026-09-14, frame 736).
 *
 * `FIT_HYSTERESIS` is 0 and staying 0: a band would only have hidden the flap,
 * and the flap was a wrong number rather than a jitter.
 *
 * ── CONVERGENCE ─────────────────────────────────────────────────────────────
 *
 * A level whose need has never been observed is UNKNOWN, and the answer for an
 * unknown one is "go one rung deeper than the deepest level we have measured" —
 * which renders it, which measures it, which is how the walk terminates. Levels
 * only ever step by one, the sequence is bounded by the ladder's length, and a
 * level that fits is returned immediately on the next read.
 */
export function pickLevelFromNeeds(
  available: number,
  needAt: readonly (number | undefined)[],
  rungs: number,
): number {
  if (!(available > 0)) return 0;
  let deepest = -1;
  for (let level = 0; level <= rungs; level += 1) {
    const need = needAt[level];
    // AN UNKNOWN LEVEL IS A LEVEL WORTH TRYING, and this is the whole of the
    // walk. Returning it renders it, which measures it, which answers the
    // question for good. Because the scan runs from 0 UPWARD, the one returned
    // is always the shallowest thing still worth trying — the least-folded row
    // that might fit — so the walk moves towards showing more, never less.
    //
    // Stopping at the first hole instead was a trap (Bugbot, PR #1138): a cache
    // dropped while the row was folded left nothing known below the current
    // level, the scan broke at level 0 and answered "one past the deepest known"
    // — which was the level it was already on. The toolbar's labels, and the
    // peek header's project and Open door, then stayed folded for ever however
    // much room came back.
    if (need === undefined) return level;
    if (need <= available + FIT_HYSTERESIS) return level;
    deepest = level;
  }
  // Every level is known and none of them fits: the last rung is all there is.
  return Math.min(deepest + 1, rungs);
}

/** What the rows need at level 0, rebuilt from what is on screen plus what this
 *  level has already taken away. Pure, so the reconstruction is testable.
 *
 *  STILL USED BY `useRowFit` (the list's own meta ladder), where every rung
 *  hides a whole element and the cost really is that element's width. The
 *  TOOLBAR and the peek header use `pickLevelFromNeeds` instead — see its note
 *  for the geometry that broke this one. */
export function naturalNeed(
  measured: number,
  level: number,
  costs: readonly number[],
): number {
  let need = measured;
  for (let i = 0; i < level && i < costs.length; i += 1) need += costs[i] ?? 0;
  return need;
}


// ---- measuring a row's NATURAL need ------------------------------------------

/**
 * WHAT A FLEX ROW WOULD NEED ON ONE LINE — and deliberately NOT `scrollWidth`.
 *
 * `scrollWidth` is floored at `clientWidth`: a row that FITS reports the box's
 * width rather than its content's, so a folded toolbar asked "do the words fit
 * now?" was told "you need the whole box" and stayed folded for ever (the exact
 * "stays collapsed even with room" failure `useFitStrip` documents). The need
 * has to be summed from the seats, the way `apps/claude/ui/fit.ts` sums its own.
 *
 * Two seats are charged more than they currently occupy, because both are
 * SQUEEZABLE and their squeezed size is not what they want:
 *
 *   * text that ellipsises (`.tasks-title`) — `scrollWidth` on an
 *     `overflow: hidden` box is the untruncated content, which is exactly the
 *     number wanted;
 *   * a seat with slack of its own (the toolbar's search box) — it publishes
 *     the width it must KEEP as `--fit-natural`, and is charged that. Not what
 *     it opens at: everything above the floor is slack, and slack is spent
 *     before any word in the row folds. Read from CSS rather than cached from a
 *     wide moment: a page first painted narrow has never seen the wide one.
 */
/** Does this seat hang an out-of-flow child off itself — a menu under its
 *  trigger? Direct children only: that is where a popover sits, and the one
 *  case `scrollWidth` counts something that is not in the row. */
function anchorsOutOfFlow(seat: HTMLElement): boolean {
  for (const kid of Array.from(seat.children) as HTMLElement[]) {
    if (typeof kid !== "object" || kid === null) continue;
    const pos = getComputedStyle(kid).position;
    if (pos === "absolute" || pos === "fixed") return true;
  }
  return false;
}

/** Does this child lay its OWN children out as seats — i.e. is it a box whose
 *  want is the sum of theirs, rather than a run of text that ellipsises? */
function isBox(style: CSSStyleDeclaration): boolean {
  const display = style.display;
  return (
    display === "flex" ||
    display === "inline-flex" ||
    display === "grid" ||
    display === "inline-grid"
  );
}

export function rowNeed(scope: HTMLElement, restore?: readonly number[]): number {
  const cs = getComputedStyle(scope);
  const gap = Number.parseFloat(cs.columnGap) || 0;
  let need = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0);
  let seats = 0;
  for (const child of Array.from(scope.children) as HTMLElement[]) {
    const style = getComputedStyle(child);
    // OUT OF FLOW COSTS NOTHING. The row's navigation is an empty `<a>`
    // stretched over the whole row (`.tasks-rowlink`, position: absolute), so
    // its rect is the row's own width — charged as a seat it made every row
    // read as twice too wide and pinned the ladder at its last rung.
    if (style.position === "absolute" || style.position === "fixed") continue;
    // NOR DOES A SEAT THAT SAYS SO (`data-fit-skip`): the list row's star and
    // door seats are zero-width at rest and take a box only while the row is
    // pointed at (tasks.css, "The a/b row"). A read that lands mid-hover must
    // get the number the row has at rest, or the level would flap on a hover.
    if (typeof child.hasAttribute === "function" && child.hasAttribute("data-fit-skip")) continue;
    const rect = child.getBoundingClientRect();
    if (style.display === "none") {
      // FOLDED BY THE LADDER ITSELF — put it back, at the width it had when it
      // was last on screen, so THIS row's natural need is this row's own.
      //
      // Adding the cached costs to the WIDEST row's measurement instead (which
      // is what `naturalNeed` does, and what this used to do) double-counts
      // across rows: the widest row is rarely the one carrying the widest
      // folder chip, so the sum was a row that does not exist and the ladder
      // folded marks off every row to pay for it (measured live at frame 558:
      // three marks gone with 226px of the row standing empty).
      if (!restore) continue;
      const at = ROW_DROPS.findIndex((drop) => child.matches(ROW_DROP_SELECTOR[drop]));
      const back = at >= 0 ? (restore[at] ?? 0) : 0;
      // The cached cost carries the gap it was charged; the gap is added once
      // per seat below, so only the width itself goes in here.
      if (back - gap <= 0) continue;
      seats += 1;
      need += back - gap;
      continue;
    }
    seats += 1;
    const declared = Number.parseFloat(style.getPropertyValue("--fit-natural")) || 0;
    const grow = Number.parseFloat(style.flexGrow) || 0;
    const shrink = Number.parseFloat(style.flexShrink) || 0;
    // What the seat's own CONTENT is worth. Zero for an empty box — which is
    // exactly what a spacer is.
    const content = child.scrollWidth;
    if (declared > 0) {
      // A seat that publishes the width it must KEEP (`--fit-natural`, the
      // toolbar's search box): charged that, however far flex has squeezed it
      // and however wide it currently sits. Its slack is the row's to spend.
      need += declared;
    } else if (grow > 0 && !child.children.length && !(child.textContent ?? "").trim()) {
      // SLACK IS NOT NEED, and charging it was the whole of the over-folding.
      // `.tasks-grow` is the row's one piece of give made an element: it holds
      // whatever is left over, so its rect was 468px of EMPTY SPACE on a 686px
      // row — and every row therefore read as 468px too wide and folded all
      // four of its marks while two thirds of it stood empty (measured live,
      // 2026-09-13). `fit.ts` states the same rule for the composer row's
      // spacer: a spacer is a seat whose width is slack rather than content.
      //
      // EMPTY AND GROWING, both — and `scrollWidth` cannot be the test, which
      // is what the first fix got wrong: on an empty block it is floored at the
      // element's own width, so the spacer reported 468px of "content". What a
      // flexible empty seat actually needs is its declared floor and nothing
      // more. An empty seat that does NOT grow (the disclosure gutter, drawn
      // whether or not it holds a chevron) keeps its real width below.
      need += Number.parseFloat(style.minWidth) || 0;
    } else if (shrink > 0 && isBox(style) && child.children.length > 0) {
      // A SHRINKABLE CONTAINER — the toolbar's filter group, which is a flex
      // row of its own. Its USED width says nothing about what it wants: flex
      // had squeezed it to 140px around 173px of controls, so the Project chip
      // was drawn straight through the New task button beside it — and the
      // ladder, reading the squeezed box, thought the toolbar still fitted and
      // never folded a thing (measured live at frame 437, 2026-09-13).
      //
      // So a container is charged what ITS OWN seats want, recursively. Same
      // rule as everything else here: measure the content, never the box the
      // content has been crushed into.
      need += rowNeed(child);
    } else if (shrink > 0) {
      // A SEAT THAT IS MEANT TO GIVE WAY — the row's title, which ellipsises by
      // design and floors at nothing. Charging it what its text WANTS
      // (`scrollWidth`) made a long title look like an overflow the meta could
      // fix, and the ladder maxed out on every row with a sentence in it. What
      // it is charged is the floor below which it stops being a title at all;
      // everything past that is the ellipsis doing its job.
      need += Math.min(rect.width, FIT_TEXT_FLOOR);
    } else if (style.position !== "static" && anchorsOutOfFlow(child)) {
      // A SEAT THAT ANCHORS A POPOVER — the toolbar's filter triggers, each a
      // `position: relative` wrap so its menu can hang under it. `scrollWidth`
      // on such a seat counts the open menu (190px, absolutely positioned,
      // contained by this very box), so the moment Status opened the ladder
      // read the trigger as five times its width and folded another rung —
      // "+ New task" lost its words and Project merged into Status, under a
      // menu the reader had just opened (measured live at 720px, WebKit and
      // Chromium alike, 2026-10-20). A seat that cannot shrink IS its rect;
      // what hangs off it is not in the row. Asked of the seat's CHILDREN
      // rather than of its `position` alone: a relative seat with nothing
      // hanging off it (a row's time, its id shield) still answers with its
      // content, which is what ellipsised text in an `overflow: hidden` box
      // needs the number for.
      need += rect.width;
    } else {
      need += Math.max(rect.width, content);
    }
  }
  if (seats > 1) need += gap * (seats - 1);
  return need;
}

/** Is this a/b row showing its b items — pointed at, or a b control tabbed
 *  to (tasks.css, "Under a pointer")? */
function showsB(row: HTMLElement): boolean {
  if (typeof row.matches !== "function") return false;
  try {
    return (
      row.matches(".tasks-row--ab:hover") ||
      (row.matches(".tasks-row--ab") && !!row.querySelector(".tasks-act:focus-visible, .task-star:focus-visible"))
    );
  } catch {
    return false;
  }
}

/**
 * A ROW POINTED AT IS CHARGED WHAT IT NEEDED AT REST (the a/b row, 2026-11-16).
 * Under a pointer its count and time leave the flow and the star and the door
 * take their places (tasks.css, "Under a pointer"), so a read that lands
 * mid-hover — a listing's re-read lands about once a second while a session
 * is live — would see a row that does not exist at rest, and the level could
 * flap on a hover. `rest` holds each row's last resting need; a row pointed at
 * before it was ever read is measured as it stands.
 */
export function rowRestNeed(
  row: HTMLElement,
  restore: readonly number[] | undefined,
  rest: WeakMap<HTMLElement, number>,
): number {
  const pointed = showsB(row);
  const seen = pointed ? rest.get(row) : undefined;
  if (seen !== undefined) return seen;
  const need = rowNeed(row, restore);
  if (!pointed) rest.set(row, need);
  return need;
}

/** How many rows are sampled when the per-item costs are re-read. The widest
 *  row governs, and walking eight hundred of them on a resize frame would cost
 *  more than the scrollbar it is preventing — the first screenful is where the
 *  long folder names and the Draft chips are, and a cost only ever grows. */
const SAMPLE_ROWS = 30;

function measureCosts(scroller: HTMLElement, into: number[]): void {
  const rows = scroller.querySelectorAll<HTMLElement>(".tasks-row");
  const gap = Number.parseFloat(getComputedStyle(scroller).getPropertyValue("--tasks-row-gap")) || 0;
  const limit = Math.min(rows.length, SAMPLE_ROWS);
  for (let i = 0; i < limit; i += 1) {
    const row = rows[i];
    if (!row) continue;
    ROW_DROPS.forEach((drop, at) => {
      const el = row.querySelector<HTMLElement>(ROW_DROP_SELECTOR[drop]);
      if (!el) return;
      const width = el.getBoundingClientRect().width;
      // Zero means "not laid out" — hidden by this very level — and says
      // nothing about what it costs. Only a real width updates the cache.
      if (width <= 0) return;
      const cost = width + gap;
      if (cost > (into[at] ?? 0)) into[at] = cost;
    });
  }
}

/**
 * WHAT A LIST'S ROWS ARE OWED: how many marks have to go, and what the widest
 * row would need if none of them did.
 *
 * `level` is written to the scroller as `data-fit` by the caller and the
 * stylesheet does the hiding, cumulatively (styles/tasks.css). `need` is the
 * other half, and it only matters at the floor: the pane has stopped shrinking,
 * so the rows must stop folding and the CONTENT must be as wide as they need
 * (`--tasks-row-need`, styles/task-peek.css).
 */
export interface RowFit {
  /** How many of `ROW_DROPS` are folded — 0 keeps every mark. */
  level: number;
  /** The widest row's need with nothing folded, in px (its title charged
   *  `FIT_TEXT_FLOOR`, so a sentence cannot make this unbounded). */
  need: number;
}

/** The feature off, and the floor's own answer before anything is measured. */
const NO_FIT: RowFit = { level: 0, need: 0 };

/**
 * THE VERDICT, AND THE ONE THING THE FLOOR CHANGES ABOUT IT (Akshil,
 * 2026-09-14 — design.md, Fix batch 6 §2).
 *
 * Above the floor this is `pickRowLevel` and nothing else: the pane is
 * reflowing, so the row spends its marks right to left to stay on one line.
 *
 * AT THE FLOOR IT IS ZERO, always. Below three quarters of the baseline the
 * middle pane has stopped shrinking and SCROLLS instead (Widths v2), and a row
 * that goes on folding inside a pane that scrolls loses its project, its count
 * and its time to buy width nobody asked for — the scroll was the answer. So
 * the ladder stands down and the content's `min-width` takes over: the marks
 * stay on the row and the reader scrolls right to them.
 *
 * `need` is published either way and is measured at the level the rows are
 * ACTUALLY at (`rowNeed`'s `restore` puts the folded ones back), so the number
 * the stylesheet is handed does not depend on which rung the row was on when
 * the floor arrived.
 */
export function pickRowFit(input: {
  floored: boolean;
  available: number;
  need: number;
  costs: readonly number[];
}): RowFit {
  const need = Math.max(0, Math.ceil(input.need));
  if (input.floored) return { level: 0, need };
  return { level: pickRowLevel(input.available, input.need, input.costs), need };
}

/**
 * Watch a task list and answer how many of its meta marks have to go — and,
 * for the floored case, how wide the widest row wants to be.
 *
 * `floored` is the middle pane's own state (task-peek-store `planRoom`), handed
 * down from the page rather than read off the DOM here: the attribute that
 * carries it lives on `.tasks-frame`, three components up, and this hook's
 * observers deliberately watch nothing but the scroller's box and its children.
 */
export function useRowFit(
  ref: React.RefObject<HTMLElement>,
  enabled = true,
  floored = false,
  epoch: unknown = undefined,
): RowFit {
  const [fit, setFit] = useState<RowFit>(NO_FIT);
  // The cache outlives every measurement: an item's width is a fact about the
  // CONTENT, and re-reading it while the item is hidden would read zero.
  const costs = useRef<number[]>([]);
  // Each row's need at rest, for a read that lands while it is pointed at
  // (`rowRestNeed`).
  const rest = useRef(new WeakMap<HTMLElement, number>());
  // The measurement, reachable from the epoch effect below without re-running
  // the observer effect: a listing lands about once a second while a session
  // is live, and tearing the observer down and up for each (one sweep on
  // re-observe, one on the timer) would be two style passes a second.
  const readRef = useRef<() => void>(() => {});
  // The floor as a ref, so the measurement below never closes over a stale
  // value and the binding does not have to be remade when it flips.
  const flooredRef = useRef(floored);
  flooredRef.current = floored;
  // What is observed right now, so a commit that leaves the scroller in place
  // (every listing delta) keeps the observer and a commit that swaps it (the
  // list arriving after the empty state, a cleared search, a recovered poll)
  // rebinds. The ref is read in the effect, after the commit, which is the
  // only moment it is current — and the effect runs on `epoch` precisely so
  // it can see a scroller that was not there the last time (Bugbot, #1524:
  // TaskList returns the empty state until rows arrive, so a binding made
  // once on mount observed nothing, ever).
  const bound = useRef<{ el: HTMLElement; ro: ResizeObserver; leave: () => void } | null>(null);
  const unbind = () => {
    bound.current?.ro.disconnect();
    if (bound.current && typeof bound.current.el.removeEventListener === "function") {
      bound.current.el.removeEventListener("pointerout", bound.current.leave, true);
      bound.current.el.removeEventListener("focusout", bound.current.leave, true);
    }
    bound.current = null;
    readRef.current = () => {};
  };
  useLayoutEffect(() => {
    // OFF MEANS NOTHING IS OBSERVED. The ladder arrived with the side peek,
    // so with no peek hosted there is no ResizeObserver, no MutationObserver
    // and no `data-fit` — the list is the list this page has always rendered.
    const el = enabled ? ref.current : null;
    if (!el) {
      unbind();
      return;
    }
    if (bound.current?.el === el) return;
    unbind();
    let frame = 0;
    const read = () => {
      measureCosts(el, costs.current);
      // The WIDEST row governs — one row over the edge is one scrollbar — and
      // each row's need is reconstructed from ITS OWN folded marks (see
      // `rowNeed`'s `restore`), never from a sum of maxima taken across rows.
      const rows = el.querySelectorAll<HTMLElement>(".tasks-row");
      let need = 0;
      for (let i = 0; i < Math.min(rows.length, SAMPLE_ROWS); i += 1) {
        const row = rows[i];
        if (row) need = Math.max(need, rowRestNeed(row, costs.current, rest.current));
      }
      const next = pickRowFit({
        floored: flooredRef.current, available: el.clientWidth, need, costs: costs.current,
      });
      setFit((cur) => (cur.level === next.level && cur.need === next.need ? cur : next));
    };
    // READ IN THE CALLBACK, not on a frame. A `requestAnimationFrame` hop is
    // the tidier shape and it is the wrong one here: a ResizeObserver already
    // delivers after layout and before paint, and there are real hosts where
    // rAF never fires at all (a pane the compositor has parked — the shell's
    // own preview pane is one), which turned the whole ladder off and left the
    // scrollbar it exists to prevent. Convergence comes from the verdict being
    // a fixed point (`pickRowLevel`) and from writing nothing when it has not
    // changed, not from the delay.
    const schedule = () => {
      if (frame) return;
      frame = 1;
      try {
        read();
      } finally {
        frame = 0;
      }
    };
    readRef.current = schedule;
    // The ResizeObserver reports once on observe, so the first verdict lands
    // before the first paint; the listing effect below is the read for a list
    // whose box did not change.
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    // A POINTED ROW ANSWERS WITH ITS LAST AT-REST NEED (`rowRestNeed`), so a
    // listing update that lands while it is pointed at is not measured. Read
    // again when the pointer or the focus leaves a row (CodeRabbit, #2285).
    const leave = () => readRef.current();
    if (typeof el.addEventListener === "function") {
      el.addEventListener("pointerout", leave, true);
      el.addEventListener("focusout", leave, true);
    }
    bound.current = { el, ro, leave };
    // NO MutationObserver ANY MORE (2026-10-09, Tasks latency design D5). It
    // watched the content for width changes — a poll landing new rows, a
    // folder chip appearing — and re-measured thirty rows' computed styles,
    // synchronously, on every mutation. The list now folds rows under the
    // scroll, so every reveal was such a mutation, and the read it forced was
    // the 100 ms frame WebKit showed on every scroll step (measured: stubbing
    // the observer took 38 such frames down to 2). The content changes that
    // matter arrive with a LISTING, and the list says so through `epoch`
    // below; a row folding or unfolding is not one of them.
    // No cleanup here: the binding outlives this effect's re-runs on purpose
    // (see `bound`); the unmount effect below releases it.
  }, [ref, enabled, epoch]);
  useLayoutEffect(() => unbind, []);
  // `floored` changes the VERDICT, not the measurement: crossing the floor has
  // to re-read at once, in the same commit the frame's own attribute lands in.
  useLayoutEffect(() => {
    readRef.current();
  }, [floored]);
  // A NEW LISTING IS ONE TRAILING RE-READ. `epoch` is the rows array, a fresh
  // identity on every delta; the chips and titles it may have changed are
  // measured once, a second after the last one landed, off the commit — not
  // on every delta and never on a fold/unfold, which is not a listing.
  useEffect(() => {
    if (!enabled) return;
    const id = window.setTimeout(() => readRef.current(), 1000);
    return () => window.clearTimeout(id);
  }, [enabled, epoch]);
  return enabled ? fit : NO_FIT;
}

// ---- the right rail's count-item list -----------------------------------------

/**
 * THE COUNT ITEM'S LIST, FOLDER AFTER THE TITLE (shell/claude-rail/
 * RailMoreList; the Experimental "Folder after title in task rows", owner
 * 2026-12-10): `status ring · title … folder · count · time`, and where the
 * list is too narrow for all of it the folder goes first, then the time, then
 * the count ("check how we make msg count, time etc disappear, follow similar
 * logic"). The title ellipsises and is never dropped — the Tasks row's rule
 * (`ROW_DROPS`), in the order this row asked for: the folder that moved right
 * is the least of the row's facts there.
 */
export const MORE_LIST_DROPS = ["project", "age", "count"] as const;
export type MoreListDrop = (typeof MORE_LIST_DROPS)[number];

/** Which cell each drop is, by class (claude-rail.css hides them by `data-fit`). */
export const MORE_LIST_DROP_SELECTOR: Record<MoreListDrop, string> = {
  project: ".claude-rail-more-place",
  age: ".tasks-row-time",
  count: ".tasks-row-msgs",
};

/**
 * How many of `MORE_LIST_DROPS` the list must fold — read off the list AS
 * DRAWN WITH NOTHING FOLDED (the caller lifts `data-fit` first, in the same
 * layout pass, so nothing paints in between). MEASURED, NEVER A BREAKPOINT,
 * and with no feedback: every read starts from level 0, so the verdict is a
 * function of the words and the width alone (`pickRowLevel`'s fixed point)
 * and cannot flap between two levels.
 *
 * The rows share one subgrid, so each column is its widest cell. The title
 * is charged no more than `FIT_TEXT_FLOOR` — past that it ellipsises, as a
 * Tasks row's does (`rowNeed`) — and each drop gives back its column and the
 * gap before it: the stylesheet takes the column out with its cells.
 */
export function moreListLevel(list: HTMLElement): number {
  const rows = Array.from(list.querySelectorAll<HTMLElement>(".claude-rail-more-row"));
  const first = rows[0];
  if (!first) return 0;
  const cs = getComputedStyle(first);
  const gap = Number.parseFloat(cs.columnGap) || 0;
  const available =
    first.clientWidth - (Number.parseFloat(cs.paddingLeft) || 0) - (Number.parseFloat(cs.paddingRight) || 0);
  const widest = (selector: string, text = false): number => {
    let w = 0;
    for (const row of rows) {
      const el = row.querySelector<HTMLElement>(selector);
      if (!el) continue;
      if (text) {
        w = Math.max(w, Math.min(el.scrollWidth, FIT_TEXT_FLOOR));
        continue;
      }
      // What the cell costs the track is its MARGIN box: the count/time cells
      // widen their hit area by `padding-inline` and give it back as a
      // negative `margin-inline` (tasks.css), so the border box overstates.
      const m = getComputedStyle(el);
      const margin = (Number.parseFloat(m.marginLeft) || 0) + (Number.parseFloat(m.marginRight) || 0);
      w = Math.max(w, el.getBoundingClientRect().width + margin);
    }
    return w;
  };
  const costs = MORE_LIST_DROPS.map((drop) => widest(MORE_LIST_DROP_SELECTOR[drop]) + gap);
  const need =
    widest(".claude-rail-more-ring") + gap + widest(".claude-rail-more-title", true) + costs.reduce((a, b) => a + b, 0);
  return pickRowLevel(available, need, costs);
}

// ---- the Tasks toolbar -------------------------------------------------------

/**
 * THE TOOLBAR'S WORDS, dropped in the order they can be spared (design.md,
 * Round 3). The view toggle goes icon-only first — four shapes a reader
 * recognises before they read anything, which is why the icons were added in
 * the first place — then the two filter triggers, and "New task" last, because
 * it is the one control on the row that STARTS something.
 *
 * Each entry names every label that goes at that level; the cost is their sum,
 * since they are hidden together.
 */
export const TOOLBAR_DROPS = [
  // ---- words → marks, FILTER labels first (Workspace scope, Unit 7). Status
  // and Project are the widest labelled controls on the row and the ones whose
  // value a count badge or a chosen name already says; the view toggle's words
  // are the page's own vocabulary and go LAST of the words (rung 5).
  ".schedule-tv-filter-btn .schedule-fit-lbl",
  // ---- THE SEARCH GOES next, and before "+ New task" loses its words
  // (Akshil, 2026-09-14 — design.md, Polish batch 4). It is the widest seat on
  // the row by a distance (140px at its floor) and the one whose question the
  // palette (`/`) also answers, and "+ New task" is the only control here that
  // STARTS something. A RUNG THAT HIDES, not one that folds (Polish batch 5):
  // a field pretending to be a button is not a control, `/` is a real search.
  ".schedule-tv-search",
  // ---- THE COG MOVES INTO AN OVERFLOW `…` (Unit 7). "Edit views" is a thing a
  // reader does once; it keeps a door (the `…` takes its seat and its auto
  // margin) but stops being a bare glyph beside the view toggle.
  ".schedule-view-edit",
  ".schedule-new .schedule-fit-lbl",
  // ---- VIEW LABELS fold last of the words, after nothing else is left to fold
  // but controls. They are four shapes a reader recognises before they read.
  ".schedule-view-seg .schedule-fit-lbl",
  // ---- and then CONTROLS LEAVE, lowest priority first (design.md, Widths v2:
  // Project filter, Status filter, Calendar, Cards, Board; List, New task and
  // the overflow never go).
  //
  // PROJECT GOES BY MERGING rather than by vanishing: the two filter triggers
  // become ONE (TaskFilterControls `merged`), so the Project rows are still a
  // press away under their own heading. What the rung MEASURES is the Project
  // trigger — the width that stops existing when they merge — and `naturalNeed`
  // adds it back to answer "would they still fit apart?".
  '.schedule-tv-filters .schedule-tv-pop-wrap[data-filter="project"]',
  // …and then the one remaining trigger goes too. Measured as whichever of the
  // two shapes is on screen.
  '.schedule-tv-filters .schedule-tv-pop-wrap[data-filter="status"], ' +
    '.schedule-tv-filters .schedule-tv-pop-wrap[data-filter="all"]',
  // The three views that are not List. LIST NEVER GOES.
  '.schedule-view-btn[data-view="calendar"]',
  '.schedule-view-btn[data-view="cards"]',
  '.schedule-view-btn[data-view="board"]',
] as const;

/** The last rung at which a control is merely FOLDED rather than gone. Read by
 *  the page to decide `merged`, and by the stylesheet's comment. */
export const TOOLBAR_MERGE_LEVEL = 6;

/**
 * How many of `TOOLBAR_DROPS` to fold.
 *
 * The toolbar is one row and does not wrap, so its own `scrollWidth` is the
 * honest need — but only because the stylesheet stops its children shrinking
 * (styles/schedule.css). Before that, a narrow bar squeezed the view toggle
 * instead of overflowing it, and the reader got "List | Board" and an empty
 * stub where Cards and Calendar had been clipped away: a control that is
 * PRESENT and unreadable, which is worse than one that is honestly an icon.
 */
export interface ToolbarFit {
  /** How many of `TOOLBAR_DROPS` are folded. */
  level: number;
}

/**
 * THE TOOLBAR NEVER WRAPS ANY MORE (design.md, Widths v2).
 *
 * It used to, as the ladder's last resort: every rung spent and the row still
 * too wide, so it took a second line rather than clipping. That is gone,
 * because the ladder now runs all the way down to a row holding nothing but
 * List and "+" — about 70px — and there is no width at which a second line is
 * the better answer. The toolbar is also the one part of the page the middle
 * pane's floor does not apply to: it stays on ONE LINE at every width, which is
 * exactly what a second line would break.
 */

/**
 * THE PEEK HEADER'S OWN LADDER (design.md, Header + list state v2).
 *
 * The header is one line at every width the panel can be dragged to, down to
 * 220px, and the TITLE is what gives — it ellipsises, which is what a title is
 * for. Everything else in the row is a mark or a control, and a mark that
 * ellipsises is a mark that lies. So when even a floored title will not fit,
 * one thing leaves:
 *
 *   1. the Open door — an act, so it does not simply vanish: it reappears in
 *      the ⋮ (TaskPeek `menuItems`). A hidden control has to be somewhere.
 *
 * The panel-hide button, the chevrons, the status ring, the number and the ⋮
 * are not in this list at any level: hiding the way out of a panel, or the way
 * to its actions, is the one thing a narrow window must not do.
 */
export const PEEK_HEAD_DROPS = [
  ".task-side-peek-open",
] as const;

/**
 * THE SHARED TASK HEAD'S LADDER (shell/TaskHead.tsx; design.md, "One task head,
 * everywhere"; the a/b slots, Akshil, 2026-11-15). What NEVER moves and never
 * hides: the lead corner (× / ←), the folder, and the ⋮ — the way out, where
 * the task lives, and the door to everything else. ↗ Open is the time slot's
 * other occupant and stays reachable at every rung. What gives, in order,
 * cumulatively:
 *
 *   1. the where-tag's word (TaskHead `where`: Canvas, the node, the file —
 *      its icon stays; Akshil, 2026-11-16) and the BRANCH TAG (the worktree
 *      pill and the worktree hint), whole: its name is shown in full or the
 *      tag is not shown at all — never cut, never an icon alone (Akshil,
 *      2026-11-19: "let's not show the worktree icon, let's show it full
 *      only, if width is there");
 *   2. the PR chip — THE LAST TAG TO LEAVE (2026-11-19: "priority PR first,
 *      then worktree if there is space as width opens"), and it gives before
 *      the title is cut;
 *   3. the facts, where the title still cannot be read whole beside them.
 *      In a panel or a pane the time leaves; its door comes back as the ↗
 *      while the head is pointed at. In a rail window (`.is-window`: a card
 *      off the rail) the facts STAY — every seat there holds its box so
 *      nothing shifts under the pointer (2026-11-16), and the acts need the
 *      facts' room anyway — and only the door's word folds to its ↗;
 *   4. IN A RAIL WINDOW ONLY: the title, its reply and the trail leave row 1
 *      for a row of their own (`stacked`) once the title would be cut below
 *      `TASK_HEAD_TITLE_ROOM`; the status, the folder and the id slot stay
 *      up, and row 1 has room for the facts again. A panel or a pane keeps
 *      one row and lets the title ellipsise;
 *   5. the host's seats (the pane's tools);
 *   6. the ↑↓ chevrons (the lead stays);
 *   7. the place is capped (its tags are cut) — never the id slot.
 *
 * The selectors document which seat each rung folds; the stylesheet
 * (styles/task-head.css) does the folding off `data-fit`, and rung 4 is the
 * component's own layout. `taskHeadNeed` below is what the rungs are measured
 * by: both rows, so a rung can answer either row's overflow.
 */
/**
 * A TWO-LINE PANEL OR PANE HAS ITS OWN ORDER (TaskHead `twoLine`; Akshil,
 * 2026-11-17: "first expand PR tags and WT tags, then if space expand these
 * icon + word buttons"). Its title is on row 2, so row 1 is the place, the
 * tags, a pane's tools and the facts — and what gives, cumulatively, is:
 *
 *   1. the tools' WORDS (the seats' labels, and the panel chat's page tools
 *      — Screenshot, Comment — which become icon buttons and are on no rung
 *      themselves; 2026-12-02);
 *   2. the branch tag, whole (shown in full or not at all, 2026-11-19);
 *   3. the PR chip — the last tag to leave (2026-11-19). (2, 3: the task
 *      head has neither since 2026-12-02 — both are its git menu's rows,
 *      and the git icon is on no rung — so they fold nothing there now);
 *   4. the time;  5. the tools themselves;  6. the ↑↓ chevrons;
 *   7. the place and the where-tag are cut.
 *
 * The stylesheet still folds off the one-row ladder's `data-fit`, so each rung
 * here names the one-row rung whose folds it wears (`TASK_HEAD_PANEL_FIT`);
 * rung 1 has none and is a class of its own (`is-seats-tight`).
 */
export const TASK_HEAD_PANEL_DROPS = [
  ".task-head-seats .c-lbl",
  ".task-head-chips-host, .task-head-chips .chat-worktree-menu, .task-head-chips .chat-worktree-hint",
  ".task-head-chips",
  ".task-head-time",
  ".task-head-seats",
  ".task-head-nav",
  ".task-head-place, .task-head-where",
] as const;

/** The one-row rung (`data-fit`) each two-line panel rung wears, by level. */
export const TASK_HEAD_PANEL_FIT = [0, 0, 1, 2, 3, 5, 6, 7] as const;

export const TASK_HEAD_DROPS = [
  ".task-head-where .place-tag-word, .task-head-chips-host, .task-head-chips .chat-worktree-menu, .task-head-chips .chat-worktree-hint",
  ".task-head-chips",
  ".task-head-time",
  ".task-head-title-seat",
  ".task-head-seats",
  ".task-head-nav",
  ".task-head-place",
] as const;

/** The `data-fit` rung at which the facts give (the chips went first). */
export const TASK_HEAD_FACTS_LEVEL = 3;

/** The `data-fit` rung at which a rail window's title takes its own row
 *  (TaskHead `stacked`). */
export const TASK_HEAD_STACK_LEVEL = 4;

/** What a title must keep on row 1 before it is given a row of its own
 *  (Akshil, 2026-11-16: "if space is less just move it to second line"). */
export const TASK_HEAD_TITLE_ROOM = 180;

/** THE TITLE'S CLAIM ON THE ROW (Akshil, 2026-11-16: "give title max 400px
 *  width, then show PR and worktree, and then if there is space left we can
 *  show more of title"; task-head.css gives `.task-side-peek-title` the same
 *  number as its flex basis). The ladder charges a title "whole" only up to
 *  here, so the chips and the facts give only when the title cannot have
 *  this much; width left over once they stand goes back to the title. */
export const TASK_HEAD_TITLE_MAX = 400;

/**
 * WHAT A TASK HEAD NEEDS — the wider of its rows (`.task-head-row`, and the
 * stacked `.task-head-titlerow` once it exists), each measured the row's way
 * (`rowNeed`), plus the head's own side padding: the ladder compares this with
 * the head's `clientWidth`, which counts that padding.
 */
export function taskHeadNeed(head: HTMLElement): number {
  const cs = getComputedStyle(head);
  const pad = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0);
  // (A measured stand-in in a test has no attributes; it reads as rung 0.)
  const level = typeof head.getAttribute === "function" ? Number(head.getAttribute("data-fit")) || 0 : 0;
  const isWindow = !!head.classList?.contains?.("is-window");
  let need = 0;
  for (const row of Array.from(head.children) as HTMLElement[]) {
    const cls = typeof row.className === "string" ? row.className.split(" ") : [];
    if (!cls.includes("task-head-row") && !cls.includes("task-head-titlerow")) continue;
    let rowWants = rowNeed(row);
    if (cls.includes("task-head-row") && typeof row.querySelector === "function") {
      // THE TITLE'S CLAIM ON ROW 1. `rowNeed` charges it a 72px floor; that
      // let the chips and the facts stand beside a title cut to a word. So
      // until the facts have gone (rungs 0–2) the title is charged whole, for
      // every head. Past that a rail window keeps `TASK_HEAD_TITLE_ROOM` or
      // takes row 2; a panel or a pane keeps the floor: one row, ellipsised.
      // What opens only under the pointer is charged the same either way.
      if (level < TASK_HEAD_FACTS_LEVEL) rowWants += titleWants(row, TASK_HEAD_TITLE_MAX);
      else if (level === TASK_HEAD_FACTS_LEVEL && isWindow) rowWants += titleWants(row, TASK_HEAD_TITLE_ROOM);
      // A RAIL WINDOW'S SEATS HOLD THEIR BOXES AT REST AND UNDER THE POINTER
      // (task-head.css, "IN A RAIL WINDOW NOTHING MOVES", 2026-11-16), so
      // what is measured is what it needs. A panel's folded time slot still
      // opens under the pointer and is charged for it. The paired facts box
      // — a window's or a panel's — wears the pair it shows (2026-11-17) and
      // is charged for the wider one either way.
      rowWants += factsSpare(row);
      if (!isWindow && level >= TASK_HEAD_FACTS_LEVEL) rowWants += hoverDelta(row, ".task-head-timeslot");
      if (isWindow) rowWants -= crumbGive(row);
    }
    need = Math.max(need, rowWants);
  }
  return need + pad;
}

/**
 * THE FACTS BOX IS CHARGED FOR ITS WIDER PAIR (task-head.css, "THE BOX IS AS
 * WIDE AS THE PAIR IT SHOWS"): it is the count and the time at rest and
 * star · Open · ⋮ under the pointer, two different widths. Measured as it
 * stands, a read at rest and a read mid-hover would disagree and a tag could
 * fold on the way in and come back on the way out. What the wider pair needs
 * past the box as it is now goes on, in both states.
 */
function factsSpare(row: HTMLElement): number {
  const box = row.querySelector<HTMLElement>(".task-head-facts.has-acts");
  if (!box) return 0;
  const now = box.getBoundingClientRect().width;
  let widest = now;
  for (const layer of Array.from(box.children) as HTMLElement[]) {
    widest = Math.max(widest, layer.getBoundingClientRect().width);
  }
  return widest - now;
}

/** What a tag of a rail window's crumb keeps when the crumb gives width: its
 *  pill and a few letters ("fus…"). */
export const TASK_HEAD_CRUMB_TAG = 48;
/** The crumb's chevron and the gap on each side of it (task-head.css). */
const TASK_HEAD_CRUMB_SEP = 19;

/**
 * A RAIL WINDOW'S CRUMB GIVES WIDTH — ONCE THE BRANCH TAG HAS GONE, AND
 * BEFORE THE PR CHIP DOES (Akshil, 2026-11-19: "PR should have higher
 * priority on visibility … when width is smaller"). The stylesheet holds the
 * crumb at its width while the branch tag stands (`data-fit="0"`), so until
 * then it is charged whole and this is nothing. After, it shrinks and
 * ellipsises, and `rowNeed` charges a seat that shrinks what it occupies NOW
 * — so the row always "needed" exactly the head's width, give or take a
 * rounded half pixel, and whether the PR chip stood beside a shortened folder
 * or left with the folder whole was a coin toss (measured at 320px,
 * 2026-11-19: 318.3 against 318).
 *
 * What the crumb is charged instead is THE FLOOR IT MAY BE CUT TO: each tag
 * the lesser of its whole width and `TASK_HEAD_CRUMB_TAG`. Returned as the
 * difference from what `rowNeed` charged — NEGATIVE once a tag has been
 * squeezed below its floor, which is the row saying it no longer fits, so
 * the PR chip leaves there and not when the folder's name is down to nothing.
 */
export function crumbGive(row: HTMLElement): number {
  if (typeof row.querySelector !== "function") return 0;
  const crumb = row.querySelector<HTMLElement>(".task-head-crumb");
  if (!crumb) return 0;
  // Held (`flex: 0 0 auto`): charged its whole width, which is the point.
  if (!((Number.parseFloat(getComputedStyle(crumb).flexShrink) || 0) > 0)) return 0;
  let tags = 0;
  let floor = 0;
  for (const kid of Array.from(crumb.children) as HTMLElement[]) {
    const cls = typeof kid.className === "string" ? kid.className.split(" ") : [];
    if (!cls.includes("task-head-place") && !cls.includes("task-head-where")) continue;
    tags += 1;
    floor += Math.min(tagWhole(kid), TASK_HEAD_CRUMB_TAG);
  }
  if (!tags) return 0;
  if (tags > 1) floor += TASK_HEAD_CRUMB_SEP;
  return rowNeed(crumb) - floor;
}

/** A crumb tag's width with nothing cut: what it occupies now, plus what
 *  each of its ellipsised words is short by. */
function tagWhole(tag: HTMLElement): number {
  let whole = tag.getBoundingClientRect().width;
  const inner = typeof tag.querySelectorAll === "function" ? Array.from(tag.querySelectorAll<HTMLElement>("*")) : [];
  for (const el of inner) {
    // A word: a leaf of the tag. (A box's own `scrollWidth` would count the
    // same missing letters a second time.)
    if (el.children.length) continue;
    whole += Math.max(0, (el.scrollWidth || 0) - (el.clientWidth || 0));
  }
  return whole;
}

/** The b control a folded fact slot shows while the head is pointed at: one glyph. */
const TASK_HEAD_GLYPH = 22;

/** What the title on this row wants past the floor `rowNeed` charged it, up
 *  to `cap`. A stacked title (row 2) is not on this row. */
function titleWants(row: HTMLElement, cap: number): number {
  const title = row.querySelector<HTMLElement>(".task-side-peek-title");
  if (!title) return 0;
  const charged = Math.min(title.getBoundingClientRect().width, FIT_TEXT_FLOOR);
  return Math.max(0, Math.min(title.scrollWidth, cap) - charged);
}

/**
 * WHAT OPENS ONLY UNDER THE POINTER IS CHARGED THE SAME EITHER WAY
 * (task-head.css): a panel's folded time slot. A read that lands mid-hover
 * would otherwise see a wider row than one at rest and the level could flap.
 * Whatever the slots measure now comes off; a glyph per slot that has a b
 * control goes on. (A rail window holds every seat at all times and needs
 * none of this.)
 */
function hoverDelta(row: HTMLElement, slots: string): number {
  const marks = row.querySelector<HTMLElement>(".task-head-marks");
  const gap = marks ? Number.parseFloat(getComputedStyle(marks).columnGap) || 0 : 0;
  let delta = 0;
  for (const slot of Array.from(row.querySelectorAll<HTMLElement>(slots))) {
    const width = slot.getBoundingClientRect().width;
    if (width > 0) delta -= width + gap;
    if (slot.querySelector(".task-head-slot-b > :is(a, button, [role='button'])")) delta += TASK_HEAD_GLYPH + gap;
  }
  return delta;
}

/**
 * WATCH ONE ROW AND ANSWER HOW MANY OF ITS SEATS HAVE TO FOLD — the engine
 * under both `useToolbarFit` and the peek header's fit, parameterised only by
 * the ladder.
 *
 * One implementation rather than two, because everything that is subtle here is
 * in the measurement, not in the list: `rowNeed`'s refusal to charge slack,
 * `naturalNeed`'s reconstruction of a need from a folded row, and the fixed
 * point that keeps `pickRowLevel` from oscillating. A second copy is a second
 * place for those to drift.
 */
export function useStripFit(
  drops: readonly string[],
  enabled = true,
  /** How the strip's need is measured — `rowNeed` unless the strip's shape
   *  is not a row of seats (the app page's header charges its title a floor
   *  and its actions their natural width; shell/app-page-fit.ts). */
  measure: (el: HTMLElement) => number = rowNeed,
  /** A change here forgets every rung's measurement and reads again: the
   *  strip's content changed in a way the current rung's own need cannot show
   *  (a long title swapped for a shorter one — CodeRabbit, #2285). */
  resetKey?: string,
): [number, (el: HTMLElement | null) => void] {
  const [level, setLevel] = useState(0);
  // A CALLBACK REF, not a `useRef`, and the difference is the whole reason the
  // first version did nothing: the row is rendered only once the page's state
  // has arrived, so a layout effect keyed on a stable ref object ran ONCE
  // against `null` and never again — the observer was never attached, and the
  // row clipped exactly as before. State makes the node a dependency.
  const [el, setEl] = useState<HTMLElement | null>(null);
  const levelRef = useRef(0);
  levelRef.current = level;
  /** What the row NEEDED at each level it has actually been rendered at. The
   *  cache is the measurement (`pickLevelFromNeeds` says why it is not a set of
   *  per-rung costs). */
  const needAt = useRef<(number | undefined)[]>([]);
  /** The measuring step, for the level effect below; null while unobserved. */
  const readRef = useRef<(() => void) | null>(null);
  // A LEVEL IS MEASURED BEFORE IT PAINTS. Rendering a level is what measures
  // it (pickLevelFromNeeds returns an unknown level to try it), and the
  // observers below only wake on a size or DOM change — a CSS fold is neither,
  // so an unknown level used to sit on screen for a frame before the next
  // event measured it. Reading it here, in a layout effect keyed on the level
  // just rendered, measures it synchronously and — if it does not fit — moves
  // on before the browser paints, however many rungs that takes.
  useLayoutEffect(() => {
    readRef.current?.();
  }, [level]);
  useLayoutEffect(() => {
    // Off, the row is measured by nothing and folds nothing — see `useRowFit`'s
    // note on what the flag's "off" has to mean.
    if (!enabled || !el) return;
    let frame = 0;
    const read = () => {
      const at = levelRef.current;
      const need = measure(el);
      const known = needAt.current[at];
      // CONTENT CHANGED UNDER US — a poll landed a longer folder name, a filter
      // count appeared, the panel swapped to another task — so what we remember
      // about the OTHER levels was taken of a different row.
      //
      // DROPPED, NOT SHIFTED (2026-10-20). This used to apply the delta seen
      // here to every other level, on the reading that a change costs about the
      // same at every level. It does not: a change inside a LABEL costs nothing
      // at the levels that hide the label, and a change seen at a folded level
      // says nothing about the words a shallower level would also draw. A
      // shifted guess that ran high was never re-measured — pickLevelFromNeeds
      // skips a known level that "does not fit" — so the toolbar sat two rungs
      // too deep at 902px with the search gone and 250px of row standing empty
      // (Akshil, 2026-10-20, WebKit), until a press on Status happened to
      // mutate the row. Every other level is forgotten instead, and the walk
      // below re-tries them from the shallowest. That is safe now because a
      // level is MEASURED BEFORE IT PAINTS (the layout effect on `level`):
      // the hole a dropped level leaves is filled in the same frame, so the
      // row never flashes open on its way to the rung that fits.
      if (known !== undefined && Math.abs(known - need) > 1) {
        needAt.current = [];
      }
      needAt.current[at] = need;
      const next = pickLevelFromNeeds(el.clientWidth, needAt.current, drops.length);
      setLevel((cur) => (cur === next ? cur : next));
    };
    readRef.current = read;
    const schedule = () => {
      if (frame) return;
      frame = 1;
      try {
        read();
      } finally {
        frame = 0;
      }
    };
    read();
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    const mo = new MutationObserver(schedule);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      readRef.current = null;
      ro.disconnect();
      mo.disconnect();
    };
  }, [el, enabled, drops, measure]);
  useLayoutEffect(() => {
    needAt.current = [];
    readRef.current?.();
  }, [resetKey]);
  return [enabled ? level : 0, setEl];
}

export function useToolbarFit(): [ToolbarFit, (el: HTMLElement | null) => void] {
  const [level, setEl] = useStripFit(TOOLBAR_DROPS);
  // An object, because the caller reads `.level` and a bare number would make
  // every call site of this hook change when the shape next grows.
  const fit = useMemo<ToolbarFit>(() => ({ level }), [level]);
  return [fit, setEl];
}
