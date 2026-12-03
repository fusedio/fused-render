// WHICH VIEW A PICTURE IS OF (SPEC §56 WS-56, D1575): a page's camera
// screenshot and the badged overview of its notes, taken of the same page in
// the same view, are the same picture twice — and one message sends only the
// badged one. "The same view" is read off the captured frame's document at the
// moment of each capture: where it is scrolled to, how big its viewport is, and
// how big the document is.
//
// THE MODE BAR'S INSET. While a round is armed the bar pushes the framed
// document down by a 43px `margin-top !important` on its root (`ann/AnnBar`
// `createBarPush`), which lengthens the document's scroll height by exactly
// that and changes nothing else read here (the bar itself stands in a
// fixed-position layer host, out of the flow). A screenshot is usually taken
// unarmed and the overview armed, so the push is taken back off the height.
//
// A SHORT PAGE'S HEIGHT IS THE VIEWPORT'S: the root's scroll height never reads
// below its client height, so the push is only taken back down to that floor.
//
// INNER SCROLL BOXES ARE PART OF THE VIEW: every element below the document's
// own scroller that is scrolled (an `overflow: auto` panel moved while the
// window did not) is named in the signature by its place in document order and
// its offsets. A document holding a frame, object or embed has no signature —
// what scrolled inside those cannot be read from here.
//
// ACROSS A CAPTURE (`viewSigAcross`): the signature is read as the capture
// starts and kept only when the view is still the same when the picture comes
// back — no scroll or resize in the frame meanwhile, and an equal re-read — so
// it describes the pixels taken.
//
// UNKNOWN IS NEVER "THE SAME": a document that cannot be read (a cross-origin
// frame such as the canvas workbench, or any throw) has no signature, and a
// picture without one is never dropped.
import { ANN_BAR_PUSH } from "../ann/types";
import type { Attachment } from "./types";

/** The view signature of the frame's document now, or null when it cannot be
 *  read: "scrollX,scrollY,viewportW,viewportH,scrollW,scrollH", rounded, the
 *  height without the mode bar's push (floored at the client height), then
 *  ";index:left,top" for each scrolled inner box. */
export function readViewSig(frame: HTMLIFrameElement | null | undefined): string | null {
  try {
    const doc = frame?.contentDocument;
    if (!doc) return null;
    const win = doc.defaultView;
    const root = doc.documentElement;
    if (!win || !root) return null;
    const se = (doc.scrollingElement as Element | null) ?? root;
    const inset = barInset(root);
    let height = se.scrollHeight - inset;
    if (inset && typeof se.clientHeight === "number") height = Math.max(height, se.clientHeight);
    const nums = [
      win.scrollX ?? se.scrollLeft,
      win.scrollY ?? se.scrollTop,
      win.innerWidth,
      win.innerHeight,
      se.scrollWidth,
      height,
    ];
    if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
    const inner = innerScrolls(doc, se);
    if (inner === null) return null;
    return nums.map((n) => Math.round(n)).join(",") + inner;
  } catch {
    return null;
  }
}

/** ";index:left,top" for every scrolled element below the document's own
 *  scroller, in document order; null when the document holds a nested frame
 *  (its scroll cannot be read here) or cannot be walked. */
function innerScrolls(doc: Document, se: Element): string | null {
  if (typeof doc.getElementsByTagName !== "function") return null;
  const all = doc.getElementsByTagName("*");
  let out = "";
  for (let i = 0; i < all.length; i++) {
    const el = all[i]!;
    if (/^(iframe|frame|object|embed)$/i.test(el.tagName)) return null;
    if (el === se || !(el.scrollTop || el.scrollLeft)) continue;
    out += ";" + i + ":" + Math.round(el.scrollLeft || 0) + "," + Math.round(el.scrollTop || 0);
  }
  return out;
}

/**
 * THE SIGNATURE ACROSS A CAPTURE: read now, and handed back by the returned
 * function — called once the picture is in — only when the view is still that
 * one: no scroll (of the window or any box in it) or resize of the frame's
 * window meanwhile, and a re-read that agrees. Anything else is null, and an
 * unknown view keeps both pictures.
 */
export function viewSigAcross(frame: HTMLIFrameElement | null | undefined): () => string | null {
  const before = readViewSig(frame);
  if (!before) return () => null;
  let moved = false;
  const onMove = () => {
    moved = true;
  };
  let win: Window | null = null;
  try {
    win = frame?.contentDocument?.defaultView ?? null;
    if (typeof win?.addEventListener === "function") {
      // Capture phase: an inner box's scroll does not bubble.
      win.addEventListener("scroll", onMove, true);
      win.addEventListener("resize", onMove);
    } else {
      win = null;
    }
  } catch {
    return () => null;
  }
  let ended = false;
  return () => {
    if (!ended) {
      ended = true;
      try {
        win?.removeEventListener("scroll", onMove, true);
        win?.removeEventListener("resize", onMove);
      } catch {
        /* torn down */
      }
    }
    return !moved && readViewSig(frame) === before ? before : null;
  };
}

/** The px the mode bar's push adds to the document's height: its own margin,
 *  exactly as `createBarPush` writes it, else nothing. */
function barInset(root: HTMLElement): number {
  const style = root.style;
  if (!style || typeof style.getPropertyValue !== "function") return 0;
  if (style.getPropertyValue("margin-top") !== ANN_BAR_PUSH) return 0;
  if (typeof style.getPropertyPriority === "function" && style.getPropertyPriority("margin-top") !== "important") {
    return 0;
  }
  return parseFloat(ANN_BAR_PUSH);
}

/** Both known and equal. */
export function sameView(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a === b;
}

/**
 * THE CAMERA SCREENSHOTS THIS SEND LEAVES OFF THE WIRE: each picture of a page
 * (`kind: "pane"`, a real `view`, a `page`) for which the same send carries an
 * overview of that page with a real picture, both of the same known view.
 * Ids; the tray's attachments themselves are not touched.
 */
export function shotsShownByOverview(
  lead: readonly Attachment[],
  tray: readonly Attachment[],
): Set<string> {
  const out = new Set<string>();
  const overviews = lead.filter((o) => o.kind === "overview" && !!o.view && o.page !== undefined);
  if (!overviews.length) return out;
  for (const s of tray) {
    if (s.kind !== "pane" || !s.view || s.page === undefined) continue;
    if (overviews.some((o) => o.page === s.page && sameView(o.viewSig, s.viewSig))) out.add(s.id);
  }
  return out;
}
