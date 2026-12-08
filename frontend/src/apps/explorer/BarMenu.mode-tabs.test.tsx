// ModeMenu's tabs mode (BarMenu.tsx, ModeTabs) and the promise that without
// `tabs` the dropdown is byte for byte what it was.
//
// The flag-off markup is pinned as literal strings captured from main before
// tabs mode existed — `renderToStaticMarkup`, so no effect runs and nothing
// but the markup itself is compared.
//
// The tabs views are driven through react-test-renderer with fake nodes: the
// control's root answers `closest("#breadcrumb")` with a fake bar whose
// resting path leaves a chosen amount of room, and the two hidden ghost strips
// report fixed natural widths. measurePathRoom and pickModeView run for real
// over those fakes, so these tests cover the same arithmetic the browser runs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import {
  beginPromotion,
  ModeMenu,
  modeSeatWords,
  NO_PROMOTION,
  promoteMode,
  settlePromotion,
  splitModeEntries,
  type ModeMenuEntry,
  type ModePromotion,
} from "./BarMenu";

const icon = (n: string) => createElement("svg", { "data-i": n });
const FOUR: ModeMenuEntry[] = [
  { mode: "code", icon: icon("code") },
  { mode: "raw", icon: icon("raw"), pending: true },
  { mode: "reader", icon: icon("reader"), disabledReason: "Nope" },
  { mode: "graph", icon: icon("graph") },
];

const CARET =
  '<svg class="bar-caret" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>';
const GHOSTS =
  '<span class="mode-menu-label-ghost" aria-hidden="true">Code</span><span class="mode-menu-label-ghost" aria-hidden="true">Raw</span><span class="mode-menu-label-ghost" aria-hidden="true">Reader</span><span class="mode-menu-label-ghost" aria-hidden="true">Graph</span>';

describe("without `tabs` the dropdown is unchanged", () => {
  test("active mode", () => {
    expect(renderToStaticMarkup(createElement(ModeMenu, { entries: FOUR, active: "code", onSelect: () => {} }))).toBe(
      '<div class="mode-menu"><button type="button" class="bar-ctl bar-ctl-bordered mode-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-label="View mode: Code" title="Change view mode"><span class="mode-menu-icon"><svg data-i="code"></svg></span><span class="mode-menu-label">' +
        GHOSTS +
        "<span>Code</span></span>" +
        CARET +
        "</button></div>",
    );
  });

  test("switching", () => {
    expect(
      renderToStaticMarkup(createElement(ModeMenu, { entries: FOUR, active: "code", busy: "graph", onSelect: () => {} })),
    ).toBe(
      '<div class="mode-menu"><button type="button" class="bar-ctl bar-ctl-bordered mode-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-label="View mode: Graph" title="Graph — switching…"><span class="mode-menu-icon"><span class="mode-icon-spinner"></span></span><span class="mode-menu-label">' +
        GHOSTS +
        "<span>Graph</span></span>" +
        CARET +
        "</button></div>",
    );
  });

  test("nothing active", () => {
    expect(renderToStaticMarkup(createElement(ModeMenu, { entries: FOUR, active: "zzz", onSelect: () => {} }))).toBe(
      '<div class="mode-menu"><button type="button" class="bar-ctl bar-ctl-bordered mode-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-label="Choose view" title="Change view mode"><span class="mode-menu-icon"></span><span class="mode-menu-label">' +
        GHOSTS +
        "<span>Choose view</span></span>" +
        CARET +
        "</button></div>",
    );
  });

  test("hidden with one active entry, in both forms", () => {
    const one = [FOUR[0]];
    expect(renderToStaticMarkup(createElement(ModeMenu, { entries: one, active: "code", onSelect: () => {} }))).toBe("");
    let r!: ReactTestRenderer;
    act(() => {
      r = create(createElement(ModeMenu, { entries: one, active: "code", onSelect: () => {}, tabs: true }));
    });
    expect(r.toJSON()).toBeNull();
    r.unmount();
  });
});

