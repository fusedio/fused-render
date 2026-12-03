// The new-tab link rule ON EACH DOCUMENT of a workspace window (SPEC §56 WS-51,
// D1557): installed once per document, on the documents that run the shell and
// on every same-origin iframe they load (an app's `/render` page), never on a
// frame of another origin; and the row helper `takeNewTabClick`.
import { describe, expect, test } from "bun:test";

import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

const b = await import("@platform/lib/workspace-bridge");
const { installNewTabClicksIn, reachableFrameWindow } = await import("./new-tab-clicks");
const { isMac } = await import("@platform/lib/platform");

type Listener = (e: unknown) => void;

/** A same-origin document's window, as far as the installer touches one. */
function fakeWin(path = "/render", frames: unknown[] = []) {
  const on: Record<string, Listener[]> = {};
  const docOn: Record<string, Listener[]> = {};
  const win = {
    location: { href: "http://127.0.0.1:1777" + path, pathname: path, search: "" },
    addEventListener: (t: string, f: Listener) => void (on[t] ??= []).push(f),
    document: {
      readyState: "complete",
      addEventListener: (t: string, f: Listener) => void (docOn[t] ??= []).push(f),
      querySelectorAll: () => frames,
    },
  };
  return { win: win as unknown as Window, on, docOn };
}

function anchor(href: string, attrs: Record<string, string> = {}) {
  const a = {
    href: new URL(href, "http://127.0.0.1:1777/render").href,
    getAttribute: (n: string) => (n === "href" ? href : (attrs[n] ?? null)),
    hasAttribute: (n: string) => n in attrs,
    closest: () => a,
  };
  return a;
}

const MOD = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
function click(target: unknown, over: Record<string, unknown> = {}) {
  let prevented = false;
  const e = {
    type: "click",
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    target,
    preventDefault: () => (prevented = true),
    ...over,
  };
  return { e, prevented: () => prevented };
}

function bootHost(asked: string[]) {
  const d = document as unknown as { documentElement?: unknown };
  if (!d.documentElement) d.documentElement = { classList: { add() {} } };
  b.bootWorkspaceHost(() => {});
  b.registerWorkspaceImpl({ openPage() {}, openInNewTab: (u: string) => (asked.push(u), u.includes("/tasks")) } as never);
}

describe("installNewTabClicksIn", () => {
  test("once per document", () => {
    const { win, on } = fakeWin();
    expect(installNewTabClicksIn(win)).toBe(true);
    expect(installNewTabClicksIn(win)).toBe(false);
    expect(on.click?.length).toBe(1);
    expect(on.auxclick?.length).toBe(1);
  });

  test("a nested document's ⌘-click on an in-app page is a tab of the host; the rest are left alone", () => {
    const asked: string[] = [];
    bootHost(asked);
    try {
      const { win, on } = fakeWin();
      installNewTabClicksIn(win);
      const fire = (c: ReturnType<typeof click>) => {
        on.click[0](c.e);
        return c.prevented();
      };
      expect(fire(click(anchor("/tasks"), MOD))).toBe(true);
      // The page's path, resolved against the asking realm (same origin).
      expect(asked.map((u) => new URL(u).pathname)).toEqual(["/tasks"]);
      // Alt, a download, a `#` link, a press a handler took, a non-page: never asked.
      expect(fire(click(anchor("/tasks"), { ...MOD, altKey: true }))).toBe(false);
      expect(fire(click(anchor("/tasks", { download: "" }), MOD))).toBe(false);
      expect(fire(click(anchor("#x"), MOD))).toBe(false);
      expect(fire(click(anchor("/tasks"), { ...MOD, defaultPrevented: true }))).toBe(false);
      expect(fire(click(anchor("/api/fs/raw?path=x"), MOD))).toBe(false);
      expect(fire(click(anchor("https://example.com/"), MOD))).toBe(false);
      expect(asked.length).toBe(1);
      // The host saying no leaves the click to the browser.
      expect(fire(click(anchor("/bots"), MOD))).toBe(false);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("an iframe it loads gets the rule too, on every load; another origin's does not", () => {
    const { win, docOn } = fakeWin("/apps/x");
    installNewTabClicksIn(win);
    const inner = fakeWin("/render");
    docOn.load[0]({ target: { tagName: "IFRAME", contentWindow: inner.win } });
    expect(inner.on.click?.length).toBe(1);
    // An image's load is not a frame's.
    const img = fakeWin("/render");
    docOn.load[0]({ target: { tagName: "IMG", contentWindow: img.win } });
    expect(img.on.click).toBeUndefined();
    // Another origin: its document cannot be read.
    const foreign = {
      get document(): never {
        throw new Error("SecurityError");
      },
    } as unknown as Window;
    expect(reachableFrameWindow({ contentWindow: foreign })).toBeNull();
    docOn.load[0]({ target: { tagName: "IFRAME", contentWindow: foreign } });
  });

  test("frames already loaded when it is installed are covered", () => {
    const inner = fakeWin("/render");
    const { win } = fakeWin("/apps/x", [{ contentWindow: inner.win }]);
    installNewTabClicksIn(win);
    expect(inner.on.click?.length).toBe(1);
  });
});

describe("takeNewTabClick (a row that handles its own click)", () => {
  const ev = (over: Record<string, unknown>) => {
    let prevented = false;
    return { e: { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault: () => (prevented = true), ...over }, prevented: () => prevented };
  };

  test("no host: never taken, the row navigates as before", () => {
    const c = ev({ metaKey: true });
    expect(b.takeNewTabClick(c.e, "/ai-models", true)).toBe(false);
    expect(c.prevented()).toBe(false);
  });

  test("in a workspace: ⌘-click (Ctrl off macOS) is a tab; a plain, Alt, Shift-only or wrong-platform click is the row's", () => {
    const asked: string[] = [];
    bootHost(asked);
    try {
      const mac = ev({ metaKey: true });
      expect(b.takeNewTabClick(mac.e, "/tasks", true)).toBe(true);
      expect(mac.prevented()).toBe(true);
      expect(b.takeNewTabClick(ev({ ctrlKey: true }).e, "/tasks", false)).toBe(true);
      expect(b.takeNewTabClick(ev({ metaKey: true, shiftKey: true }).e, "/tasks", true)).toBe(true);
      expect(b.takeNewTabClick(ev({}).e, "/tasks", true)).toBe(false);
      expect(b.takeNewTabClick(ev({ shiftKey: true }).e, "/tasks", true)).toBe(false);
      expect(b.takeNewTabClick(ev({ metaKey: true, altKey: true }).e, "/tasks", true)).toBe(false);
      expect(b.takeNewTabClick(ev({ ctrlKey: true }).e, "/tasks", true)).toBe(false);
      expect(b.takeNewTabClick(ev({ metaKey: true, button: 1 }).e, "/tasks", true)).toBe(false);
      // The host refusing (no in-app page) leaves it to the row.
      const no = ev({ metaKey: true });
      expect(b.takeNewTabClick(no.e, "/bots", true)).toBe(false);
      expect(no.prevented()).toBe(false);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });
});
