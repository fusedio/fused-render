// RAIL CARDS: HOVER / TEMP / PIN, MOUNTED (rail-pin-lib.ts; owner, 2026-11-16,
// 2026-11-17). Every door × the transitions that need the rail: a click is
// temp, one press outside (the page, not the rail) closes it, the pin icon —
// the only pin — pins and outside presses are ignored, the pin icon again is
// temp; a ring or door closes its own TEMP card (never a pinned one) and a
// double-click is open then close; the rail and window A / B are the view, so a press there closes
// no temp card; the hop rows 13–17. Real modules throughout, as ClaudeRail.render.test.tsx;
// the document's and the window's listeners are recorded so a press, a key
// and a frame's blur can be played to them.
import type { RailPanel } from "./rail-panel";
import { openPlusDoor } from "./plus-card-store";
import { installDomShim, installPortalContainer, removePortalContainer } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { ReactElement } from "react";
import type { Task, TaskPulseTask } from "@platform/lib/api";
import type { RailPlace } from "./claude-rail-lib";

const { ClaudeRail } = await import("./ClaudeRail");
const { RailPeek } = await import("./RailPeek");
const { default: RailMoreList } = await import("./RailMoreList");
const { BotCardHost } = await import("./BotCardHost");
const { TaskHead } = await import("@shell/TaskHead");
const { publishTasks, rememberListing, forgetListing, resetListingFeedForTests } = await import("@shell/tasksPulse");
const { resetFavPeekStoreForTests, resetFavHoverForTests } = await import("./fav-peek-store");
const { resetBotsPulseForTests } = await import("@platform/lib/botsPulse");
const { setBotsAvailableForTests } = await import("@platform/lib/bots-available");
const { aPins, addAPin, addFavPin, botPins, dropAPin, dropBotPin, dropFavPin, favOpen, favPins, setFavOpen } = await import("@platform/lib/last-chat");
/** Every pin let go, one at a time (the live path). */
const dropAllPins = () => {
  for (const w of aPins()) dropAPin(w);
  for (const k of favPins()) dropFavPin(k);
  for (const b of botPins()) dropBotPin(b);
};
const { dropSharedPrefsRead } = await import("@platform/lib/api");
const { resetBotCardForTests } = await import("./bot-card-store");
const { resetRailZoneForTests } = await import("./rail-zone");
const { registerTasksCard, resetTasksCardForTests, tasksCardState } = await import("./tasks-peek-store");
const { resetFlagsForTests: resetClaudeFlagsForTests } = await import("@apps/claude/feature-flag");
const { getPlusCard, plusHostElement, registerPlusHost, resetPlusCardStoreForTests } = await import("./plus-card-store");
const { doorSelector, ringSelector, botRingSelector, viewPress } = await import("./rail-pin-lib");
const { PLUS_DOOR } = await import("./plus-pop-lib");
const { pinPosIds } = await import("@platform/lib/last-chat");
const { resetRailMoveForTests } = await import("./rail-move-store");
const { resetRailSlotsForTests } = await import("./rail-slots-store");
const { RAIL_HEAD_SELECTOR } = await import("./rail-move-lib");
const { resetCardSnap } = await import("./card-snap");

const DIR = "/home/me/apps/demo";
const OTHER = "/home/me/apps/other";

function chat(key: string, over: Partial<Task> = {}): Task {
  return {
    task_id: key,
    key,
    session_id: `s-${key}`,
    status: "done",
    unread: 0,
    last_active: 1_000,
    happened_at: 1_000,
    project: DIR,
    target: DIR,
    title: key,
    ...over,
  } as Task;
}

function rect(left: number, top: number, width: number, height: number) {
  return { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top };
}
const ROW = { getBoundingClientRect: () => rect(0, 0, 1400, 900), parentElement: null };
function fakeEl(): Record<string, unknown> {
  const el: Record<string, unknown> = {
    nodeType: 1,
    hidden: false,
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    getBoundingClientRect: () => rect(1352, 100, 48, 32),
    getClientRects: () => [],
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    toggleAttribute() {},
    getAttribute: () => null,
    hasAttribute: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
    matches: () => false,
    focus() {},
    blur() {},
    scrollIntoView() {},
    clientHeight: 600,
    clientWidth: 48,
    offsetHeight: 600,
    offsetWidth: 48,
    scrollHeight: 600,
    scrollTop: 0,
    parentElement: ROW,
    firstElementChild: null,
    children: [],
  };
  el.ownerDocument = (globalThis as { document?: unknown }).document;
  return el;
}

const g = globalThis as Record<string, unknown>;
const doc = (globalThis as unknown as { document: Record<string, unknown> }).document;
const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
const loc = (globalThis as unknown as { location: { pathname: string } }).location;
const realFetch = globalThis.fetch;
const MISSING = Symbol("missing");
const saved = new Map<string, unknown>();
const measuring: Record<string, unknown> = {
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  MutationObserver: class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  },
  IntersectionObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  getComputedStyle: () => ({ display: "block", paddingTop: "0", paddingBottom: "0", rowGap: "0", getPropertyValue: () => "" }),
};