describe("splitModeEntries", () => {
  const modes = (es: ModeMenuEntry[]) => es.map((e) => e.mode);
  test("two modes: two segments, no More", () => {
    const s = splitModeEntries(FOUR.slice(0, 2));
    expect(modes(s.segments)).toEqual(["code", "raw"]);
    expect(s.more).toEqual([]);
  });
  test("three modes: three segments, no More", () => {
    const s = splitModeEntries(FOUR.slice(0, 3));
    expect(modes(s.segments)).toEqual(["code", "raw", "reader"]);
    expect(s.more).toEqual([]);
  });
  test("four or more: two segments, the rest behind More", () => {
    const s = splitModeEntries([...FOUR, { mode: "map", icon: icon("map") }]);
    expect(modes(s.segments)).toEqual(["code", "raw"]);
    expect(modes(s.more)).toEqual(["reader", "graph", "map"]);
  });
  test("a promoted mode takes seat 2; More keeps list order", () => {
    const five = [...FOUR, { mode: "map", icon: icon("map") }];
    const s = splitModeEntries(five, "graph");
    expect(modes(s.segments)).toEqual(["code", "graph"]);
    expect(modes(s.more)).toEqual(["raw", "reader", "map"]);
  });
  test("promotion never moves seat 1, and an unknown name is ignored", () => {
    expect(modes(splitModeEntries(FOUR, "code").segments)).toEqual(["code", "raw"]);
    expect(modes(splitModeEntries(FOUR, "gone").segments)).toEqual(["code", "raw"]);
    expect(modes(splitModeEntries(FOUR.slice(0, 3), "reader").segments)).toEqual(["code", "raw", "reader"]);
  });
});

describe("promoteMode", () => {
  const FIVE: ModeMenuEntry[] = [...FOUR, { mode: "map", icon: icon("map") }];
  const seats = (promoted: string | null) => splitModeEntries(FIVE, promoted).segments.map((e) => e.mode);
  test("canonical until something behind More is chosen", () => {
    expect(promoteMode(FIVE, null, "code")).toBeNull();
    expect(promoteMode(FIVE, null, "raw")).toBeNull();
    expect(seats(null)).toEqual(["code", "raw"]);
  });
  test("a pick from More takes seat 2; the mode there goes back into More", () => {
    const p = promoteMode(FIVE, null, "graph");
    expect(p).toBe("graph");
    expect(seats(p)).toEqual(["code", "graph"]);
    expect(splitModeEntries(FIVE, p).more.map((e) => e.mode)).toEqual(["raw", "reader", "map"]);
  });
  test("another pick from More replaces it", () => {
    expect(seats(promoteMode(FIVE, "graph", "map"))).toEqual(["code", "map"]);
    expect(seats(promoteMode(FIVE, "graph", "raw"))).toEqual(["code", "raw"]);
  });
  test("switching to seat 1 keeps the promotion, and back is one click", () => {
    expect(promoteMode(FIVE, "graph", "code")).toBe("graph");
    expect(promoteMode(FIVE, "graph", "graph")).toBe("graph");
  });
  test("three modes: nothing to promote", () => {
    expect(promoteMode(FIVE.slice(0, 3), null, "reader")).toBeNull();
  });
});

