// THE COORDINATOR, DRIVEN BY A CLICK — the one path every other suite in this
// directory stops short of.
//
// `mode.test.ts` proves the transitions, `store.test.ts` the round, `geometry`
// the arithmetic and `wire-target.test.ts` the seven listeners against a document
// it wires itself. None of them joins the two ends: a click that lands in the
// framed app, travels through the listeners the hook attached, opens the
// composer with the anchor the click built, and comes back as a chip.
//
// So the hook is mounted for real (`react-test-renderer`) over a fake frame
// holding a fake document with a working listener registry, and the gesture is
// DISPATCHED rather than simulated by calling the hook's own seams. That is the
// difference that matters: the blockers this suite exists for were all in the
// wiring between those two ends, and every assertion here fails without them.
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

import { beforeEach, describe, expect, test } from "bun:test";
import { act, create } from "react-test-renderer";

const { useAnnotations, seatsAria, pictureOtherPages } = await import("./useAnnotations");
const { createMemoryParamsStore } = await import("../params/store");
const { isMac } = await import("@platform/lib/platform");
import type { AnnotationsApi } from "./useAnnotations";
import type { AnnPage } from "./types";
const { ANN_OFFSCREEN_OTHER_PAGE, ANN_OFFSCREEN_PAGE_CAP } = await import("./types");
import type { PageShot } from "./page-shots";
import type { Annotation } from "./types";
import type { CaptureResult } from "../shots/types";

/** ONE body object shared by the fake document and its elements: `pathOf` walks
 *  `parentElement` until it reaches `doc.body`. */
const BODY = { tagName: "BODY", nodeType: 1 };

interface Listener {
  type: string;
  fn: (e: unknown) => void;
}

function registry() {
  const listeners: Listener[] = [];
  return {
    listeners,
    add(type: string, fn: (e: unknown) => void) {
      listeners.push({ type, fn });
    },
    remove(type: string, fn: (e: unknown) => void) {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i !== -1) listeners.splice(i, 1);
    },
    fire(type: string, e: Record<string, unknown>) {
      for (const l of [...listeners]) if (l.type === type) l.fn(e);
    },
  };
}

/** Enough of an element for `buildToolNode` and the doors. */
function elem(tag: string): Record<string, unknown> {
  const classes = new Set<string>();
  const node: Record<string, unknown> = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    id: "",
    type: "",
    hidden: false,
    innerHTML: "",
    textContent: "",
    className: "",
    dataset: {},
    style: {} as Record<string, string>,
    children: [] as unknown[],
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    setAttribute: () => {},
    append: (...kids: unknown[]) => {
      (node.children as unknown[]).push(...kids);
    },
    appendChild: (kid: unknown) => {
      (node.children as unknown[]).push(kid);
    },
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return node;
}

/** The composer node, hand-built: the real one is `AnnPopover`'s imperative
 *  node, which needs a DOM to build. What the placement and the commit touch is
 *  the textarea, the style and the classList. */
function popNode(ownDoc: Document) {
  const ta = { value: "", placeholder: "", focus: () => {}, setSelectionRange: () => {} };
  const classes = new Set<string>();
  const pop = {
    // OWNERSHIP is what `isPortaled` asks: a card whose owner IS the chat's
    // document is at home, which is where the split layout's card always is.
    ownerDocument: ownDoc,
    style: { display: "none" } as Record<string, string>,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    querySelector: (sel: string) => (sel === "textarea" ? ta : null),
    contains: () => false,
    getRootNode: () => null,
  };
  return { pop: pop as unknown as HTMLElement, ta };
}

/** A stylesheet read that answers everything the bar's paint asks and means
 *  nothing: `barTheme` copies tokens across documents and `barFit` measures the
 *  fold, and neither has anything to measure in a renderer with no CSS. */
function css() {
  return {
    getPropertyValue: () => "",
    columnGap: "0px",
    paddingLeft: "0px",
    paddingRight: "0px",
  } as unknown as CSSStyleDeclaration;
}

/** The chat's own document — one we can build nodes in, which is what makes the
 *  hook treat it as a document at all. */
function ownDocument() {
  const own = registry();
  /** The chat's WINDOW's listeners (`message`, for the canvas node ask). */
  const view = registry();
  const root = elem("html");
  (root.style as Record<string, unknown>).setProperty = () => {};
  (root.style as Record<string, unknown>).removeProperty = () => {};
  const doc = {
    body: elem("body"),
    documentElement: root,
    createElement: (tag: string) => elem(tag),
    querySelector: () => null,
    addEventListener: own.add,
    removeEventListener: own.remove,
    // No MutationObserver and no ResizeObserver: this document is the CHAT's,
    // and the two effects that want them degrade to doing nothing, which is the
    // documented answer for a host without them.
    defaultView: {
      location: { origin: "http://app.test" },
      addEventListener: view.add,
      removeEventListener: view.remove,
      // `barTheme` reads THIS document's palette to copy it onto a bar standing
      // in another one.
      getComputedStyle: () => css(),
    } as unknown as Window,
  };
  return { doc: doc as unknown as Document, own, view };
}

/** The framed app: a document with a real listener registry, in a frame whose
 *  `load` already fired (`about:blank` would mean "the first one is coming"). */
function framed() {
  const docs = registry();
  const doc = {
    body: BODY,
    documentElement: { style: { cursor: "" } as { cursor: string } },
    defaultView: { scrollX: 0, scrollY: 0 } as unknown as Window,
    querySelector: () => null,
    // The paint RESOLVES an element anchor back to its element, so the fake
    // document has to be able to answer that — otherwise the pin has no box.
    getElementById: (id: string) => appButton(id, id === "send" ? "Send" : id),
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
  return { doc, docs, frame, frames };
}

/** A button in the app, with a resolvable id. */
function appButton(id = "send", text = "Send") {
  return {
    tagName: "BUTTON",
    id,
    nodeType: 1,
    textContent: text,
    children: [],
    previousElementSibling: null,
    parentElement: BODY,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 20 }),
    closest: () => null,
  } as unknown as Element;
}

// ── the mount ───────────────────────────────────────────────────────────────

let api: AnnotationsApi | null = null;
const mounted: Array<ReturnType<typeof create>> = [];

function Probe(props: {
  frame: HTMLIFrameElement;
  ownDoc: Document;
  pop: HTMLElement;
  /** `ok: false` is a composer that REFUSED the send — the round must then stay
   *  armed rather than disarming over notes nobody was handed. */
  autoSubmits: { n: number; ok?: boolean };
  /** A chat with pages (SPEC §56 WS-55): the page on screen. */
  page?: () => AnnPage | null;
  /** The host's marked frame, when it moves (a tab switch); else `frame`. */
  target?: () => HTMLIFrameElement | null;
  /** The paint queue's frame; at once unless a test holds paints back. */
  raf?: (cb: () => void) => void;
  /** `chat_only`: the target is the host's frame (a cross-origin one is XO). */
  hosted?: boolean;
}) {
  const [params] = [PARAMS];
  const ann = useAnnotations({
    params,
    hosted: props.hosted ?? false,
    noPane: false,
    annotateTarget: props.target ?? (() => props.frame),
    ...(props.page ? { page: props.page } : {}),
    canSend: () => true,
    autoSubmit: () => {
      props.autoSubmits.n += 1;
      return props.autoSubmits.ok !== false;
    },
    document: props.ownDoc,
    raf: props.raf ?? ((cb) => cb()),
  });
  api = ann;
  ann.bindPop(props.pop);
  return null;
}

let PARAMS = createMemoryParamsStore();

beforeEach(() => {
  PARAMS = createMemoryParamsStore();
  api = null;
});

function mount(
  page?: () => AnnPage | null,
  owner?: ReturnType<typeof registry>,
  target?: () => HTMLIFrameElement | null,
  raf?: (cb: () => void) => void,
  hosted?: boolean,
) {
  const f = framed();
  // The tab page's own document, which owns the target frame (SPEC §56 WS-55).
  if (owner) {
    (f.frame as unknown as { ownerDocument: unknown }).ownerDocument = {
      addEventListener: (t: string, fn: (e: unknown) => void, cap?: unknown) => {
        if (cap === true) owner.add(t, fn);
      },
      removeEventListener: (t: string, fn: (e: unknown) => void, cap?: unknown) => {
        if (cap === true) owner.remove(t, fn);
      },
    };
  }
  const o = ownDocument();
  const p = popNode(o.doc);
  const autoSubmits = { n: 0 };
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(
      <Probe
        frame={f.frame}
        ownDoc={o.doc}
        pop={p.pop}
        autoSubmits={autoSubmits}
        {...(page ? { page } : {})}
        {...(target ? { target } : {})}
        {...(raf ? { raf } : {})}
        {...(hosted ? { hosted } : {})}
      />,
    );
  });
  mounted.push(r);
  return { ...f, ...o, ...p, autoSubmits, r };
}

