// THE RAIL-ONLY frame (the sidebar — owner, 2026-12-03: "we cannot expand
// the sidebar, it will always be left rail"): the rail whatever the saved
// state says, the owner's head item on top, no expand control, no seam, the
// item column measured for the owner — and, in a host, the shared store reads
// collapsed and refuses every move without touching what is saved.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { SidebarFrame } = await import("./SidebarFrame");
const { getSidebarState, setSidebarState } = await import("@platform/lib/sidebarstate");
const { bootWorkspaceHost, resetWorkspaceHostForTests } = await import("@platform/lib/workspace-bridge");
type Item = import("./SidebarFrame").SidebarRailItem;

const g = globalThis as { getComputedStyle?: unknown; ResizeObserver?: unknown };

let r: ReactTestRenderer | null = null;
beforeEach(() => {
  setSidebarState({ width: 240, collapsed: false }, false);
});
afterEach(() => {
  act(() => r?.unmount());
  r = null;
  resetWorkspaceHostForTests();
  setSidebarState({ width: 240, collapsed: false }, false);
});

const head: Item = { key: "home", label: "Home", icon: null, href: "/home", active: true };
const rail: Item[] = [{ key: "tasks", label: "Tasks", icon: null, href: "/tasks" }];

function draw(props: { onRailSpace?: (px: number) => void }): ReactTestRenderer {
  act(() => {
    r = create(<SidebarFrame rail={rail} railHead={head} {...props} />, {
      createNodeMock: () => ({ clientHeight: 500, closest: () => null }),
    });
  });
  return r!;
}

const labels = (root: ReactTestRenderer) =>
  root.root.findAll((n) => (n.type === "a" || n.type === "button") && typeof n.props["aria-label"] === "string").map((n) => n.props["aria-label"]);

describe("SidebarFrame", () => {
  test("the rail with the head on top — no expand control, no seam, an expanded saved state ignored", () => {
    const root = draw({});
    const nav = root.root.find((n) => n.type === "nav");
    expect(nav.props.className).toBe("sidebar-collapsed sidebar-rail-only");
    expect(labels(root)).toEqual(["Home", "Tasks"]);
    expect(root.root.findAll((n) => n.props.role === "separator")).toHaveLength(0);
    // The head is a real link, lit as the owner says.
    const home = root.root.find((n) => n.type === "a" && n.props["aria-label"] === "Home");
    expect(home.props.href).toBe("/home");
    expect(home.props.className).toContain("active");
    // The saved state is untouched.
    expect(getSidebarState()).toEqual({ width: 240, collapsed: false });
  });

  test("an icon's tooltip is the right rail's hint (platform/lib/hints), opening to its right", () => {
    const root = draw({});
    const tasks = root.root.find((n) => n.type === "a" && n.props["aria-label"] === "Tasks");
    expect(tasks.props["data-hint"]).toBe("Tasks");
    expect(tasks.props["data-hint-side"]).toBe("right");
    expect(tasks.props["data-hint-title"]).toBe("Tasks");
    expect(root.root.findAll((n) => n.props.className === "sidebar-rail-tip")).toHaveLength(0);
  });

  test("an icon holding its own menu up says nothing; it names itself again when the menu goes", () => {
    const find = (root: ReactTestRenderer) => root.root.find((n) => n.type === "a" && n.props["aria-label"] === "Gear");
    const gear = (menuOpen: boolean): Item => ({ key: "gear", label: "Gear", icon: null, href: "/gear", menuOpen });
    act(() => {
      r = create(<SidebarFrame rail={[gear(true)]} railHead={head} />, { createNodeMock: () => ({ clientHeight: 500, closest: () => null }) });
    });
    expect(find(r!).props["data-hint"]).toBe("");
    expect("data-menu-open" in find(r!).props).toBe(true);
    act(() => r!.update(<SidebarFrame rail={[gear(false)]} railHead={head} />));
    expect(find(r!).props["data-hint"]).toBe("Gear");
  });

  test("the item column's content height reaches the owner before paint, padding left out", () => {
    const prevStyle = g.getComputedStyle;
    g.getComputedStyle = () => ({ paddingTop: "8px", paddingBottom: "3px" });
    try {
      const seen: number[] = [];
      draw({ onRailSpace: (px) => seen.push(px) });
      expect(seen[0]).toBe(489);
    } finally {
      g.getComputedStyle = prevStyle;
    }
  });

  test("a resize: the observer's content box, and only a whole-pixel change reaches the owner", () => {
    const prevStyle = g.getComputedStyle;
    const prevRO = g.ResizeObserver;
    let fire: ((entries: { contentRect: { height: number } }[]) => void) | null = null;
    let styleReads = 0;
    g.getComputedStyle = () => {
      styleReads++;
      return { paddingTop: "8px", paddingBottom: "3px" };
    };
    g.ResizeObserver = class {
      constructor(cb: typeof fire) {
        fire = cb;
      }
      observe() {}
      disconnect() {}
    };
    try {
      const seen: number[] = [];
      draw({ onRailSpace: (px) => seen.push(px) });
      // The observer's first call (same box) says nothing new.
      fire!([{ contentRect: { height: 489 } }]);
      fire!([{ contentRect: { height: 489.6 } }]);
      fire!([{ contentRect: { height: 470.2 } }]);
      fire!([{ contentRect: { height: 470.9 } }]);
      fire!([{ contentRect: { height: 520 } }]);
      expect(seen).toEqual([489, 470, 520]);
      // One style read, before the first paint; none per frame.
      expect(styleReads).toBe(1);
    } finally {
      g.getComputedStyle = prevStyle;
      g.ResizeObserver = prevRO;
    }
  });
});

