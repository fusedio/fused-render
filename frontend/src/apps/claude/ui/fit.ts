// The composer chrome's measured fitting — the pure half of T:12157-12497
// (`composerRowNeed` / `fitComposerRow` / `fitSelect` / `fitFootnote` /
// `fitHomeTitle`). MEASURED, never a breakpoint: the template detects
// collisions and declares no widths, because three of the row's seats carry
// text the user changes (03 §G).
//
// Everything that can be arithmetic is arithmetic and lives above the DOM
// helpers, so `fit.test.ts` can prove the ladder without a browser.

/** The ladder's rungs, top to bottom. The row NEVER wraps: every rung below
 *  `tight` drops seats instead. `slim`, `lean` and `bare` drop the low-priority
 *  ones (the context ring and the screenshot group, then the mic, then the
 *  paperclip); `noagent` drops the agent pill (the placeholder already names
 *  the agent) and `noeffort` the Effort pill. The When pill never goes — it
 *  decides what Send does — it only shortens (`compact`). `lean` exists so the
 *  mic's arrival never costs the paperclip a seat it had before it. Past the
 *  last rung the pills themselves clip (stylesheet), so Send keeps its seat. */
export type RowFit =
  | "full"
  | "compact"
  | "tight"
  | "slim"
  | "lean"
  | "bare"
  | "noagent"
  | "noeffort";

/** One laid-out child of the control row, as the sum needs it (T:12262). */
export interface Seat {
  /** `getBoundingClientRect().width` — FRACTIONAL: the browser's own wrap
   *  decision is made in sub-pixels and offsetWidth rounds (T:12253-12261). */
  width: number;
  marginLeft: number;
  marginRight: number;
  /** The flex spacer: a seat (so it is charged a gap on each side) whose width
   *  is slack rather than content (T:12240-12250). */
  spacer?: boolean;
  /** `display: none` — not laid out, so no width AND no gap (T:12246). */
  hidden?: boolean;
}

export interface RowBox {
  paddingLeft: number;
  paddingRight: number;
  columnGap: number;
}

/** What the row needs on ONE line. NOT scrollWidth: on a wrapping flex row it
 *  is floored at clientWidth, so an overflowing row reports no overflow at all
 *  — the exact failure that made this invisible to CSS (T:12235-12239). */
export function rowNeed(box: RowBox, seats: readonly Seat[]): number {
  let need = box.paddingLeft + box.paddingRight;
  let count = 0;
  for (const seat of seats) {
    if (seat.hidden) continue;
    count += 1;
    if (seat.spacer) continue;
    need += seat.width + seat.marginLeft + seat.marginRight;
  }
  if (count > 1) need += box.columnGap * (count - 1);
  return need;
}

/** The ladder, recomputed from scratch: classes off, ask the row what it needs,
 *  put back only what is warranted — so widening undoes itself with no state to
 *  get stale (T:12327-12362). `need` is asked for each candidate in turn and
 *  must apply that candidate before measuring. */
export function pickRowFit(box: number, need: (fit: RowFit) => number): RowFit {
  if (need("full") <= box) return "full";
  if (need("compact") <= box) return "compact";
  if (need("tight") <= box) return "tight";
  if (need("slim") <= box) return "slim";
  if (need("lean") <= box) return "lean";
  if (need("bare") <= box) return "bare";
  if (need("noagent") <= box) return "noagent";
  return "noeffort";
}

/** The rungs in the order `pickRowFit` asks them. `noeffort` is never asked:
 *  it is what is left when nothing above it fits. */
export const ROW_FITS: readonly RowFit[] = [
  "full",
  "compact",
  "tight",
  "slim",
  "lean",
  "bare",
  "noagent",
  "noeffort",
];

/** The need of each rung that has been MEASURED for one content state of the
 *  row. A rung's need is what the row asks for on one line with that rung's
 *  classes and option text applied — a fact about the seats, not about the
 *  box — so a width change re-asks nothing; only the content moving does. */
export type RowNeeds = Partial<Record<RowFit, number>>;

/** `pickRowFit`, answered from needs already measured: the same walk, the same
 *  `need <= box` test, and `null` the moment the walk would have to ask a rung
 *  nobody has measured yet (the caller measures then — see
 *  `pickRowFitCached`). */