/** The real gesture: a capture-phase click in the framed document. */
function clickApp(w: ReturnType<typeof mount>, el: Element = appButton()): void {
  act(() => {
    w.docs.fire("click", {
      target: el,
      clientX: 120,
      clientY: 90,
      altKey: false,
      preventDefault() {},
      stopPropagation() {},
    });
  });
}

function pressEscapeInApp(w: ReturnType<typeof mount>): void {
  act(() => {
    w.docs.fire("keydown", { key: "Escape", preventDefault() {} });
  });
}

/** The ✓ Done chord, spelled for whichever platform the suite is running on —
 *  `isMod` is EXCLUSIVE, so a hard-coded `metaKey` would pass on a Mac and
 *  quietly test nothing in CI. */
function doneChord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "Enter",
    metaKey: isMac,
    ctrlKey: !isMac,
    shiftKey: false,
    altKey: false,
    preventDefault() {},
    ...over,
  };
}

function arm(): void {
  act(() => api!.arm());
}

// ── the tests ───────────────────────────────────────────────────────────────

test("the hook WIRES the framed document — seven listeners, from the mount", () => {
  const w = mount();
  expect(w.docs.listeners.map((l) => l.type)).toEqual([
    "keydown",
    "pointerdown",
    "mousedown",
    "keyup",
    "mousemove",
    "click",
    "scroll",
  ]);
  expect(w.frames.listeners.map((l) => l.type)).toEqual(["load"]);
});

test("a REAL click in the framed app opens the composer on the clicked element", () => {
  const w = mount();
  arm();
  expect(api!.mode).toBe("comment");
  clickApp(w);
  // The composer opened, aimed, with the anchor the click built.
  expect(w.pop.style.display).toBe("block");
  expect(w.ta.placeholder).toBe("What about this element?");
  expect(w.ta.value).toBe("");
});

test("click → type → commit is a note, and the note is a chip", () => {
  const w = mount();
  arm();
  clickApp(w);
  w.ta.value = "make this blue";
  act(() => api!.popHandlers.commit(w.ta.value));

  expect(api!.annotations).toHaveLength(1);
  const note = api!.annotations[0]!;
  expect(note.content).toBe("make this blue");
  // The ANCHOR is the click's, not a stand-in: the element's id, its tag and
  // the 80-char digest the `<annotations>` stanza prints.
  expect(note.anchorId).toBe("send");
  expect(note.tag).toBe("button");
  expect(note.text).toBe("Send");
  expect(api!.chips).toHaveLength(1);
  expect(api!.chips[0]!.label).toBe("A");
  expect(api!.chips[0]!.note.content).toBe("make this blue");
  // The composer went home on the commit.
  expect(w.pop.style.display).toBe("none");
});

test("the committed note PAINTS ITS PIN, with no other trigger", () => {
  // The chips are React's and follow the list for free. The pins are the
  // painter's imperative nodes, and a store write is the only event that says
  // the list changed — so the write has to ask for the frame, or a note gets its
  // chip and no pin until an unrelated resize or scroll repaints.
  const w = mount();
  const kids: Array<Record<string, unknown>> = [];
  const pins = {
    innerHTML: "",
    style: {} as Record<string, string>,
    appendChild: (n: Record<string, unknown>) => {
      kids.push(n);
    },
    ownerDocument: {
      createElement: () => ({
        className: "",
        style: {} as Record<string, string>,
        textContent: "",
        title: "",
        onclick: null,
      }),
    },
  } as unknown as HTMLElement;
  const hl = { style: {} as Record<string, string> } as unknown as HTMLElement;
  // The stage takes CHILDREN, because the split layout's composer stands in it:
  // the card's left/top are framed-viewport pixels, so its containing block has
  // to be the box those are measured against (QA round 2, item 3).
  const stage = {
    clientWidth: 800,
    clientHeight: 600,
    appendChild: () => {},
  } as unknown as HTMLElement;
  act(() => api!.bindPins({ pins, hl, stage }));

  arm();
  clickApp(w);
  act(() => api!.popHandlers.commit("make this blue"));

  expect(kids).toHaveLength(1);
  expect(kids[0]!.className).toBe("annpin");
  expect(kids[0]!.textContent).toBe("A");
});

test("the Point tool pins the SPOT, in page coordinates", () => {
  const w = mount();
  arm();
  act(() => api!.setTool("point"));
  clickApp(w);
  w.ta.value = "too much space here";
  act(() => api!.popHandlers.commit(w.ta.value));

  const note = api!.annotations[0]!;
  expect(note.kind).toBe("point");
  expect(note.x).toBe(120);
  expect(note.y).toBe(90);
  // A forced point over a real element NAMES it — as a hint, never the anchor.
  expect(note.nearPath).toBe("#send");
  expect(note.anchorId).toBeUndefined();
  expect(api!.chips[0]!.point).toBe(true);
});

test("Alt overrides the tool for ONE click, in both directions", () => {
  const w = mount();
  arm();
  act(() => {
    w.docs.fire("click", {
      target: appButton(),
      clientX: 10,
      clientY: 10,
      altKey: true, // Element tool + Alt = a point
      preventDefault() {},
      stopPropagation() {},
    });
  });
  act(() => api!.popHandlers.commit("here"));
  expect(api!.annotations[0]!.kind).toBe("point");
});

test("a click while a walkthrough RECORDS is a stamped mark, with no composer", () => {
  const f = framed();
  const o = ownDocument();
  const p = popNode(o.doc);
  function Rec() {
    const ann = useAnnotations({
      params: PARAMS,
      hosted: false,
      noPane: false,
      annotateTarget: () => f.frame,
      canSend: () => true,
      autoSubmit: () => true,
      recorder: () => ({
        recording: () => true,
        settling: () => false,
        end: () => {},
        discard: () => {},
        abandon: () => {},
      }),
      document: o.doc,
      raf: (cb) => cb(),
    });
    api = ann;
    ann.bindPop(p.pop);
    return null;
  }
  act(() => {
    mounted.push(create(<Rec />));
  });
  // The mic arms the mode (T:7860) — every one of the seven handlers gates on
  // `armed()`, recording or not.
  act(() => api!.arm());
  act(() => {
    f.docs.fire("click", {
      target: appButton("freq", "Frequency"),
      clientX: 5,
      clientY: 5,
      altKey: false,
      preventDefault() {},
      stopPropagation() {},
    });
  });
  // A34/A31: the click IS the note, immediately — nothing grabs focus while the
  // reader is talking.
  expect(api!.annotations).toHaveLength(1);
  expect(api!.annotations[0]!.content).toBe("");
  expect(api!.annotations[0]!.anchorId).toBe("freq");
  expect(p.pop.style.display).toBe("none");
});

// The mic prompt's own window: `recording()` is already true (the mode wears
// its recording face) but the recorder has no clock yet, so its mark writer
// declines. The click is the WALKTHROUGH's — dropped, not written as a typed
// note under a bar that says "Voice annotation" (Bugbot, PR #1074).
test("a click inside the START window mints nothing at all", () => {
  const f = framed();
  const o = ownDocument();
  const p = popNode(o.doc);
  function Starting() {
    const ann = useAnnotations({
      params: PARAMS,
      hosted: false,
      noPane: false,
      annotateTarget: () => f.frame,
      canSend: () => true,
      autoSubmit: () => true,
      recorder: () => ({
        recording: () => true, // "starting" counts as recording
        settling: () => false,
        end: () => {},
        discard: () => {},
        abandon: () => {},
      }),
      // What `ann/rec.ts` answers before the mic arrives: nothing to stamp.
      recMark: () => null,
      recMarkPoint: () => null,
      document: o.doc,
      raf: (cb) => cb(),
    });
    api = ann;
    ann.bindPop(p.pop);
    return null;
  }
  act(() => {
    mounted.push(create(<Starting />));
  });
  act(() => api!.arm());
  act(() => {
    f.docs.fire("click", {
      target: appButton("freq", "Frequency"),
      clientX: 5,
      clientY: 5,
      altKey: false,
      preventDefault() {},
      stopPropagation() {},
    });
  });
  expect(api!.annotations).toHaveLength(0);
  expect(p.pop.style.display).toBe("none"); // and no composer either
});

