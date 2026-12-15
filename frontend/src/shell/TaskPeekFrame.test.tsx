// THE FRAME THE PEEK LIVES IN, on both of its hosts (TaskPeekFrame.tsx).
//
// Two things worth proving without a browser: that an off frame renders its
// children bare (the page is exactly the page it was), and that an on frame
// hands the row element to whatever is mounted inside it — which is how the
// app page's Tasks tab gets its panel beside the WHOLE page rather than under
// the tab bar (`useTaskPeekSlot`). The rest — widths, floors, the click that
// closes — is the store's arithmetic, pinned in task-peek-store.test.ts.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createElement, useEffect, type ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

// Dynamic, AFTER the shim: a static import is hoisted above `installDomShim()`
// and router.ts reads `location` at module scope.
const { TaskPeekFrame, useTaskPeekSlot } = await import("./TaskPeekFrame");
const { resetPeekStoreForTests } = await import("./task-peek-store");

/** The measuring apparatus the frame reaches for on mount, inert, and only
 *  for this suite (schedule-hop.render.test.tsx says why not the shim). */
const MISSING = Symbol("missing");
const was = new Map<string, unknown>();
function installMeasuring() {
  const g = globalThis as Record<string, unknown>;
  const inert = class {
    observe() {}
    disconnect() {}
  };
  for (const name of ["ResizeObserver", "MutationObserver"]) {
    was.set(name, name in g ? g[name] : MISSING);
    g[name] = inert;
  }
}
function uninstallMeasuring() {
  const g = globalThis as Record<string, unknown>;
  for (const [name, prior] of was) {
    if (prior === MISSING) delete g[name];
    else g[name] = prior;
  }
  was.clear();
}

/** What a child inside the frame is told about its slot. */
let seenSlot: unknown = MISSING;
function SlotReader() {
  seenSlot = useTaskPeekSlot();
  return createElement("p", { className: "page" }, "the page");
}

/** A fake element per host node, so the `ref={setHost}` callback has a node
 *  to hand over (react-test-renderer resolves refs through `createNodeMock`). */
const nodeMock = (el: ReactElement) => ({
  nodeType: 1,
  tag: el.type,
  className: (el.props as Record<string, unknown>).className,
});

let box: ReactTestRenderer | null = null;

/** The frame, whose class also carries `is-instant` when the store says so. */
const findFrame = (host: ReactTestInstance) =>
  host.find(
    (n) => typeof n.props.className === "string" && n.props.className.split(" ")[0] === "tasks-frame",
  );

describe("TaskPeekFrame", () => {
  beforeEach(() => {
    installMeasuring();
    resetPeekStoreForTests();
    seenSlot = MISSING;
  });
  afterEach(() => {
    act(() => box?.unmount());
    box = null;
    uninstallMeasuring();
  });

  it("off, renders the same two wrappers wearing neutral names: no host, no frame, no slot", () => {
    act(() => {
      box = create(
        createElement(TaskPeekFrame, { peekable: false, children: createElement(SlotReader) }),
        { createNodeMock: nodeMock },
      );
    });
    expect(box!.root.findAllByProps({ className: "tasks-peek-host" })).toHaveLength(0);
    expect(
      box!.root.findAll((n) => typeof n.props.className === "string" && /tasks-frame/.test(n.props.className)),
    ).toHaveLength(0);
    expect(box!.root.findByProps({ className: "page" })).toBeTruthy();
    expect(seenSlot).toBeNull();
    // The shells ARE there — the same `div > div > Provider` shape the on
    // branch has, so flipping `peekable` never remounts the page (Bugbot,
    // PR #1249: the Overview's keepMounted iframe reloaded on every Tasks visit).
    const shell = box!.root.findByProps({ className: "peek-shell" });
    expect(shell.findByProps({ className: "peek-shell-frame" }).findByProps({ className: "page" })).toBeTruthy();
  });

  it("flipping `peekable` keeps the page mounted — the wrappers only change names", () => {
    let mounts = 0;
    function Counter() {
      useEffect(() => {
        mounts++;
      }, []);
      return createElement("p", { className: "page" }, "the page");
    }
    act(() => {
      box = create(createElement(TaskPeekFrame, { peekable: false, children: createElement(Counter) }), {
        createNodeMock: nodeMock,
      });
    });
    act(() => {
      box!.update(createElement(TaskPeekFrame, { peekable: true, children: createElement(Counter) }));
    });
    act(() => {
      box!.update(createElement(TaskPeekFrame, { peekable: false, children: createElement(Counter) }));
    });
    expect(mounts).toBe(1);
    expect(box!.root.findAllByProps({ className: "tasks-peek-host" })).toHaveLength(0);
  });

  it("on, wraps the page in the row + frame and hands the row to what is inside", () => {
    act(() => {
      box = create(
        createElement(TaskPeekFrame, { peekable: true, children: createElement(SlotReader) }),
        { createNodeMock: nodeMock },
      );
    });
    const host = box!.root.findByProps({ className: "tasks-peek-host" });
    const frame = findFrame(host);
    // The page is INSIDE the frame — the half that shrinks — not beside it.
    expect(frame.findByProps({ className: "page" })).toBeTruthy();
    // Closed: the frame takes the whole row and nothing is floored or tight.
    expect(frame.props.style.width).toBe("calc(100% - 0px)");
    expect(frame.props["data-floored"]).toBeUndefined();
    expect(frame.props["data-tight"]).toBeUndefined();
    // …and the slot a child sees IS the row — the element a portalled panel
    // mounts into, so it lands as the frame's sibling.
    expect(seenSlot).toMatchObject({ nodeType: 1, className: "tasks-peek-host" });
  });

  it("puts a panel handed in as `peek` beside the frame, not inside it", () => {
    act(() => {
      box = create(
        createElement(TaskPeekFrame, {
          peekable: true,
          peek: createElement("aside", { className: "panel" }),
          children: createElement(SlotReader),
        }),
        { createNodeMock: nodeMock },
      );
    });
    const host = box!.root.findByProps({ className: "tasks-peek-host" });
    const frame = findFrame(host);
    expect(host.findAllByProps({ className: "panel" })).toHaveLength(1);
    expect(frame.findAllByProps({ className: "panel" })).toHaveLength(0);
  });
});
