// THE HOME FOLLOWS THE TAB BEFORE THE SWITCH IS PAINTED (home-follow.ts;
// owner, 2026-12-14: "header of sidebar and ask ai button flashes").
//
// A tab click is a SYNC render. The follow's own state update, made in a
// passive effect, ran at a lower priority — so the browser painted the new
// tab beside the old tab's home first: "Ask AI" (greyed only while the panel
// shows THIS tab's new chat) lit for a frame or more, then greyed again.
// This drives exactly that: the switch as its own sync render (`flushSync`),
// and what the tree says when that returns — before `act` flushes anything
// left at a lower priority, which is what a paint would have shown.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();

import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement, useState } from "react";
import { useHomeFollow } from "./home-follow";

/** A host in miniature: the active tab's home, the panel's home, and the
 *  "Ask AI" button greyed while the panel shows the active tab's home. */
function harness(known = true) {
  let switchTo!: (home: string) => void;
  const follows: string[] = [];
  function Host() {
    const [home, setHome] = useState("/w/a");
    const [panel, setPanel] = useState("/w/a");
    switchTo = setHome;
    useHomeFollow(home, known, (h) => {
      follows.push(h);
      setPanel(h);
    });
    return createElement("button", { disabled: panel === home, "data-panel": panel }, "Ask AI");
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(Host), { unstable_isConcurrent: true } as never);
  });
  const flushSync = (r as unknown as { unstable_flushSync: (fn: () => void) => void }).unstable_flushSync;
  const button = () => r.root.findByType("button").props as { disabled: boolean; "data-panel": string };
  return { r, follows, button, switchTab: (h: string) => flushSync(() => switchTo(h)) };
}

test("the first frame after a tab switch shows the new tab's home: Ask AI never lights", async () => {
  const h = harness();
  expect(h.button().disabled).toBe(true);
  await act(async () => {
    h.switchTab("/w/b");
    // What a paint after the switch's own render would show.
    expect(h.button()).toEqual(expect.objectContaining({ disabled: true, "data-panel": "/w/b" }));
    h.switchTab("/w/a");
    expect(h.button()).toEqual(expect.objectContaining({ disabled: true, "data-panel": "/w/a" }));
  });
  expect(h.follows).toEqual(["/w/b", "/w/a"]);
});

test("the first known home is where the panel stands, not a change", () => {
  const h = harness();
  expect(h.follows).toEqual([]);
});

test("an unknown home is never followed", async () => {
  const h = harness(false);
  await act(async () => {
    h.switchTab("/w/b");
  });
  expect(h.follows).toEqual([]);
});