test("Escape inside the FRAMED document closes the composer, then discards", () => {
  const w = mount();
  arm();
  clickApp(w);
  w.ta.value = "make this blue";
  act(() => api!.popHandlers.commit(w.ta.value));
  expect(api!.annotations).toHaveLength(1);

  // Second note, left OPEN — the first Escape is the composer's.
  clickApp(w, appButton("other", "Other"));
  expect(w.pop.style.display).toBe("block");
  pressEscapeInApp(w);
  expect(w.pop.style.display).toBe("none");
  expect(api!.annotations).toHaveLength(1); // the open draft was never committed

  // The second is the MODE's, and in a typed round leaving is discarding.
  pressEscapeInApp(w);
  expect(api!.mode).toBe("off");
  expect(api!.annotations).toHaveLength(0);
  expect(api!.chips).toHaveLength(0);
});

test("Done commits the open draft and sends the round", async () => {
  const w = mount();
  arm();
  clickApp(w);
  w.ta.value = "rename this";
  // `done()` awaits the commit (one at a time, Bugbot #664), so the assertions
  // wait for it the way the button's own handler does.
  await act(async () => {
    await api!.done();
  });
  expect(api!.annotations).toHaveLength(1);
  expect(api!.annotations[0]!.content).toBe("rename this");
  expect(w.autoSubmits.n).toBe(1);
  expect(api!.mode).toBe("off");
});

test("⌘↩ inside the FRAMED document is ✓ Done — commit, send, disarm", async () => {
  const w = mount();
  arm();
  clickApp(w);
  w.ta.value = "rename this";
  // IN THE APP'S DOCUMENT, which is the case the chord exists for: the round is
  // placed with the pointer in the frame and keydowns do not cross the boundary,
  // so a chord bound only on the chat's document would never fire for the reader
  // who has just typed the last note.
  await act(async () => {
    w.docs.fire("keydown", doneChord());
    await Promise.resolve();
  });
  expect(api!.annotations).toHaveLength(1);
  expect(api!.annotations[0]!.content).toBe("rename this");
  expect(w.autoSubmits.n).toBe(1);
  expect(api!.mode).toBe("off");
});

test("`hasSendable` answers off the STORE, a commit ahead of any render", () => {
  // THE COMPOSER'S SEND GATE ASKS THIS (`hasAttachmentsNow`), and it is asked in
  // the tick ✓ Done presses the seat — one microtask after the note was
  // committed and long before React has painted a chip for it. Read off `chips`
  // (React state) the answer is one commit late under `createRoot` — the passive
  // effect that reinstalls the composer's `submit` is a scheduler task, not a
  // microtask — which is how a round could be disarmed with nothing sent
  // (Akshil, 2026-09-17). This renderer flushes synchronously and so cannot
  // stage that window; what it CAN hold this seam to is the rule that makes the
  // window survivable — the answer comes off the store, not off a render.
  const w = mount();
  arm();
  expect(api!.hasSendable()).toBe(false);

  // The commit, WITHOUT an `act` around it: no render has happened, and that is
  // the whole point of the assertion below.
  clickApp(w);
  w.ta.value = "this button is too small";
  api!.popHandlers.commit("this button is too small");

  expect(api!.hasSendable()).toBe(true);
});

test("a round already SENT is not something `hasSendable` offers again", () => {
  const w = mount();
  arm();
  clickApp(w);
  w.ta.value = "rename this";
  api!.popHandlers.commit("rename this");
  expect(api!.hasSendable()).toBe(true);
  api!.markSent(api!.annotations);
  expect(api!.hasSendable()).toBe(false);
});

test("⌘↩ with no round armed is nobody's key", async () => {
  const w = mount();
  // Not armed: the press must leave the mode alone AND go unclaimed, so
  // whatever owns ⌘↩ outside annotate mode still gets it.
  let prevented = 0;
  await act(async () => {
    w.docs.fire("keydown", doneChord({ preventDefault: () => void prevented++ }));
    await Promise.resolve();
  });
  expect(prevented).toBe(0);
  expect(api!.mode).toBe("off");
  expect(w.autoSubmits.n).toBe(0);
});

test("a chord with Shift or the WRONG modifier is not ✓ Done", async () => {
  const w = mount();
  arm();
  clickApp(w);
  w.ta.value = "rename this";
  await act(async () => {
    // Shift+Enter is the composer's newline; the other is Ctrl on a Mac (or
    // Cmd off one), which `isMod` rejects by design.
    w.docs.fire("keydown", doneChord({ shiftKey: true }));
    w.docs.fire("keydown", doneChord({ metaKey: !isMac, ctrlKey: isMac }));
    await Promise.resolve();
  });
  expect(api!.mode).toBe("comment");
  expect(w.autoSubmits.n).toBe(0);
});

test("the UNMOUNT leaves the framed document as it found it", () => {
  const w = mount();
  arm();
  act(() => mounted.pop()!.unmount());
  expect(w.docs.listeners).toHaveLength(0);
  expect(w.frames.listeners).toHaveLength(0);
  // And a click that arrives after it reaches nothing at all.
  act(() => {
    w.docs.fire("click", {
      target: appButton(),
      clientX: 1,
      clientY: 1,
      altKey: false,
      preventDefault() {},
      stopPropagation() {},
    });
  });
  expect(api!.annotations).toHaveLength(0);
});

test("the nav lock is HANDED BACK when the target goes away while armed", () => {
  const locks: boolean[] = [];
  const f = framed();
  const o = ownDocument();
  const p = popNode(o.doc);
  let noPane = false;
  function Gone() {
    const ann = useAnnotations({
      params: PARAMS,
      hosted: false,
      noPane,
      annotateTarget: () => f.frame,
      canSend: () => true,
      autoSubmit: () => true,
      onLock: (l) => locks.push(l),
      document: o.doc,
      raf: (cb) => cb(),
    });
    api = ann;
    ann.bindPop(p.pop);
    return null;
  }
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(<Gone />);
  });
  mounted.push(r);
  act(() => api!.arm());
  expect(api!.locked).toBe(true);

  // `enterNoPane`: there is nothing to annotate any more.
  noPane = true;
  act(() => {
    r.update(<Gone />);
  });
  act(() => api!.setMode(false));
  // The bug: this branch returned before the lock, leaving `.chat-root.annlock`
  // on and ← Chats disabled with no way back.
  expect(locks[locks.length - 1]).toBe(false);
  expect(api!.locked).toBe(false);
});

// ── the strip's seats through a walkthrough (Bugbot, PR #1074) ──────────────

// THE COMMENT SEAT IS THE WALKTHROUGH'S UNTIL ITS WORDS LAND. `seatsAria` asked
// only whether a recording was LIVE, so through Stopping…/Transcribing… the
// seat came back with the armed `.on` ✓ Done face on it — enabled, spoken as
// available, and named "unavailable while the recording settles" by the very
// same strip.
test("`seatsAria` keeps the Comment seat inert for every state the recorder owns", () => {
  expect(seatsAria("off")).toEqual({ comment: false, annotate: false, screenshot: false });
  // A typed round: Done is exactly what the seat is for.
  expect(seatsAria("comment")).toEqual({ comment: false, annotate: true, screenshot: true });
  // The recording AND the mic prompt's own window (`mode()` calls both
  // "recording"), then both tenses of the settle.
  expect(seatsAria("recording")).toEqual({ comment: true, annotate: false, screenshot: true });
  expect(seatsAria("settling").comment).toBe(true);
  expect(seatsAria("transcribing").comment).toBe(true);
});

test("a Done reaching the seat mid-transcription sends nothing and leaves the mode alone", async () => {
  const w = mount();
  arm();
  // The wordless stamped marks a walkthrough's clicks leave behind: sendable
  // (`isSendable`), and waiting on the transcript for their words.
  act(() => {
    api!.store.add({ content: "", t: 1.2 });
  });
  act(() => api!.machine.setPhase("transcribing"));
  expect(api!.mode).toBe("transcribing");

  // The seat, and the door behind it: both refuse. Before this, the click ran
  // `done()` — the marks were auto-submitted WORDLESS and the mode disarmed
  // while the transcription was still on its way.
  act(() => api!.onCommentSeat());
  await act(async () => {
    await api!.done();
  });
  expect(w.autoSubmits.n).toBe(0);
  expect(api!.annotations[0]!.sent).toBeFalsy();
  expect(api!.mode).toBe("transcribing");

  // …and once the words have landed the seat is a Done again.
  act(() => api!.machine.setPhase(null));
  act(() => api!.onCommentSeat());
  await act(async () => {});
  expect(w.autoSubmits.n).toBe(1);
  expect(api!.mode).toBe("off");
});