describe("SidebarFrame's seat for another column's items (`railSeat`; \"Tasks on the left\")", () => {
  const foot: Item = { key: "prefs", label: "Settings", icon: null, onClick: () => {}, pinBottom: true };
  const classes = (root: ReactTestRenderer) =>
    root.root
      .find((n) => n.props.className === "sidebar-rail-items")
      .children.map((c) => (typeof c === "string" ? c : String(c.props.className ?? "").split(" ")[0]));

  test("asked for: the push above the foot is a box behind a hairline, and its element reaches the owner", () => {
    const seen: unknown[] = [];
    act(() => {
      r = create(<SidebarFrame rail={[...rail, foot]} railHead={head} railSeat={(el) => seen.push(el)} />, {
        createNodeMock: (el) => ({ clientHeight: 500, closest: () => null, seatOf: el.props.className }),
      });
    });
    // The icons, the hairline, the seat, then the foot — and no empty push.
    expect(classes(r!)).toEqual(["sidebar-rail-btn", "sidebar-rail-sep", "sidebar-rail-seat", "sidebar-rail-btn"]);
    const seat = r!.root.find((n) => n.props.className === "sidebar-rail-seat");
    // Marked, so the rail drawn in it can tell its column from its row
    // (claude-rail rail-peek-lib `rowOf`).
    expect(seat.props["data-rail-seat"]).toBe("");
    expect(seen).toHaveLength(1);
    expect((seen[0] as { seatOf: string }).seatOf).toBe("sidebar-rail-seat");
    // Gone with the frame: the owner hears null.
    act(() => r!.unmount());
    r = null;
    expect(seen[seen.length - 1]).toBeNull();
  });

  test("with a box for another owner's door on top (`railTop`; D1619): the box, the icons, the seat — no hairline", () => {
    const seen: unknown[] = [];
    act(() => {
      r = create(<SidebarFrame rail={[...rail, foot]} railHead={head} railSeat={() => {}} railTop={(el) => seen.push(el)} />, {
        createNodeMock: (el) => ({ clientHeight: 500, closest: () => null, seatOf: el.props.className }),
      });
    });
    expect(classes(r!)).toEqual(["sidebar-rail-top-seat", "sidebar-rail-btn", "sidebar-rail-seat", "sidebar-rail-btn"]);
    expect((seen[0] as { seatOf: string }).seatOf).toBe("sidebar-rail-top-seat");
    // Gone with the frame: the owner hears null.
    act(() => r!.unmount());
    r = null;
    expect(seen[seen.length - 1]).toBeNull();
  });

  test("not asked for: the push is the empty flex it always was, and nothing is marked", () => {
    act(() => {
      r = create(<SidebarFrame rail={[...rail, foot]} railHead={head} />, {
        createNodeMock: () => ({ clientHeight: 500, closest: () => null }),
      });
    });
    expect(classes(r!)).toEqual(["sidebar-rail-btn", "sidebar-rail-flex", "sidebar-rail-btn"]);
    expect(r!.root.findAll((n) => n.props["data-rail-seat"] !== undefined)).toHaveLength(0);
  });
});

describe("sidebarstate in a workspace host", () => {
  test("reads collapsed, refuses every move, and never writes the saved state", () => {
    setSidebarState({ width: 300, collapsed: false }, false);
    const d = document as unknown as { documentElement?: unknown };
    if (!d.documentElement) d.documentElement = { classList: { add() {} } };
    bootWorkspaceHost(() => {});
    const a = getSidebarState();
    expect(a).toEqual({ width: 300, collapsed: true });
    // Stable identity for useSyncExternalStore.
    expect(getSidebarState()).toBe(a);
    setSidebarState({ width: 400, collapsed: false });
    expect(getSidebarState()).toEqual({ width: 300, collapsed: true });
    // Out of the host the reader's own state is back, as it was.
    resetWorkspaceHostForTests();
    expect(getSidebarState()).toEqual({ width: 300, collapsed: false });
  });
});
