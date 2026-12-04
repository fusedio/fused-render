// A favourite's ⌘-click in a workspace (SPEC §56 WS-29, WS-51; D1557): a new
// tab of the host from the host's sidebar AND from a favourites list inside a
// tab frame; armed (the open carries the arm) only in the host.
import { describe, expect, test } from "bun:test";

import { installDomShim } from "./testDomShim";

installDomShim();

const b = await import("./workspace-bridge");
const bm = await import("./bookmarks");

const FAV = { id: "f1", url: "/apps/Users/me/app" };
function ev(over: Record<string, unknown> = {}) {
  let prevented = false;
  return {
    e: { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault: () => (prevented = true), ...over },
    prevented: () => prevented,
  };
}

describe("openFavouriteInNewTab", () => {
  test("no workspace: never, and nothing armed", () => {
    const c = ev({ metaKey: true });
    expect(bm.openFavouriteInNewTab(c.e, FAV, true)).toBe(false);
    expect(c.prevented()).toBe(false);
    expect(bm.takeArmedHandoff()).toBeNull();
  });

  test("in the host: ⌘-click opens a new tab, and that open carries the arm", () => {
    const carried: unknown[] = [];
    const d = document as unknown as { documentElement?: unknown };
    if (!d.documentElement) d.documentElement = { classList: { add() {} } };
    b.bootWorkspaceHost(() => {});
    b.registerWorkspaceImpl({ openPage() {}, openInNewTab: () => (carried.push(bm.takeArmedHandoff()), true) } as never);
    try {
      const c = ev({ metaKey: true });
      expect(bm.openFavouriteInNewTab(c.e, FAV, true)).toBe(true);
      expect(c.prevented()).toBe(true);
      expect(carried).toEqual([{ id: "f1", url: "/apps/Users/me/app" }]);
      // A plain click is the row's own; the arm made for it is let go.
      expect(bm.openFavouriteInNewTab(ev().e, FAV, true)).toBe(false);
      expect(bm.takeArmedHandoff()).toBeNull();
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("from a tab frame: the TOP's host opens it; this document arms nothing", () => {
    const asked: string[] = [];
    const w = window as unknown as { top?: unknown };
    const was = w.top;
    w.top = { _fusedWorkspace: { openPage() {}, openInNewTab: (u: string) => (asked.push(u), true) } };
    try {
      const c = ev({ ctrlKey: true });
      expect(bm.openFavouriteInNewTab(c.e, FAV, false)).toBe(true);
      expect(c.prevented()).toBe(true);
      expect(asked.map((u) => new URL(u).pathname)).toEqual(["/apps/Users/me/app"]);
      expect(bm.takeArmedHandoff()).toBeNull();
    } finally {
      w.top = was;
    }
  });
});