// THE DOCUMENT'S AND THE WINDOW'S LISTENERS, recorded (the shim's are no-ops).
type Fn = (e: unknown) => void;
const docL = new Map<string, Set<Fn>>();
const winL = new Map<string, Set<Fn>>();
const savedListen = new Map<string, unknown>();
function record(target: Record<string, unknown>, into: Map<string, Set<Fn>>, name: string) {
  savedListen.set(name + ".add", target.addEventListener);
  savedListen.set(name + ".remove", target.removeEventListener);
  target.addEventListener = (type: string, fn: Fn) => {
    if (!into.has(type)) into.set(type, new Set());
    into.get(type)!.add(fn);
  };
  target.removeEventListener = (type: string, fn: Fn) => {
    into.get(type)?.delete(fn);
  };
}
let hadGetById = false;
let hadActive: unknown = null;
let hadRoot: unknown = MISSING;

beforeEach(() => {
  for (const [name, stub] of Object.entries(measuring)) {
    saved.set(name, name in g ? g[name] : MISSING);
    g[name] = stub;
  }
  record(doc, docL, "doc");
  record(win, winL, "win");
  installPortalContainer();
  (doc.body as { createNodeMock: unknown }).createNodeMock = () => fakeEl();
  hadGetById = "getElementById" in doc;
  doc.getElementById ??= () => null;
  hadActive = doc.activeElement;
  // The + card's store marks the root while a card waits for a rail
  // (plus-card-store `plus-card-orphan`); the shim's document has none.
  hadRoot = "documentElement" in doc ? doc.documentElement : MISSING;
  doc.documentElement ??= {
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: { setProperty() {}, removeProperty() {} },
  };
  resetFavPeekStoreForTests();
  resetFavHoverForTests();
  resetListingFeedForTests();
  forgetListing();
  resetBotCardForTests();
  resetRailZoneForTests();
  resetBotsPulseForTests();
  resetTasksCardForTests();
  resetPlusCardStoreForTests();
  // FREE PINS: a pinned window is a slot of its own (rail-slots-store) — one
  // left by a test would stand over the next test's rail.
  resetRailSlotsForTests();
  dropAllPins();
  setFavOpen(null);
  (globalThis as { fetch: unknown }).fetch = () => new Promise<Response>(() => {});
  setBotsAvailableForTests(true);
});

const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  publishTasks([]);
  resetListingFeedForTests();
  forgetListing();
  resetFavPeekStoreForTests();
  resetBotCardForTests();
  resetBotsPulseForTests();
  resetTasksCardForTests();
  resetPlusCardStoreForTests();
  // FREE PINS: a pinned window is a slot of its own (rail-slots-store) — one
  // left by a test would stand over the next test's rail.
  resetRailSlotsForTests();
  dropAllPins();
  setFavOpen(null);
  setBotsAvailableForTests(null);
  viewPress.inside = false;
  (globalThis as { fetch: unknown }).fetch = realFetch;
  dropSharedPrefsRead();
  resetClaudeFlagsForTests();
  removePortalContainer();
  if (!hadGetById) delete doc.getElementById;
  doc.activeElement = hadActive;
  if (hadRoot === MISSING) delete doc.documentElement;
  doc.addEventListener = savedListen.get("doc.add");
  doc.removeEventListener = savedListen.get("doc.remove");
  win.addEventListener = savedListen.get("win.add");
  win.removeEventListener = savedListen.get("win.remove");
  docL.clear();
  winL.clear();
  loc.pathname = "/";
  for (const [name, was] of saved) {
    if (was === MISSING) delete g[name];
    else g[name] = was;
  }
  saved.clear();
});

const tick = (ms = 5) => new Promise((res) => setTimeout(res, ms));
const settle = () =>
  act(async () => {
    await tick();
  });

/** The workspace's right panel, CLOSED: every click keeps its card (WS-41). */
const PANEL: RailPanel = {
  open: false,
  shows: { kind: "none" as const },
  openChat: () => false,
  openMode: () => {},
  openHome: () => {},
  hide: () => {},
};
const NO_PLACES: readonly RailPlace[] = [];

function Rail({ place, panel, ...rest }: { place?: RailPlace; railKey?: string; panel?: RailPanel }) {
  return (
    <ClaudeRail
      key={rest.railKey ?? "rail"}
      place={place ?? { kind: "folder", dir: DIR }}
      newTask={{ target: DIR, waiting: null, on: null }}
      activeSessionId={null}
      onOpenChat={() => {}}
      panel={panel ?? PANEL}
      otherPlaces={NO_PLACES}
    />
  );
}

/** The panel, taking every chat it is handed: the keys it was handed. */
function takingPanel(): { panel: RailPanel; opened: string[] } {
  const opened: string[] = [];
  return { panel: { ...PANEL, openChat: (t: TaskPulseTask) => (opened.push(t.key), true) }, opened };
}

async function mount(o: {
  chats?: Task[];
  extra?: ReactElement | null;
  bots?: boolean;
  panel?: RailPanel;
}): Promise<ReactTestRenderer> {
  const rows = o.chats ?? [chat("a"), chat("b")];
  rememberListing(rows);
  publishTasks(rows as unknown as TaskPulseTask[]);
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(
      <>
        <Rail panel={o.panel} />
        {o.bots !== false && <BotCardHost />}
        {o.extra ?? null}
      </>,
      { createNodeMock: () => fakeEl() },
    );
  });
  mounted.push(r);
  await settle();
  return r;
}

