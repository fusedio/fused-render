// The Shift-new-tab gesture (SPEC §56 WS-5, WS-45): which clicks and key
// presses open a new tab of the workspace host, and that with no host every
// gesture takes the caller's own path (flag off is unchanged).
import { describe, expect, test } from "bun:test";

import { installDomShim } from "./testDomShim";

// workspace-bridge imports router.ts, which reads `location` at module scope.
installDomShim();

const { hopHintOf, isNewTabShift, newTabHost, takeWorkspaceModeSwitch, workspaceHost } = await import("./workspace-bridge");
const { isCloseTabChord, isMac } = await import("./platform");
type WorkspaceHostApi = import("./workspace-bridge").WorkspaceHostApi;

const NONE = { shiftKey: false, metaKey: false, ctrlKey: false, altKey: false };
const host: WorkspaceHostApi = { openPage() {} };

describe("isNewTabShift", () => {
  test("Shift alone: a primary click or a key press", () => {
    expect(isNewTabShift({ ...NONE, shiftKey: true, button: 0 })).toBe(true);
    expect(isNewTabShift({ ...NONE, shiftKey: true })).toBe(true);
  });

  test("no Shift, Shift with another modifier, or another button: not ours", () => {
    expect(isNewTabShift({ ...NONE, button: 0 })).toBe(false);
    expect(isNewTabShift({ ...NONE, shiftKey: true, metaKey: true, button: 0 })).toBe(false);
    expect(isNewTabShift({ ...NONE, shiftKey: true, ctrlKey: true, button: 0 })).toBe(false);
    expect(isNewTabShift({ ...NONE, shiftKey: true, altKey: true })).toBe(false);
    expect(isNewTabShift({ ...NONE, shiftKey: true, button: 1 })).toBe(false);
    expect(isNewTabShift({ ...NONE, metaKey: true, button: 0 })).toBe(false);
  });
});

describe("newTabHost", () => {
  test("a host takes Shift alone", () => {
    expect(newTabHost({ ...NONE, shiftKey: true, button: 0 }, host)).toBe(host);
  });

  test("a host leaves every other gesture to the caller", () => {
    expect(newTabHost({ ...NONE, button: 0 }, host)).toBeNull();
    expect(newTabHost({ ...NONE, shiftKey: true, metaKey: true, button: 0 }, host)).toBeNull();
    expect(newTabHost({ ...NONE, shiftKey: true, button: 1 }, host)).toBeNull();
  });

  test("no host (flag off, a plain browser): never", () => {
    expect(workspaceHost()).toBeNull();
    expect(newTabHost({ ...NONE, shiftKey: true, button: 0 }, workspaceHost())).toBeNull();
  });
});

/** The shim's `document` has no `documentElement`, which the boot touches. */
function bootStubbedHost(b: typeof import("./workspace-bridge"), impl: unknown) {
  const d = document as unknown as { documentElement?: unknown };
  if (!d.documentElement) d.documentElement = { classList: { add() {} } };
  b.bootWorkspaceHost(() => {});
  b.registerWorkspaceImpl(impl as never);
}

