// A textarea that grows with its own text. Lives in platform because two apps
// need it — the Playground's stage composers (ai_models) and the app-building
// composer in the Home/apps hero (builder) — and an app may only import
// platform + itself. It was a hook inside the Playground's controls.tsx until
// the builder composer grew the same feature and reintroduced the same stale-
// height bug the comment below documents, which is the argument for one copy.
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import { CHAT_ZOOM_EVENT } from "@platform/lib/chat-zoom";

/** How many lines a composer grows to before it becomes a scroller. Ten is
 *  about as far as a prompt can push Run (or Build) and the result down before
 *  they leave the fold, and text longer than that is being pasted, not read
 *  back. Mirrored by a `max-height` in each composer's own sheet — the
 *  `.pg-composer textarea` rule in ai-playground.css and the
 *  `.home-composer-input` rule in home.css. Those rules and this cap have to
 *  name the same number of lines, or the smaller of the two wins and the other
 *  is dead. */
export const COMPOSER_MAX_LINES = 10;

/** Everything in the box's computed style that decides where its text wraps
 *  and how tall a line is — what a height measured at one width depends on
 *  besides the width itself. Joined, so "the same" is one string compare. */
export function wrapStyleKey(style: CSSStyleDeclaration, rows: number): string {
  return [
    style.fontFamily,
    style.fontSize,
    style.fontWeight,
    style.fontStyle,
    style.fontStretch,
    style.lineHeight,
    style.letterSpacing,
    style.wordSpacing,
    style.whiteSpace,
    style.overflowWrap,
    style.wordBreak,
    style.tabSize,
    style.textIndent,
    style.textTransform,
    style.boxSizing,
    style.overflowY,
    style.paddingTop,
    style.paddingRight,
    style.paddingBottom,
    style.paddingLeft,
    style.borderTopWidth,
    style.borderRightWidth,
    style.borderBottomWidth,
    style.borderLeftWidth,
    style.minHeight,
    style.maxHeight,
    rows,
  ].join("|");
}

/** What the last real grow saw, kept so a later WIDTH change can be proven
 *  not to move the height without measuring again. */
export interface GrowFit {
  value: string;
  placeholder: string;
  /** `wrapStyleKey` at that grow. */
  style: string;
  /** `offsetWidth` at that grow: the border box, snapped to a whole pixel. */
  width: number;
  /** The text did not overflow the box's own `height: auto` (its rows /
   *  min-height) — `scrollHeight <= clientHeight` there. */
  settled: boolean;
}

/**
 * A width change the last grow PROVES changes nothing, so `grow()` — a
 * forced style + layout pass with the box collapsed to `height: auto`, then a
 * second one for the new height — can be skipped.
 *
 * The proof is about widening only. Wrapping is monotone in width: the same
 * text in a box at least as wide breaks into at most as many lines (the
 * placeholder too, whatever an engine does with it). And `height: auto` on a
 * textarea is its rows / min-height, which is not a function of width. So if
 * the text did NOT overflow that auto height at the last grow, it cannot at a
 * wider box either, and the height `grow` would write — `min(scrollHeight,
 * cap)` with `scrollHeight` floored at that same auto height — is the one it
 * wrote. Every input to that argument is compared: the text, the
 * placeholder, and the computed style that sets fonts, line height, padding,
 * border and rows. A narrower box, or anything that differs, measures.
 *
 * `width` is an `offsetWidth`, snapped to a whole pixel — less than 1px from
 * the true border box — so the new width has to clear it by a full pixel
 * before it is known to be no narrower.
 */
export function canSkipRegrow(
  fit: GrowFit | null,
  now: { value: string; placeholder: string; width: number; style: () => string },
): boolean {
  if (!fit || !fit.settled) return false;
  if (now.value !== fit.value || now.placeholder !== fit.placeholder) return false;
  if (!(now.width >= fit.width + 1)) return false;
  return now.style() === fit.style;
}

/** A composer textarea that grows with its own text, so a Shift+Enter newline
 *  is visible and a wrapped prompt is read whole rather than through a
 *  scroller. Hand it the value the textarea is showing; it returns the ref to
 *  put on the box, and a `grow` for anywhere the height has to be re-measured
 *  without the value moving.
 *
 *  Keyed on the VALUE rather than driven from `onChange`, because a prompt
 *  arrives in these boxes several ways: typed, seeded from the `prompt` URL
 *  param on first render, handed over from an app card, or dropped in by a
 *  starter chip. Only the first goes through onChange, and the others are
 *  exactly the long prompts — the box opened three lines tall with the rest
 *  scrolled away.
 *
 *  The cap is in LINES, not px: the box's font comes from the sheet, and a px
 *  budget silently becomes a different number of lines the moment that font
 *  moves. Measured off the box's own computed line-height on every grow.
 *
 *  The height it writes is an inline px value, which means it goes STALE the
 *  moment the box's width changes and the same text rewraps to more lines: the
 *  box keeps its old height and quietly turns into a scroller. A Clear button
 *  appearing beside the prompt used to be enough to do it; so is a sidebar
 *  toggle or a window resize. Hence the observer — and it watches the WIDTH
 *  only, because reacting to a height change would loop on the very thing this
 *  callback does.
 *
 *  CSS `field-sizing: content` would delete this hook outright. Deliberately
 *  not used: it is Chromium-only, and these sheets are not Chromium-only
 *  sheets. Revisit when Safari and Firefox ship it. */