/** A click event with the platform's count (`detail`: 0 Enter, 1, 2…). */
const click = (detail: number) => ({
  preventDefault() {},
  stopPropagation() {},
  button: 0,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  detail,
  currentTarget: fakeEl(),
});

const rings = (r: ReactTestRenderer, key: string) => r.root.findAll((n) => n.type === "a" && n.props["data-task-key"] === key);
const listRing = (r: ReactTestRenderer, key: string) => rings(r, key)[0]!;
/** The favourites' section draws after the list: its ring is the last. */
const footRing = (r: ReactTestRenderer, key: string) => { const all = rings(r, key); return all[all.length - 1]!; };
const peek = (r: ReactTestRenderer) => r.root.findAllByType(RailPeek)[0] ?? null;
const shownKey = (r: ReactTestRenderer): string | null => peek(r)?.props.shown?.pulse.key ?? null;

async function press(n: ReactTestInstance, detail = 1) {
  await act(async () => {
    n.props.onClick(click(detail));
    await tick();
  });
}

/** An element the classifier reads, matching the selectors given (an
 *  `Element`, as the list's and the bot's watchers only read one). */
const at = (...matches: string[]) =>
  Object.assign(new (g.Element as new () => object)(), { closest: (s: string) => (matches.includes(s) ? {} : null) });
/** A press on the page: no rail, no window. */
const NOWHERE = at();
/** A press on the rail (its blank, or something on it given): the view. */
const onRail = (...matches: string[]) => at(".claude-rail", ...matches);

/** The pin icon in window A's task card head (RailPeek `pinCtl`). */
async function pinIcon(r: ReactTestRenderer) {
  await act(async () => peek(r)!.props.pinCtl.onToggle());
}

/** A pointerdown played to the document's capture listeners, then the tick
 *  the watchers wait. */
async function pressAt(target: unknown) {
  await act(async () => {
    for (const fn of [...(docL.get("pointerdown") ?? [])]) fn({ target, button: 0 });
    await tick();
  });
}

async function escapeOnBody() {
  await act(async () => {
    for (const fn of [...(docL.get("keydown") ?? [])])
      fn({ key: "Escape", defaultPrevented: false, target: doc.body, preventDefault() {} });
    await tick();
  });
}

/** A press into the canvas frame: the window's blur with an iframe focused. */
async function frameBlur() {
  const Frame = g.HTMLIFrameElement as new () => object;
  doc.activeElement = new Frame();
  await act(async () => {
    for (const fn of [...(winL.get("blur") ?? [])]) fn({});
    await tick();
  });
  doc.activeElement = hadActive;
}

// ---------------------------------------------------------------------------

describe("the task ring's card (window A)", () => {
  test("a click is TEMP: one press outside closes it, and so does Escape; a PINNED card ignores Escape", async () => {
    const r = await mount({});
    await press(listRing(r, "a"));
    expect(shownKey(r)).toBe("a");
    expect(peek(r)!.props.pinned).toBe(true);
    expect(peek(r)!.props.held).toBe(false);
    expect(peek(r)!.props.pinCtl.pinned).toBe(false);
    await pressAt(NOWHERE);
    expect(shownKey(r)).toBeNull();
    // Escape's one rule (owner, 2026-11-16): temp closes, pinned stays.
    await press(listRing(r, "a"));
    expect(shownKey(r)).toBe("a");
    await escapeOnBody();
    expect(shownKey(r)).toBeNull();
    await press(listRing(r, "a"));
    await pinIcon(r);
    expect(peek(r)!.props.pinCtl.pinned).toBe(true);
    await escapeOnBody();
    expect(shownKey(r)).toBe("a");
  });

  test("the rail is the view, not outside: its blank, another ring, a door or window B's card close no temp card", async () => {
    const r = await mount({});
    await press(listRing(r, "a"));
    await pressAt(onRail());
    await pressAt(onRail(ringSelector(".claude-rail-chats", "b")));
    await pressAt(onRail(doorSelector("tasks")));
    await pressAt(at(".claude-rail-peek"));
    await pressAt(at(".modal-popover"));
    expect(shownKey(r)).toBe("a");
    expect(peek(r)!.props.held).toBe(false);
    // A menu window B portaled out (`viewPress`, raised in its capture phase).
    await act(async () => {
      for (const fn of [...(docL.get("pointerdown") ?? [])]) fn({ target: NOWHERE, button: 0 });
      viewPress.inside = true;
      await tick();
    });
    expect(shownKey(r)).toBe("a");
    // The page is outside.
    await pressAt(NOWHERE);
    expect(shownKey(r)).toBeNull();
  });

  test("a press into the frame closes a temp card", async () => {
    const r = await mount({});
    await press(listRing(r, "a"));
    await frameBlur();
    expect(shownKey(r)).toBeNull();
  });

  test("a double-click opens the chat in the expanded sidebar and the card goes; nothing pins", async () => {
    const { panel, opened } = takingPanel();
    const r = await mount({ panel });
    await press(listRing(r, "a"), 1);
    expect(shownKey(r)).toBe("a");
    await press(listRing(r, "a"), 2);
    expect(opened).toEqual(["a"]);
    expect(shownKey(r)).toBeNull();
    expect(aPins()).toEqual([]);
  });

  test("a double-click the panel cannot take leaves the card as the first click left it", async () => {
    const r = await mount({});
    await press(listRing(r, "a"), 1);
    await press(listRing(r, "a"), 2);
    expect(shownKey(r)).toBe("a");
    expect(peek(r)!.props.held).toBe(false);
  });

  test("no × with the pin: the head's first button is the pin", async () => {
    const r = await mount({});
    await press(listRing(r, "a"));
    const labels = peek(r)!
      .findAll((n) => n.type === "button")
      .map((n) => String(n.props["aria-label"] ?? ""));
    expect(labels).not.toContain("Close the preview");
    expect(labels).toContain("Pin");
  });

  test("row 20: Enter on a ring (detail 0) is a click: temp", async () => {
    const r = await mount({});
    await press(listRing(r, "a"), 0);
    expect(shownKey(r)).toBe("a");
    expect(peek(r)!.props.held).toBe(false);
  });
});

