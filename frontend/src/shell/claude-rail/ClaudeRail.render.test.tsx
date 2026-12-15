// THE WORKSPACE'S RAIL (ClaudeRail, beside the host's right panel), mounted:
// the panel button and the + at its top, no Tasks / Bots door and no pull seam.
// Real modules throughout — the flags and the rows are published into their
// own stores (`mock.module` is process-wide in bun and leaks across files).
import { installDomShim, installPortalContainer, removePortalContainer } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { Task, TaskPulseTask } from "@platform/lib/api";
import type { RailPlace } from "./claude-rail-lib";

const { ClaudeRail } = await import("./ClaudeRail");
const { RailPeek } = await import("./RailPeek");
const { default: RailMoreList } = await import("./RailMoreList");
const { publishTasks, rememberListing, forgetListing, resetListingFeedForTests } = await import("@shell/tasksPulse");
const { favPeekState, resetFavPeekStoreForTests } = await import("./fav-peek-store");
const { publishBots, resetBotsPulseForTests } = await import("@platform/lib/botsPulse");
const { setBotsAvailableForTests, setLauncherAvailableForTests } = await import("@platform/lib/bots-available");
const { announcePaneSession } = await import("@platform/lib/peek-session");
const { aPins, dropAPin, setFavOpen } = await import("@platform/lib/last-chat");
/** Every section A pin let go (the live path, one at a time). */
const dropAPins = () => {
  for (const w of aPins()) dropAPin(w);
};
const { dropSharedPrefsRead } = await import("@platform/lib/api");
const { BotPeek, CHAT_LINGER_MS } = await import("./BotPeek");
const { BotCardHost } = await import("./BotCardHost");
const { botCardIntent, resetBotCardForTests } = await import("./bot-card-store");
const { resetRailZoneForTests } = await import("./rail-zone");
const { _setUiLayoutForTest } = await import("@platform/lib/ui-layout");
const { resetFlagsForTests: resetClaudeFlagsForTests } = await import("@apps/claude/feature-flag");
const { TaskHead: TaskHeadC } = await import("@shell/TaskHead");
const { resetRailSlotsForTests } = await import("./rail-slots-store");
const { resetRailMoveForTests, windowPos } = await import("./rail-move-store");
const { RAIL_HEAD_SELECTOR } = await import("./rail-move-lib");
const { setRailOnLeft } = await import("@platform/lib/rail-side");

const DIR = "/home/me/apps/demo";

/** A chat in the rail's folder, every field the order reads at a default. */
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

/** A box, as `getBoundingClientRect` answers. */
function rect(left: number, top: number, width: number, height: number) {
  return { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top };
}
/** The row the rail stands in: a wide window, room for the card. */
const ROW = { getBoundingClientRect: () => rect(0, 0, 1400, 900), parentElement: null };

/** Where the fake column stands: the row's right edge, or — a rail on the
 *  left (`setRailOnLeft`) — its left one, so a card has its room beside it. */
let columnLeft = 1352;

/** What a ref sees in the browser, as much of it as the rail touches: every
 *  node a 48px column at the row's right edge (the rail, its rings). */
function fakeEl(): Record<string, unknown> {
  const el: Record<string, unknown> = {
    nodeType: 1,
    hidden: false,
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    getBoundingClientRect: () => rect(columnLeft, 100, 48, 32),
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

const realFetch = globalThis.fetch;
const g = globalThis as Record<string, unknown>;
// The measuring globals, stated outright for every test: bun runs every file
// in one process, and an earlier suite may leave its own behind (row-fit's
// `getComputedStyle` answers `node.__style` — undefined for these nodes), so
// a `??=` here would keep the stranger's. Whatever stood before goes back after.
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
  // The bot card's thread (apps/bots Thread) watches its rows into view.
  IntersectionObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  getComputedStyle: () => ({ display: "block", paddingTop: "0", paddingBottom: "0", rowGap: "0", getPropertyValue: () => "" }),
};
beforeEach(() => {
  for (const [name, stub] of Object.entries(measuring)) {
    saved.set(name, name in g ? g[name] : MISSING);
    g[name] = stub;
  }
  resetFavPeekStoreForTests();
  resetListingFeedForTests();
  forgetListing();
  // Nothing from the server: every read waits forever, so only what a test
  // publishes is ever on screen. Bots are offered (a Mac's server).
  (globalThis as { fetch: unknown }).fetch = () => new Promise<Response>(() => {});
  setBotsAvailableForTests(true);
  resetBotCardForTests();
  resetRailZoneForTests();
});

const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  publishTasks([]);
  resetListingFeedForTests();
  forgetListing();
  resetFavPeekStoreForTests();
  setBotsAvailableForTests(null);
  (globalThis as { fetch: unknown }).fetch = realFetch;
  // The never-settling fetch above pins the shared prefs read (platform/lib/api)
  // for every later suite in the process once a mounted flag has joined it.
  dropSharedPrefsRead();
  resetClaudeFlagsForTests();
  for (const [name, was] of saved) {
    if (was === MISSING) delete g[name];
    else g[name] = was;
  }
  saved.clear();
});

const NO_PLACES: readonly RailPlace[] = [];

async function mountRail(o: {
  chats?: Task[];
  onOpenChat?: (href: string) => void;
  /** The session the panel shows; null is its home. */
  activeSessionId?: string | null;
  /** Mount the shell's bot card (BotCardHost) beside the rail, as App does. */
  botHost?: boolean;
  /** The rail's place; the demo folder unless said. */
  place?: RailPlace;
  onSelectNode?: (udfName: string | null) => void;
  /** A workspace's other tabs' places (ClaudeRail `otherPlaces`); none unless said. */
  otherPlaces?: readonly RailPlace[];
  /** The workspace's right panel (ClaudeRail `panel`): open or closed, and
   *  what its `openHome` / `hide` do (nothing unless said). CLOSED unless
   *  said — there every click keeps its card (WS-41). */
  panel?: { open: boolean; openHome?: () => void; hide?: () => void; openChat?: () => boolean };
} = {}) {
  const rows = o.chats ?? [];
  rememberListing(rows);
  publishTasks(rows as unknown as TaskPulseTask[]);
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(
      <>
        <ClaudeRail
          place={o.place ?? { kind: "folder", dir: DIR }}
          {...(o.onSelectNode ? { onSelectNode: o.onSelectNode } : {})}
          otherPlaces={o.otherPlaces ?? NO_PLACES}
          panel={{
            open: o.panel?.open ?? false,
            shows: { kind: "none" as const },
            openChat: o.panel?.openChat ?? (() => false),
            openMode: () => {},
            openHome: o.panel?.openHome ?? (() => {}),
            hide: o.panel?.hide ?? (() => {}),
          }}
          newTask={{ target: DIR, waiting: null, on: null }}
          activeSessionId={o.activeSessionId ?? null}
          onOpenChat={o.onOpenChat ?? (() => {})}
        />
        {o.botHost !== false && <BotCardHost />}
      </>,
      { createNodeMock: () => fakeEl() },
    );
  });
  mounted.push(r);
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  return r;
}