// ── the send's picture, and the bar's 43px (Bugbot, PR #1074) ───────────────

/**
 * A BAR STANDING IN ANOTHER DOCUMENT — the hosted layout's shape, which is the
 * only one `barPush` speaks to: the bar is injected into the app's document, so
 * it PUSHES that document down by its own height instead of covering the top of
 * the page.
 *
 * `margins` is the tape of what the root's `margin-top` has been told: `"43px"`
 * on a push, `null` on the hand-back.
 */
function hostedBar() {
  const margins: Array<string | null> = [];
  const root = {
    style: {
      setProperty: (_name: string, v: string) => {
        margins.push(v);
      },
      removeProperty: () => {
        margins.push(null);
      },
    },
  };
  const doc = {
    documentElement: root,
    querySelector: () => null,
    defaultView: { getComputedStyle: () => css() } as unknown as Window,
  } as unknown as Document;
  const classes = new Set<string>();
  const bar = {
    ownerDocument: doc,
    clientWidth: 400,
    style: { setProperty: () => {} },
    classList: {
      add: (c: string) => classes.add(c),
      remove: (...cs: string[]) => cs.forEach((c) => classes.delete(c)),
      contains: (c: string) => classes.has(c),
      toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)),
    },
    querySelector: () => null,
  } as unknown as HTMLElement;
  return { bar, doc, margins, last: () => margins[margins.length - 1] };
}

/** A capture held open, so a test can stand inside the window between the
 *  badge coordinates and the photograph. */
function heldCapture() {
  let release = () => {};
  const gate = new Promise<void>((res) => {
    release = res;
  });
  return {
    release: () => release(),
    opts: {
      timeoutMs: 10_000,
      strategies: { native: async () => (await gate, null) },
    },
  };
}

test("the bar's margin outlives a disarm racing the send's capture", async () => {
  // THE SKEW. `✓ Done` starts its send and disarms WITHOUT waiting, so the
  // repaint handed the hosted document's 43px back before the capture
  // photographed the pane — while the badge coordinates had been measured with
  // it. Every badge on the overview landed about a bar-height off.
  const w = hostedBar();
  mount();
  act(() => api!.bindBar(w.bar));
  arm();
  expect(w.last()).toBe("43px");

  act(() => {
    api!.store.add({ content: "make this blue" });
  });
  const held = heldCapture();
  let notes = -1;
  let send!: Promise<void>;
  // Inside `act`, because the label stamp is a store write and the send starts
  // synchronously — exactly as ✓ Done starts it.
  act(() => {
    send = api!.overviewForSend(held.opts).then((r) => {
      notes = r.notes.length;
    });
  });
  // Done's own ordering, verbatim: the send is away, the mode goes.
  act(() => api!.setMode(false));

  // The picture has not been taken yet, so the pane must not move.
  expect(w.last()).toBe("43px");
  held.release();
  await act(async () => {
    await send;
  });
  // …and the moment it has, the paint's last word is honoured.
  expect(w.last()).toBeNull();
  expect(notes).toBe(1);
});

test("a wordless mark waits for the walkthrough's words, whoever presses send", async () => {
  // `beginSend` folds every pending SENDABLE note into the message, and a
  // walkthrough's marks are sendable the instant they are stamped — so an Enter
  // typed mid-walkthrough shipped wordless marks and the transcript then wrote
  // words onto notes already stamped `sent`.
  mount();
  arm();
  act(() => {
    api!.store.add({ content: "", t: 1.2 });
    api!.store.add({ content: "typed before the mic", createdAt: 10 });
  });
  const opts = { timeoutMs: 5_000, strategies: { native: async () => null } };

  act(() => api!.machine.setPhase("transcribing"));
  let out!: Awaited<ReturnType<AnnotationsApi["overviewForSend"]>>;
  await act(async () => {
    out = await api!.overviewForSend(opts);
  });
  // The typed note goes; the mark whose words are still coming does not.
  expect(out.notes.map((n) => n.content)).toEqual(["typed before the mic"]);

  // Once the transcript has landed, the mark rides the walkthrough's own send —
  // which fires from INSIDE Transcribing…, so words have to be enough.
  act(() => {
    const mark = api!.annotations.find((n) => n.t === 1.2)!;
    api!.store.merge([{ ...mark, content: "and this bit here" }]);
  });
  await act(async () => {
    out = await api!.overviewForSend(opts);
  });
  expect(out.notes.map((n) => n.content)).toContain("and this bit here");
});

// ── pages (SPEC §56 WS-55) ──────────────────────────────────────────────────

test("a chat with pages stamps each note and badges only the page on screen", async () => {
  const A: AnnPage = { key: "/a", label: "a.html", path: "/w/a.html", kind: "file" };
  const B: AnnPage = { key: "/b", label: "Home", path: null, kind: "page" };
  let page: AnnPage | null = A;
  const w = mount(() => page);
  act(() => {
    api!.store.add({ content: "on a" });
  });
  page = B;
  act(() => {
    api!.store.add({ content: "on b" });
  });
  expect(api!.store.list().map((n) => n.page)).toEqual(["/a", "/b"]);

  // On B: B's note is the picture's; A's goes with no badge and says why.
  let shots = 0;
  const opts = {
    timeoutMs: 5_000,
    strategies: {
      native: async () => {
        shots += 1;
        return null;
      },
    },
  };
  let out!: Awaited<ReturnType<AnnotationsApi["overviewForSend"]>>;
  await act(async () => {
    out = await api!.overviewForSend(opts);
  });
  const by = Object.fromEntries(out.notes.map((n) => [n.content, n]));
  expect(by["on a"].offscreen).toBe(ANN_OFFSCREEN_OTHER_PAGE);
  // No picture was kept of A (nothing has been captured here), so it goes as
  // words, and the result names the page the overview is of (WS-56).
  expect(out.others ?? []).toEqual([]);
  expect(out.page?.key).toBe("/b");
  expect(by["on b"].offscreen).not.toBe(ANN_OFFSCREEN_OTHER_PAGE);
  // Letters by whole-list position, whichever page.
  expect([by["on a"].label, by["on b"].label]).toEqual(["A", "B"]);
  expect(shots).toBe(1);

  // A page with none of the notes on it photographs nothing at all.
  page = { key: "/c", label: "c", path: null, kind: "page" };
  shots = 0;
  await act(async () => {
    out = await api!.overviewForSend(opts);
  });
  expect(out.overview).toBeNull();
  expect(shots).toBe(0);
  expect(out.notes.every((n) => n.offscreen === ANN_OFFSCREEN_OTHER_PAGE)).toBe(true);
  // The page poll is a timer: stop it before the next test.
  act(() => w.r.unmount());
});

test("a canvas note asks which node is under its click; a quick send waits for the answer (D1574)", async () => {
  const CANVAS: AnnPage = { key: "/canvases/prod/sales", label: "sales", path: "/c/sales", kind: "canvas" };
  // The canvas page: the window that owns the cross-origin workbench frame.
  const asked: Array<{ type: string; req: number; x: number; y: number }> = [];
  const pageWin = { postMessage: (d: { type: string; req: number; x: number; y: number }) => asked.push(d) };
  const xo = {
    tagName: "IFRAME",
    contentDocument: null,
    contentWindow: {},
    clientLeft: 0,
    clientTop: 0,
    addEventListener: () => {},
    removeEventListener: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    ownerDocument: { defaultView: pageWin, addEventListener: () => {}, removeEventListener: () => {} },
  } as unknown as HTMLIFrameElement;
  const w = mount(() => CANVAS, undefined, () => xo, undefined, true);
  expect(api!.target.xo()).toBe(true);
  act(() => {
    api!.store.add({ content: "slow", kind: "point", x: 30, y: 40 });
  });
  // Asked at once, the note already made (never held for the answer).
  expect(api!.store.list()).toHaveLength(1);
  expect(asked.map((a) => [a.type, a.x, a.y])).toEqual([["fused-canvas-node-at", 30, 40]]);
  let out!: Awaited<ReturnType<AnnotationsApi["overviewForSend"]>>;
  await act(async () => {
    const sending = api!.overviewForSend({ timeoutMs: 5_000, strategies: { native: async () => null } });
    // The answer lands while the send is out: the send carries it.
    w.view.fire("message", {
      origin: "http://app.test",
      source: pageWin,
      data: { type: "fused-canvas-node-at-done", req: asked[0].req, node: { name: "join_orders", kind: "udf" } },
    });
    out = await sending;
  });
  expect(out.notes[0]).toMatchObject({ content: "slow", pageNodeAt: "join_orders", pageNodeAtKind: "udf" });
  // …and it persists with the note, in the param, like the other page fields.
  expect(PARAMS.get("annotations")).toContain('"pageNodeAt":"join_orders"');
  act(() => w.r.unmount());
});