// A persistent draft may outlive its textarea. Refit and reattach the
// observer when a dialog mounts a fresh element with the same value.
export function useAutoGrow(value: string, maxLines = COMPOSER_MAX_LINES, mounted = true) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const fitRef = useRef<GrowFit | null>(null);
  const grow = useCallback(() => {
    const box = ref.current;
    if (!box) return;
    const style = getComputedStyle(box);
    // `normal` is not a length, so parseFloat gives NaN there — 1.5 is the
    // line-height these sheets give every composer.
    const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
    // scrollHeight counts padding but not border, and box-sizing is border-box
    // globally, so the height written back has to carry both for the cap to be
    // `maxLines` WHOLE lines. Neither composer's textarea has a border today; a
    // stage that gives one to its own should still stop where it says it does.
    const chrome =
      parseFloat(style.paddingTop) +
      parseFloat(style.paddingBottom) +
      parseFloat(style.borderTopWidth) +
      parseFloat(style.borderBottomWidth);
    // THE MEASURING COLLAPSE MUST NOT REACH THE PAGE (Akshil 2026-10-19, the
    // chat transcript "jumps weirdly" on every new line when the reader sits
    // a little above the bottom). `height: auto` is one forced layout with the
    // box at its content height — which, for a box that is about to GROW, is
    // taller, and for one that is about to shrink is shorter — and whatever
    // shares a column with the box moves for that layout. The chat's
    // transcript is a scroller right above this composer: when the box
    // shrank for the measurement the scroller got taller, the browser clamped
    // its offset down by the difference, and the restore a line later left
    // the reader those pixels off where they were. The parent is held at its
    // current height across the measurement, so nothing outside the box can
    // see it happen; the box's own `scrollHeight` is its content and does not
    // care what its parent is doing.
    // `getBoundingClientRect` and not `offsetHeight`: the border-box height
    // unrounded, so a fractional parent is not held half a pixel taller. The
    // global `box-sizing: border-box` is what makes a border-box number the
    // right one for `min-height` here.
    const parent = box.parentElement;
    const held = parent ? parent.style.minHeight : "";
    if (parent) parent.style.minHeight = parent.getBoundingClientRect().height + "px";
    try {
      box.style.height = "auto";
      const content = box.scrollHeight;
      // Read while the layout `scrollHeight` just forced is still clean, so
      // none of these costs a pass of its own: what a later width change
      // compares against (`canSkipRegrow`).
      fitRef.current = {
        value: box.value,
        placeholder: box.placeholder,
        style: wrapStyleKey(style, box.rows),
        width: box.offsetWidth,
        // A box with no layout (its host is `display: none` — a hidden pane)
        // measures 0 and "fits": never a proof, or the 0px written below
        // would stand once it is shown wider (CodeRabbit, #2650).
        settled: box.clientHeight > 0 && content <= box.clientHeight,
      };
      box.style.height = Math.min(content, Math.round(line * maxLines + chrome)) + "px";
    } finally {
      if (parent) parent.style.minHeight = held;
    }
  }, [maxLines]);
  // Layout effect, not effect: this runs between React writing the value and
  // the browser painting, so the box is never on screen at the wrong height.
  useLayoutEffect(grow, [grow, value, mounted]);
  // THE WIDTH COMES FROM THE ENTRY, not from `box.clientWidth`: a read in the
  // callback is a forced layout whenever anything earlier in the frame wrote,
  // and dragging a panel's edge delivers one of these per pointer move. The
  // border box is compared rather than the content box so a padding change
  // alone (the folded card's) is still not a "width change", as it was not
  // with `clientWidth`. And a change `canSkipRegrow` proves harmless — a
  // one-line draft, or an empty box, getting wider — skips the measurement.
  // An engine with no `borderBoxSize` (or a test that calls back bare) takes
  // the old road: `clientWidth`, and always a grow on a change.
  useEffect(() => {
    const box = ref.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    let last: number | undefined;
    const observer = new ResizeObserver((entries?: ResizeObserverEntry[]) => {
      const size = entries?.[entries.length - 1]?.borderBoxSize?.[0];
      const width = size ? size.inlineSize : box.clientWidth;
      if (width === last) return;
      const first = last === undefined;
      last = width;
      // THE FIRST REPORT is the observer saying hello, not a resize. The old
      // hook swallowed it by comparing against a `clientWidth` taken when it
      // subscribed; this compares the snapped border box against the one the
      // last grow saw — the same whole-pixel test, against the width the
      // height on screen was actually measured at. Once per mount.
      if (first && fitRef.current && box.offsetWidth === fitRef.current.width) return;
      if (
        size &&
        canSkipRegrow(fitRef.current, {
          value: box.value,
          placeholder: box.placeholder,
          width,
          style: () => wrapStyleKey(getComputedStyle(box), box.rows),
        })
      ) {
        return;
      }
      grow();
    });
    observer.observe(box);
    // A web font landing re-shapes the same text in the same computed style,
    // which `wrapStyleKey` cannot see: forget the proof, so the next width
    // change measures (no grow here — the old hook did not grow on it either).
    const fonts = box.ownerDocument?.fonts;
    const forget = () => {
      fitRef.current = null;
    };
    fonts?.addEventListener?.("loadingdone", forget);
    return () => {
      observer.disconnect();
      fonts?.removeEventListener?.("loadingdone", forget);
    };
  }, [grow, mounted]);
  // The chat text zoom changes the box's line height without touching its
  // width, so the observer above never hears it: re-fit on the zoom's event.
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener(CHAT_ZOOM_EVENT, grow);
    return () => window.removeEventListener(CHAT_ZOOM_EVENT, grow);
  }, [grow]);
  return { ref, grow };
}