const aside = (r: ReactTestRenderer) => r.root.findByType("aside");
const byLabel = (r: ReactTestRenderer, label: string): ReactTestInstance[] =>
  r.root.findAll((n) => typeof n.type === "string" && n.props["aria-label"] === label);
const seam = (r: ReactTestRenderer) => byLabel(r, "Drag to show the Claude panel").length;
// THE NAV DOORS (owner, 2026-11-07, order
// 2026-11-08; Search moved to the left sidebar 2026-11-26): Bots, Tasks and
// the + where the panel glyph stood — always standing; the pinned bots at the
// foot.
const doors = (r: ReactTestRenderer) => byLabel(r, "Tasks").length + byLabel(r, "Bots").length;
/** The nav column's doors, top to bottom, by label. */
const navOrder = (r: ReactTestRenderer): string[] => {
  const nav = r.root.findAll((n) => n.props?.className === "claude-rail-nav");
  if (nav.length !== 1) return [];
  return nav[0]!
    .findAll((n) => typeof n.type === "string" && typeof n.props["aria-label"] === "string" && n.props.className?.includes("sidebar-rail-btn"))
    .map((n) => String(n.props["aria-label"]));
};

describe("ClaudeRail beside the workspace's panel", () => {
  test("nothing to draw: no Tasks or Bots door, no pull seam, standing even empty, registered", async () => {
    const r = await mountRail();
    expect(doors(r)).toBe(0);
    expect(seam(r)).toBe(0);
    expect(aside(r).props.hidden).toBeUndefined();
    expect(favPeekState().rail).not.toBeNull();
  });

  test("a server without Bots (Windows): no pinned bots (Bugbot, #2175/#2177)", async () => {
    setBotsAvailableForTests(false);
    resetBotsPulseForTests();
    publishBots([{ id: "b1", status: "idle", seq: 1, pinned: true, name: "Helper" }]);
    const r = await mountRail();
    expect(r.root.findAll((n) => n.props?.className === "claude-rail-bots").length).toBe(0);
    resetBotsPulseForTests();
  });

  test("no Tasks or Bots door and no panel button, panel open or closed: the New task door alone, no Search (owner, 2026-12-07)", async () => {
    setLauncherAvailableForTests(true);
    setBotsAvailableForTests(true);
    const closed = await mountRail({ panel: { open: false } });
    expect(navOrder(closed)).toEqual(["New task on demo"]);
    expect(byLabel(closed, "Search").length).toBe(0);
    const open = await mountRail({ panel: { open: true } });
    expect(navOrder(open)).toEqual(["New task on demo"]);
    expect(byLabel(closed, "Show the panel").length + byLabel(open, "Hide the panel").length).toBe(0);
    expect(byLabel(closed, "Tasks").length + byLabel(open, "Tasks").length).toBe(0);
    expect(byLabel(closed, "Bots").length + byLabel(open, "Bots").length).toBe(0);
    setLauncherAvailableForTests(null);
  });

  test("the New task door: a plain button whose press only OPENS the panel on its home — never a toggle, no card", async () => {
    for (const open of [false, true]) {
      let homes = 0;
      let hides = 0;
      const r = await mountRail({ panel: { open, openHome: () => (homes += 1), hide: () => (hides += 1) } });
      const btn = byLabel(r, "New task on demo");
      expect(btn.length).toBe(1);
      expect(btn[0]!.type).toBe("button");
      expect(btn[0]!.props["aria-haspopup"]).toBeUndefined();
      expect(btn[0]!.props.onPointerEnter).toBeUndefined();
      await act(async () => {
        btn[0]!.props.onClick();
      });
      expect([homes, hides]).toEqual([1, 0]);
    }
  });

  // …AND BESIDE A RAIL ON THE LEFT THERE IS NONE (D1624, superseding D1615's
  // card door): the bar has no New task door — a new task is the + menu's
  // "New task in …" and the tab bar's button — and the Bots door stands at
  // the rail's foot, after the rings' column; no Tasks door is drawn.
  test("beside a rail on the left: no New task door, no Tasks door, no Bots door (D1630: Open bots is a row of the + menu)", async () => {
    setRailOnLeft(true);
    try {
      for (const open of [false, true]) {
        const r = await mountRail({ chats: [chat("a")], panel: { open } });
        expect(byLabel(r, "New task on demo").length).toBe(0);
        const doors = r.root.findAll((n) => typeof n.type === "string" && typeof n.props["data-rail-door"] === "string").map((n) => n.props["data-rail-door"]);
        expect(doors).toEqual([]);
        const column = aside(r).children.filter((c): c is ReactTestInstance => typeof c !== "string");
        expect(column.some((c) => String(c.props.className ?? "").split(" ").includes("claude-rail-nav-foot"))).toBe(false);
      }
    } finally {
      setRailOnLeft(false);
    }
  });

  test("a chat here, the panel on its home or on that chat: the list stands, registered, no seam", async () => {
    for (const activeSessionId of [null, chat("a").session_id!]) {
      const r = await mountRail({ chats: [chat("a")], activeSessionId });
      expect(seam(r)).toBe(0);
      expect(aside(r).props.hidden).toBeUndefined();
      expect(r.root.findAll((n) => n.type === "a" && typeof n.props["data-task-key"] === "string")).toHaveLength(1);
      expect(favPeekState().rail).not.toBeNull();
    }
  });
});