describe("the favourite's card (window B)", () => {
  const starred = () => [chat("a"), chat("f", { starred: true })];

  test("a double-click opens the chat in the expanded sidebar and the favourite's card goes", async () => {
    const { panel, opened } = takingPanel();
    const r = await mount({ chats: starred(), panel });
    await press(footRing(r, "f"), 1);
    expect(favOpen()).toBe("f");
    await press(footRing(r, "f"), 2);
    expect(opened).toEqual(["f"]);
    expect(favOpen()).toBeNull();
    expect(favPins()).toEqual([]);
  });

  test("a click is temp; one press outside closes it; its own ring toggles it closed; the pin icon pins and outside presses are ignored", async () => {
    const r = await mount({ chats: starred() });
    await press(footRing(r, "f"));
    expect(favOpen()).toBe("f");
    expect(favPins()).toEqual([]);
    await pressAt(NOWHERE);
    expect(favOpen()).toBeNull();
    await press(footRing(r, "f"));
    // The pin icon (FavouritePeek `togglePin`: the window's pin mark).
    await act(async () => addFavPin("f"));
    await pressAt(NOWHERE);
    await frameBlur();
    await escapeOnBody();
    expect(favOpen()).toBe("f");
    // Its own ring: a pinned window stays pinned, a click or a detail-2 one.
    await press(footRing(r, "f"), 1);
    await press(footRing(r, "f"), 2);
    expect(favOpen()).toBe("f");
    expect(favPins()).toEqual(["f"]);
    // The pin icon again: temp; the ring closes it.
    await act(async () => dropFavPin("f"));
    await press(footRing(r, "f"), 1);
    expect(favOpen()).toBeNull();
    await press(footRing(r, "f"));
    await pressAt(NOWHERE);
    expect(favOpen()).toBeNull();
    // Escape's one rule: with the focus nowhere it closes a temp card.
    await press(footRing(r, "f"));
    expect(favOpen()).toBe("f");
    await escapeOnBody();
    expect(favOpen()).toBeNull();
  });

  test("its own ring and the rail are not an outside press; the card's own tree (a portal) is inside", async () => {
    const { favPress } = await import("./fav-peek-store");
    const r = await mount({ chats: starred() });
    await press(footRing(r, "f"));
    await pressAt(onRail(ringSelector(".claude-rail-favs", "f")));
    await pressAt(onRail());
    expect(favOpen()).toBe("f");
    await act(async () => {
      for (const fn of [...(docL.get("pointerdown") ?? [])]) fn({ target: NOWHERE, button: 0 });
      // React's capture phase, from a menu the card portaled out.
      favPress.inside = true;
      await tick();
    });
    expect(favOpen()).toBe("f");
  });

  test("a press into the frame closes a temp favourite's card", async () => {
    const r = await mount({ chats: starred() });
    await press(footRing(r, "f"));
    await frameBlur();
    expect(favOpen()).toBeNull();
  });
});

describe("window A and window B (rows 3, 4, 6)", () => {
  const starred = () => [chat("a"), chat("f", { starred: true })];

  test("A temp, a press on B's ring or B's card: A stays (the rail is the view), and B opens temp; a page press closes both", async () => {
    const r = await mount({ chats: starred() });
    await press(listRing(r, "a"));
    await pressAt(onRail(ringSelector(".claude-rail-favs", "f")));
    expect(shownKey(r)).toBe("a");
    await press(footRing(r, "f"));
    expect(favOpen()).toBe("f");
    expect(favPins()).toEqual([]);
    await pressAt(at(".claude-rail-peek"));
    expect(shownKey(r)).toBe("a");
    expect(peek(r)!.props.held).toBe(false);
    expect(favOpen()).toBe("f");
    await pressAt(NOWHERE);
    expect(shownKey(r)).toBeNull();
    expect(favOpen()).toBeNull();
  });

  test("B temp, a press on A's ring or A's card: B stays; a page press closes it", async () => {
    const r = await mount({ chats: starred() });
    await press(footRing(r, "f"));
    await pressAt(onRail(ringSelector(".claude-rail-chats", "a")));
    await pressAt(at(".claude-rail-peek"));
    expect(favOpen()).toBe("f");
    expect(favPins()).toEqual([]);
    await pressAt(NOWHERE);
    expect(favOpen()).toBeNull();
  });

  test("row 4: A pinned, B opened: both stay up; B pinned, A opened: both stay", async () => {
    const r = await mount({ chats: starred() });
    await press(listRing(r, "a"));
    await pinIcon(r);
    await pressAt(onRail(ringSelector(".claude-rail-favs", "f")));
    await press(footRing(r, "f"));
    await act(async () => addFavPin("f"));
    expect(shownKey(r)).toBe("a");
    expect(favOpen()).toBe("f");
    await pressAt(onRail(ringSelector(".claude-rail-chats", "b")));
    await pressAt(NOWHERE);
    expect(shownKey(r)).toBe("a");
    expect(favOpen()).toBe("f");
  });
});