test("the live overview says which view of its page it is of, read at the capture (D1575)", async () => {
  const A: AnnPage = { key: "/a", label: "a.html", path: "/w/a.html", kind: "file" };
  const w = mount(() => A);
  const doc = w.frame.contentDocument as unknown as Record<string, unknown>;
  doc.defaultView = { scrollX: 0, scrollY: 40, innerWidth: 1200, innerHeight: 800 };
  doc.documentElement = { tagName: "HTML", style: { cursor: "" }, scrollWidth: 1200, scrollHeight: 3000 };
  doc.getElementsByTagName = () => [doc.documentElement];
  act(() => {
    api!.store.add({ content: "on a" });
  });
  let out!: Awaited<ReturnType<AnnotationsApi["overviewForSend"]>>;
  await act(async () => {
    out = await api!.overviewForSend({ timeoutMs: 5_000, strategies: { native: async () => null } });
  });
  expect(out.overview).not.toBeNull();
  expect(out.viewSig).toBe("0,40,1200,800,1200,3000");
  act(() => w.r.unmount());
});

test("a view that moved while the overview was taken: no signature, so no screenshot is left off for it", async () => {
  const A: AnnPage = { key: "/a", label: "a.html", path: "/w/a.html", kind: "file" };
  const w = mount(() => A);
  const doc = w.frame.contentDocument as unknown as Record<string, unknown>;
  const win = { scrollX: 0, scrollY: 40, innerWidth: 1200, innerHeight: 800 };
  doc.defaultView = win;
  doc.documentElement = { tagName: "HTML", style: { cursor: "" }, scrollWidth: 1200, scrollHeight: 3000 };
  doc.getElementsByTagName = () => [doc.documentElement];
  act(() => {
    api!.store.add({ content: "on a" });
  });
  let out!: Awaited<ReturnType<AnnotationsApi["overviewForSend"]>>;
  await act(async () => {
    out = await api!.overviewForSend({
      timeoutMs: 5_000,
      strategies: {
        native: async () => {
          // The reader scrolls while the picture is being taken.
          win.scrollY = 600;
          return null;
        },
      },
    });
  });
  expect(out.overview).not.toBeNull();
  expect(out.viewSig).toBeUndefined();
  act(() => w.r.unmount());
});

test("chips of another page's notes carry that page's label", () => {
  let page: AnnPage | null = { key: "/a", label: "a.html", path: null, kind: "file" };
  const w = mount(() => page);
  act(() => {
    api!.store.add({ content: "x" });
  });
  expect(api!.chips[0].pageLabel).toBeUndefined();
  page = { key: "/b", label: "b", path: null, kind: "page" };
  // The paint is what re-reads the page; any repaint will do.
  act(() => api!.render());
  expect(api!.chips[0].pageLabel).toBe("a.html");
  act(() => w.r.unmount());
});

test("`seePage` reads the page on screen at once: no paint, no poll", () => {
  let page: AnnPage | null = { key: "/a", label: "a.html", path: null, kind: "file" };
  const w = mount(() => page);
  act(() => {
    api!.store.add({ content: "x" });
  });
  page = { key: "/b", label: "b", path: null, kind: "page" };
  act(() => api!.seePage());
  expect(api!.chips[0].pageLabel).toBe("a.html");
  act(() => w.r.unmount());
});

// ── Escape and ⌘↩ in the tab page's own document (SPEC §56 WS-55) ───────────

test("foreign posture: Escape and ⌘↩ are heard on the target frame's OWNER document too", () => {
  const owner = registry();
  const w = mount(() => ({ key: "/a", label: "a", path: null, kind: "page" }), owner);
  act(() => api!.render());
  // ONE capture keydown there, however many paints.
  act(() => api!.render());
  expect(owner.listeners.map((l) => l.type)).toEqual(["keydown"]);
  arm();
  expect(api!.mode).toBe("comment");
  let prevented = 0;
  act(() => owner.fire("keydown", { key: "Escape", preventDefault: () => prevented++ }));
  expect(prevented).toBe(1);
  expect(api!.mode).toBe("off");

  // ⌘↩ finishes an armed round from there.
  arm();
  act(() => {
    api!.store.add({ content: "x" });
    owner.fire("keydown", doneChord({ preventDefault: () => prevented++ }));
  });
  expect(prevented).toBe(2);
  expect(w.autoSubmits.n).toBe(1);
});

test("an UNARMED press on the owner document is nobody's: no preventDefault", () => {
  const owner = registry();
  mount(() => ({ key: "/a", label: "a", path: null, kind: "page" }), owner);
  act(() => api!.render());
  let prevented = 0;
  act(() => {
    owner.fire("keydown", { key: "Escape", preventDefault: () => prevented++ });
    owner.fire("keydown", doneChord({ preventDefault: () => prevented++ }));
  });
  expect(prevented).toBe(0);
});

test("the owner-document listener comes off on unmount", () => {
  const owner = registry();
  const w = mount(() => ({ key: "/a", label: "a", path: null, kind: "page" }), owner);
  act(() => api!.render());
  expect(owner.listeners).toHaveLength(1);
  act(() => w.r.unmount());
  expect(owner.listeners).toHaveLength(0);
});

test("without pages no owner-document listener is ever bound", () => {
  const owner = registry();
  mount(undefined, owner);
  act(() => api!.render());
  expect(owner.listeners).toHaveLength(0);
});

test("without pages nothing is stamped and no chip is captioned", () => {
  mount();
  act(() => {
    api!.store.add({ content: "x" });
  });
  expect("page" in api!.store.list()[0]).toBe(false);
  expect(api!.chips[0].pageLabel).toBeUndefined();
});

// ── the hosted teardown (P3-17, P3-31; PR3 review findings #1 and #5) ───────

/** The hosted mount's own rig: `hosted: true`, a recorder whose two endings are
 *  counted, and a document whose `defaultView` keeps a real listener registry so
 *  the `pagehide` road can be driven as well as the unmount one. */
/** A node the injected layer can be built out of: `elem` plus a shadow root and
 *  a class-name lookup, which is all `ann/layer.ts` asks of the host document
 *  (`attachShadow`, then `root.querySelector(".annbar")`). */
function shadowElem(tag: string, doc?: Document): Record<string, unknown> {
  const node = elem(tag);
  if (doc) node.ownerDocument = doc;
  const classes = new Set<string>();
  node.classList = {
    add: (c: string) => classes.add(c),
    remove: (...cs: string[]) => cs.forEach((c) => classes.delete(c)),
    contains: (c: string) => classes.has(c),
    toggle: (c: string, on?: boolean) => (on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c),
  };
  node.isConnected = true;
  node.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
  node.remove = () => {
    node.isConnected = false;
  };
  node.attachShadow = () => {
    const root = shadowElem("shadow", doc);
    node.shadowRoot = root;
    return root;
  };
  node.querySelector = (sel: string) => findDeep(node, sel);
  node.contains = () => false;
  return node;
}

/** The one selector shape the layer uses: a class, an id, or a tag. */
function findDeep(node: Record<string, unknown>, sel: string): unknown {
  const kids = (node.children as Record<string, unknown>[]) || [];
  for (const kid of kids) {
    if (!kid || typeof kid !== "object") continue;
    const cls = String(kid.className ?? "").split(" ");
    const hit =
      sel.startsWith(".")
        ? cls.includes(sel.slice(1))
        : sel.startsWith("#")
          ? kid.id === sel.slice(1)
          : String(kid.tagName ?? "").toLowerCase() === sel.toLowerCase();
    if (hit) return kid;
    const deeper = findDeep(kid, sel);
    if (deeper) return deeper;
  }
  return null;
}