describe("a pick from More, in flight", () => {
  const FIVE: ModeMenuEntry[] = [
    { mode: "code", icon: icon("code") },
    { mode: "raw", icon: icon("raw") },
    { mode: "reader", icon: icon("reader"), pending: true },
    { mode: "graph", icon: icon("graph") },
    { mode: "map", icon: icon("map") },
  ];
  // Graph promoted and active; the reader picks Map from More.
  const start: ModePromotion = settlePromotion(FIVE, NO_PROMOTION, "graph", null);
  const picked = beginPromotion(FIVE, start, "map");

  test("takes seat 2 at once and holds it while switching, the old active mode behind More", () => {
    expect(start.mode).toBe("graph");
    expect(picked.mode).toBe("map");
    const during = settlePromotion(FIVE, picked, "graph", "map");
    expect(during.mode).toBe("map");
    expect(splitModeEntries(FIVE, during.mode).segments.map((e) => e.mode)).toEqual(["code", "map"]);
  });

  test("the switch lands: it stays", () => {
    const landed = settlePromotion(FIVE, settlePromotion(FIVE, picked, "graph", "map"), "map", null);
    expect(landed).toEqual({ mode: "map", pick: null, before: null });
  });

  test("the switch never lands: seat 2 goes back to the active mode", () => {
    const refused = settlePromotion(FIVE, picked, "graph", null);
    expect(refused.mode).toBe("graph");
    // From seat 1, a refused pick gives back what it displaced.
    const fromSeat1 = beginPromotion(FIVE, { mode: "graph", pick: null, before: null }, "map");
    expect(settlePromotion(FIVE, fromSeat1, "code", null).mode).toBe("graph");
  });

  test("a promoted mode that leaves the list is forgotten, and does not come back with it", () => {
    const gone = settlePromotion(FIVE.filter((e) => e.mode !== "graph"), start, "code", null);
    expect(gone.mode).toBeNull();
    expect(settlePromotion(FIVE, gone, "code", null).mode).toBeNull();
  });

  test("a pick of a standing mode changes nothing", () => {
    expect(beginPromotion(FIVE, start, "code")).toBe(start);
  });

  test("a pending or unavailable row behind More promotes nothing", () => {
    expect(beginPromotion(FIVE, start, "reader")).toBe(start);
    const off = FIVE.map((e) => (e.mode === "map" ? { ...e, disabledReason: "No" } : e));
    expect(beginPromotion(off, start, "map")).toBe(start);
  });
});

describe("modeSeatWords", () => {
  test("up to three modes: each seat its own word; compact any of them", () => {
    expect(modeSeatWords(FOUR.slice(0, 2))).toEqual({ seats: [["Code"], ["Raw"]], compact: ["Code", "Raw"] });
  });
  test("four or more: seat 2 may wear any but the first", () => {
    expect(modeSeatWords(FOUR)).toEqual({
      seats: [["Code"], ["Raw", "Reader", "Graph"]],
      compact: ["Code", "Raw", "Reader", "Graph"],
    });
  });
});

// ---- the three views, over a fake bar ---------------------------------------

const ROOT_W = 100; // the dropdown trigger the control starts as
const ROOMY_W = 300;
const COMPACT_W = 150;
let room = 0;
// The bar's own width: 0 is a hidden tab's (its frame `display: none`).
let barW = 1000;

const realGCS = (globalThis as Record<string, unknown>).getComputedStyle;
const realRO = (globalThis as Record<string, unknown>).ResizeObserver;
const realMO = (globalThis as Record<string, unknown>).MutationObserver;

class NoopObserver {
  observe() {}
  disconnect() {}
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).getComputedStyle = () => ({
    minWidth: "0px",
    paddingLeft: "0px",
    paddingRight: "0px",
    columnGap: "10px",
    display: "block",
    position: "static",
  });
  (globalThis as Record<string, unknown>).ResizeObserver = NoopObserver;
  (globalThis as Record<string, unknown>).MutationObserver = NoopObserver;
});

afterEach(() => {
  (globalThis as Record<string, unknown>).getComputedStyle = realGCS;
  (globalThis as Record<string, unknown>).ResizeObserver = realRO;
  (globalThis as Record<string, unknown>).MutationObserver = realMO;
});

// A claimed bar whose box is 1000px wide with a resting path `1000 - room`
// wide — so the box's spare is exactly `room` — and no other free width.
function fakeBar() {
  const rect = (w: number) => ({ left: 0, right: w, width: w, top: 0, bottom: 0, height: 0 });
  const strip = {
    getBoundingClientRect: () => rect(1000),
    firstElementChild: { getBoundingClientRect: () => rect(0) },
    lastElementChild: { getBoundingClientRect: () => rect(1000 - room) },
  };
  const box = { querySelector: () => strip, getBoundingClientRect: () => rect(1000) };
  // One flex item filling the row: the row itself leaves nothing over.
  return {
    querySelector: (sel: string) => (sel.includes("listing-search-box") ? box : null),
    getBoundingClientRect: () => rect(barW),
    clientLeft: 0,
    clientWidth: barW,
    children: [{ getBoundingClientRect: () => rect(barW) }],
  };
}