/** Past a section's slots the rail draws a count item: its hidden tasks'
 *  list (RailMoreList; owner, 2026-12-07). */
const MANY = [1, 2, 3, 4, 5].map((i) => chat(`h${i}`, { happened_at: 9_000 - i, last_active: 9_000 - i }));
const countItem = (r: ReactTestRenderer) => r.root.find((n) => n.type === "button" && n.props["data-rail-more"] === "active");
const moreList = (r: ReactTestRenderer) => r.root.findAllByType(RailMoreList)[0] ?? null;
const moreRows = (r: ReactTestRenderer) =>
  r.root.findAll((n) => n.type === "button" && n.props.role === "menuitem").map((n) => n.props["data-task-key"] as string);

describe("the count item's list (owner, 2026-12-07: \"a small list like we have in tooltip\")", () => {
  test("a press shows the hidden tasks' rows and holds them; its own press or one outside lets them go; no Tasks card", async () => {
    const off = registerTasksCard();
    const r = await mount({ chats: MANY });
    expect(moreList(r)).toBeNull();
    await press(countItem(r));
    expect(moreRows(r)).toEqual(["h3", "h4", "h5"]);
    expect(countItem(r).props["aria-expanded"]).toBe(true);
    expect(countItem(r).props.className).toContain("is-pinned");
    // The rows are the hover row's: the place pill, the title, the time.
    const items = moreList(r)!.props.items as { title: string; place: string; when: string }[];
    expect(items.map((i) => i.title)).toEqual(["h3", "h4", "h5"]);
    expect(items.every((i) => i.place === "demo" && i.when !== "")).toBe(true);
    // Never the Tasks card it used to open.
    expect(tasksCardState().up).toBe(false);
    // Its own press: a toggle.
    await press(countItem(r));
    expect(moreList(r)).toBeNull();
    await press(countItem(r));
    expect(moreList(r)).not.toBeNull();
    await pressAt(NOWHERE);
    expect(moreList(r)).toBeNull();
    // …and a canvas frame taking the pointer.
    await press(countItem(r));
    await frameBlur();
    expect(moreList(r)).toBeNull();
    off();
  });

  test("a hover shows it at the rail's pace and leaving lets it go; a hover never takes a held list down", async () => {
    const r = await mount({ chats: MANY });
    const hover = (n: ReactTestInstance) =>
      act(async () => {
        n.props.onPointerEnter({ pointerType: "mouse", buttons: 0, clientX: 1370, clientY: 110, currentTarget: fakeEl() });
        await tick(600);
      });
    const leave = (n: ReactTestInstance) =>
      act(async () => {
        n.props.onPointerLeave({ pointerType: "mouse" });
        await tick(250);
      });
    await hover(countItem(r));
    expect(moreRows(r)).toEqual(["h3", "h4", "h5"]);
    expect(countItem(r).props.className).not.toContain("is-pinned");
    await leave(countItem(r));
    expect(moreList(r)).toBeNull();
    // Held by a press: a leave keeps it.
    await press(countItem(r));
    await leave(countItem(r));
    expect(moreList(r)).not.toBeNull();
    await press(countItem(r));
    expect(moreList(r)).toBeNull();
    // The keyboard entering a hover's list holds it (Bugbot on #2737).
    await hover(countItem(r));
    expect(countItem(r).props.className).not.toContain("is-pinned");
    await act(async () => {
      countItem(r).props.onKeyDown({ key: "ArrowLeft", preventDefault() {}, currentTarget: fakeEl() });
      await tick();
    });
    expect(countItem(r).props.className).toContain("is-pinned");
    await leave(countItem(r));
    expect(moreList(r)).not.toBeNull();
  });

  test("on the left bar the count item opens on a click only: a hover says its name (D1661)", async () => {
    const { setRailOnLeft } = await import("@platform/lib/rail-side");
    setRailOnLeft(true);
    try {
      const r = await mount({ chats: MANY });
      await act(async () => {
        countItem(r).props.onPointerEnter({ pointerType: "mouse", buttons: 0, clientX: 30, clientY: 110, currentTarget: fakeEl() });
        await tick(600);
      });
      expect(moreList(r)).toBeNull();
      expect(countItem(r).props["data-hint"]).toBe(countItem(r).props["aria-label"]);
      await press(countItem(r));
      expect(moreRows(r)).toEqual(["h3", "h4", "h5"]);
      // Its list is its caption while it stands.
      expect(countItem(r).props["data-hint"]).toBe("");
      await press(countItem(r));
      expect(moreList(r)).toBeNull();
    } finally {
      setRailOnLeft(false);
    }
  });

  test("a row's press opens its chat in the panel — closed or open — and the list goes", async () => {
    const opened: string[] = [];
    const panel = { ...PANEL, openChat: (t: TaskPulseTask) => (opened.push(t.key), true) };
    rememberListing(MANY);
    publishTasks(MANY as unknown as TaskPulseTask[]);
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(
        <ClaudeRail
          place={{ kind: "folder", dir: DIR }}
          newTask={{ target: DIR, waiting: null, on: null }}
          activeSessionId={null}
          onOpenChat={() => {}}
          panel={panel}
          otherPlaces={NO_PLACES}
        />,
        { createNodeMock: () => fakeEl() },
      );
    });
    mounted.push(r);
    await settle();
    await press(countItem(r));
    await act(async () => {
      r.root.find((n) => n.type === "button" && n.props["data-task-key"] === "h4").props.onClick();
      await tick();
    });
    expect(opened).toEqual(["h4"]);
    expect(moreList(r)).toBeNull();
    expect(shownKey(r)).toBeNull();
  });
});