function hostedMount(opts: { page?: () => AnnPage | null; gone?: { value: boolean } } = {}) {
  const f = framed();
  // The hosted layer is injected into the APP's document, so that document has
  // to be able to build nodes — the split layout's own never asks.
  (f.doc as unknown as Record<string, unknown>).createElement = (tag: string) =>
    shadowElem(tag, f.doc);
  // The framed document's own window, for the bar's theme read.
  (f.doc as unknown as Record<string, unknown>).defaultView = {
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: () => css(),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window;
  // …and hold what is appended to it, so the layer's own re-read (`querySelector`
  // for a host an earlier mount built) answers the way a document does.
  const body = shadowElem("body", f.doc);
  const margins: Array<string | null> = [];
  (f.doc as unknown as Record<string, unknown>).documentElement = {
    style: {
      setProperty: (_n: string, v: string) => margins.push(v),
      removeProperty: () => margins.push(null),
    },
  };
  (f.doc as unknown as Record<string, unknown>).body = body;
  (f.doc as unknown as Record<string, unknown>).querySelector = (sel: string) =>
    findDeep(body, sel);
  const o = ownDocument();
  const views = registry();
  (o.doc as unknown as Record<string, unknown>).defaultView = {
    addEventListener: views.add,
    removeEventListener: views.remove,
    getComputedStyle: () => css(),
  } as unknown as Window;
  const doc = o.doc;
  const p = popNode(doc);
  // `live` starts FALSE and is flipped by `startMic` below: the boot's own
  // `bootFromParam` runs `set(false)` on a pristine entry, and a rig that
  // claimed to be recording before the mic was ever pressed would take the
  // ordinary disarm's `end()` at mount and prove nothing.
  const rec = { ends: 0, discards: 0, abandons: 0, live: false };
  const autoSubmits = { n: 0 };
  function Hosted() {
    const ann = useAnnotations({
      params: PARAMS,
      hosted: true,
      noPane: false,
      annotateTarget: () => (opts.gone?.value ? null : f.frame),
      ...(opts.page ? { page: opts.page } : {}),
      canSend: () => true,
      autoSubmit: () => {
        autoSubmits.n += 1;
        return true;
      },
      recorder: () => ({
        recording: () => rec.live,
        settling: () => false,
        // The transcribe-and-send road. T:8796-8812's teardown must never take
        // it, so this counter existing is the whole assertion.
        // All three self-guard, exactly as `ann/rec.ts` does ("return if the
        // state is not `recording`") — so a counter here means the ENDING
        // actually happened, not merely that a door was knocked on.
        end: () => {
          if (!rec.live) return;
          rec.ends += 1;
          rec.live = false;
        },
        discard: () => {
          if (!rec.live) return;
          rec.discards += 1;
          rec.live = false;
        },
        abandon: () => {
          if (!rec.live) return;
          rec.abandons += 1;
          rec.live = false;
        },
      }),
      document: doc,
      raf: (cb) => cb(),
    });
    api = ann;
    ann.bindPop(p.pop);
    return null;
  }
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(<Hosted />);
  });
  mounted.push(r);
  /** The mic, pressed: `ann/rec.ts` reports `recording()` from the moment the
   *  seat is pressed (the start window counts), and the mode follows. */
  const startMic = () => {
    rec.live = true;
    act(() => api!.machine.relock());
  };
  return { r, rec, autoSubmits, views, frame: f, margins, startMic };
}

test("the hosted teardown STOPS the mic and transcribes NOTHING (P3-17)", () => {
  // The defect this seam exists for: `set(false)` ends a live recording with
  // `end()`, which goes on into `transcribe` → `deliver` → the automatic send —
  // and this teardown also runs on a React UNMOUNT, so an in-app navigation
  // fired a transcription and a send into a chat that no longer existed. T's own
  // ending is `handle.stop()` and no transcription, "because this document is
  // going away and there is no panel to show one in" (T:8796-8812).
  const w = hostedMount();
  act(() => api!.arm());
  w.startMic();
  expect(api!.machine.armed()).toBe(true);
  expect(api!.machine.mode()).toBe("recording");
  const machine = api!.machine;

  act(() => w.r.unmount());

  // The mic is stopped, by the one ending that keeps the file and asks for
  // nothing.
  expect(w.rec.abandons).toBe(1);
  expect(w.rec.ends).toBe(0);
  expect(w.rec.discards).toBe(0);
  // No transcription, so no delivery, so no send.
  expect(w.autoSubmits.n).toBe(0);
  // P3-31: `annOn = false` IS T's first teardown line (T:8797) — the state goes
  // where the DOM already is, so a future armed-gated handler has a belt to the
  // brace `release()` provides.
  expect(machine.armed()).toBe(false);
  expect(machine.mode()).toBe("off");
  expect(machine.locked()).toBe(false);
});

test("…and it writes no param and repaints nothing on the way down (#5)", () => {
  // T:8797 is a bare `annOn = false`. `set(false)` would also have run
  // `syncModeParam("0")`, `closeComposer()`, `render()`, `onToolVisible(false)`
  // and a React `setState` — a URL write and a repaint during `pagehide`.
  const w = hostedMount();
  act(() => api!.arm());
  expect(PARAMS.get("annmode")).toBe("1");

  act(() => w.r.unmount());
  // The param is left exactly as the arm left it: nothing is rewritten by a
  // document that is going away (a reload reads "1" and boots armed, which is
  // `bootFromParam`'s business, not the teardown's).
  expect(PARAMS.get("annmode")).toBe("1");
  // Nothing to stop, so not even the keep-only stop was asked for.
  expect(w.rec.abandons).toBe(0);
  expect(w.rec.ends).toBe(0);
});

test("`pagehide` is the same teardown, and it is unbound with the mount", () => {
  const w = hostedMount();
  act(() => api!.arm());
  w.startMic();
  const machine = api!.machine;
  act(() => w.views.fire("pagehide", {}));
  expect(w.rec.abandons).toBe(1);
  expect(w.rec.ends).toBe(0);
  expect(machine.armed()).toBe(false);

  // Unmount runs it again (idempotent — nothing is left to stop), and the
  // listener goes with it: a second `pagehide` reaches nothing.
  act(() => w.r.unmount());
  expect(w.rec.abandons).toBe(1);
  act(() => w.views.fire("pagehide", {}));
  expect(w.rec.abandons).toBe(1);
  expect(w.rec.ends).toBe(0);
});

// ── the foreign posture: a page with nothing to mark PAUSES (SPEC §56 WS-55) ─

const PAGE_A: AnnPage = { key: "/a", label: "a.html", path: "/w/a.html", kind: "file", mode: "Code" };
const HOME: AnnPage = { key: "/home", label: "Home", path: null, kind: "page" };

test("foreign posture: a walkthrough survives a page with nothing to mark, and resumes on the next", () => {
  const gone = { value: false };
  let page: AnnPage = PAGE_A;
  const w = hostedMount({ page: () => page, gone });
  act(() => api!.arm());
  w.startMic();
  act(() => api!.store.syncModeParam("2"));
  // The reader switches to Home: no target.
  gone.value = true;
  page = HOME;
  act(() => api!.target.poll());
  expect(w.rec.ends).toBe(0);
  expect(api!.machine.mode()).toBe("recording");
  expect(api!.machine.armed()).toBe(true);
  // …and back to a page with something to mark: the param says "2", which
  // must not read as a reload mid-walkthrough.
  gone.value = false;
  page = PAGE_A;
  act(() => api!.target.poll());
  expect(w.rec.ends).toBe(0);
  expect(api!.machine.mode()).toBe("recording");
  // …and ARMED: `mode()` reads "recording" off a live mic alone, so a
  // walkthrough whose clicks were switched off here would still pass above.
  expect(api!.machine.armed()).toBe(true);
  act(() => w.r.unmount());
});

test("…outside the posture the same leave still ends it", () => {
  const gone = { value: false };
  const w = hostedMount({ gone });
  act(() => api!.arm());
  w.startMic();
  gone.value = true;
  act(() => api!.target.poll());
  expect(w.rec.ends).toBe(1);
  act(() => w.r.unmount());
});