export function pickFromNeeds(box: number, needs: RowNeeds): RowFit | null {
  for (const fit of ROW_FITS) {
    if (fit === "noeffort") return fit;
    const need = needs[fit];
    if (need === undefined) return null;
    if (need <= box) return fit;
  }
  return "noeffort";
}

/** `pickRowFit` with a memo: a rung already in `needs` is answered from it, a
 *  rung that is not is measured (`measure` applies the candidate and reads the
 *  row, exactly as `pickRowFit`'s own `need` does) and REMEMBERED in `needs`,
 *  which this mutates. The walk and the verdict are `pickRowFit`'s, so for the
 *  same needs the answer is the one a fresh measurement would give. */
export function pickRowFitCached(
  box: number,
  needs: RowNeeds,
  measure: (fit: RowFit) => number,
): RowFit {
  return pickRowFit(box, (fit) => {
    const known = needs[fit];
    if (known !== undefined) return known;
    const need = measure(fit);
    needs[fit] = need;
    return need;
  });
}

/** The verdict for EVERY box within `slack` of `box`, or `null` when the
 *  needs cannot say (a rung not measured) or the verdict changes inside that
 *  band. The walk is monotone — a wider box stops at the same rung or an
 *  earlier one — so agreeing at both ends is agreeing across the band.
 *
 *  The band is what lets a caller decide from a width it did not measure the
 *  way the ladder does: a ResizeObserver entry is the layout's own fractional
 *  width, the ladder's `box` is `clientWidth`, which is that width SNAPPED to
 *  a whole pixel (less than 1px away). A verdict that holds across ±1px is the
 *  verdict `clientWidth` would have produced; one that does not is left to the
 *  measured road. */
export function settledFit(box: number, slack: number, needs: RowNeeds): RowFit | null {
  const narrow = pickFromNeeds(box - slack, needs);
  if (narrow === null) return null;
  return pickFromNeeds(box + slack, needs) === narrow ? narrow : null;
}

/** Which classes a verdict carries. The ladder is cumulative: `.noeffort` is a
 *  tight compact row that has dropped every seat it can (T:12345-12351). */
export function fitFlags(fit: RowFit): {
  compact: boolean;
  tight: boolean;
  slim: boolean;
  lean: boolean;
  bare: boolean;
  noagent: boolean;
  noeffort: boolean;
} {
  const noeffort = fit === "noeffort";
  const noagent = fit === "noagent" || noeffort;
  const bare = fit === "bare" || noagent;
  const lean = fit === "lean" || bare;
  const slim = fit === "slim" || lean;
  return {
    compact: fit !== "full",
    tight: fit !== "full" && fit !== "compact",
    slim,
    lean,
    bare,
    noagent,
    noeffort,
  };
}

/** The landing title's sizes, and they are the STYLESHEET's — this only picks
 *  the largest one the name fits on (T:12411). */
export const HOME_TITLE_STEPS: readonly (readonly [number, string])[] = [
  [26, ""],
  [21, "c-t-mid"],
  [17, "c-t-min"],
];

/** Ratios, not a re-measure per step: text width scales with font-size, so one
 *  canvas pass prices all three candidates. `""` = the full 26px fits; nothing
 *  fitting on one line takes the smallest step and WRAPS (T:12430-12446).
 *  `base` is the title's computed size at the first step, which the chat text
 *  zoom (`--c-zoom`) multiplies along with every step: each candidate is priced
 *  at its size times that same factor. */
export function pickHomeTitleStep(
  need: number,
  base: number,
  box: number,
): string {
  const px = base || HOME_TITLE_STEPS[0][0];
  const zoom = px / HOME_TITLE_STEPS[0][0];
  for (const [size, cls] of HOME_TITLE_STEPS) {
    if ((need * size * zoom) / px <= box) return cls;
  }
  return HOME_TITLE_STEPS[HOME_TITLE_STEPS.length - 1][1];
}

// ---- DOM readers -----------------------------------------------------------

let ctx: CanvasRenderingContext2D | null | undefined;

/** The one way this module prices a single line of text: off-DOM, at the
 *  element's own computed font. `null` in a DOM-less test (T:12157). */
function textCtx(): CanvasRenderingContext2D | null {
  if (ctx === undefined) {
    ctx =
      typeof document === "undefined"
        ? null
        : document.createElement("canvas").getContext("2d");
  }
  return ctx ?? null;
}

