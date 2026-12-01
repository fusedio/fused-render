// REACHING INTO A SHIELDED PREVIEW'S PAGE (LeftPeek; owner, 2026-11-29:
// "scroll up and down should work in hover, similar to tasks — otherwise in
// new canvas you can not scroll down to see the list", and the first click
// acts). A preview's frame takes no pointer (the shield, LeftPeek header), so
// the wheel and the press land on the card's body instead. They are handed on
// to the page under the pointer, through every same-origin frame inside it:
//   - THE WHEEL (`forwardWheel`): a copy goes to the element under the
//     pointer first — a page that takes it (a canvas that zooms, a map that
//     pans: `preventDefault`) keeps it; else the nearest box that can still
//     scroll that way scrolls by it (a synthetic wheel scrolls nothing);
//   - THE FIRST PRESS (`replayClick`): the press that makes the card temp is
//     replayed on the element under the pointer — pointerdown, mousedown, the
//     focus a press gives, pointerup, mouseup, click — so it does what it was
//     aimed at, as a right rail card's first click does.

/** Where a point lands in a framed page: the element, its window, and the
 *  point in that window's client coordinates. */
export type Reach = { el: Element; win: Window & typeof globalThis; x: number; y: number };

/** Frames deep a reach goes (a page in a page in a page…), at most. */
const MAX_DEPTH = 8;

/** THE DEEPEST ELEMENT AT A POINT of `frame`'s page (`clientX`/`clientY`:
 *  the frame's own document's client coordinates), through every same-origin
 *  frame under it. Null: the page is not there (not loaded, another origin). */
export function reachAt(frame: HTMLIFrameElement, clientX: number, clientY: number): Reach | null {
  let f = frame;
  let x = clientX;
  let y = clientY;
  let last: Reach | null = null;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const r = f.getBoundingClientRect();
    x -= r.left + f.clientLeft;
    y -= r.top + f.clientTop;
    let doc: Document | null = null;
    try {
      doc = f.contentDocument;
    } catch {
      doc = null;
    }
    const win = f.contentWindow as (Window & typeof globalThis) | null;
    // Another origin's frame: the frame itself is as deep as we reach.
    if (!doc || !win) return last;
    const el = doc.elementFromPoint(x, y);
    if (!el) return last;
    last = { el, win, x, y };
    if (el.tagName !== "IFRAME") return last;
    f = el as HTMLIFrameElement;
  }
  return last;
}

/** What a box's scroll looks like, for `canScroll`. */
export type ScrollFacts = {
  scrollTop: number;
  scrollLeft: number;
  scrollHeight: number;
  scrollWidth: number;
  clientHeight: number;
  clientWidth: number;
  overflowX: string;
  overflowY: string;
  /** The document's own scroller (its `scrollingElement`): it scrolls unless
   *  its overflow says it may not. */
  root: boolean;
};

function allows(overflow: string, root: boolean): boolean {
  if (root) return overflow !== "hidden" && overflow !== "clip";
  return overflow === "auto" || overflow === "scroll" || overflow === "overlay";
}

/** CAN THIS BOX SCROLL BY (`dx`, `dy`) — any of it: it scrolls that way and
 *  is not at that end already. */
export function canScroll(b: ScrollFacts, dx: number, dy: number): boolean {
  if (dy !== 0 && allows(b.overflowY, b.root) && b.scrollHeight > b.clientHeight + 1) {
    if (dy < 0 ? b.scrollTop > 0 : b.scrollTop + b.clientHeight < b.scrollHeight - 1) return true;
  }
  if (dx !== 0 && allows(b.overflowX, b.root) && b.scrollWidth > b.clientWidth + 1) {
    if (dx < 0 ? b.scrollLeft > 0 : b.scrollLeft + b.clientWidth < b.scrollWidth - 1) return true;
  }
  return false;
}

/** A wheel's delta in pixels (`deltaMode`: 0 pixels, 1 lines, 2 pages). */
export function wheelPixels(delta: number, mode: number, page: number): number {
  if (mode === 1) return delta * 16;
  if (mode === 2) return delta * page;
  return delta;
}