function mountTabs(
  entries: ModeMenuEntry[],
  active: string,
  onSelect: (m: string) => void = () => {},
  busy?: string,
  page?: string,
) {
  barW = 1000;
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(ModeMenu, { entries, active, busy, onSelect, tabs: true, page }), {
      createNodeMock: (el) => {
        const props = el.props as Record<string, unknown>;
        if (props.className === "mode-menu") {
          return { closest: () => fakeBar(), getBoundingClientRect: () => ({ width: ROOT_W }) };
        }
        if (props["data-view"] === "roomy") return { getBoundingClientRect: () => ({ width: ROOMY_W }) };
        if (props["data-view"] === "compact") return { getBoundingClientRect: () => ({ width: COMPACT_W }) };
        return null;
      },
    });
  });
  return r;
}

// The visible control, ghosts excluded (they are spans, never buttons).
const buttons = (r: ReactTestRenderer) => r.root.findAll((n) => n.type === "button");
const radios = (r: ReactTestRenderer) => buttons(r).filter((b) => b.props.role === "radio");
const more = (r: ReactTestRenderer) => buttons(r).find((b) => b.props["aria-haspopup"] === "menu");
// What shows: the hidden candidate names that size a word slot are skipped.
const text = (n: ReactTestInstance): string =>
  n.children
    .map((c) => (typeof c === "string" ? c : c.props["aria-hidden"] === "true" ? "" : text(c)))
    .join("");

describe("tabs mode picks the widest view the path leaves room for", () => {
  test("roomy: every segment worded, then More", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FOUR, "code");
    expect(radios(r).map(text)).toEqual(["Code", "Raw"]);
    expect(radios(r).map((b) => b.props["aria-checked"])).toEqual([true, false]);
    expect(text(more(r)!)).toBe("2 more");
    expect(more(r)!.props["aria-label"]).toBe("2 more views");
    expect(more(r)!.props.className).not.toContain("active");
    r.unmount();
  });

  test("compact: only the active segment keeps its word; More is its caret", () => {
    room = COMPACT_W - ROOT_W + 20;
    const r = mountTabs(FOUR, "code");
    expect(radios(r).map(text)).toEqual(["Code", ""]);
    expect(radios(r)[1].props["aria-label"]).toBe("Raw");
    expect(text(more(r)!)).toBe("");
    expect(more(r)!.props["aria-label"]).toBe("2 more views");
    expect(more(r)!.props.title).toBe("2 more views");
    r.unmount();
  });

  test("tight: the dropdown, unchanged", () => {
    room = COMPACT_W - ROOT_W - 1;
    const r = mountTabs(FOUR, "code");
    expect(radios(r)).toEqual([]);
    expect(buttons(r).map((b) => b.props.className)).toEqual(["bar-ctl bar-ctl-bordered mode-menu-btn"]);
    r.unmount();
  });

  test("stepping UP needs the hysteresis margin; an exact fit stays on the dropdown", () => {
    room = COMPACT_W - ROOT_W + 4; // fits, but by less than the margin
    const r = mountTabs(FOUR, "code");
    expect(radios(r)).toEqual([]);
    r.unmount();
  });

  test("the active mode behind More on load is promoted to seat 2; More is never lit", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FOUR, "graph");
    expect(radios(r).map(text)).toEqual(["Code", "Graph"]);
    expect(radios(r).map((b) => b.props["aria-checked"])).toEqual([false, true]);
    expect(more(r)!.props.className).not.toContain("active");
    expect(text(more(r)!)).toBe("2 more");
    r.unmount();
  });

  test("three modes fill three segments; two fill two", () => {
    room = ROOMY_W - ROOT_W + 20;
    const three = mountTabs(FOUR.slice(0, 3), "code");
    expect(radios(three).map(text)).toEqual(["Code", "Raw", "Reader"]);
    expect(more(three)).toBeUndefined();
    three.unmount();
    const two = mountTabs([FOUR[0], FOUR[3]], "graph");
    expect(radios(two).map(text)).toEqual(["Code", "Graph"]);
    two.unmount();
  });

  test("pending and unavailable segments are disabled, saying why; busy spins", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FOUR.slice(0, 3), "code", () => {}, "code");
    const [code, raw, reader] = radios(r);
    expect(raw.props.disabled).toBe(true);
    expect(raw.props.title).toBe("Checking if this view applies…");
    expect(raw.findAll((n) => n.props.className === "mode-icon-spinner").length).toBe(1);
    expect(reader.props.disabled).toBe(true);
    expect(reader.props.title).toBe("Nope");
    expect(code.findAll((n) => n.props.className === "mode-icon-spinner").length).toBe(1);
    r.unmount();
  });

  test("a segment click selects its mode", () => {
    room = ROOMY_W - ROOT_W + 20;
    const picked: string[] = [];
    const r = mountTabs([FOUR[0], FOUR[3]], "code", (m) => picked.push(m));
    act(() => radios(r)[1].props.onClick());
    expect(picked).toEqual(["graph"]);
    r.unmount();
  });
});

