// A DRAG THAT LOST ITS POINTERUP STILL ENDS (Akshil, 2026-12-07: "if i drag
// resize sliders and move out of application the pointer doesn't get
// released … i cannot interact with application unless i click on slider
// again").
//
// A seam drag ends on its own `pointerup`, but a button released OUTSIDE the
// app's window never sends one there (the native window, an iframe that took
// the pointer). The drag then lives on: the row's frames stay inert
// (`is-seam-drag`), the body keeps its col-resize cursor, and the next move
// still resizes. Whatever ends the gesture first ends it here, once:
//
//   * a move with no button held — the release happened somewhere we could
//     not see; the first move back in tells us;
//   * the seam losing its pointer capture (the system took it back);
//   * the window losing focus (a click in another app);
//   * a new press anywhere — no drag outlives the next click.
//
// The caller's `end` runs at most once; the returned `detach` drops every
// listener and must be called by the caller's own end (pointerup) too.
// `pointerId` null matches any pointer (a caller that never learnt it); `el`
// null is a drag with no capture to lose.
export function onDragLost(
  el: Element | null,
  pointerId: number | null,
  end: () => void,
  win: Pick<Window, "addEventListener" | "removeEventListener"> = window,
): () => void {
  let done = false;
  const detach = () => {
    if (done) return;
    done = true;
    win.removeEventListener("pointermove", onMove, true);
    win.removeEventListener("pointerdown", onDown, true);
    win.removeEventListener("blur", fire);
    el?.removeEventListener("lostpointercapture", onLost);
  };
  function fire() {
    if (done) return;
    detach();
    // Give the capture back too: a lost release leaves the seam as the capture target, so later clicks would still land on it.
    if (el && pointerId !== null) {
      try { if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId); } catch { /* element gone or pointer already released */ }
    }
    end();
  }
  function onMove(e: PointerEvent) {
    if ((pointerId === null || e.pointerId === pointerId) && e.buttons === 0) fire();
  }
  function onDown() {
    fire();
  }
  function onLost(e: Event) {
    if (pointerId === null || (e as PointerEvent).pointerId === pointerId) fire();
  }
  win.addEventListener("pointermove", onMove, true);
  win.addEventListener("pointerdown", onDown, true);
  win.addEventListener("blur", fire);
  el?.addEventListener("lostpointercapture", onLost);
  return detach;
}