describe("openFileInWorkspaceTab", () => {
  test("no host: false, nothing opened", async () => {
    const { openFileInWorkspaceTab } = await import("./workspace-bridge");
    expect(openFileInWorkspaceTab("/p/a.md")).toBe(false);
  });

  test("a host: the file's view URL opens as a NEW tab", async () => {
    const b = await import("./workspace-bridge");
    const { viewUrlForFsPath } = await import("./router");
    const calls: Array<[string, unknown]> = [];
    bootStubbedHost(b, { openHref: (u: string, o?: unknown) => void calls.push([u, o]) });
    try {
      expect(b.openFileInWorkspaceTab("/p/my file.md")).toBe(true);
      expect(calls).toEqual([[viewUrlForFsPath("/p/my file.md"), { newTab: true }]]);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("a host that throws: false, so the caller falls back", async () => {
    const b = await import("./workspace-bridge");
    bootStubbedHost(b, {
      openHref: () => {
        throw new Error("gone");
      },
    });
    try {
      expect(b.openFileInWorkspaceTab("/p/a.md")).toBe(false);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });
});

describe("openPageWhenReady (the native bot tile in a host, SPEC §56 WS-50)", () => {
  test("a host's layout registered: opened at once", async () => {
    const b = await import("./workspace-bridge");
    const opened: string[] = [];
    b.registerWorkspaceImpl({ openPage: (u: string) => void opened.push(u) } as never);
    try {
      b.openPageWhenReady("/bots/b1");
      expect(opened).toEqual(["/bots/b1"]);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("asked before the layout registered: kept, and opened once it does — never dropped, never a hop of its own", async () => {
    const b = await import("./workspace-bridge");
    const opened: string[] = [];
    try {
      b.openPageWhenReady("/bots/b1");
      b.openPageWhenReady("/bots/b2");
      expect(opened).toEqual([]);
      b.registerWorkspaceImpl({ openPage: (u: string) => void opened.push(u) } as never);
      // After the registering effect has run to its end.
      expect(opened).toEqual([]);
      await Promise.resolve();
      expect(opened).toEqual(["/bots/b1", "/bots/b2"]);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });
});

// A tab's mode switch asks the host first (§56 WS-46, D1551) — and only a
// tab's: anywhere else (flag off, the panel) the switch goes on untouched.
describe("takeWorkspaceModeSwitch", () => {
  test("outside a tab frame it never takes the switch", () => {
    const asked: unknown[] = [];
    (window as unknown as { _fusedWorkspace?: WorkspaceHostApi })._fusedWorkspace = {
      openPage() {},
      takeModeSwitch: (...a) => (asked.push(a), true),
    };
    expect(takeWorkspaceModeSwitch("/explorer/view/a?_mode=git", "_listing")).toBe(false);
    expect(takeWorkspaceModeSwitch("/explorer/view/a", "_listing", "settle")).toBe(false);
    expect(asked).toEqual([]);
    delete (window as unknown as { _fusedWorkspace?: WorkspaceHostApi })._fusedWorkspace;
  });
});

describe("hopHintOf (what a frame's hop tells the host's in-page rule, §56 D1585)", () => {
  test("a folder or file hint says nothing to the host: the explorer keeps both in the tab", () => {
    expect(hopHintOf({ fn: "navigate", fsPath: "/a", opts: { isDir: true } })).toEqual({});
    expect(hopHintOf({ fn: "navigate", fsPath: "/a/b.md", opts: { isDir: false } })).toEqual({});
  });
  test("a hop that replaces its own entry says so", () => {
    expect(hopHintOf({ fn: "navigateUrl", url: "/canvases?env=prod", opts: { replace: true } })).toEqual({ replace: true });
  });
  test("a call that says nothing (a typed path), or none at all, hints nothing", () => {
    expect(hopHintOf({ fn: "navigate", fsPath: "/a" })).toEqual({});
    expect(hopHintOf({ fn: "navigateUrl", url: "/x", opts: { replace: false } })).toEqual({});
    expect(hopHintOf(undefined)).toEqual({});
  });
});

// ⌘W closes a tab, never the window while tabs stand (§56 WS-6, D1820).
describe("⌘W", () => {
  const cmd = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
  const W = { key: "w", code: "KeyW", altKey: false, shiftKey: false, ...cmd };

  test("which presses are it", () => {
    expect(isCloseTabChord(W)).toBe(true);
    expect(isCloseTabChord({ ...W, key: "W" })).toBe(true); // Caps Lock
    expect(isCloseTabChord({ ...W, code: "Comma" })).toBe(true); // Dvorak's W
    expect(isCloseTabChord({ ...W, key: "," })).toBe(false); // Dvorak's comma
    expect(isCloseTabChord({ ...W, key: "ц" })).toBe(true); // Cyrillic
    expect(isCloseTabChord({ ...W, shiftKey: true })).toBe(false); // Close Window
    expect(isCloseTabChord({ ...W, altKey: true })).toBe(false);
    expect(isCloseTabChord({ ...W, metaKey: false, ctrlKey: false })).toBe(false);
  });

  /** The document's keydown listeners, fed by its own dispatch. */
  async function withHost(took: boolean, run: (b: typeof import("./workspace-bridge"), asked: () => number) => void) {
    const b = await import("./workspace-bridge");
    const d = document as unknown as { addEventListener: unknown; dispatchEvent?: unknown };
    const g = globalThis as { KeyboardEvent?: unknown };
    const before = { add: d.addEventListener, dispatch: d.dispatchEvent, key: g.KeyboardEvent };
    const heard: ((e: unknown) => void)[] = [];
    let asked = 0;
    d.addEventListener = (type: string, fn: (e: unknown) => void) => void (type === "keydown" && heard.push(fn));
    d.dispatchEvent = (e: unknown) => heard.forEach((fn) => fn(e));
    g.KeyboardEvent = class {
      defaultPrevented = false;
      constructor(_type: string, init: object) {
        Object.assign(this, { altKey: false, shiftKey: false, metaKey: false, ctrlKey: false }, init);
      }
      preventDefault() {
        this.defaultPrevented = true;
      }
      stopPropagation() {}
    };
    try {
      bootStubbedHost(b, { openPage() {}, closeShownTab: () => (asked++, took) });
      b.installWorkspaceCloseTabKey();
      run(b, () => asked);
    } finally {
      d.addEventListener = before.add;
      d.dispatchEvent = before.dispatch;
      g.KeyboardEvent = before.key;
      b.resetWorkspaceHostForTests();
    }
  }
  const press = (init: object) => new (globalThis as unknown as { KeyboardEvent: new (t: string, i: object) => KeyboardEvent }).KeyboardEvent("keydown", init);
  const native = () => {
    const e = { taken: false, preventDefault: () => void (e.taken = true) };
    return e;
  };

  test("a native Close Tab presses the host's own ⌘W, and is taken when it was", () =>
    withHost(true, (b, asked) => {
      const e = native();
      b.onNativeWorkspaceClose(e as unknown as Event);
      expect(asked()).toBe(1);
      expect(e.taken).toBe(true);
    }));

  test("on Home alone it is left untaken: the window closes", () =>
    withHost(false, (b, asked) => {
      const e = native();
      b.onNativeWorkspaceClose(e as unknown as Event);
      expect(asked()).toBe(1);
      expect(e.taken).toBe(false);
    }));

  test("a held ⌘W closes nothing more and never falls through to the window", () =>
    withHost(true, (_b, asked) => {
      const e = press({ ...W, repeat: true });
      document.dispatchEvent(e);
      expect(asked()).toBe(0);
      expect(e.defaultPrevented).toBe(true);
    }));
});
