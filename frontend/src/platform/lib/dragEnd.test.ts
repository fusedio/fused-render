// onDragLost: a drag whose pointerup never came (released outside the window)
// still ends — once — and a drag that ended normally leaves nothing behind.
import { expect, test } from "bun:test";
import { onDragLost } from "./dragEnd";

function ev(type: string, init: { pointerId?: number; buttons?: number } = {}): Event {
  const e = new Event(type);
  Object.assign(e, { pointerId: init.pointerId ?? 1, buttons: init.buttons ?? 0 });
  return e;
}

function setup(pointerId: number | null = 1) {
  const win = new EventTarget() as unknown as Window;
  const el = new EventTarget() as unknown as Element;
  let ends = 0;
  const detach = onDragLost(el, pointerId, () => ends++, win);
  return { win, el, detach, ends: () => ends };
}

test("a move with a button held is the drag; a move with none ends it, once", () => {
  const s = setup();
  s.win.dispatchEvent(ev("pointermove", { buttons: 1 }));
  expect(s.ends()).toBe(0);
  s.win.dispatchEvent(ev("pointermove", { buttons: 0 }));
  s.win.dispatchEvent(ev("pointermove", { buttons: 0 }));
  expect(s.ends()).toBe(1);
});

test("another pointer's buttonless move is not this drag's release", () => {
  const s = setup(1);
  s.win.dispatchEvent(ev("pointermove", { pointerId: 2, buttons: 0 }));
  expect(s.ends()).toBe(0);
});

test("lost capture, a blur, or a new press ends it", () => {
  for (const [target, type] of [["el", "lostpointercapture"], ["win", "blur"], ["win", "pointerdown"]] as const) {
    const s = setup();
    s[target].dispatchEvent(ev(type, { buttons: 1 }));
    expect(s.ends()).toBe(1);
  }
});

test("detached by the drag's own pointerup: nothing that follows ends it again", () => {
  const s = setup();
  s.detach();
  s.el.dispatchEvent(ev("lostpointercapture"));
  s.win.dispatchEvent(ev("pointermove", { buttons: 0 }));
  s.win.dispatchEvent(ev("blur"));
  expect(s.ends()).toBe(0);
});

test("no pointer id and no element: any buttonless move ends it", () => {
  const win = new EventTarget() as unknown as Window;
  let ends = 0;
  onDragLost(null, null, () => ends++, win);
  win.dispatchEvent(ev("pointermove", { pointerId: 7, buttons: 0 }));
  expect(ends).toBe(1);
});

test("a lost drag releases the seam's pointer capture", () => {
  const s = setup();
  let released = -1;
  Object.assign(s.el, { hasPointerCapture: () => true, releasePointerCapture: (id: number) => (released = id) });
  s.win.dispatchEvent(ev("blur"));
  expect(released).toBe(1);
});