describe("tabs mode: radio keys, a hidden tab, More's slot", () => {
  test("one tab stop: the checked segment, else the first that can be pressed", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FOUR.slice(0, 3).map((e) => ({ ...e, pending: false, disabledReason: undefined })), "raw");
    expect(radios(r).map((b) => b.props.tabIndex)).toEqual([-1, 0, -1]);
    r.unmount();
    // The active mode arriving behind More stands promoted, and is the stop.
    const behind = mountTabs(FOUR, "graph");
    expect(radios(behind).map((b) => b.props.tabIndex)).toEqual([-1, 0]);
    // Nothing active: the first pressable segment.
    behind.unmount();
    const none = mountTabs(FOUR, "zzz");
    expect(radios(none).map((b) => b.props.tabIndex)).toEqual([0, -1]);
    // More stays a plain tab stop after the group.
    expect(more(none)!.props.tabIndex).toBeUndefined();
    none.unmount();
  });

  test("the arrows walk the pressable segments round the ring; Home/End jump; focus only", () => {
    room = ROOMY_W - ROOT_W + 20;
    const picked: string[] = [];
    const r = mountTabs(FOUR.slice(0, 3).map((e) => ({ ...e, pending: false, disabledReason: undefined })), "code", (m) =>
      picked.push(m),
    );
    let focused = -1;
    const nodes = [0, 1, 2].map((i) => ({ focus: () => (focused = i) }));
    const group = { querySelectorAll: () => nodes };
    const key = (at: number, k: string) => {
      let prevented = false;
      radios(r)[at].props.onKeyDown({
        key: k,
        currentTarget: Object.assign(nodes[at], { parentElement: group }),
        preventDefault: () => (prevented = true),
      });
      return prevented;
    };
    expect(key(0, "ArrowRight")).toBe(true);
    expect(focused).toBe(1);
    key(0, "ArrowLeft");
    expect(focused).toBe(2);
    key(2, "ArrowRight");
    expect(focused).toBe(0);
    key(1, "End");
    expect(focused).toBe(2);
    key(2, "Home");
    expect(focused).toBe(0);
    // Any other key is the button's own (Space/Enter press it).
    expect(key(0, "a")).toBe(false);
    expect(picked).toEqual([]);
    r.unmount();
  });

  test("a hidden tab (bar width 0) keeps the view it had", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FOUR, "code");
    expect(radios(r).map(text)).toEqual(["Code", "Raw"]);
    barW = 0;
    room = -500;
    act(() => r.update(createElement(ModeMenu, { entries: FOUR, active: "raw", onSelect: () => {}, tabs: true })));
    expect(radios(r).length).toBe(2);
    expect(text(more(r)!)).toBe("2 more");
    r.unmount();
  });

  test("More's caret and its busy spinner sit in one fixed slot, in the ghost too", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FOUR, "code", () => {}, "graph");
    const slot = more(r)!.findAll((n) => n.props.className === "mode-tab-caret");
    expect(slot.length).toBe(1);
    expect(slot[0].findAll((n) => n.props.className === "mode-icon-spinner").length).toBe(1);
    const ghostSlots = r.root.findAll((n) => n.type === "span" && n.props.className === "mode-tab-caret");
    // The button's, plus one in each ghost strip.
    expect(ghostSlots.length).toBe(3);
    r.unmount();
  });
});