describe("ClaudeRail's card beside the closed panel", () => {
  /** Press the ring for `key`: the card opens on that chat. `detail` is the
   *  click's count (2: the second click of a double-click). */
  async function press(r: ReactTestRenderer, key: string, detail = 1) {
    const link = r.root.find((n) => n.type === "a" && typeof n.props["aria-label"] === "string" && n.props["aria-label"].startsWith(key));
    await act(async () => {
      link.props.onClick({ preventDefault() {}, stopPropagation() {}, button: 0, detail, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, currentTarget: fakeEl() });
      await new Promise((res) => setTimeout(res, 0));
    });
  }

  const doc = (globalThis as unknown as { document: Record<string, unknown> }).document;
  let hadGetById = false;
  beforeEach(() => {
    installPortalContainer();
    // The card portals into the body: its refs are the body's to mock.
    (doc.body as { createNodeMock: unknown }).createNodeMock = () => fakeEl();
    hadGetById = "getElementById" in doc;
    doc.getElementById ??= () => null;
  });
  afterEach(() => {
    removePortalContainer();
    if (!hadGetById) delete doc.getElementById;
  });

  test("the ring of the chat a pane itself holds: its card pins too, the chat mounted in it (owner, 2026-11-08)", async () => {
    const opened: string[] = [];
    const b = chat("b");
    const release = announcePaneSession(b.session_id!);
    try {
      const r = await mountRail({
        chats: [chat("a"), b],
        onOpenChat: (h) => opened.push(h),
        activeSessionId: b.session_id,
      });
      await press(r, "b");
      expect(opened).toHaveLength(0);
      const peek = r.root.findAllByType(RailPeek);
      expect(peek).toHaveLength(1);
      expect(peek[0]!.props.pinned).toBe(true);
      expect(peek[0]!.props.shown.pulse.key).toBe(b.key);
      // The chat stands in the pane AND in the card (owner, 2026-11-08: "it
      // should work in window A as well"): a kept mount, not a note.
      expect(peek[0]!.props.kept.some((s: { pulse: { key: string } }) => s.pulse.key === b.key)).toBe(true);
      expect(peek[0]!.findAll((n) => n.props?.className === "claude-rail-peek-note").length).toBe(0);
    } finally {
      release();
    }
  });

  // BESIDE A RAIL ON THE LEFT a listed ring is the inbox's (D1686: always on),
  // and its one click is the panel's (D1661), as on the right rail (WS-21).
  test("beside the OPEN panel a ring's press is the panel's on both rails, with no card; a double-click is the panel's on both", async () => {
    for (const left of [false, true]) {
      setRailOnLeft(left);
      columnLeft = left ? 0 : 1352;
      try {
        let chats = 0;
        const r = await mountRail({
          chats: [chat("a"), chat("b")],
          panel: { open: true, openChat: () => ((chats += 1), true) },
        });
        await press(r, "a");
        const peek = r.root.findAllByType(RailPeek);
        // WS-21 on the right, D1661 on the left: its chat in the panel, no card.
        expect(chats).toBe(1);
        expect(peek.filter((p) => p.props.shown !== null)).toHaveLength(0);
        // The second click of a double-click takes the chat to the panel
        // (owner, 2026-12-10), and the ring's own card goes with it.
        chats = 0;
        await press(r, "a", 2);
        expect(chats).toBe(1);
        expect(r.root.findAllByType(RailPeek).filter((p) => p.props.shown !== null)).toHaveLength(0);
      } finally {
        setRailOnLeft(false);
        columnLeft = 1352;
      }
    }
  });

  // …AND SO IS A ROW OF THE "MORE TASKS" LIST: the panel's on both rails, the
  // left one's as a listed ring's one click (D1684; the inbox is always on, D1686).
  test("a row of the more list: the panel's on both rails, with no card (D1684)", async () => {
    const many = [1, 2, 3, 4, 5].map((i) => chat(`h${i}`, { happened_at: 9_000 - i, last_active: 9_000 - i }));
    for (const left of [false, true]) {
      setRailOnLeft(left);
      columnLeft = left ? 0 : 1352;
      try {
        let chats = 0;
        const r = await mountRail({ chats: many, panel: { open: false, openChat: () => ((chats += 1), true) } });
        const more = r.root.find((n) => typeof n.type === "string" && typeof n.props["data-rail-more"] === "string");
        await act(async () => {
          more.props.onClick({ preventDefault() {}, stopPropagation() {}, detail: 1, currentTarget: fakeEl() });
          await new Promise((res) => setTimeout(res, 0));
        });
        const list = r.root.findByType(RailMoreList);
        const hidden = list.props.items[list.props.items.length - 1].key as string;
        await act(async () => {
          list.props.onPick(hidden);
          await new Promise((res) => setTimeout(res, 0));
        });
        // The list goes either way.
        expect(r.root.findAllByType(RailMoreList)).toHaveLength(0);
        const cards = r.root.findAllByType(RailPeek).filter((p) => p.props.shown !== null);
        expect(chats).toBe(1);
        expect(cards).toHaveLength(0);
      } finally {
        setRailOnLeft(false);
        columnLeft = 1352;
      }
    }
  });

  // …AND A DRAFT'S RING AND ROW (D1692): its new chat in the panel, the
  // draft in the composer, as a task's; an old unsent-chat draft (`new:<file>`,
  // which no landing holds) keeps its New task card.
  test("beside a rail on the left a draft's ring and more-list row are the panel's; an old unsent chat's ring is not (D1692)", async () => {
    const draftRow = (key: string, title: string, over: Partial<Task> = {}) =>
      chat(key, { kind: "draft", session_id: "", status: "upcoming", title, happened_at: 9_500, last_active: 9_500, ...over } as Partial<Task>);
    const form = draftRow("draft:f1", "Form draft", { draft_kind: "task", draft_id: "f1" } as Partial<Task>);
    const unsent = draftRow(`new:${DIR}`, "Unsent words", { draft_kind: "chat", draft_id: "" } as Partial<Task>);
    const openChat = (asked: string[]) =>
      ((t: TaskPulseTask) => (asked.push(t.key), true)) as unknown as () => boolean;
    setRailOnLeft(true);
    columnLeft = 0;
    try {
      const asked: string[] = [];
      const r = await mountRail({ chats: [form, unsent], panel: { open: false, openChat: openChat(asked) } });
      await press(r, "Form draft");
      expect(asked).toEqual([form.key]);
      expect(r.root.findAllByType(RailPeek).filter((p) => p.props.shown !== null)).toHaveLength(0);
      await press(r, "Unsent words");
      expect(asked).toEqual([form.key]);
    } finally {
      setRailOnLeft(false);
      columnLeft = 1352;
    }
    // The count item's list: a draft hidden behind it, then picked.
    setRailOnLeft(true);
    columnLeft = 0;
    try {
      const asked: string[] = [];
      // Drafts rank first (Upcoming): newer ones fill the five rings.
      const many = [1, 2, 3, 4, 5].map((i) =>
        draftRow(`draft:m${i}`, `Draft ${i}`, { draft_kind: "task", draft_id: `m${i}`, happened_at: 9_000 - i, last_active: 9_000 - i } as Partial<Task>),
      );
      const late = draftRow("draft:f2", "Late draft", { draft_kind: "task", draft_id: "f2", happened_at: 1, last_active: 1 } as Partial<Task>);
      const r = await mountRail({ chats: [...many, late], panel: { open: false, openChat: openChat(asked) } });
      const more = r.root.find((n) => typeof n.type === "string" && typeof n.props["data-rail-more"] === "string");
      await act(async () => {
        more.props.onClick({ preventDefault() {}, stopPropagation() {}, detail: 1, currentTarget: fakeEl() });
        await new Promise((res) => setTimeout(res, 0));
      });
      const list = r.root.findByType(RailMoreList);
      expect(list.props.items.some((it: { key: string }) => it.key === late.key)).toBe(true);
      await act(async () => {
        list.props.onPick(late.key);
        await new Promise((res) => setTimeout(res, 0));
      });
      expect(asked).toEqual([late.key]);
      expect(r.root.findAllByType(RailMoreList)).toHaveLength(0);
    } finally {
      setRailOnLeft(false);
      columnLeft = 1352;
    }
  });

  test("a ring press pins the card and opens no door (owner, 2026-11-08)", async () => {
    const opened: string[] = [];
    const r = await mountRail({
      chats: [chat("a"), chat("b")],
      onOpenChat: (h) => opened.push(h),
      activeSessionId: chat("b").session_id,
    });
    await press(r, "a");
    expect(opened).toHaveLength(0);
    const peek = r.root.findAllByType(RailPeek);
    expect(peek).toHaveLength(1);
    expect(peek[0]!.props.pinned).toBe(true);
    expect(peek[0]!.props.shown.pulse.key).toBe(chat("a").key);
  });

  // THE SHARED TASK HEAD (shell/TaskHead; design.md "One task head,
  // everywhere"), behind its flag: the card's two-row head becomes the one
  // every task view draws — its own rename row gone, TaskPeekWho's in its place.
  const cls = (n: ReactTestInstance) => String(n.props?.className ?? "").split(" ");
  test("the card wears the shared head — the pin, the identity, the ⋮ — and no title row of its own", async () => {
    const r = await mountRail({ chats: [chat("a"), chat("b")], activeSessionId: chat("b").session_id });
    await press(r, "a");
    const peek = r.root.findByType(RailPeek);
    expect(peek.findAll((n) => typeof n.type === "string" && cls(n).includes("task-head"))).toHaveLength(1);
    expect(peek.findAll((n) => cls(n).includes("claude-rail-peek-titlerow"))).toHaveLength(0);
    expect(peek.findAll((n) => typeof n.type === "string" && cls(n).includes("task-side-peek-who")).length).toBeGreaterThan(0);
    // With the unified head the rail card has NO × (owner, 2026-11-16: a
    // click outside closes a temp card, a pinned one is unpinned first):
    // the pin is the head's first button.
    expect(peek.findAll((n) => typeof n.type === "string" && n.props["aria-label"] === "Close the preview")).toHaveLength(0);
    expect(peek.findAll((n) => typeof n.type === "string" && cls(n).includes("rail-pin-btn"))).toHaveLength(1);
    // The card's OWN star (toggleStar: tells the rail, dismisses on unstar),
    // not the head's plain TaskStar — and its archive as the id slot's (the
    // a/b slots, 2026-11-15).
    expect(peek.findAll((n) => typeof n.type === "string" && cls(n).includes("task-star"))).toHaveLength(0);
    // THE STAR SITS ON THE TIME (Akshil, 2026-12-02): the time slot's other
    // occupant on row 2, not on row 1 with Open and the ⋮.
    const star = peek.find((n) => typeof n.type === "string" && cls(n).includes("task-head-starslot"));
    expect(star.findAll((n) => typeof n.type === "string" && cls(n).includes("claude-rail-peek-star"))).toHaveLength(1);
    const row1 = peek.find((n) => typeof n.type === "string" && cls(n).includes("task-head-row"));
    expect(row1.findAll((n) => typeof n.type === "string" && cls(n).includes("claude-rail-peek-star"))).toHaveLength(0);
    const idSlot = peek.find((n) => typeof n.type === "string" && cls(n).includes("task-head-idslot"));
    expect(idSlot.findAll((n) => typeof n.type === "string" && cls(n).includes("claude-rail-peek-archive")).length).toBe(1);
    // The status icon trades with nothing.
    const ring = peek.find((n) => typeof n.type === "string" && n.props.className === "task-side-peek-status");
    expect(ring.findAll((n) => typeof n.type === "string" && cls(n).includes("claude-rail-peek-archive")).length).toBe(0);
    // Keyed per chat, so a half-typed rename cannot follow a swap.
    expect(peek.findByType(TaskHeadC).props.task.key).toBe(chat("a").key);
  });

});

