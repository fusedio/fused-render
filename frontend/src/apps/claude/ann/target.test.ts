// THE ADOPTION — and the three bugs no other suite in this directory could see.
//
// `wire-target.test.ts` proves the seven listeners by calling `wireTarget` itself.
// That is exactly why it passed while the feature was dead in the browser: the
// only real CALLER is `createAnnTarget`, and it (a) set the `__fusedAnnWired`
// guard one line before calling in, so `wireTarget`'s own idempotence check
// fired on the first call and returned a no-op with nothing attached, (b) threw
// the teardown away, so a remount stacked a second set of capture-phase click
// swallowers, and (c) never removed the frame's `load` listener while clearing
// the flag that guarded it, so the next mount bound another one.
//
// So this suite drives the target the way the coordinator does — a fake frame
// holding a fake document, `wireDoc` pointed at the real `wireTarget` — and
// asserts through the LISTENER LIST and through a real dispatched click, which
// is the only evidence that distinguishes "wired" from "believes it is wired".
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

import { describe, expect, test } from "bun:test";

const { createAnnTarget } = await import("./target");
const { isWired, wireTarget } = await import("./wire-target");
import type { AnnAnchor } from "./types";

/** The seven, in the order `wireTarget` attaches them. */
const SEVEN = [
  "keydown",
  "pointerdown:capture",
  "mousedown:capture",
  "keyup",
  "mousemove",
  "click:capture",
  "scroll:capture",
];

/** ONE body object shared by the fake document and its elements: `pathOf` walks
 *  `parentElement` until it reaches `doc.body`, and two objects both spelled
 *  "BODY" is a walk that never arrives. */
const BODY = { tagName: "BODY", nodeType: 1 };

interface Listener {
  type: string;
  fn: (e: unknown) => void;
  capture: boolean;
}

function isCapture(opt: unknown): boolean {
  if (opt === true) return true;
  if (!opt || typeof opt !== "object") return false;
  return !!(opt as { capture?: boolean }).capture;
}

function registry() {
  const listeners: Listener[] = [];
  return {
    listeners,
    /** The listener list as `type[:capture]`, which is what the assertions read. */
    names: () => listeners.map((l) => l.type + (l.capture ? ":capture" : "")),
    add(type: string, fn: (e: unknown) => void, opt?: unknown) {
      listeners.push({ type, fn, capture: isCapture(opt) });
    },
    remove(type: string, fn: (e: unknown) => void, opt?: unknown) {
      const capture = isCapture(opt);
      const i = listeners.findIndex(
        (l) => l.type === type && l.fn === fn && l.capture === capture,
      );
      if (i !== -1) listeners.splice(i, 1);
    },
    fire(type: string, e: Record<string, unknown>) {
      for (const l of [...listeners]) if (l.type === type) l.fn(e);
    },
  };
}

/** An element with a resolvable path: one child of body. */
function child(id?: string) {
  return {
    tagName: "BUTTON",
    id,
    nodeType: 1,
    textContent: "Send",
    children: [],
    previousElementSibling: null,
    parentElement: BODY,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    closest: () => null,
  } as unknown as Element;
}

interface Rig {
  /** Every `openComposer` this instance saw — the proof the click ARRIVED. */
  opened: Array<{ x: number; y: number; anchor: AnnAnchor }>;
  marked: AnnAnchor[];
  renders: number;
  queued: number;
}

/**
 * One frame, one document, one target — assembled the way `useAnnotations` does
 * it, including the real `wireTarget` behind `wireDoc`.
 *
 * `frames` and `docs` are the registries, so a test can count what is attached
 * to each rather than trust either object's own bookkeeping.
 */