describe("tabs mode: the arrangement follows the page's picks", () => {
  const FIVE: ModeMenuEntry[] = [
    { mode: "code", icon: icon("code") },
    { mode: "raw", icon: icon("raw") },
    { mode: "reader", icon: icon("reader") },
    { mode: "graph", icon: icon("graph") },
    { mode: "map", icon: icon("map") },
  ];
  const props = (active: string, page: string) => ({ entries: FIVE, active, onSelect: () => {}, tabs: true, page });
  const seated = (r: ReactTestRenderer) => radios(r).map(text);

  test("promoted on arrival, kept through seat 1, replaced by the next, reset by a new page", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FIVE, "graph", () => {}, undefined, "/a");
    expect(seated(r)).toEqual(["Code", "Graph"]);
    // Back to seat 1: Graph keeps seat 2.
    act(() => r.update(createElement(ModeMenu, props("code", "/a"))));
    expect(seated(r)).toEqual(["Code", "Graph"]);
    // Another mode from More takes it.
    act(() => r.update(createElement(ModeMenu, props("map", "/a"))));
    expect(seated(r)).toEqual(["Code", "Map"]);
    // Another page starts from list order.
    act(() => r.update(createElement(ModeMenu, props("code", "/b"))));
    expect(seated(r)).toEqual(["Code", "Raw"]);
    r.unmount();
  });

  test("a segment click on the promoted mode just selects it", () => {
    room = ROOMY_W - ROOT_W + 20;
    const picked: string[] = [];
    const r = mountTabs(FIVE, "graph", (m) => picked.push(m), undefined, "/c");
    act(() => r.update(createElement(ModeMenu, { ...props("code", "/c"), onSelect: (m: string) => picked.push(m) })));
    act(() => radios(r)[1].props.onClick());
    expect(picked).toEqual(["graph"]);
    expect(seated(r)).toEqual(["Code", "Graph"]);
    r.unmount();
  });
});