describe("ClaudeRail's bot card (BotPeek; owner, 2026-11-05)", () => {
  const doc = (globalThis as unknown as { document: Record<string, unknown> }).document;
  const loc = (globalThis as unknown as { location: { pathname: string } }).location;
  let hadGetById = false;
  beforeEach(() => {
    installPortalContainer();
    (doc.body as { createNodeMock: unknown }).createNodeMock = () => fakeEl();
    hadGetById = "getElementById" in doc;
    doc.getElementById ??= () => null;
    resetBotsPulseForTests();
  });
  afterEach(() => {
    removePortalContainer();
    if (!hadGetById) delete doc.getElementById;
    resetBotsPulseForTests();
    loc.pathname = "/";
    // Nothing mounted here joins the shared prefs read, but a read that this
    // file's never-settling fetch stub pinned would stay pinned for every
    // later suite in the process (platform/lib/api): let it go regardless.
    dropSharedPrefsRead();
  });
  /** A pinned bot, as the pulse carries one (botsPulse `BotPulseRow`). */
  const BOT = { id: "b1", status: "idle", seq: 1, pinned: true, name: "Helper" };
  const ring = (r: ReactTestRenderer) => r.root.find((n) => n.type === "a" && n.props["data-bot-id"] === "b1");
  const press = async (r: ReactTestRenderer) => {
    await act(async () => {
      ring(r).props.onClick({ preventDefault() {}, stopPropagation() {}, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, detail: 1, currentTarget: fakeEl() });
      await new Promise((res) => setTimeout(res, 0));
    });
    // The card's chat chunk (BotPeek's lazy BotChat) lands a tick later.
    await act(async () => {
      await new Promise((res) => setTimeout(res, 30));
    });
  };

  test("a rail leaving lets go of a bot hover it held, and never of a pinned card (CodeRabbit on #2201)", async () => {
    const r = await mountRail({ botHost: false });
    await act(async () => {
      publishBots([BOT]);
    });
    const { botCardIntent } = await import("./bot-card-store");
    const intent = botCardIntent();
    const spy: string[] = [];
    const leave = intent.leaveRing.bind(intent);
    intent.leaveRing = (via) => {
      spy.push(via ?? "pointer");
      leave(via);
    };
    act(() => r.unmount());
    mounted.splice(mounted.indexOf(r), 1);
    expect(spy).toEqual(["pointer", "focus"]);
    intent.leaveRing = leave;
  });

  test("a pinned bot's ring opens its card: a dialog's door, and the press shows the card on that bot", async () => {
    const r = await mountRail();
    await act(async () => {
      publishBots([BOT]);
    });
    expect(ring(r).props["aria-haspopup"]).toBe("dialog");
    expect(ring(r).props["aria-expanded"]).toBe(false);
    // The card is the ring's caption while it can stand (an empty hint).
    expect(ring(r).props["data-hint"]).toBe("");
    // Mounted with the bots, closed: nothing shown yet.
    expect(r.root.findAllByType(BotPeek)).toHaveLength(1);
    expect(r.root.findByType(BotPeek).props.shown).toBeNull();
    await press(r);
    expect(r.root.findByType(BotPeek).props.shown?.id).toBe("b1");
    expect(r.root.findByType(BotPeek).props.pinned).toBe(true);
    expect(ring(r).props["aria-expanded"]).toBe(true);
    expect(ring(r).props["aria-controls"]).toBe("claude-rail-bot-peek");
    expect(ring(r).props.className).toContain("is-pinned");
    const chats = () => r.root.findAll((n) => n.type === "div" && n.props.className === "claude-rail-peek-chat is-shown");
    expect(chats()).toHaveLength(1);
    // The card closes; its chat leaves once the fade is done (BotPeek
    // CHAT_LINGER_MS; Bugbot on #2143) — nothing polls for a closed card.
    await act(async () => {
      botCardIntent().dismiss();
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(r.root.findByType(BotPeek).props.shown).toBeNull();
    expect(chats()).toHaveLength(1);
    await act(async () => {
      await new Promise((res) => setTimeout(res, CHAT_LINGER_MS + 50));
    });
    expect(chats()).toHaveLength(0);
  });

  test("on the Bots page the ring is still the card's (2026-11-06): a popup, the card its caption; Open is the door", async () => {
    loc.pathname = "/bots/b1";
    const r = await mountRail();
    await act(async () => {
      publishBots([BOT]);
    });
    expect(ring(r).props["aria-haspopup"]).toBe("dialog");
    expect(ring(r).props["data-hint"]).toBe("");
    expect(ring(r).props.href).toBe("/bots/b1");
  });

  test("panel open or closed, the pinned bot's ring is its card's, Open the door (WS-50)", async () => {
    for (const open of [false, true]) {
      const r = await mountRail({ panel: { open } });
      await act(async () => {
        publishBots([BOT]);
      });
      expect(ring(r).props["aria-haspopup"]).toBe("dialog");
      expect(ring(r).props.href).toBe("/bots/b1");
      expect(byLabel(r, "Bots").length).toBe(0);
    }
  });
});

describe("ClaudeRail on a canvas with a node selected (owner, 2026-11-10)", () => {
  const CANVAS: RailPlace = { kind: "canvas", env: "prod", name: "demo", dir: DIR };
  const chats = [
    chat("other", { target: `${DIR}/o.py`, happened_at: 3_000, last_active: 3_000 }),
    chat("mine", { target: `${DIR}/n.py`, happened_at: 1_000 }),
  ];
  const seatKeys = (r: ReactTestRenderer) =>
    r.root
      .findAll((n) => typeof n.type === "string" && n.props.role === "listitem")
      .map((n) => [n.findAll((c) => typeof c.props?.["data-task-key"] === "string")[0]!.props["data-task-key"], n.props.className]);
  const seps = (r: ReactTestRenderer) => r.root.findAll((n) => n.props?.className === "claude-rail-node-sep").length;

  // ONE LIST (owner, 2026-12-07: "remove the faded out thing and line
  // between sessions, rather they should be sorted by status and recency"):
  // the node no longer sorts its chats up, nothing is faded.
  test("every canvas chat stays in the List's order, nothing faded, no hairline — and no way-back seat", async () => {
    const r = await mountRail({ chats, place: { ...CANVAS, file: "n.py" }, onSelectNode: () => {} });
    // The same order as the canvas with no node selected (below).
    const bare = await mountRail({ chats, place: CANVAS, onSelectNode: () => {} });
    expect(seatKeys(r)).toEqual(seatKeys(bare));
    expect(seatKeys(r).map(([, c]) => c)).toEqual(["claude-rail-seat", "claude-rail-seat"]);
    expect(seps(r)).toBe(0);
    expect(r.root.findAll((n) => typeof n.props?.className === "string" && n.props.className.includes("claude-rail-all")).length).toBe(0);
  });

  test("no node: the List's order, nothing faded, no hairline", async () => {
    const r = await mountRail({ chats, place: CANVAS, onSelectNode: () => {} });
    expect(seatKeys(r)).toEqual([
      ["other", "claude-rail-seat"],
      ["mine", "claude-rail-seat"],
    ]);
    expect(seps(r)).toBe(0);
  });

  test("a node with no chat of its own: every chat drawn plain, no hairline above them", async () => {
    const r = await mountRail({ chats, place: { ...CANVAS, file: "x.py" }, onSelectNode: () => {} });
    expect(seatKeys(r).map(([, c]) => c)).toEqual(["claude-rail-seat", "claude-rail-seat"]);
    expect(seps(r)).toBe(0);
  });
});

describe("ClaudeRail on an open file (owner, 2026-11-16)", () => {
  const FILE = `${DIR}/n.py`;
  const chats = [
    chat("folder", { happened_at: 3_000, last_active: 3_000 }),
    chat("other", { target: `${DIR}/o.py`, happened_at: 2_000, last_active: 2_000 }),
    chat("mine", { target: FILE, happened_at: 1_000 }),
  ];
  const seatKeys = (r: ReactTestRenderer) =>
    r.root
      .findAll((n) => typeof n.type === "string" && n.props.role === "listitem")
      .map((n) => [n.findAll((c) => typeof c.props?.["data-task-key"] === "string")[0]!.props["data-task-key"], n.props.className]);
  const seps = (r: ReactTestRenderer) => r.root.findAll((n) => n.props?.className === "claude-rail-node-sep").length;

  test("the folder's chats stay in the List's order, nothing faded, no hairline", async () => {
    const r = await mountRail({ chats, place: { kind: "file", file: FILE, dir: DIR } });
    // The folder page's own order (below): the file sorts nothing up.
    const folder = await mountRail({ chats, place: { kind: "folder", dir: DIR } });
    expect(seatKeys(r)).toEqual(seatKeys(folder));
    expect(seps(r)).toBe(0);
  });

  test("every tab's chats are ONE list in the List's order: no hairline, the inactive tabs' faded", async () => {
    const OTHER = "/home/me/elsewhere";
    const theirs = chat("theirs", { target: OTHER, project: OTHER, happened_at: 500, last_active: 500 });
    const place = { kind: "file", file: FILE, dir: DIR } as const;
    const r = await mountRail({ chats: [...chats, theirs], place, otherPlaces: [{ kind: "folder", dir: OTHER }] });
    // Four rows in three unmeasured slots: two rings and one count item —
    // the other tab's row ranked with the rest (and faded: hidden here).
    const items = r.root.findAll((n) => typeof n.type === "string" && n.props.role === "listitem");
    expect(items.map((n) => n.props.className)).toEqual(["claude-rail-seat", "claude-rail-seat", "claude-rail-seat"]);
    expect(r.root.findAll((n) => typeof n.type === "string" && n.props["data-rail-more"] === "active").length).toBe(1);
    expect(seps(r)).toBe(0);
    // An active tab with no task of its own: just the other tabs' rows.
    // An active tab with no task of its own: the other tab's row, faded.
    const none = await mountRail({ chats: [theirs], place, otherPlaces: [{ kind: "folder", dir: OTHER }] });
    expect(seatKeys(none)).toEqual([["theirs", "claude-rail-seat is-off"]]);
    expect(seps(none)).toBe(0);
  });

  test("the one list draws three slots unmeasured: two tasks and one count item for the rest", async () => {
    const OTHER = "/home/me/elsewhere";
    const here = [1, 2, 3, 4, 5].map((i) => chat(`h${i}`, { happened_at: 9_000 - i, last_active: 9_000 - i }));
    const there = [1, 2, 3].map((i) => chat(`t${i}`, { target: OTHER, project: OTHER, happened_at: 500 - i, last_active: 500 - i }));
    const place = { kind: "folder", dir: DIR } as const;
    const mores = (r: ReactTestRenderer) =>
      r.root.findAll((n) => typeof n.type === "string" && typeof n.props["data-rail-more"] === "string").map((n) => [n.props["data-rail-more"], textOf(n.findByProps({ className: "claude-rail-more-count" }))]);
    const textOf = (n: { children: unknown[] }): string =>
      n.children.map((c) => (typeof c === "string" ? c : textOf(c as { children: unknown[] }))).join("");
    const r = await mountRail({ chats: [...here, ...there], place, otherPlaces: [{ kind: "folder", dir: OTHER }] });
    // Eight in one list: two rings and "6" — the exact count, no plus (D1690).
    expect(mores(r)).toEqual([["active", "6"]]);
    const slots = r.root.findAll((n) => typeof n.type === "string" && n.props.role === "listitem" && String(n.props.className).startsWith("claude-rail-seat"));
    expect(slots.length).toBe(3);
    expect(seps(r)).toBe(0);
  });

  test("the folder page itself: the List's order, nothing faded, no hairline", async () => {
    const r = await mountRail({ chats, place: { kind: "folder", dir: DIR } });
    expect(seatKeys(r)).toEqual([
      ["folder", "claude-rail-seat"],
      ["other", "claude-rail-seat"],
      ["mine", "claude-rail-seat"],
    ]);
    expect(seps(r)).toBe(0);
  });

  test("a file with no chat of its own: the folder's chats drawn plain, no hairline above them", async () => {
    const r = await mountRail({ chats, place: { kind: "file", file: `${DIR}/x.py`, dir: DIR } });
    expect(seatKeys(r).map(([, c]) => c)).toEqual(["claude-rail-seat", "claude-rail-seat", "claude-rail-seat"]);
    expect(seps(r)).toBe(0);
  });
});

describe("ClaudeRail's ring hover: the task's row, not a title tooltip (owner, 2026-11-16)", () => {
  const ringsOf = (r: ReactTestRenderer, key: string) =>
    r.root.findAll((n) => n.type === "a" && n.props["data-task-key"] === key);
  const inFoot = (n: ReactTestInstance) => {
    for (let up = n.parent; up; up = up.parent) if (up.props?.className === "claude-rail-favs") return true;
    return false;
  };
  const row = chat("a", { task_id: "TASK-042", title: "Rename the pane noun", message_count: 7, last_reply: "Done — renamed in three files." });
  // The row's left part, gone since 2026-11-17 ("strip the left part, that
  // is status and task id").
  // …and the window's width, gone since 2026-11-18 ("make it not the same
  // width as the window"): the row is as wide as its words.
  const GONE_ATTRS = ["data-hint-id", "data-hint-width", "data-hint-width-of"];

  test("a list ring carries the title, count, time and window A's width — no number; the rail names the edge", async () => {
    const r = await mountRail({ chats: [row] });
    const [ring] = ringsOf(r, "a");
    expect(ring).toBeDefined();
    // Opted into the row form (platform/lib/hints `renderRowHint`)…
    expect(ring!.props["data-hint-row"]).toBe("");
    // …with the title, the count and the time (2026-11-17: "strip the left
    // part, that is status and task id, keep the time and count as is"):
    // no number is handed over any more.
    expect(ring!.props["data-hint-title"]).toBe("Rename the pane noun");
    // …and the row's own folder, said before the title (2026-11-30).
    expect(ring!.props["data-hint-place"]).toBe(DIR.slice(DIR.lastIndexOf("/") + 1));
    expect(ring!.props["data-hint-count"]).toBe("7");
    expect(String(ring!.props["data-hint-when"]).length).toBeGreaterThan(0);
    for (const a of GONE_ATTRS) expect(a in ring!.props).toBe(false);
    // …and the window it opens, the one the scrim dims: A.
    expect(ring!.props["data-hint-window"]).toBe("a");
    expect(ring!.props["data-hint-side"]).toBe("left");
    // The row stands against the rail's own edge, where its windows do.
    expect(aside(r).props["data-hint-edge"]).toBe("");
  });

  test("a favourite's ring names window B, the list's ring window A — and neither asks for a width", async () => {
    const fav = { ...row, starred: true } as Task;
    const r = await mountRail({ chats: [fav] });
    const rings = ringsOf(r, "a");
    const foot = rings.filter(inFoot);
    const list = rings.filter((n) => !inFoot(n));
    expect(foot).toHaveLength(1);
    // The starred chat keeps its list ring too: without it the loop below
    // would assert nothing.
    expect(list).toHaveLength(1);
    expect(foot[0]!.props["data-hint-row"]).toBe("");
    // It names window B as the one its row dims; the list's rings name A.
    expect(foot[0]!.props["data-hint-window"]).toBe("b");
    for (const ring of list) expect(ring.props["data-hint-window"]).toBe("a");
    for (const ring of [...foot, ...list]) for (const a of GONE_ATTRS) expect(a in ring.props).toBe(false);
  });

  test("the open favourite's ring says nothing, like window A's open ring; the other favourites keep their row (2026-11-17)", async () => {
    const open = { ...row, starred: true } as Task;
    const other = { ...chat("b", { task_id: "TASK-043", title: "Another favourite" }), starred: true } as Task;
    setFavOpen(open.key);
    try {
      const r = await mountRail({ chats: [open, other] });
      const mine = ringsOf(r, open.key).find(inFoot);
      const theirs = ringsOf(r, other.key).find(inFoot);
      expect(mine).toBeDefined();
      expect(theirs).toBeDefined();
      // The empty hint is the opt-out (hints.ts `hintOf`): no row, no tooltip.
      expect(mine!.props["data-hint"]).toBe("");
      expect(theirs!.props["data-hint"]).toBe("Another favourite");
      expect(theirs!.props["data-hint-row"]).toBe("");
    } finally {
      setFavOpen(null);
    }
  });

  test("a chat with no count prints none — the seat is left out, not zeroed", async () => {
    const r = await mountRail({ chats: [chat("a", { message_count: 0 })] });
    const [ring] = ringsOf(r, "a");
    expect(ring!.props["data-hint-row"]).toBe("");
    expect(ring!.props["data-hint-count"]).toBe("");
  });

});

// NO EXPANDABLE RAIL (owner, 2026-11-30: "the right rail need not be
// expandable"): the rail is the 48px column — no
// expand button, no titled rows, no resize seam — and says that width to the
// document (`railUp`).
describe("ClaudeRail: the rail never expands", () => {
  // The document's root, which the test renderer's document lacks: what the
  // rail says to it (`railUp`).
  const doc = (globalThis as unknown as { document: Record<string, unknown> }).document;
  let said: Map<string, string>;
  let hadRoot = false;
  let wasRoot: unknown;
  beforeEach(() => {
    _setUiLayoutForTest({ v: 1 });
    said = new Map();
    hadRoot = "documentElement" in doc;
    wasRoot = doc.documentElement;
    doc.documentElement = {
      style: {
        setProperty: (k: string, v: string) => said.set(k, v),
        removeProperty: (k: string) => said.delete(k),
      },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    };
  });
  afterEach(() => {
    if (hadRoot) doc.documentElement = wasRoot;
    else delete doc.documentElement;
  });

  test("no expand button, no seam, 48px said", async () => {
    const r = await mountRail({ chats: [chat("a")] });
    expect(byLabel(r, "Expand rail").length + byLabel(r, "Collapse rail").length).toBe(0);
    expect(byLabel(r, "Drag to resize the rail").length).toBe(0);
    expect(String(aside(r).props.className)).not.toContain("is-expanded");
    expect(aside(r).props.style).toBeUndefined();
    expect(navOrder(r)).toEqual(["New task on demo"]);
    expect(seam(r)).toBe(0);
    expect(said.get("--claude-rail-w")).toBe("48px");
  });
});

// MANY PINS (rail-slots-lib "FREE PINS"; owner, 2026-11-24: "we should allow
// multiple pins … if i move the window we pin it, like from the topbar").
describe("free pins: many pins at once (owner, 2026-11-24)", () => {
  async function press(r: ReactTestRenderer, key: string) {
    const link = r.root.find((n) => n.type === "a" && typeof n.props["aria-label"] === "string" && n.props["aria-label"].startsWith(key));
    await act(async () => {
      link.props.onClick({ preventDefault() {}, stopPropagation() {}, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, currentTarget: fakeEl(), detail: 1 });
      await new Promise((res) => setTimeout(res, 0));
    });
  }
  const tick = () => new Promise((res) => setTimeout(res, 0));
  const doc = (globalThis as unknown as { document: Record<string, unknown> }).document;
  let hadGetById = false;
  beforeEach(() => {
    installPortalContainer();
    (doc.body as { createNodeMock: unknown }).createNodeMock = () => fakeEl();
    hadGetById = "getElementById" in doc;
    doc.getElementById ??= () => null;
    resetRailSlotsForTests();
    resetRailMoveForTests();
    dropAPins();
  });
  afterEach(async () => {
    dropAPins();
    // The marks' own settle (a 0ms timer) runs here, not in the next suite —
    // before the body goes, as the cards it re-renders portal into it.
    await act(async () => {
      await tick();
    });
    resetRailSlotsForTests();
    resetRailMoveForTests();
    removePortalContainer();
    if (!hadGetById) delete doc.getElementById;
  });
  /** The list card showing `key` (its RailPeek), if one does. */
  const peekOn = (r: ReactTestRenderer, key: string) =>
    r.root.findAllByType(RailPeek).find((p) => (p.props.shown as { pulse: { key: string } } | null)?.pulse.key === key);
  /** THE SAME MOUNTED CARD: React keeps two fibers per mounted component and
   *  swaps them on every render; a remount makes new ones. */
  type Fibered = { _fiber: { alternate: unknown } };
  const sameMount = (before: ReactTestInstance, after: ReactTestInstance) => {
    const f0 = (before as unknown as Fibered)._fiber;
    const f1 = (after as unknown as Fibered)._fiber;
    return f1 === f0 || f1 === f0.alternate;
  };

  test("two list tasks pinned at once: each pin's press keeps its card mounted, and neither closes the other", async () => {
    const r = await mountRail({ chats: [chat("a"), chat("b"), chat("c")] });
    await press(r, "a");
    const freeA = peekOn(r, "a")!;
    expect(freeA.props.id).toBe("claude-rail-peek");
    expect(freeA.props.pinCtl.pinned).toBe(false);
    await act(async () => {
      freeA.props.pinCtl.onToggle();
      await tick();
    });
    expect(aPins()).toEqual(["task:a"]);
    const pinA = peekOn(r, "a")!;
    expect(pinA.props.pinId).toBe("task:a");
    expect(pinA.props.pinCtl.pinned).toBe(true);
    expect(String(pinA.props.id).startsWith("claude-rail-pin-a-")).toBe(true);
    // The card the reader pinned is the card that was there: no remount.
    expect(sameMount(freeA, pinA)).toBe(true);
    expect(windowPos("task:a")).not.toBeNull();

    // A plain click on another ring opens it as the non-pin — beside the pin.
    await press(r, "b");
    const freeB = peekOn(r, "b")!;
    expect(freeB.props.pinCtl.pinned).toBe(false);
    expect(peekOn(r, "a")!.props.pinCtl.pinned).toBe(true);
    // …and pinning it replaces nothing.
    await act(async () => {
      freeB.props.pinCtl.onToggle();
      await tick();
    });
    expect(aPins()).toEqual(["task:a", "task:b"]);
    const pins = r.root.findAllByType(RailPeek).filter((p) => !!p.props.pinId);
    expect(pins.map((p) => (p.props.shown as { pulse: { key: string } }).pulse.key).sort()).toEqual(["a", "b"]);
    // Each pinned card has an id of its own.
    expect(new Set(pins.map((p) => p.props.id)).size).toBe(2);
    expect(sameMount(freeB, peekOn(r, "b")!)).toBe(true);
    expect(sameMount(pinA, peekOn(r, "a")!)).toBe(true);
    expect(windowPos("task:b")).not.toBeNull();

    // A ring's click on a pinned task opens no second window on it.
    await press(r, "a");
    expect(r.root.findAllByType(RailPeek).filter((p) => (p.props.shown as { pulse: { key: string } } | null)?.pulse.key === "a")).toHaveLength(1);

    // Its × closes that pin alone: it fades out (nothing shown), the other stands.
    const closing = peekOn(r, "a")!;
    await act(async () => {
      closing.props.pinCtl.onToggle();
      await tick();
    });
    expect(aPins()).toEqual(["task:b"]);
    expect(peekOn(r, "a")).toBeUndefined();
    expect(peekOn(r, "b")!.props.pinCtl.pinned).toBe(true);
    expect(sameMount(pinA, closing)).toBe(true);
  });

  test("a non-pin's head drag pins it — the same card — and the drag goes on as that pin's own", async () => {
    const r = await mountRail({ chats: [chat("a"), chat("b")] });
    await press(r, "a");
    const free = peekOn(r, "a")!;
    const box = free.find((n) => typeof n.type === "string" && n.props.role === "dialog");
    const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
    const add = w.addEventListener;
    const remove = w.removeEventListener;
    // Every window listener added meanwhile, by type (the drag's, and any
    // other card's): an event goes to all of them.
    const heard = new Map<string, ((e: unknown) => void)[]>();
    w.addEventListener = (type: string, fn: (e: unknown) => void) => heard.set(type, [...(heard.get(type) ?? []), fn]);
    w.removeEventListener = (type: string, fn: (e: unknown) => void) => heard.set(type, (heard.get(type) ?? []).filter((f) => f !== fn));
    const fire = (type: string, e: unknown) => {
      for (const fn of heard.get(type) ?? []) fn(e);
    };
    try {
      const head = { closest: (sel: string) => (sel === RAIL_HEAD_SELECTOR ? {} : null) };
      const el = {
        getBoundingClientRect: () => rect(900, 100, 420, 400),
        contains: () => true,
        addEventListener() {},
        removeEventListener() {},
        setPointerCapture() {},
        hasPointerCapture: () => false,
        releasePointerCapture() {},
      };
      act(() => {
        box.props.onPointerDown({ button: 0, currentTarget: el, target: head, clientX: 1000, clientY: 110, pointerId: 1 });
      });
      // Under the move threshold: a click, still the preview.
      act(() => fire("pointermove", { pointerId: 1, clientX: 1002, clientY: 110 }));
      expect(aPins()).toEqual([]);
      // Past it: pinned, in the same card. Outside `act`: the pin's press runs
      // in `flushSync` (react-dom's, which this renderer's legacy root answers
      // only unbatched), and the drag reads the card's new role right after.
      fire("pointermove", { pointerId: 1, clientX: 900, clientY: 200 });
      expect(aPins()).toEqual(["task:a"]);
      const pin = peekOn(r, "a")!;
      expect(pin.props.pinId).toBe("task:a");
      expect(sameMount(free, pin)).toBe(true);
      // Released: the pin stands where the drag left it — its own box, not the window's.
      await act(async () => {
        fire("pointerup", { pointerId: 1, type: "pointerup" });
        await tick();
      });
      expect(windowPos("task:a")).toEqual({ left: 800, top: 190 });
      expect(windowPos("a")).toBeNull();
    } finally {
      w.addEventListener = add;
      w.removeEventListener = remove;
    }
  });
});

describe("ClaudeRail's rings on a chat running again after its run broke (2026-12-15)", () => {
  const rings = (r: ReactTestRenderer) =>
    r.root.findAll((n) => n.type === "span" && typeof n.props.className === "string" && n.props.className.startsWith("schedule-ring "));

  // The panel head said In progress (its own run); the left rail's inbox and
  // favourites, off the row's raw `failed`, said Blocked.
  test("in_progress with `failed` still on the row: no Blocked red, on either rail, listed or a favourite", async () => {
    for (const left of [false, true]) {
      setRailOnLeft(left);
      columnLeft = left ? 0 : 1352;
      try {
        const r = await mountRail({
          chats: [chat("a", { status: "in_progress", failed: true }), chat("f", { status: "in_progress", failed: true, starred: true })],
        });
        const ring = rings(r);
        expect(ring.length).toBeGreaterThan(0);
        for (const one of ring) {
          expect(one.props.className).not.toContain("schedule-ring--failed");
          expect(one.props.className).toContain("schedule-ring--in_progress");
        }
      } finally {
        setRailOnLeft(false);
        columnLeft = 1352;
      }
    }
  });

  test("settled with `failed`: the ring stays red", async () => {
    const r = await mountRail({ chats: [chat("a", { status: "blocked", failed: true })] });
    expect(rings(r).some((one) => one.props.className.includes("schedule-ring--failed"))).toBe(true);
  });
});