describe("the + and a draft's ring (window A's popover)", () => {
  // The card's dialog, as the rail reads it (`popBusy`): standing, not mid-Create.
  let hadQuery: unknown = MISSING;
  beforeEach(() => {
    hadQuery = "querySelector" in doc ? doc.querySelector : MISSING;
    doc.querySelector = (sel: string) => (sel === ".modal-popover .modal-dialog" ? { hasAttribute: () => false } : null);
  });
  afterEach(() => {
    if (hadQuery === MISSING) delete doc.querySelector;
    else doc.querySelector = hadQuery;
  });
  /** The schedule and the drafts answer; everything else waits. */
  const answer = () => {
    (globalThis as { fetch: unknown }).fetch = (url: string) => {
      const u = String(url);
      if (/\/api\/schedule(\?|$)/.test(u)) return Promise.resolve(new Response(JSON.stringify({ permission_modes: [], entries: [] })));
      if (/\/api\/drafts(\?|$)/.test(u)) return Promise.resolve(new Response(JSON.stringify({ chat: {}, task: {} })));
      return new Promise<Response>(() => {});
    };
  };
  type Pop = { pinned?: boolean; held?: boolean; pop?: boolean; door?: string; chatTask?: Task };
  const card = () => getPlusCard<Pop>();
  /** The card as the shell's host would draw it: NewJobModal's props. */
  const drawn = () => (plusHostElement() as ReactElement<Record<string, never>> | null)?.props as Record<string, unknown> | undefined;
  const signal = () => (drawn()?.popover as { closeSignal: number } | undefined)?.closeSignal ?? 0;
  /** The pin icon in the popover's head (NewJobModal's `pinNode`). */
  const popPinIcon = () => act(async () => (drawn()!.pinNode as ReactElement<{ onToggle: () => void }>).props.onToggle());
  // The New task popover's door is off the rail since the rail's top door
  // opens the panel's home (owner, 2026-12-07): the Tasks card's "+ New
  // task" (plus-card-store `openPlusDoor`), the + door's own press.
  const pressPlus = async (_r: ReactTestRenderer, _detail: number) => {
    await act(async () => {
      openPlusDoor();
      await tick(20);
    });
  };

  test("the +: a click is temp (the pin icon hollow, grips on), one press outside closes it the chassis' way; its own door and the rail are not outside", async () => {
    answer();
    const off = registerPlusHost();
    const r = await mount({});
    await pressPlus(r, 1);
    expect(card()).toMatchObject({ pop: true, pinned: true, door: PLUS_DOOR });
    expect(card()!.held).toBeFalsy();
    const pin = drawn()!.pinNode as ReactElement<{ pinned: boolean }>;
    expect(pin.props.pinned).toBe(false);
    expect((drawn()!.popover as { resize?: unknown }).resize).toBeDefined();
    const before = signal();
    await pressAt(onRail(doorSelector("plus")));
    await pressAt(onRail());
    expect(signal()).toBe(before);
    await pressAt(at(".modal-popover"));
    expect(signal()).toBe(before);
    await pressAt(NOWHERE);
    expect(signal()).toBe(before + 1);
    off();
  });

  test("the +: a second open of the door keeps it temp (no double-click pin)", async () => {
    answer();
    const off = registerPlusHost();
    const r = await mount({});
    await pressPlus(r, 2);
    expect(card()).toMatchObject({ pop: true, pinned: true, door: PLUS_DOOR });
    expect(card()!.held).toBeFalsy();
    off();
  });

  test("a draft's ring: a click opens its popover temp; its ring is its own door: it closes a temp card, never pins it; the pin icon pins", async () => {
    answer();
    const off = registerPlusHost();
    const draft = chat("d", { kind: "draft", draft_kind: "chat", session_id: "" } as Partial<Task>);
    const r = await mount({ chats: [chat("a"), draft] });
    await press(listRing(r, "d"), 1);
    await act(async () => {
      await tick(20);
    });
    expect(card()).toMatchObject({ pop: true, pinned: true, door: "d" });
    expect(card()!.held).toBeFalsy();
    const before = signal();
    await pressAt(onRail(ringSelector(".claude-rail-chats", "d")));
    expect(signal()).toBe(before);
    await press(listRing(r, "d"), 1);
    await act(async () => {
      await tick(20);
    });
    expect(signal()).toBe(before + 1);
    await popPinIcon();
    expect(card()).toMatchObject({ door: "d", held: true });
    off();
  });
});