describe("tabs mode: segments hug their word, the ghosts hold the worst case", () => {
  const TWO: ModeMenuEntry[] = [
    { mode: "_listing", icon: icon("l") },
    { mode: "git", icon: icon("g") },
  ];
  // The hidden candidate names inside a word slot.
  const candidates = (b: ReactTestInstance) =>
    b.findAll((n) => n.props.className === "mode-menu-label-ghost").map((n) => n.children.join(""));

  test("compact: the worded segment holds only its own name", () => {
    room = COMPACT_W - ROOT_W + 20;
    const r = mountTabs(TWO, "_listing");
    expect(candidates(radios(r)[0])).toEqual([]);
    expect(text(radios(r)[0])).toBe("Listing");
    act(() => r.update(createElement(ModeMenu, { entries: TWO, active: "git", onSelect: () => {}, tabs: true })));
    expect(text(radios(r)[1])).toBe("Git");
    r.unmount();
  });

  test("roomy with four or more: every segment holds only its own name", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FOUR, "code");
    expect(radios(r).map(candidates)).toEqual([[], []]);
    expect(radios(r).map(text)).toEqual(["Code", "Raw"]);
    r.unmount();
  });

  test("the ghosts measure the worst case: no segment is tied to the active mode", () => {
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(FOUR, "code");
    const ghost = (view: string) => r.root.find((n) => n.props["data-view"] === view);
    expect(candidates(ghost("roomy"))).toEqual(["Code", "Raw", "Reader", "Graph"]);
    expect(candidates(ghost("compact"))).toEqual(["Code", "Raw", "Reader", "Graph"]);
    expect(text(ghost("roomy"))).toBe("2 more");
    r.unmount();
  });

  test("a switch inside the hysteresis band keeps the view (Listing ↔ Git)", () => {
    // Compact fits, with less than the step-up margin to spare: reached from
    // the roomy side, it must hold through every switch.
    room = ROOMY_W - ROOT_W + 20;
    const r = mountTabs(TWO, "_listing", () => {}, undefined, "/band");
    // Narrower now: roomy no longer fits, compact fits by 4 (the fake control
    // reports ROOT_W whatever it shows).
    room = COMPACT_W - ROOT_W + 4;
    act(() => r.update(createElement(ModeMenu, { entries: TWO, active: "git", onSelect: () => {}, tabs: true, page: "/band" })));
    expect(radios(r).map(text)).toEqual(["", "Git"]);
    act(() => r.update(createElement(ModeMenu, { entries: TWO, active: "_listing", onSelect: () => {}, tabs: true, page: "/band" })));
    expect(radios(r).map(text)).toEqual(["Listing", ""]);
    r.unmount();
  });

  test("a tight path is the dropdown in both views", () => {
    room = COMPACT_W - ROOT_W - 1;
    const r = mountTabs(TWO, "_listing");
    expect(radios(r)).toEqual([]);
    act(() => r.update(createElement(ModeMenu, { entries: TWO, active: "git", onSelect: () => {}, tabs: true })));
    expect(radios(r)).toEqual([]);
    expect(buttons(r).map((b) => b.props.className)).toEqual(["bar-ctl bar-ctl-bordered mode-menu-btn"]);
    r.unmount();
  });

  test("remounted on the same page it comes back in the view it wore; another page starts at the dropdown", () => {
    room = COMPACT_W - ROOT_W + 20;
    const first = mountTabs(TWO, "_listing", () => {}, undefined, "/held");
    expect(radios(first).length).toBe(2);
    first.unmount();
    // Compact fits now, but by less than the margin a step up from the
    // dropdown would need.
    room = COMPACT_W - ROOT_W + 4;
    const again = mountTabs(TWO, "git", () => {}, undefined, "/held");
    expect(radios(again).map(text)).toEqual(["", "Git"]);
    again.unmount();
    const other = mountTabs(TWO, "git", () => {}, undefined, "/elsewhere");
    expect(radios(other)).toEqual([]);
    other.unmount();
  });
});

describe("the git entry's status dot", () => {
  const withDot = (dot: "red" | "yellow" | "green", dotLabel: string): ModeMenuEntry[] => [
    { mode: "_listing", icon: icon("listing") },
    { mode: "git", icon: icon("git"), dot, dotLabel },
  ];
  test("the trigger wears it and says it, whichever mode is active", () => {
    const html = renderToStaticMarkup(
      createElement(ModeMenu, { entries: withDot("green", "Git: 2 to push"), active: "_listing", onSelect: () => {} }),
    );
    expect(html).toContain('aria-label="View mode: Listing (Git: 2 to push)"');
    expect(html).toContain(
      '<span class="sidebar-rail-dot mode-dot is-unread" role="img" aria-label="Git: 2 to push" title="Git: 2 to push"></span>',
    );
  });
  test("red, yellow and green map to the rail's hues", () => {
    const hue = (dot: "red" | "yellow" | "green") =>
      renderToStaticMarkup(createElement(ModeMenu, { entries: withDot(dot, "x"), active: "_listing", onSelect: () => {} }));
    expect(hue("red")).toContain("mode-dot is-attention");
    expect(hue("yellow")).toContain("mode-dot is-running");
    expect(hue("green")).toContain("mode-dot is-unread");
  });
  test("no dot, no mark", () => {
    const html = renderToStaticMarkup(createElement(ModeMenu, { entries: FOUR, active: "code", onSelect: () => {} }));
    expect(html).not.toContain("mode-dot");
  });
});