function factsOf(el: Element, root: boolean): ScrollFacts {
  const view = el.ownerDocument.defaultView;
  const cs = view?.getComputedStyle(el);
  // The root scroller's overflow is the body's when the root's own is visible.
  let ox = cs?.overflowX ?? "visible";
  let oy = cs?.overflowY ?? "visible";
  if (root && el.ownerDocument.body && el !== el.ownerDocument.body) {
    const bs = view?.getComputedStyle(el.ownerDocument.body);
    if (ox === "visible" && bs) ox = bs.overflowX;
    if (oy === "visible" && bs) oy = bs.overflowY;
  }
  return {
    scrollTop: el.scrollTop,
    scrollLeft: el.scrollLeft,
    scrollHeight: el.scrollHeight,
    scrollWidth: el.scrollWidth,
    clientHeight: el.clientHeight,
    clientWidth: el.clientWidth,
    overflowX: ox,
    overflowY: oy,
    root,
  };
}

/** THE BOX THAT SCROLLS: from `el` up, out through its frames to (not past)
 *  `top`'s page, the first box that can still scroll by (`dx`, `dy`). */
export function scrollerFor(el: Element, dx: number, dy: number, top: HTMLIFrameElement): Element | null {
  let at: Element | null = el;
  for (let hops = 0; at && hops < 4096; hops++) {
    const doc: Document = at.ownerDocument;
    const root = doc.scrollingElement;
    if (at !== root && canScroll(factsOf(at, false), dx, dy)) return at;
    const up: Element | null = at.parentElement;
    if (up) {
      at = up;
      continue;
    }
    // The document's top: its own scroller, then out to the frame it is in.
    if (root && canScroll(factsOf(root, true), dx, dy)) return root;
    const frame = doc.defaultView?.frameElement ?? null;
    if (!frame || frame === top) return null;
    at = frame;
  }
  return null;
}

/** THE WHEEL, HANDED ON (header). True when the page took it (its own
 *  handler, or a box scrolled): the card's wheel is then spent. */
export function forwardWheel(frame: HTMLIFrameElement, e: WheelEvent): boolean {
  const at = reachAt(frame, e.clientX, e.clientY);
  if (!at) return false;
  const copy = new at.win.WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: at.win,
    clientX: at.x,
    clientY: at.y,
    screenX: e.screenX,
    screenY: e.screenY,
    deltaX: e.deltaX,
    deltaY: e.deltaY,
    deltaZ: e.deltaZ,
    deltaMode: e.deltaMode,
    ctrlKey: e.ctrlKey,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    metaKey: e.metaKey,
  });
  if (!at.el.dispatchEvent(copy)) return true;
  // A pinch (ctrl + wheel) is a zoom, never a scroll.
  if (e.ctrlKey) return false;
  const box = scrollerFor(at.el, e.deltaX, e.deltaY, frame);
  if (!box) return false;
  box.scrollBy({
    left: wheelPixels(e.deltaX, e.deltaMode, box.clientWidth),
    top: wheelPixels(e.deltaY, e.deltaMode, box.clientHeight),
    behavior: "instant",
  });
  return true;
}

const FOCUSABLE =
  "a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex='-1']), [contenteditable=''], [contenteditable='true']";

/** THE FIRST PRESS, REPLAYED (header) at `clientX`/`clientY` of `frame`'s
 *  document, with the press's keys. False: nothing there to press. */
export function replayClick(
  frame: HTMLIFrameElement,
  clientX: number,
  clientY: number,
  keys: { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; screenX: number; screenY: number },
): boolean {
  const at = reachAt(frame, clientX, clientY);
  if (!at || at.el.tagName === "IFRAME") return false;
  const { el, win } = at;
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: win,
    clientX: at.x,
    clientY: at.y,
    screenX: keys.screenX,
    screenY: keys.screenY,
    button: 0,
    ctrlKey: keys.ctrlKey,
    shiftKey: keys.shiftKey,
    altKey: keys.altKey,
    metaKey: keys.metaKey,
  };
  const ptr = { ...base, pointerId: 1, pointerType: "mouse", isPrimary: true };
  // A pointerdown the page cancels takes the mouse events with it (Pointer
  // Events' rule); the click comes regardless.
  const down = el.dispatchEvent(new win.PointerEvent("pointerdown", { ...ptr, buttons: 1 }));
  const mouseDown = down && el.dispatchEvent(new win.MouseEvent("mousedown", { ...base, buttons: 1, detail: 1 }));
  if (mouseDown) {
    const target = el.closest(FOCUSABLE);
    if (target instanceof win.HTMLElement) target.focus({ preventScroll: true });
  }
  el.dispatchEvent(new win.PointerEvent("pointerup", { ...ptr, buttons: 0 }));
  if (down) el.dispatchEvent(new win.MouseEvent("mouseup", { ...base, buttons: 0, detail: 1 }));
  el.dispatchEvent(new win.MouseEvent("click", { ...base, buttons: 0, detail: 1 }));
  return true;
}
