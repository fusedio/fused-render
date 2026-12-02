// WHICH VIEW A PICTURE IS OF (SPEC §56 WS-56, D1572): a page's camera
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
// UNKNOWN IS NEVER "THE SAME": a document that cannot be read (a cross-origin
// frame such as the canvas workbench, or any throw) has no signature, and a
// picture without one is never dropped.
import { ANN_BAR_PUSH } from "../ann/types";
import type { Attachment } from "./types";

/** The view signature of the frame's document now, or null when it cannot be
 *  read: "scrollX,scrollY,viewportW,viewportH,scrollW,scrollH", rounded, the
 *  height without the mode bar's push. */
export function readViewSig(frame: HTMLIFrameElement | null | undefined): string | null {
  try {
    const doc = frame?.contentDocument;
    if (!doc) return null;
    const win = doc.defaultView;
    const root = doc.documentElement;
    if (!win || !root) return null;
    const se = (doc.scrollingElement as Element | null) ?? root;
    const nums = [
      win.scrollX ?? se.scrollLeft,
      win.scrollY ?? se.scrollTop,
      win.innerWidth,
      win.innerHeight,
      se.scrollWidth,
      se.scrollHeight - barInset(root),
    ];
    if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
    return nums.map((n) => Math.round(n)).join(",");
  } catch {
    return null;
  }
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