test("foreign posture: a typed round pauses on a page with nothing to mark and re-arms after", () => {
  const gone = { value: false };
  let page: AnnPage = PAGE_A;
  const w = hostedMount({ page: () => page, gone });
  act(() => api!.arm());
  gone.value = true;
  page = HOME;
  act(() => api!.target.poll());
  expect(api!.machine.armed()).toBe(false);
  expect(PARAMS.get("annmode")).toBe("1");
  gone.value = false;
  page = PAGE_A;
  act(() => api!.target.poll());
  expect(api!.machine.armed()).toBe(true);
  act(() => w.r.unmount());
});

test("foreign posture: a note keeps its page's kind, its file's view and a canvas's selected node", () => {
  const canvas: AnnPage = { key: "/canvases/prod/s", label: "s", path: "/c/s", kind: "canvas", node: "load_orders" };
  let page: AnnPage = PAGE_A;
  const w = mount(() => page);
  act(() => {
    api!.store.add({ content: "in code" });
  });
  page = canvas;
  act(() => {
    api!.store.add({ content: "on the canvas" });
  });
  const [a, b] = api!.store.list();
  expect([a.pageKind, a.pageMode, a.pageNode]).toEqual(["file", "Code", undefined]);
  expect([b.pageKind, b.pageMode, b.pageNode]).toEqual(["canvas", undefined, "load_orders"]);
  act(() => w.r.unmount());
});

test("foreign posture: a card opened on one page saves its note to THAT page, whatever is on screen at Enter", () => {
  // A chip of another page is exempt from the card's outside-click close, so
  // pressing one with a card open put page B on screen under a card whose
  // anchor is page A's — and the note was stamped B (review, PR #2616).
  let page: AnnPage = { key: "/a", label: "a.html", path: "/w/a.html", kind: "file", tab: "t1" };
  const w = mount(() => page);
  arm();
  clickApp(w);
  page = { key: "/b", label: "b.html", path: "/w/b.html", kind: "file", tab: "t2" };
  w.ta.value = "make this blue";
  act(() => api!.popHandlers.commit(w.ta.value));
  const note = api!.annotations[0]!;
  expect([note.page, note.pageLabel, note.pagePath, note.anchorId]).toEqual(["/a", "a.html", "/w/a.html", "send"]);
  // The host's tab id is never stamped on a note.
  expect("tab" in note).toBe(false);
  act(() => w.r.unmount());
});

// ── review round 2 (PR #2616) ───────────────────────────────────────────────

test("a send right after a tab switch photographs the NEW page's frame, not the last synced one", async () => {
  // The page is the host's live answer; the frame was the target's last sync,
  // up to a poll behind a switch — the old page's pixels under the new name.
  const A: AnnPage = { key: "/a", label: "a.html", path: "/w/a.html", kind: "file" };
  const B: AnnPage = { key: "/b", label: "b.html", path: "/w/b.html", kind: "file" };
  const fb = framed();
  let page: AnnPage = A;
  let frame: HTMLIFrameElement | null = null;
  // Paints wait for a frame that never comes here, as a browser's wait for
  // the next one: the send's own store write must not be what syncs.
  const w = mount(() => page, undefined, () => frame, () => {});
  frame = w.frame;
  act(() => api!.target.poll());
  // A note of B's (made there earlier); its write repaints, on A.
  act(() => {
    api!.store.add({ content: "on b", page: "/b", pageLabel: "b.html" });
  });
  // The reader switches to B, and sends before any poll or paint has run.
  page = B;
  frame = fb.frame;
  const seen: Array<HTMLIFrameElement | null> = [];
  const opts = {
    timeoutMs: 5_000,
    strategies: {
      native: async (f: HTMLIFrameElement | null) => {
        seen.push(f);
        return null;
      },
    },
  };
  let out!: Awaited<ReturnType<AnnotationsApi["overviewForSend"]>>;
  await act(async () => {
    out = await api!.overviewForSend(opts);
  });
  expect(seen).toEqual([fb.frame]);
  expect(out.page?.key).toBe("/b");
  act(() => w.r.unmount());
});

test("an edit made while the send's pictures are taken is kept, and a note removed meanwhile stays gone", async () => {
  mount();
  act(() => {
    api!.store.add({ content: "make this blue" });
    api!.store.add({ content: "and this" });
  });
  const [first, second] = api!.store.list();
  const held = heldCapture();
  let send!: Promise<Awaited<ReturnType<AnnotationsApi["overviewForSend"]>>>;
  act(() => {
    send = api!.overviewForSend(held.opts);
  });
  act(() => {
    api!.store.edit(first!.id, "make this red");
    api!.store.remove(second!.id);
  });
  held.release();
  let out!: Awaited<typeof send>;
  await act(async () => {
    out = await send;
  });
  expect(api!.store.list().map((n) => n.content)).toEqual(["make this red"]);
  expect(out.notes.map((n) => [n.content, n.label])).toEqual([["make this red", "A"]]);
});

test("`stow` hands back the unsent notes, empties the list, ends the round and writes no param", () => {
  let page: AnnPage = PAGE_A;
  const w = mount(() => page);
  arm();
  act(() => {
    api!.store.add({ content: "on a" });
  });
  const written = PARAMS.get("annotations");
  let stowed: Annotation[] = [];
  act(() => {
    stowed = api!.stow();
  });
  expect(stowed.map((n) => n.content)).toEqual(["on a"]);
  expect(api!.annotations).toEqual([]);
  expect(api!.chips).toEqual([]);
  expect(api!.machine.armed()).toBe(false);
  // Where the notes go is the caller's: the param is as it was.
  expect(PARAMS.get("annotations")).toBe(written);
  // The next chat's params carry its own notes: `reload` reads them.
  PARAMS.set({ annotations: null });
  act(() => api!.reload());
  expect(api!.annotations).toEqual([]);
  PARAMS.set({ annotations: written ?? null });
  act(() => api!.reload());
  expect(api!.annotations.map((n) => n.content)).toEqual(["on a"]);
  page = PAGE_A;
  act(() => w.r.unmount());
});

// ── SEVERAL CHATS, ONE FRAME (foreign posture: the panel's kept chats) ─────
//
// The workspace panel keeps chats mounted, one shown, the rest handed no page
// and no target. Two hooks over ONE framed document, handed over the way the
// panel does it: in one commit, the shown chat's poll and the hidden one's,
// in either order.

function sharedHosted() {
  const f = framed();
  const fd = f.doc as unknown as Record<string, unknown>;
  const make = (tag: string) => {
    const n = shadowElem(tag, f.doc);
    const attrs = new Map<string, string>();
    n.setAttribute = (k: string, v: string) => attrs.set(k, v);
    n.hasAttribute = (k: string) => attrs.has(k);
    n.attrs = attrs;
    // `paintPins` clears by `innerHTML = ""`: the fake's children follow it.
    Object.defineProperty(n, "innerHTML", {
      get: () => "",
      set: (v: string) => {
        if (v === "") (n.children as unknown[]).length = 0;
      },
    });
    const base = n.attachShadow as () => Record<string, unknown>;
    n.attachShadow = () => {
      const root = base();
      root.ownerDocument = f.doc;
      return root;
    };
    return n;
  };
  fd.createElement = make;
  fd.defaultView = {
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: () => css(),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window;
  const body = shadowElem("body", f.doc);
  const kids = body.children as Record<string, unknown>[];
  // A body whose `remove()` really detaches, so "is the layer still there"
  // has an answer.
  body.appendChild = (kid: Record<string, unknown>) => {
    kids.push(kid);
    kid.remove = () => {
      const i = kids.indexOf(kid);
      if (i !== -1) kids.splice(i, 1);
    };
  };
  fd.body = body;
  const margins: Array<string | null> = [];
  fd.documentElement = {
    clientWidth: 800,
    clientHeight: 600,
    style: {
      setProperty: (_n: string, v: string) => margins.push(v),
      removeProperty: () => margins.push(null),
    },
  };
  const hosts = () => kids.filter((k) => (k.attrs as Map<string, string> | undefined)?.has("data-fused-annotate"));
  fd.querySelector = (sel: string) => (sel.startsWith("[") ? (hosts()[0] ?? null) : findDeep(body, sel));

  let shown: "A" | "B" = "A";
  const apis: Record<string, AnnotationsApi> = {};
  const seats: Record<
    string,
    { doc: Document; pop: ReturnType<typeof popNode>; params: ReturnType<typeof createMemoryParamsStore> }
  > = {};
  function Seat({ name }: { name: "A" | "B" }) {
    const seat = seats[name]!;
    const ann = useAnnotations({
      params: seat.params,
      hosted: true,
      noPane: false,
      annotateTarget: () => (shown === name ? f.frame : null),
      page: () => (shown === name ? PAGE_A : null),
      canSend: () => true,
      autoSubmit: () => true,
      document: seat.doc,
      raf: (cb) => cb(),
    });
    apis[name] = ann;
    ann.bindPop(seat.pop.pop);
    return null;
  }
  for (const name of ["A", "B"] as const) {
    const doc = ownDocument().doc;
    seats[name] = { doc, pop: popNode(doc), params: createMemoryParamsStore() };
  }
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(
      <>
        <Seat name="A" />
        <Seat name="B" />
      </>,
    );
  });
  mounted.push(r);
  /** The panel's commit: the flip, then both polls in the given order. */
  const show = (name: "A" | "B", order: Array<"A" | "B"> = ["A", "B"]) => {
    act(() => {
      shown = name;
      for (const n of order) apis[n]!.target.poll();
    });
  };
  const click = () =>
    act(() => {
      f.docs.fire("click", {
        target: appButton(),
        clientX: 120,
        clientY: 90,
        altKey: false,
        preventDefault() {},
        stopPropagation() {},
      });
    });
  const opened = (name: "A" | "B") => seats[name]!.pop.pop.style.display === "block";
  const types = () => f.docs.listeners.map((l) => l.type);
  return { f, apis, seats, show, click, opened, margins, hosts, types, r };
}