/** Width of `text` set in `el`'s font. Canvas ignores `letter-spacing`, so a
 *  negatively tracked headline comes out a hair WIDE — an error in the
 *  direction of shrinking one step early, the harmless direction (T:12417). */
export function measureTextIn(el: Element, text: string): number {
  const c = textCtx();
  if (!c) return 0;
  const s = getComputedStyle(el);
  c.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
  return c.measureText(text).width;
}

/** Read one row's seats off the DOM. `display: none` is asked of the computed
 *  style rather than inferred from a zero width, which cannot tell "not laid
 *  out" from "laid out at zero" (T:12246). */
export function readRow(row: HTMLElement): { box: RowBox; seats: Seat[] } {
  const cs = getComputedStyle(row);
  const seats: Seat[] = [];
  for (const child of Array.from(row.children)) {
    const s = getComputedStyle(child);
    const width = child.getBoundingClientRect().width;
    // A CHILD THAT HOLDS NO SEAT, on T's own test: `if (!c.offsetWidth)
    // continue; // a hidden child holds no seat` (T:7570-7576). A zero-width
    // child pays neither its width nor A GAP — and the gap was the difference,
    // since `display: none` was the only case skipped here, so a laid-out
    // zero-width child was still charged one and the fold verdict came out a
    // sub-pixel different at the boundary.
    //
    // `display: none` stays an explicit test rather than being inferred from
    // the zero: it is the honest read of "not laid out" (T:12246), and the two
    // together cover both ways a child can be nothing.
    //
    // EXCEPT THE SPACER, which is zero-wide exactly when it matters (Akshil,
    // 2026-12-10). It is slack, so it collapses to nothing the moment the
    // candidate being priced does NOT fit — and skipping it there dropped its
    // gap from the sum, so every too-wide candidate came out one gap (6px, 3px
    // from `tight`) cheaper than it was. A row up to a gap short of the full
    // need was told `full` fits and spilled Send a few pixels past the row.
    // Laid out, it is a seat at any width — `rowNeed`'s own rule (T:12240).
    //
    // AND A CHILD OUT OF FLOW holds no seat either: the chat's Send is pinned
    // `position: absolute` to the card's corner, and the row keeps its room as
    // `padding-right` (composer.css `.c-composer-chat`). Charged as a seat as
    // well, it was paid for twice — a send button and a gap too many — and a
    // min-width chat composer dropped the paperclip with ~50px of empty row
    // in front of Send (same report).
    const spacer = child.classList.contains("c-spacer");
    if (
      s.display === "none" ||
      s.position === "absolute" ||
      s.position === "fixed" ||
      (width === 0 && !spacer)
    ) {
      seats.push({ width: 0, marginLeft: 0, marginRight: 0, hidden: true });
      continue;
    }
    seats.push({
      width,
      marginLeft: parseFloat(s.marginLeft) || 0,
      marginRight: parseFloat(s.marginRight) || 0,
      spacer,
    });
  }
  return {
    box: {
      paddingLeft: parseFloat(cs.paddingLeft) || 0,
      paddingRight: parseFloat(cs.paddingRight) || 0,
      columnGap: parseFloat(cs.columnGap) || 0,
    },
    seats,
  };
}

/** `composerRowNeed(row)` (T:12262). */
export function measureRowNeed(row: HTMLElement): number {
  const { box, seats } = readRow(row);
  return rowNeed(box, seats);
}

/** An appearance:none select keeps the width of its WIDEST option, so a short
 *  value renders in a wide pill with dead space before the next pill. Hug the
 *  selected label instead. Skipped when the value is not in the options —
 *  keep the last fitted width rather than blanking the pill (T:12158-12170). */
export function fitSelect(el: HTMLSelectElement): void {
  const opt = el.selectedOptions[0];
  if (!opt) return;
  const s = getComputedStyle(el);
  const chrome =
    (parseFloat(s.paddingLeft) || 0) +
    (parseFloat(s.paddingRight) || 0) +
    (parseFloat(s.borderLeftWidth) || 0) +
    (parseFloat(s.borderRightWidth) || 0);
  el.style.width = `${Math.ceil(measureTextIn(el, opt.textContent || "") + chrome)}px`;
}
