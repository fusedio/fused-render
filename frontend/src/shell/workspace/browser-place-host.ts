// THE HOST'S HALF OF A BROWSER TAB'S NATIVE VIEW (platform/lib/browser-place has the message and the maths). A
// browser tab's page, in a tab frame, says where its empty box is (`browserPlace`, frame CSS px) and whether it wants
// the view at all. This module, in the window's TOP document, owns the rest because only it knows which tab is shown,
// where the frame sits and what of the shell is drawn over the frames:
//
//   - it adds the frame's offset (window CSS px, never devicePixelRatio) and clips to the frame;
//   - it sends `rect: null` for a tab that is not the shown one, a hidden frame, a hidden window, while the right
//     panel's seam is dragged (`is-seam-drag`), and while any shell overlay that would sit UNDER the native view is up:
//     a menu, a popover, a dialog, a listbox, a tooltip, a hint card, a modal (OVERLAYS) whose box meets the view's;
//   - it sends `rect: null` when the page withdraws (its own popover, a state with nothing to show), when the frame
//     goes (tab closed, page navigated away) and when the host unmounts;
//   - it re-measures on every report, host render, window resize, the frames box's resize, any DOM change in the top
//     document (overlays mounting, classes flipping) and transition ends, throttled to one pass per animation frame,
//     and posts only what changed.
//
// Nothing is posted without the desktop app's channel (`post` false): the page then shows its "no engine here" state.
import { asPlaceRect, BROWSER_TAB_ID_RE, browserPlaceMessage, coversAny, placeRect, samePlace, type PlaceRect } from "@platform/lib/browser-place";
import { WS_SEAM_DRAG_CLASS } from "@platform/lib/workspace-bridge";

/** Shell UI that floats over the frames. Matched only when its box meets the view's, so a listbox in the strip or a
 *  panel beside the frames never hides it. */
export const OVERLAYS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  ".modal-overlay",
  ".hint-panel",
  "[data-radix-popper-content-wrapper]",
].join(", ");

/** After a DOM change, look again once fades have run: a closing card stays `visibility: visible` for its fade. */
const SETTLE_MS = 350;

export interface BrowserPlacesDeps {
  /** The tab frame whose window is `win`, else null (gone). */
  frameOf(win: Window): HTMLIFrameElement | null;
  /** The shown tab's frame. */
  activeFrame(): HTMLIFrameElement | null;
  /** Post on the native workspace channel; false when there is none. */
  post(message: string): boolean;
  hasNative(): boolean;
  /** The element to look for overlays and drags in (the top document). */
  doc?: Document;
}

interface Want {
  id: string;
  rect: PlaceRect | null;
}

function visible(el: Element, win: Window): PlaceRect | null {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const cs = win.getComputedStyle(el);
  if (cs.visibility === "hidden" || cs.display === "none") return null;
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

export function createBrowserPlaces(deps: BrowserPlacesDeps) {
  const doc = deps.doc ?? document;
  const win = doc.defaultView ?? window;
  const wants = new Map<Window, Want>();
  const sent = new Map<string, PlaceRect | null>();
  let raf = 0;
  let settle = 0;
  let mo: MutationObserver | null = null;
  let ro: ResizeObserver | null = null;
  let watching = false;

  const post = (id: string, rect: PlaceRect | null) => {
    if (sent.has(id) && samePlace(sent.get(id) ?? null, rect)) return;
    if (deps.post(browserPlaceMessage(id, rect))) sent.set(id, rect);
  };

  const overlayRects = (): PlaceRect[] => {
    const out: PlaceRect[] = [];
    for (const el of Array.from(doc.querySelectorAll(OVERLAYS))) {
      const r = visible(el, win);
      if (r) out.push(r);
    }
    return out;
  };

  const blockedNow = () => doc.hidden || !!doc.querySelector("." + WS_SEAM_DRAG_CLASS);

  const measure = () => {
    raf = 0;
    const active = deps.activeFrame();
    const blocked = blockedNow();
    let overlays: PlaceRect[] | null = null;
    // Per tab id: the shown frame's box wins (two strip tabs on one id cannot both show).
    const next = new Map<string, PlaceRect | null>();
    for (const [w, want] of Array.from(wants)) {
      const frame = deps.frameOf(w);
      if (!frame || !frame.isConnected) {
        wants.delete(w);
        if (!next.has(want.id)) next.set(want.id, null);
        continue;
      }
      let rect: PlaceRect | null = null;
      if (!blocked && frame === active && want.rect) {
        const fr = frame.getBoundingClientRect();
        const box = { x: fr.left + frame.clientLeft, y: fr.top + frame.clientTop, w: frame.clientWidth, h: frame.clientHeight };
        rect = box.w > 0 && box.h > 0 ? placeRect(want.rect, box) : null;
        if (rect && coversAny(rect, (overlays ??= overlayRects()))) rect = null;
      }
      if (rect || !next.has(want.id)) next.set(want.id, rect);
    }
    const wanted = new Set(Array.from(wants.values(), (w) => w.id));
    for (const [id, rect] of next) {
      post(id, rect);
      // Its frame went: hidden once, then forgotten.
      if (!rect && !wanted.has(id)) sent.delete(id);
    }
    // An id no frame wants any more and none reported this pass: hide it once.
    for (const id of Array.from(sent.keys())) {
      if (next.has(id)) continue;
      post(id, null);
      sent.delete(id);
    }
    if (!wants.size) unwatch();
  };

  const schedule = () => {
    if (!wants.size && !sent.size) return;
    if (!raf) raf = win.requestAnimationFrame(measure);
  };

  const scheduleSettled = () => {
    schedule();
    win.clearTimeout(settle);
    settle = win.setTimeout(schedule, SETTLE_MS);
  };

  const watch = () => {
    if (watching) return;
    watching = true;
    win.addEventListener("resize", schedule);
    doc.addEventListener("visibilitychange", schedule);
    doc.addEventListener("transitionend", schedule, true);
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(scheduleSettled);
      mo.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open", "data-state"] });
    }
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(schedule);
      const box = doc.querySelector(".ws-frames");
      if (box) ro.observe(box);
    }
  };

  function unwatch() {
    if (!watching) return;
    watching = false;
    win.removeEventListener("resize", schedule);
    doc.removeEventListener("visibilitychange", schedule);
    doc.removeEventListener("transitionend", schedule, true);
    mo?.disconnect();
    ro?.disconnect();
    mo = ro = null;
  }

  return {
    /** A page's report (workspace-bridge `browserPlace`). True when the window will show the view. */
    report(from: Window, id: unknown, rect: unknown): boolean {
      if (typeof id !== "string" || !BROWSER_TAB_ID_RE.test(id) || !deps.frameOf(from)) return false;
      wants.set(from, { id, rect: rect === null ? null : asPlaceRect(rect) });
      if (!deps.hasNative()) return false;
      watch();
      schedule();
      return true;
    },
    /** Something the host changed (the shown tab, its layout): measure again. */
    schedule,
    /** The host unmounts: every view this window showed goes. */
    dispose() {
      if (raf) win.cancelAnimationFrame(raf);
      win.clearTimeout(settle);
      raf = 0;
      unwatch();
      for (const id of Array.from(sent.keys())) post(id, null);
      sent.clear();
      wants.clear();
    },
  };
}

export type BrowserPlaces = ReturnType<typeof createBrowserPlaces>;