const SEVEN_TYPES = ["keydown", "pointerdown", "mousedown", "keyup", "mousemove", "click", "scroll"];

describe("foreign posture: kept chats hand the page over", () => {
  test("A → B → A, Comment on each: a click opens the SHOWN chat's card (the reported repro)", () => {
    const w = sharedHosted();
    expect(w.types()).toEqual(SEVEN_TYPES);
    // B arrives while A's flags are still on the frame: it has to adopt
    // anyway (it used to paint a bar over a page still wired to A).
    w.show("B");
    act(() => w.apis.B!.arm());
    expect(w.types()).toEqual(SEVEN_TYPES);
    w.click();
    expect(w.opened("B")).toBe(true);
    expect(w.opened("A")).toBe(false);
    act(() => w.apis.B!.rescueComposer());
    w.show("A");
    act(() => w.apis.A!.arm());
    expect(w.apis.A!.machine.armed()).toBe(true);
    expect(w.margins[w.margins.length - 1]).toBe("43px");
    expect(w.types()).toEqual(SEVEN_TYPES);
    expect(w.f.frames.listeners.map((l) => l.type)).toEqual(["load"]);
    expect(w.hosts()).toHaveLength(1);
    w.click();
    expect(w.opened("A")).toBe(true);
    expect(w.opened("B")).toBe(false);
  });

  test("whichever poll runs first, the shown chat's bar, margin and clicks survive the other's release", () => {
    for (const order of [["A", "B"], ["B", "A"]] as Array<Array<"A" | "B">>) {
      const w = sharedHosted();
      // B is shown and armed, and A's release comes AFTER B's adoption (or before).
      w.show("B", order);
      act(() => w.apis.B!.arm());
      w.show("B", order); // a second round of polls changes nothing
      expect(w.hosts()).toHaveLength(1);
      expect(w.margins[w.margins.length - 1]).toBe("43px");
      expect(w.types()).toEqual(SEVEN_TYPES);
      // A's late repaint (a hidden chat still renders) takes nothing of B's.
      act(() => w.apis.A!.render());
      expect(w.hosts()).toHaveLength(1);
      expect(w.margins[w.margins.length - 1]).toBe("43px");
      w.click();
      expect(w.opened("B")).toBe(true);
      expect(w.opened("A")).toBe(false);
      act(() => w.r.unmount());
      mounted.pop();
    }
  });

  test("a paused round comes back on A with its pins; B leaves A's margin alone", () => {
    const w = sharedHosted();
    act(() => w.apis.A!.arm());
    act(() => {
      w.apis.A!.store.add({ content: "make this blue", anchorId: "send" });
    });
    w.show("B", ["B", "A"]);
    // A's round PAUSES (annmode stays "1"); the page carries no margin, B
    // being unarmed.
    expect(w.apis.A!.machine.armed()).toBe(false);
    expect(w.seats.A!.params.get("annmode")).toBe("1");
    expect(w.margins[w.margins.length - 1]).toBeNull();
    w.show("A", ["B", "A"]);
    expect(w.apis.A!.machine.armed()).toBe(true);
    expect(w.margins[w.margins.length - 1]).toBe("43px");
    const host = w.hosts()[0] as { shadowRoot: Record<string, unknown> };
    const pins = findDeep(host.shadowRoot, ".pins") as { children: unknown[]; style: Record<string, string> };
    expect(pins.style.display).toBe("");
    expect(pins.children).toHaveLength(1);
    w.click();
    expect(w.opened("A")).toBe(true);
  });

  test("when the chats go (the panel unmounts), the page is left clean", () => {
    const w = sharedHosted();
    w.show("B");
    act(() => w.apis.B!.arm());
    expect(w.margins[w.margins.length - 1]).toBe("43px");
    act(() => w.r.update(<></>));
    expect(w.types()).toEqual([]);
    expect(w.hosts()).toHaveLength(0);
    expect(w.margins[w.margins.length - 1]).toBeNull();
    expect((w.f.doc as unknown as { __fusedAnnWired?: boolean }).__fusedAnnWired).toBe(false);
    expect((w.f.frame as unknown as { __fusedAnnWatched?: boolean }).__fusedAnnWatched).toBe(false);
  });
});

describe("pictureOtherPages — the kept pictures one message carries", () => {
  const shot = (page: string): PageShot => ({
    page,
    pane: { canvas: {} as CanvasImageSource, width: 1, height: 1, blanks: [], styled: 0, incomplete: false, imagesMissing: 0 },
    via: "native",
    caveats: [],
    spots: {},
    letters: {},
    at: 0,
  });
  const kept = (pages: string[]) => ({
    get: (p: string) => (pages.includes(p) ? shot(p) : null),
    lease: (p: string) => (pages.includes(p) ? { shot: shot(p), done: () => {} } : null),
  });
  const encode = async (): Promise<CaptureResult> => ({
    blob: new Blob(["x"]),
    width: 1,
    height: 1,
    notes: [],
    via: "native",
    incomplete: false,
  });
  const pages = ["p1", "p2", "p3", "p4"];
  const elsewhere = new Map<string, Annotation[]>(
    pages.map((p, i) => [p, [{ id: p, content: p, createdAt: 10 - i, page: p, label: "ABCD"[i] }]]),
  );
  const live = (blob: Blob | null) => ({
    capture: { blob, width: 1, height: 1, notes: [], via: "native" as const, incomplete: false as const },
    marks: {},
  });

  test("a live picture that came back with NO image leaves its seat to a kept one", async () => {
    const out = await pictureOtherPages(elsewhere, kept(pages), live(null), encode);
    expect(out.others.map((o) => o.page)).toEqual(pages);
    expect(Object.values(out.marks)).not.toContain(ANN_OFFSCREEN_PAGE_CAP);
  });

  test("…and one with an image takes the first seat: the oldest page goes as words", async () => {
    const out = await pictureOtherPages(elsewhere, kept(pages), live(new Blob(["y"])), encode);
    expect(out.others.map((o) => o.page)).toEqual(["p1", "p2", "p3"]);
    expect(out.marks.p4).toBe(ANN_OFFSCREEN_PAGE_CAP);
  });

  test("each kept picture hands on the view it was taken of (D1575); none read is null", async () => {
    const withSig = (pg: string[]) => ({
      get: (p: string) => (pg.includes(p) ? { ...shot(p), viewSig: p === "p1" ? "0,10,1,1,1,1" : null } : null),
      lease: (p: string) => (pg.includes(p) ? { shot: { ...shot(p), viewSig: p === "p1" ? "0,10,1,1,1,1" : null }, done: () => {} } : null),
    });
    const out = await pictureOtherPages(elsewhere, withSig(pages), live(null), encode);
    expect(out.others.map((o) => [o.page, o.viewSig])).toEqual([
      ["p1", "0,10,1,1,1,1"],
      ["p2", null],
      ["p3", null],
      ["p4", null],
    ]);
  });
});