describe("a pinned task card across a hop and a list change (rows 13, 16–18)", () => {
  test("row 13: a temp card does not survive the rail's remount", async () => {
    const r = await mount({});
    await press(listRing(r, "a"));
    await act(async () => r.update(<><Rail railKey="next" /><BotCardHost /></>));
    await settle();
    expect(shownKey(r)).toBeNull();
  });

  test("row 16: pinned, the next page lists the chat — it stays on that ring, pinned", async () => {
    const r = await mount({});
    await press(listRing(r, "a"));
    await pinIcon(r);
    await act(async () => r.update(<><Rail railKey="next" /><BotCardHost /></>));
    await settle();
    expect(shownKey(r)).toBe("a");
    expect(peek(r)!.props.held).toBe(true);
  });

  /** The +'s seed answers (the schedule, the drafts); everything else waits. */
  const answerSeed = () => {
    (globalThis as { fetch: unknown }).fetch = (url: string) => {
      const u = String(url);
      if (/\/api\/schedule(\?|$)/.test(u)) return Promise.resolve(new Response(JSON.stringify({ permission_modes: [], entries: [] })));
      if (/\/api\/drafts(\?|$)/.test(u)) return Promise.resolve(new Response(JSON.stringify({ chat: {}, task: {} })));
      return new Promise<Response>(() => {});
    };
  };
  type Pop = { pop: boolean; pinned: boolean; held: boolean; door: string };

  test("pinned, the next page does not list the chat — the window closes, the pin with it (no + in its place)", async () => {
    const off = registerPlusHost();
    answerSeed();
    const r = await mount({ chats: [chat("a"), chat("o", { project: OTHER, target: OTHER })] });
    await press(listRing(r, "a"));
    await pinIcon(r);
    expect(aPins()).toEqual(["task:" + chat("a").key]);
    await act(async () => r.update(<><Rail railKey="next" place={{ kind: "folder", dir: OTHER }} /><BotCardHost /></>));
    await act(async () => {
      await tick(30);
    });
    expect(shownKey(r)).toBeNull();
    expect(aPins()).toEqual([]);
    expect(getPlusCard()).toBeNull();
    off();
  });

  test("a pinned + New task card comes back pinned on the next rail (the mark `plus`)", async () => {
    const off = registerPlusHost();
    answerSeed();
    addAPin("plus");
    const r = await mount({});
    await act(async () => {
      await tick(30);
    });
    expect(shownKey(r)).toBeNull();
    expect(getPlusCard<Pop>()).toMatchObject({ pop: true, pinned: true, held: true, door: PLUS_DOOR });
    off();
  });

  test("a reload (a fresh rail, the mark kept): the pinned task's card comes back on its ring, pinned", async () => {
    addAPin("task:" + chat("a").key);
    const r = await mount({});
    await settle();
    expect(shownKey(r)).toBe("a");
    expect(peek(r)!.props.held).toBe(true);
  });

  test("a reload with the mark on a task this view does not list: nothing opens, the mark goes", async () => {
    const off = registerPlusHost();
    answerSeed();
    addAPin("task:gone");
    const r = await mount({});
    await act(async () => {
      await tick(30);
    });
    expect(shownKey(r)).toBeNull();
    expect(aPins()).toEqual([]);
    expect(getPlusCard()).toBeNull();
    off();
  });

  test("a reload with the mark on the Tasks card: it comes back pinned once its card is mounted", async () => {
    const off = registerTasksCard();
    addAPin("tasks");
    await mount({});
    await settle();
    expect(tasksCardState()).toMatchObject({ up: true, held: true });
    off();
  });

  test("row 17: the pinned task's ring drops out of the list with no change of view — the window closes, the pin with it", async () => {
    const off = registerPlusHost();
    const r = await mount({});
    await press(listRing(r, "a"));
    await pinIcon(r);
    await act(async () => {
      const moved = [chat("a", { project: OTHER, target: OTHER }), chat("b")];
      rememberListing(moved);
      publishTasks(moved as unknown as TaskPulseTask[]);
      await tick();
    });
    expect(shownKey(r)).toBeNull();
    expect(getPlusCard()).toBeNull();
    expect(aPins()).toEqual([]);
    off();
  });

  test("row 18: the pinned task archived — the window closes, the pin with it", async () => {
    const off = registerPlusHost();
    const r = await mount({});
    await press(listRing(r, "a"));
    await pinIcon(r);
    await act(async () => {
      const gone = [chat("a", { status: "archived" }), chat("b")];
      rememberListing(gone);
      publishTasks(gone as unknown as TaskPulseTask[]);
      await tick();
    });
    expect(shownKey(r)).toBeNull();
    expect(getPlusCard()).toBeNull();
    expect(aPins()).toEqual([]);
    off();
  });

});