function world(opts: { hosted?: boolean } = {}) {
  const docs = registry();
  const doc = {
    body: BODY,
    documentElement: { style: { cursor: "" } as { cursor: string } },
    defaultView: { scrollX: 0, scrollY: 0 } as unknown as Window,
    querySelector: () => null,
    addEventListener: docs.add,
    removeEventListener: docs.remove,
  } as unknown as Document;

  const frames = registry();
  const frame = {
    tagName: "IFRAME",
    contentDocument: doc,
    contentWindow: { location: { href: "http://app.test/index.html" } },
    addEventListener: frames.add,
    removeEventListener: frames.remove,
  } as unknown as HTMLIFrameElement;

  const rig: Rig = { opened: [], marked: [], renders: 0, queued: 0 };

  const make = () =>
    createAnnTarget({
      hosted: !!opts.hosted,
      noPane: () => false,
      markedFrame: () => frame,
      queueRender: () => {
        rig.queued += 1;
      },
      render: () => {
        rig.renders += 1;
      },
      wireDoc: (d) =>
        wireTarget(d, {
          armed: () => true,
          recording: () => false,
          tool: () => "element",
          composerOpen: () => false,
          hl: () => null,
          onDoneChord: () => {},
          onEscape: () => {},
          closeComposer: () => {},
          openComposer: (x, y, anchor) => {
            rig.opened.push({ x, y, anchor });
          },
          markPoint: () => {},
          mark: (anchor) => {
            rig.marked.push(anchor);
          },
          queueRender: () => {
            rig.queued += 1;
          },
        }),
      document: doc,
      win: {
        setInterval: () => 1 as unknown as number,
        clearInterval: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as Window,
    });

  return { doc, docs, frame, frames, rig, make };
}

/** A real dispatched click on the framed document, capture phase — the gesture
 *  the whole feature is. */
function clickIn(w: ReturnType<typeof world>, el: Element = child("send")): void {
  w.docs.fire("click", {
    target: el,
    clientX: 40,
    clientY: 60,
    altKey: false,
    preventDefault() {},
    stopPropagation() {},
  });
}

describe("createAnnTarget adopts the framed document (T:8490-8530)", () => {
  test("start() ATTACHES the seven listeners — the guard is wireTarget's alone", () => {
    const w = world();
    w.make().start();
    // The blocker: this list was EMPTY in every layout, because the guard was
    // written by the caller before the call.
    expect(w.docs.names()).toEqual(SEVEN);
    expect(isWired(w.doc)).toBe(true);
  });

  test("a real click in the framed document reaches openComposer", () => {
    const w = world();
    w.make().start();
    clickIn(w);
    expect(w.rig.opened).toHaveLength(1);
    expect(w.rig.opened[0]!.anchor.anchorId).toBe("send");
    expect(w.rig.opened[0]!.x).toBe(40);
  });

  test("one `load` listener per frame, and the document is wired ONCE", () => {
    const w = world();
    w.make().start();
    expect(w.frames.names()).toEqual(["load"]);
    // A load that brings the SAME document back (the mark leaving and returning
    // as the reader switches the pane's mode) must not stack a second set.
    w.frames.fire("load", {});
    w.frames.fire("load", {});
    expect(w.docs.names()).toEqual(SEVEN);
    clickIn(w);
    expect(w.rig.opened).toHaveLength(1); // not three
  });

  test("the teardown takes all seven off and releases BOTH guards", () => {
    const w = world();
    const stop = w.make().start();
    stop();
    expect(w.docs.names()).toEqual([]);
    expect(w.frames.names()).toEqual([]);
    expect(isWired(w.doc)).toBe(false);
    // And the released document is inert: a click that arrives after the
    // teardown reaches nothing.
    clickIn(w);
    expect(w.rig.opened).toHaveLength(0);
  });

  test("releaseGuards() alone is a full release — listeners included", () => {
    const w = world();
    const t = w.make();
    t.start();
    t.releaseGuards();
    expect(w.docs.names()).toEqual([]);
    expect(w.frames.names()).toEqual([]);
    expect(isWired(w.doc)).toBe(false);
  });

  test("a REMOUNT wires seven again, not fourteen, and only the live instance hears", () => {
    const w = world();
    const first = w.make();
    const stop = first.start();
    stop();

    const second = w.make();
    second.start();
    // The second blocker: the teardown was discarded while the guards were
    // cleared, so this list was the seven twice over — every click swallowed
    // twice, by one live instance and one dead one.
    expect(w.docs.names()).toEqual(SEVEN);
    expect(w.frames.names()).toEqual(["load"]);

    clickIn(w);
    expect(w.rig.opened).toHaveLength(1);
  });

  test("hosted: the poll adopts the frame and re-polling stacks nothing", () => {
    const w = world({ hosted: true });
    const t = w.make();
    const stop = t.start(); // `start` polls once
    expect(w.docs.names()).toEqual(SEVEN);
    t.poll();
    t.poll();
    expect(w.docs.names()).toEqual(SEVEN);
    expect(w.frames.names()).toEqual(["load"]);
    clickIn(w);
    expect(w.rig.opened).toHaveLength(1);
    stop();
    expect(w.docs.names()).toEqual([]);
    expect(w.frames.names()).toEqual([]);
  });

  test("split: a frame that ARRIVES after start() is still adopted", () => {
    // The pane is `AppPane`'s, mounted after this component's effects: `start()`
    // finds nothing, and the only thing that runs afterwards is `sync()` (from
    // the paint, the binds, `onFrameLoad`). It used to adopt nothing in this
    // layout, so a split chat had a marked frame, a painted bar and no listeners
    // at all inside the app.
    const docs = registry();
    const doc = {
      body: BODY,
      documentElement: { style: { cursor: "" } as { cursor: string } },
      defaultView: { scrollX: 0, scrollY: 0 } as unknown as Window,
      querySelector: () => null,
      addEventListener: docs.add,
      removeEventListener: docs.remove,
    } as unknown as Document;
    const frames = registry();
    let live: HTMLIFrameElement | null = null;
    const frame = {
      tagName: "IFRAME",
      contentDocument: doc,
      contentWindow: { location: { href: "http://app.test/index.html" } },
      addEventListener: frames.add,
      removeEventListener: frames.remove,
    } as unknown as HTMLIFrameElement;

    const opened: number[] = [];
    const t = createAnnTarget({
      hosted: false,
      noPane: () => false,
      markedFrame: () => live,
      queueRender: () => {},
      render: () => {},
      wireDoc: (d) =>
        wireTarget(d, {
          armed: () => true,
          recording: () => false,
          tool: () => "element",
          composerOpen: () => false,
          hl: () => null,
          onDoneChord: () => {},
          onEscape: () => {},
          closeComposer: () => {},
          openComposer: (x) => {
            opened.push(x);
          },
          markPoint: () => {},
          mark: () => {},
          queueRender: () => {},
        }),
      document: doc,
    });
    const stop = t.start();
    expect(docs.names()).toEqual([]); // nothing marked yet

    live = frame; // `AppPane` stamps its iframe
    t.sync();
    expect(docs.names()).toEqual(SEVEN);
    expect(frames.names()).toEqual(["load"]);
    // And a further sync per paint stacks nothing.
    t.sync();
    t.sync();
    expect(docs.names()).toEqual(SEVEN);

    docs.fire("click", {
      target: child("go"),
      clientX: 7,
      clientY: 8,
      altKey: false,
      preventDefault() {},
      stopPropagation() {},
    });
    expect(opened).toEqual([7]);

    stop();
    expect(docs.names()).toEqual([]);
    expect(frames.names()).toEqual([]);
  });

  test("the scroll listener is passive-capture and queues one repaint", () => {
    const w = world();
    w.make().start();
    const before = w.rig.queued;
    w.docs.fire("scroll", {});
    expect(w.rig.queued).toBe(before + 1);
  });
});

describe("the guards and the layers a torn-down instance leaves behind", () => {
  test("a STALE `__fusedAnnWired` from a dead instance does not silence the next", () => {
    // `wired` is our own record; the expando is a document expando whose only
    // clearer is our own teardown. An instance that never got to tear down (a
    // crash, a host that dropped the tree without a `pagehide`, or two chat
    // trees over one host frame) leaves it set — and `wireTarget` then returns
    // its no-op with nothing attached. That is round 1's dead-click blocker,
    // reached without a remount and with no console error.
    const w = world();
    (w.doc as unknown as { __fusedAnnWired?: boolean }).__fusedAnnWired = true;
    w.make().start();
    expect(w.docs.names()).toEqual(SEVEN);
    clickIn(w);
    expect(w.rig.opened).toHaveLength(1);
  });

  test("a SECOND instance over one live document replaces the seven, never stacks them", () => {
    // Two chat trees alive over one host frame — "the most recently mounted
    // chat owns it". The first instance is still holding its own teardown, so
    // clearing the expando here and wiring again (what this module used to do)
    // left the first set of capture-phase click swallowers and mark writers
    // bound underneath the second: fourteen listeners, every click swallowed
    // twice and two composers opened for one click (Bugbot, PR #1074).
    const w = world();
    w.make().start(); // …and then dropped without a teardown
    expect(w.docs.names()).toEqual(SEVEN);
    // The DOCUMENT is what the two instances share; the frame's own guard is
    // the watch, and a re-stamped frame is what lets the second instance reach
    // the wiring at all (a live `__fusedAnnWatched` makes it a no-op — the case
    // `release` clears).
    (w.frame as unknown as { __fusedAnnWatched?: boolean }).__fusedAnnWatched = false;
    const stopSecond = w.make().start();
    expect(w.docs.names()).toEqual(SEVEN);
    clickIn(w);
    expect(w.rig.opened).toHaveLength(1);
    // And the newest owner's teardown leaves the document clean.
    stopSecond();
    expect(w.docs.names()).toEqual([]);
  });

  test("removeInjectedLayer takes the XO overlay too — the parent's document", () => {
    // XO IS the hosted layout, so the only teardown that runs for it is the
    // hosted one, and it calls exactly this. Both of the documents it removes
    // from are null in XO (`sync` retargets the layer to null), so without this
    // seam the overlay — `position: fixed`, `z-index: 2147483646`, a crosshair
    // click-swallower over the shell's iframe — was never removed at all.
    const docs = registry();
    const doc = {
      body: BODY,
      documentElement: { style: { cursor: "" } as { cursor: string } },
      defaultView: { scrollX: 0, scrollY: 0 } as unknown as Window,
      querySelector: () => null,
      addEventListener: docs.add,
      removeEventListener: docs.remove,
    } as unknown as Document;
    let removedXO = 0;
    const t = createAnnTarget({
      hosted: true,
      noPane: () => false,
      markedFrame: () => null,
      queueRender: () => {},
      render: () => {},
      wireDoc: () => undefined,
      removeXOLayer: () => {
        removedXO += 1;
      },
      document: doc,
    });
    t.removeInjectedLayer();
    expect(removedXO).toBe(1);
  });

  test("one adoption is ONE paint: the load reached from a sync does not re-render", () => {
    // `render → sync → watch → onFrameLoad → render` was two `resolveLayer`
    // round trips and two full paints per adoption, with `render()`'s own
    // `sync()` making every render a re-entry point.
    const w = world({ hosted: true });
    const t = w.make();
    t.start(); // start() polls, which syncs, which adopts and wires
    const afterAdoption = w.rig.renders;
    // A real load — the app live-reloading on Claude's edits — still paints.
    w.frames.fire("load", {});
    expect(w.rig.renders).toBe(afterAdoption + 1);
    // …and the sync's own adoption paid one paint, not two.
    expect(afterAdoption).toBeLessThanOrEqual(1);
  });
});

// ── SEVERAL INSTANCES TAKE TURNS ON ONE FRAME (`shared`, SPEC §56 WS-55) ────
//
// The workspace panel keeps several chats mounted; the hidden ones are handed
// no target and never unmount. So adoption has to hand over between live
// instances, in whichever order their polls run.

interface Guarded {
  __fusedAnnWatched?: boolean;
  __fusedAnnWired?: boolean;
}

function sharedWorld() {
  const docs = registry();
  const doc = {
    body: BODY,
    documentElement: { style: { cursor: "" } as { cursor: string } },
    defaultView: { scrollX: 0, scrollY: 0 } as unknown as Window,
    querySelector: () => null,
    addEventListener: docs.add,
    removeEventListener: docs.remove,
  } as unknown as Document;
  const frames = registry();
  const frame = {
    tagName: "IFRAME",
    contentDocument: doc,
    contentWindow: { location: { href: "http://app.test/index.html" } },
    addEventListener: frames.add,
    removeEventListener: frames.remove,
  } as unknown as HTMLIFrameElement;
  /** Which instance the host shows — the others are handed null. */
  let shown: string | null = null;
  const make = (name: string) => {
    const rig = { opened: 0, released: 0, arrived: 0, left: 0, queued: 0, armed: true };
    const t = createAnnTarget({
      hosted: true,
      shared: true,
      layerOwner: {},
      noPane: () => false,
      markedFrame: () => (shown === name ? frame : null),
      queueRender: () => {
        rig.queued += 1;
      },
      render: () => {},
      onRelease: () => {
        rig.released += 1;
      },
      onArrive: () => {
        rig.arrived += 1;
      },
      onLeave: () => {
        rig.left += 1;
      },
      wireDoc: (d) =>
        wireTarget(d, {
          armed: () => rig.armed,
          recording: () => false,
          tool: () => "element",
          composerOpen: () => false,
          hl: () => null,
          onDoneChord: () => {},
          onEscape: () => {},
          closeComposer: () => {},
          openComposer: () => {
            rig.opened += 1;
          },
          markPoint: () => {},
          mark: () => {},
          queueRender: () => {},
        }),
      document: doc,
      win: {
        setInterval: () => 1 as unknown as number,
        clearInterval: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as Window,
    });
    return { t, rig };
  };
  const show = (name: string | null) => {
    shown = name;
  };
  const click = () =>
    docs.fire("click", {
      target: child("send"),
      clientX: 1,
      clientY: 2,
      altKey: false,
      preventDefault() {},
      stopPropagation() {},
    });
  return { doc, docs, frame, frames, make, show, click };
}

describe("shared: instances hand one frame over without unmounting", () => {
  test("the shown instance ADOPTS while the hidden one's flags are still on, and owns every click", () => {
    const w = sharedWorld();
    const a = w.make("A");
    const b = w.make("B");
    w.show("A");
    a.t.start();
    b.t.start();
    expect(w.docs.names()).toEqual(SEVEN);
    // B is shown; B's poll runs FIRST, A's release has not run yet.
    w.show("B");
    b.t.poll();
    expect(w.docs.names()).toEqual(SEVEN); // replaced, not stacked
    expect(w.frames.names()).toEqual(["load"]);
    w.click();
    expect(b.rig.opened).toBe(1);
    expect(a.rig.opened).toBe(0);
    // …and A's late release takes nothing of B's.
    a.t.poll();
    expect(a.rig.released).toBe(1);
    expect(a.rig.left).toBe(1);
    expect(w.docs.names()).toEqual(SEVEN);
    expect(w.frames.names()).toEqual(["load"]);
    expect(isWired(w.doc)).toBe(true);
    expect((w.frame as unknown as Guarded).__fusedAnnWatched).toBe(true);
    w.click();
    expect(b.rig.opened).toBe(2);
  });

  test("the other order: the hidden instance RELEASES the page first, then the shown one adopts", () => {
    const w = sharedWorld();
    const a = w.make("A");
    const b = w.make("B");
    w.show("A");
    a.t.start();
    b.t.start();
    w.show("B");
    a.t.poll();
    // A put nothing back that B has not yet taken: the page is clean.
    expect(a.rig.released).toBe(1);
    expect(w.docs.names()).toEqual([]);
    expect(w.frames.names()).toEqual([]);
    expect(isWired(w.doc)).toBe(false);
    expect((w.frame as unknown as Guarded).__fusedAnnWatched).toBe(false);
    b.t.poll();
    expect(w.docs.names()).toEqual(SEVEN);
    w.click();
    expect(b.rig.opened).toBe(1);
    expect(a.rig.opened).toBe(0);
  });

  test("A → B → A: A works again — it re-adopts, re-wires, and hears the arrival", () => {
    const w = sharedWorld();
    const a = w.make("A");
    const b = w.make("B");
    w.show("A");
    a.t.start();
    b.t.start();
    w.show("B");
    b.t.poll();
    a.t.poll();
    w.show("A");
    a.t.poll();
    b.t.poll();
    expect(a.rig.arrived).toBeGreaterThanOrEqual(1);
    expect(b.rig.released).toBe(1);
    expect(w.docs.names()).toEqual(SEVEN);
    expect(w.frames.names()).toEqual(["load"]);
    w.click();
    expect(a.rig.opened).toBe(1);
    expect(b.rig.opened).toBe(0);
  });

  test("a paint's own sync between two polls does not swallow the leave", () => {
    const w = sharedWorld();
    const a = w.make("A");
    w.show("A");
    a.t.start();
    w.show(null);
    a.t.sync(); // a repaint of the hidden chat ran first
    a.t.poll();
    expect(a.rig.left).toBe(1);
    w.show("A");
    a.t.sync();
    a.t.poll();
    expect(a.rig.arrived).toBeGreaterThanOrEqual(1);
  });

  test("a hidden instance's teardown leaves the shown one's guards; the last one leaves the page clean", () => {
    const w = sharedWorld();
    const a = w.make("A");
    const b = w.make("B");
    w.show("A");
    const stopA = a.t.start();
    const stopB = b.t.start();
    w.show("B");
    b.t.poll(); // A has NOT released: its unmount is what comes next
    stopA();
    expect(w.docs.names()).toEqual(SEVEN);
    expect(isWired(w.doc)).toBe(true);
    expect((w.frame as unknown as Guarded).__fusedAnnWatched).toBe(true);
    w.click();
    expect(b.rig.opened).toBe(1);
    stopB();
    expect(w.docs.names()).toEqual([]);
    expect(w.frames.names()).toEqual([]);
    expect(isWired(w.doc)).toBe(false);
    expect((w.frame as unknown as Guarded).__fusedAnnWatched).toBe(false);
  });

  test("a document that loaded while this instance was hidden is wired on its return", () => {
    const w = sharedWorld();
    const a = w.make("A");
    w.show("A");
    a.t.start();
    w.show(null);
    a.t.poll();
    // Nobody listens to the frame now; its document is simply there.
    expect(w.docs.names()).toEqual([]);
    // …and it is a NEW document: the frame navigated while A was hidden.
    const fresh = registry();
    const next = { ...(w.doc as unknown as Record<string, unknown>), addEventListener: fresh.add, removeEventListener: fresh.remove };
    (w.frame as unknown as { contentDocument: unknown }).contentDocument = next;
    w.show("A");
    a.t.poll();
    expect(fresh.names()).toEqual(SEVEN);
    expect(w.docs.names()).toEqual([]);
  });

  test("a layer host removed UNDER us repaints at once; one we removed ourselves does not", () => {
    const docs = registry();
    const mo: { fire: ((records: unknown[]) => void) | null } = { fire: null };
    class MO {
      constructor(cb: (records: unknown[]) => void) {
        mo.fire = cb;
      }
      observe() {}
      disconnect() {}
    }
    const host = {
      nodeType: 1,
      hasAttribute: () => true,
      shadowRoot: { querySelector: () => null },
      remove: () => {},
    };
    let present: typeof host | null = host;
    const doc = {
      body: BODY,
      documentElement: { style: { cursor: "" } },
      defaultView: { scrollX: 0, scrollY: 0, MutationObserver: MO } as unknown as Window,
      querySelector: () => present,
      addEventListener: docs.add,
      removeEventListener: docs.remove,
    } as unknown as Document;
    const frame = {
      tagName: "IFRAME",
      contentDocument: doc,
      contentWindow: { location: { href: "http://app.test/" } },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as HTMLIFrameElement;
    const owner = {};
    let queued = 0;
    let target: HTMLIFrameElement | null = frame;
    const t = createAnnTarget({
      hosted: true,
      shared: true,
      layerOwner: owner,
      noPane: () => false,
      markedFrame: () => target,
      queueRender: () => {
        queued += 1;
      },
      render: () => {},
      wireDoc: () => undefined,
      document: doc,
    });
    t.sync();
    const record = (n: unknown) => ({ addedNodes: [], removedNodes: [n] });
    // Someone else (another instance's release) took the host out.
    mo.fire!([record(host)]);
    expect(queued).toBe(1);
    // We remove it ourselves (our own target went) — no repaint for that.
    (host as unknown as { __fusedAnnLayerOwner?: object }).__fusedAnnLayerOwner = owner;
    const observerBefore = mo.fire;
    target = null;
    t.sync();
    present = null;
    // The observer was disconnected with the release; a stale record handed
    // to its callback still must not repaint for our own removal.
    observerBefore!([record(host)]);
    expect(queued).toBe(1);
  });
});

describe("a browser tab's picture (BT-13)", () => {
  const pictureTarget = (hook?: unknown) => {
    const win: Record<string, unknown> = { location: { href: "about:srcdoc" } };
    if (hook) win.__fusedPick = hook;
    const frame = {
      tagName: "IFRAME",
      classList: { contains: (c: string) => c === "browser-stand-in" },
      contentDocument: null,
      contentWindow: win,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as HTMLIFrameElement;
    return createAnnTarget({
      hosted: true,
      noPane: () => false,
      markedFrame: () => frame,
      queueRender: () => {},
      render: () => {},
      wireDoc: () => () => {},
      document: { querySelector: () => null } as unknown as Document,
    });
  };

  test("with the picture's pick function the target can pick, and is not spot-only", () => {
    const hook = async () => null;
    const t = pictureTarget(hook);
    expect(t.pick()).toBe(hook as never);
    expect(t.pointOnly()).toBe(false);
  });

  test("without it (native cannot pick) every click is a spot", () => {
    const t = pictureTarget();
    expect(t.pick()).toBeNull();
    expect(t.pointOnly()).toBe(true);
  });
});
