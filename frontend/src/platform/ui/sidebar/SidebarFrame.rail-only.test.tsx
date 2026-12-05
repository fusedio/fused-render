// A RAIL-ONLY frame (`railOnly`, a workspace host's sidebar — owner,
// 2026-12-03: "we cannot expand the sidebar, it will always be left rail"):
// the rail whatever the saved state says, the owner's head item where the
// expand control stood, no seam, the item column measured for the owner —
// and, in a host, the shared store reads collapsed and refuses every move
// without touching what is saved.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { SidebarFrame } = await import("./SidebarFrame");
const { getSidebarState, setSidebarState, toggleSidebarCollapsed } = await import("@platform/lib/sidebarstate");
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

function draw(props: { railOnly?: boolean; onRailSpace?: (px: number) => void }): ReactTestRenderer {
  act(() => {
    r = create(
      <SidebarFrame title="Render" rail={rail} railHead={head} {...props}>
        <div className="expanded-body" />
      </SidebarFrame>,
      { createNodeMock: () => ({ clientHeight: 500, closest: () => null }) },
    );
  });
  return r!;
}

const labels = (root: ReactTestRenderer) =>
  root.root.findAll((n) => (n.type === "a" || n.type === "button") && typeof n.props["aria-label"] === "string").map((n) => n.props["aria-label"]);

describe("SidebarFrame railOnly", () => {
  test("off: an expanded sidebar stays expanded (today's frame)", () => {
    const root = draw({});
    expect(root.root.findAll((n) => n.props.className === "expanded-body")).toHaveLength(1);
    expect(labels(root)).toContain("Collapse sidebar");
  });

  test("on: the rail with the head in the expand control's place — no expand, no seam, no expanded body", () => {
    const root = draw({ railOnly: true });
    const nav = root.root.find((n) => n.type === "nav");
    expect(nav.props.className).toContain("sidebar-collapsed");
    expect(nav.props.className).toContain("sidebar-rail-only");
    expect(labels(root)).toEqual(["Home", "Tasks"]);
    expect(root.root.findAll((n) => n.props.role === "separator")).toHaveLength(0);
    expect(root.root.findAll((n) => n.props.className === "expanded-body")).toHaveLength(0);
    // The head is a real link, lit as the owner says.
    const home = root.root.find((n) => n.type === "a" && n.props["aria-label"] === "Home");
    expect(home.props.href).toBe("/home");
    expect(home.props.className).toContain("active");
    // The saved state is untouched.
    expect(getSidebarState()).toEqual({ width: 240, collapsed: false });
  });

  test("an icon's tooltip is the right rail's hint (platform/lib/hints), opening to its right", () => {
    const root = draw({ railOnly: true });
    const tasks = root.root.find((n) => n.type === "a" && n.props["aria-label"] === "Tasks");
    expect(tasks.props["data-hint"]).toBe("Tasks");
    expect(tasks.props["data-hint-side"]).toBe("right");
    expect(tasks.props["data-hint-title"]).toBe("Tasks");
    expect(root.root.findAll((n) => n.props.className === "sidebar-rail-tip")).toHaveLength(0);
  });

  test("on: the item column's content height reaches the owner before paint, padding left out", () => {
    const prevStyle = g.getComputedStyle;
    g.getComputedStyle = () => ({ paddingTop: "8px", paddingBottom: "3px" });
    try {
      const seen: number[] = [];
      draw({ railOnly: true, onRailSpace: (px) => seen.push(px) });
      expect(seen[0]).toBe(489);
    } finally {
      g.getComputedStyle = prevStyle;
    }
  });

  test("on a resize: the observer's content box, and only a whole-pixel change reaches the owner", () => {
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
      draw({ railOnly: true, onRailSpace: (px) => seen.push(px) });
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
    toggleSidebarCollapsed();
    setSidebarState({ width: 400, collapsed: false });
    expect(getSidebarState()).toEqual({ width: 300, collapsed: true });
    // Out of the host the reader's own state is back, as it was.
    resetWorkspaceHostForTests();
    expect(getSidebarState()).toEqual({ width: 300, collapsed: false });
  });
});