describe("the pin's seat in the shared head", () => {
  const order = (r: ReactTestRenderer) =>
    r.root
      .findAll((n) => typeof n.type === "string" && (n.props.className === "task-head-acts"))[0]!
      .children.filter((c): c is ReactTestInstance => typeof c !== "string")
      .map((c) => String(c.props["aria-label"] ?? c.props.className));

  test("[×] [pin] — after a close lead; [preLead ×] [pin] [←] — before a back lead; no pin on a head that is not given one", async () => {
    const pin = <button type="button" aria-label="Pin" />;
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(<TaskHead lead={{ kind: "close", label: "Close", onPress() {} }} pinNode={pin} task={null} title="T" fitEnabled={false} />);
    });
    expect(order(r)).toEqual(["Close", "Pin"]);
    await act(async () => {
      r.update(
        <TaskHead
          preLead={<button type="button" aria-label="Close Tasks" />}
          lead={{ kind: "back", label: "Back", onPress() {} }}
          pinNode={pin}
          task={null}
          title="T"
          fitEnabled={false}
        />,
      );
    });
    expect(order(r)).toEqual(["Close Tasks", "Pin", "Back"]);
    await act(async () => {
      r.update(<TaskHead lead={{ kind: "close", label: "Close", onPress() {} }} task={null} title="T" fitEnabled={false} />);
    });
    expect(order(r)).toEqual(["Close"]);
    expect(r.root.findAll((n) => String(n.props?.className ?? "").includes("rail-pin-btn"))).toHaveLength(0);
    act(() => r.unmount());
  });

});

// The bot ring selector is the classifier's too (used by the rail's own
// watchers' tests above through the stand-in element).
void botRingSelector;

// ---------------------------------------------------------------------------
// A PINNED WINDOW MOVES (rail-move-lib; owner, 2026-11-17): a pinned window
// dragged by its head floats at the WINDOW's position — kept through a swap to
// another ring or door, dropped with the pin, back after a reload — and while
// it floats it publishes no box for the other window to keep clear of.

describe("a pinned window moves by its head (owner, 2026-11-17)", () => {
  beforeEach(() => {
    resetRailMoveForTests();
    resetCardSnap();
  });
  afterEach(() => {
    resetRailMoveForTests();
    resetCardSnap();
  });

  type Style = { left: number; top: number; width: number; height?: number };
  /** The card's fixed box (the element `place()` positions). */
  const boxOf = (r: ReactTestRenderer, id: string): ReactTestInstance =>
    r.root.find((n) => n.type === "div" && n.props.id === id && n.props.role === "dialog");
  const listBox = (r: ReactTestRenderer) => boxOf(r, peek(r)!.props.id as string);
  const styleOf = (n: ReactTestInstance) => n.props.style as Style;
  /** A press on the head's bare area (`RAIL_HEAD_SELECTOR`, no control). */
  const HEAD = { closest: (sel: string) => (sel === RAIL_HEAD_SELECTOR ? {} : null) };
  const boxEl = (n: ReactTestInstance) => {
    const st = styleOf(n);
    return {
      contains: () => true,
      getBoundingClientRect: () => rect(st.left, st.top, st.width, st.height ?? 600),
      addEventListener() {},
      removeEventListener() {},
      setPointerCapture() {},
      hasPointerCapture: () => false,
      releasePointerCapture() {},
    };
  };
  const fireWin = (type: string, e: Record<string, unknown>) => {
    for (const fn of [...(winL.get(type) ?? [])]) fn({ type, ...e });
  };
  /** A head drag by (dx, dy): down on the head, one move, up. */
  async function dragHead(n: ReactTestInstance, dx: number, dy: number, target: unknown = HEAD) {
    const el = boxEl(n);
    const at = styleOf(n);
    await act(async () => {
      n.props.onPointerDown({ button: 0, pointerId: 7, clientX: at.left + 50, clientY: at.top + 10, currentTarget: el, target });
    });
    await act(async () => {
      fireWin("pointermove", { pointerId: 7, clientX: at.left + 50 + dx, clientY: at.top + 10 + dy });
      await tick();
    });
    await act(async () => {
      fireWin("pointerup", { pointerId: 7 });
      await tick();
    });
  }

  test("a press that never passes the threshold moves nothing; a hover or temp card never moves", async () => {
    const r = await mount({});
    await press(listRing(r, "a"));
    const temp = { ...styleOf(listBox(r)) };
    await dragHead(listBox(r), -300, 50);
    await settle();
    expect(styleOf(listBox(r))).toMatchObject({ left: temp.left, top: temp.top });
    await act(async () => peek(r)!.props.pinCtl.onToggle());
    await settle();
    await dragHead(listBox(r), 2, 2);
    expect(pinPosIds()).toEqual([]);
    // …nor does a press on a control in the head.
    await dragHead(listBox(r), -300, 50, { closest: () => ({}) });
    expect(pinPosIds()).toEqual([]);
  });

});

describe("the ring of a pinned window wears a border (D1635)", () => {
  const wearsPin = (n: ReactTestInstance) => String(n.props?.className ?? "").split(" ").includes("has-pin");
  const ringsWithPin = (r: ReactTestRenderer) => r.root.findAll((c) => typeof c.type === "string" && wearsPin(c));
  const glyphs = (r: ReactTestRenderer) => r.root.findAll((c) => c.props?.className === "claude-rail-pinmark");

  test("window A: no border on a temp card's ring; pinning puts it on that ring, and unpinning takes it off again", async () => {
    const r = await mount({});
    await press(listRing(r, "a"));
    expect(ringsWithPin(r)).toHaveLength(0);
    await act(async () => peek(r)!.props.pinCtl.onToggle());
    expect(wearsPin(listRing(r, "a"))).toBe(true);
    expect(ringsWithPin(r)).toHaveLength(1);
    // The pin glyph is gone from the rail for good.
    expect(glyphs(r)).toHaveLength(0);
    await act(async () => peek(r)!.props.pinCtl.onToggle());
    expect(ringsWithPin(r)).toHaveLength(0);
  });

});
