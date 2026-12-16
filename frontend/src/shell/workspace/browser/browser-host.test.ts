// The host's browser controller (SPEC §58), its routing half: which tab a web
// page opens in, where native's events go, and what a page may ask of a view.
// The animation-frame sync is the DOM's and is checked in the app.
import { afterEach, describe, expect, test } from "bun:test";
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

const { BrowserHostController, hostKeyboardFree, stepKeyReturn, typingIn, KEY_RETURN_FRAMES } = await import("./browser-host");
const { BROWSER_NATIVE_HANDLER, resetBrowserTabsForTests, startBrowserTabs } = await import("@platform/lib/browser-native");
const { browserPageUrl } = await import("./browser-lib");
type BrowserPort = import("@platform/lib/workspace-bridge").BrowserPort;
type BrowserNativeEvent = import("@platform/lib/browser-native").BrowserNativeEvent;
type BrowserSyncView = import("@platform/lib/browser-native").BrowserSyncView;

type Fake = { parent?: unknown; webkit?: unknown };
const win = window as unknown as Fake;

function harness(tabs: { id: string; url: string }[]) {
  const posted: unknown[] = [];
  win.parent = window;
  win.webkit = { messageHandlers: { [BROWSER_NATIVE_HANDLER]: { postMessage: (m: string) => posted.push(JSON.parse(m)) } } };
  const calls: string[] = [];
  const frameWin = {} as Window;
  const iframe = { contentWindow: frameWin, isConnected: true } as unknown as HTMLIFrameElement;
  const ctl = new BrowserHostController({
    frames: () => [["t2", iframe]],
    activeTab: () => "t2",
    frameShown: () => true,
    tabs: () => tabs,
    showTab: (id) => calls.push("show " + id),
    appendTab: (url) => calls.push("append " + url),
    closeTab: (id) => calls.push("close " + id),
  });
  const events: BrowserNativeEvent[] = [];
  const port: BrowserPort = {
    id: "w1",
    url: "https://a.com/",
    adopt: false,
    rect: () => null,
    onEvent: (e) => events.push(e),
    focusAddress: () => calls.push("focusAddress"),
  };
  return { ctl, calls, posted, port, frameWin, events };
}

// A loop harness still standing when its test ends (an assertion failed
// before `done`): undone here, so the next test starts with the real rAF.
let loopCleanup: (() => void) | null = null;

afterEach(() => {
  loopCleanup?.();
  loopCleanup = null;
  delete win.parent;
  delete win.webkit;
  resetBrowserTabsForTests();
});

describe("opening a web page", () => {
  test("a tab already on exactly that url is shown; anything else is a new tab", () => {
    const { ctl, calls } = harness([
      { id: "t1", url: "/home" },
      { id: "t2", url: browserPageUrl("https://a.com/x") },
    ]);
    ctl.open("https://a.com/x");
    ctl.open("https://a.com/y");
    expect(calls).toEqual(["show t2", "append " + browserPageUrl("https://a.com/y")]);
    ctl.dispose();
  });

  test("the same link in another spelling still finds its tab", () => {
    const { ctl, calls } = harness([{ id: "t2", url: browserPageUrl("https://example.com") }]);
    ctl.open("https://EXAMPLE.com");
    ctl.open("https://example.com/");
    expect(calls).toEqual(["show t2", "show t2"]);
    ctl.dispose();
  });

  test("a popup native made blank (no url yet) is still its own tab, adopting the view", () => {
    const { ctl, calls } = harness([]);
    ctl.onNative({ type: "open", url: null, view: "p5", from: "w1" });
    ctl.onNative({ type: "open", url: "about:blank", view: "p6", from: "w1" });
    // No view and no web url: nothing to open.
    ctl.onNative({ type: "open", url: null, view: null, from: "w1" });
    expect(calls).toEqual(["append /browser?_v=p5", "append /browser?_v=p6"]);
    ctl.dispose();
  });

  test("only http(s)", () => {
    const { ctl, calls } = harness([]);
    ctl.open("javascript:alert(1)");
    ctl.open("file:///etc/passwd");
    expect(calls).toEqual([]);
    ctl.dispose();
  });

  test("native's opens: a popup adopts its view, a web page's link is always new, the app's by the rule", () => {
    const { ctl, calls } = harness([{ id: "t2", url: browserPageUrl("https://a.com/") }]);
    ctl.onNative({ type: "open", url: "https://a.com/", view: "p4", from: "w1" });
    ctl.onNative({ type: "open", url: "https://a.com/", view: null, from: "w1" });
    ctl.onNative({ type: "open", url: "https://a.com/", view: null, from: null });
    expect(calls).toEqual([
      "append " + browserPageUrl("https://a.com/", "p4"),
      "append " + browserPageUrl("https://a.com/"),
      "show t2",
    ]);
    ctl.dispose();
  });
});

describe("who may take the keyboard", () => {
  test("a web view, only from its own frame or from nowhere in the host", () => {
    const body = {} as Element;
    const iframe = {} as Element;
    const menuItem = {} as Element;
    expect(hostKeyboardFree(null, body, iframe)).toBe(true);
    expect(hostKeyboardFree(body, body, iframe)).toBe(true);
    expect(hostKeyboardFree(iframe, body, iframe)).toBe(true);
    // A menu or the search a forwarded key opened keeps it.
    expect(hostKeyboardFree(menuItem, body, iframe)).toBe(false);
  });
});

describe("a page and its view", () => {
  test("events go to the port that shows the view; close closes its tab", () => {
    const { ctl, calls, port, frameWin, events } = harness([]);
    ctl.attach(frameWin, port);
    ctl.onNative({ type: "state", id: "w1", url: "https://a.com/", title: "A", loading: false, back: false, forward: false });
    ctl.onNative({ type: "crash", id: "w9" });
    ctl.onNative({ type: "close", id: "w1" });
    expect(events.map((e) => e.type)).toEqual(["state", "close"]);
    expect(calls).toEqual(["close t2"]);
    ctl.dispose();
  });

  test("commands reach native only for an attached view, and a load only for a web url", () => {
    const { ctl, posted, port, frameWin } = harness([]);
    ctl.send("w1", { op: "focus" });
    ctl.attach(frameWin, port);
    ctl.send("w1", { op: "nav", do: "load", url: "javascript:alert(1)" });
    ctl.send("w1", { op: "nav", do: "load", url: "https://b.org/" });
    ctl.send("w1", { op: "nav", do: "back" });
    ctl.send("w1", { op: "nav", do: "zoom_in" });
    ctl.send("w1", { op: "focus" });
    ctl.send("w1", { op: "shot", n: 3 });
    ctl.send("w1", { op: "shot", n: -1 });
    ctl.send("w1", { op: "shot", n: 1.5 });
    ctl.external("https://b.org/");
    ctl.external("file:///x");
    expect(posted).toEqual([
      { op: "nav", id: "w1", do: "load", url: "https://b.org/" },
      { op: "nav", id: "w1", do: "back" },
      { op: "nav", id: "w1", do: "zoom_in" },
      { op: "focus", id: "w1" },
      { op: "shot", id: "w1", n: 3 },
      { op: "external", url: "https://b.org/" },
    ]);
    ctl.dispose();
  });

  test("only the frame that attached a view can let it go", () => {
    const { ctl, port, frameWin, events } = harness([]);
    ctl.attach(frameWin, port);
    ctl.detach({} as Window, "w1");
    ctl.onNative({ type: "crash", id: "w1" });
    ctl.detach(frameWin, "w1");
    ctl.onNative({ type: "crash", id: "w1" });
    expect(events.map((e) => e.type)).toEqual(["crash"]);
    ctl.dispose();
  });

  test("a port with a junk id is never taken", () => {
    const { ctl, port, frameWin, events } = harness([]);
    ctl.attach(frameWin, { ...port, id: "bad id" });
    ctl.onNative({ type: "crash", id: "bad id" });
    ctl.onNative({ type: "crash", id: "w1" });
    expect(events).toEqual([]);
    ctl.dispose();
  });
});

describe("the keyboard after a key a web view handed back", () => {
  const wait = { id: "w1", up: false, frames: 0 };

  test("it goes back when what the key opened has come up over the page and gone", () => {
    const up = stepKeyReturn(wait, "w1", true);
    expect(up).toEqual({ next: { id: "w1", up: true, frames: 0 }, give: false });
    // Still up: nothing changes, however long it stays.
    expect(stepKeyReturn(up.next!, "w1", true)).toEqual({ next: up.next, give: false });
    expect(stepKeyReturn(up.next!, "w1", false)).toEqual({ next: null, give: true });
  });

  test("never to a view that is no longer the one on screen", () => {
    expect(stepKeyReturn(wait, "w2", true)).toEqual({ next: null, give: false });
    expect(stepKeyReturn({ ...wait, up: true }, null, false)).toEqual({ next: null, give: false });
  });

  test("a key that opened nothing over the page stops being waited on", () => {
    let r: typeof wait | null = wait;
    let frames = 0;
    while (r) {
      const step = stepKeyReturn(r, "w1", false);
      expect(step.give).toBe(false);
      r = step.next;
      frames += 1;
      expect(frames).toBeLessThan(KEY_RETURN_FRAMES + 3);
    }
    expect(frames).toBe(KEY_RETURN_FRAMES + 1);
  });

  test("not from a field of the shell the reader went to type in", () => {
    const el = (tagName: string, isContentEditable = false) => ({ tagName, isContentEditable }) as unknown as Element;
    expect(typingIn(null)).toBe(false);
    expect(typingIn(el("BUTTON"))).toBe(false);
    expect(typingIn(el("IFRAME"))).toBe(false);
    expect(typingIn(el("INPUT"))).toBe(true);
    expect(typingIn(el("TEXTAREA"))).toBe(true);
    expect(typingIn(el("DIV", true))).toBe(true);
  });
});

describe("a popup that closes before its tab is ready", () => {
  test("its tab, still naming the view to adopt, is closed", () => {
    const { ctl, calls } = harness([
      { id: "t1", url: "/home" },
      { id: "t5", url: browserPageUrl("https://accounts.example/", "p1") },
    ]);
    ctl.onNative({ type: "close", id: "p1" });
    expect(calls).toEqual(["close t5"]);
    ctl.dispose();
  });

  test("no tab yet either: the page that attaches it later closes its tab, and is not kept", () => {
    const { ctl, calls, port, frameWin, events } = harness([]);
    ctl.onNative({ type: "close", id: "p1" });
    expect(calls).toEqual([]);
    ctl.attach(frameWin, { ...port, id: "p1" });
    expect(calls).toEqual(["close t2"]);
    ctl.onNative({ type: "crash", id: "p1" });
    expect(events).toEqual([]);
    // Spent: the same id attaching again is an ordinary page.
    ctl.attach(frameWin, { ...port, id: "p1" });
    ctl.onNative({ type: "crash", id: "p1" });
    expect(events.map((e) => e.type)).toEqual(["crash"]);
    ctl.dispose();
  });
});

describe("a web page's new-tab links", () => {
  test("at most one tab per view per frame", async () => {
    const { ctl, calls } = harness([]);
    ctl.onNative({ type: "open", url: "https://a.com/1", view: null, from: "w1" });
    ctl.onNative({ type: "open", url: "https://a.com/2", view: null, from: "w1" });
    ctl.onNative({ type: "open", url: "https://a.com/3", view: null, from: "w2" });
    await nextFrames();
    ctl.onNative({ type: "open", url: "https://a.com/4", view: null, from: "w1" });
    expect(calls).toEqual([
      "append " + browserPageUrl("https://a.com/1"),
      "append " + browserPageUrl("https://a.com/3"),
      "append " + browserPageUrl("https://a.com/4"),
    ]);
    ctl.dispose();
  });
});

const nextFrames = () => new Promise((r) => setTimeout(r, 10));

/** Two browser tabs' frames (t1, t2) under a host whose shown tab is `active`;
 *  the hello already out, every animation frame counted. */
async function loopHarness(active: string) {
  const posted: { op: string; views?: BrowserSyncView[] }[] = [];
  win.parent = window;
  win.webkit = { messageHandlers: { [BROWSER_NATIVE_HANDLER]: { postMessage: (m: string) => posted.push(JSON.parse(m)) } } };
  startBrowserTabs(true, () => Promise.resolve(null));
  await nextFrames();
  const g = globalThis as { requestAnimationFrame: (cb: (t: number) => void) => number };
  const raf = g.requestAnimationFrame;
  let frames = 0;
  g.requestAnimationFrame = (cb) => {
    frames += 1;
    return raf(cb);
  };
  const frame = () => {
    const w = {} as Window;
    const iframe = {
      contentWindow: w,
      isConnected: true,
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 800,
      clientHeight: 600,
      parentElement: null,
      contentDocument: null,
      getBoundingClientRect: () => ({ left: 0, top: 40, width: 800, height: 600 }),
    } as unknown as HTMLIFrameElement;
    return { w, iframe };
  };
  const a = frame();
  const b = frame();
  let shown = active;
  const ctl = new BrowserHostController({
    frames: () => [
      ["t1", a.iframe],
      ["t2", b.iframe],
    ],
    activeTab: () => shown,
    frameShown: () => true,
    tabs: () => [],
    showTab: () => {},
    appendTab: () => {},
    closeTab: () => {},
  });
  const port = (id: string, rect: () => { x: number; y: number; width: number; height: number } | null): BrowserPort => ({
    id,
    url: "https://a.com/",
    adopt: false,
    rect,
    onEvent: () => {},
    focusAddress: () => {},
  });
  const lastSync = () => posted.filter((m) => m.op === "sync").pop()?.views ?? null;
  const cleanup = () => {
      ctl.dispose();
      g.requestAnimationFrame = raf;
  };
  loopCleanup = cleanup;
  return {
    ctl,
    a,
    b,
    port,
    lastSync,
    frames: () => frames,
    show: (id: string) => {
      shown = id;
    },
    done: () => {
      if (loopCleanup === cleanup) loopCleanup = null;
      cleanup();
    },
  };
}

describe("the sync loop", () => {
  test("the view on screen comes first, its slot cut to its frame", async () => {
    const h = await loopHarness("t2");
    h.ctl.attach(h.a.w, h.port("w1", () => ({ x: 0, y: 36, width: 800, height: 564 })));
    // A page claiming a slot up over the strip and past its frame.
    h.ctl.attach(h.b.w, h.port("w2", () => ({ x: 0, y: -40, width: 800, height: 2000 })));
    await nextFrames();
    const views = h.lastSync();
    expect(views?.map((v) => v.id)).toEqual(["w2", "w1"]);
    expect(views?.[0].rect).toEqual([0, 40, 800, 600]);
    expect(views?.[1].rect).toBeNull();
    h.done();
  });

  test("stops while no browser tab is shown, and runs again when one is", async () => {
    const h = await loopHarness("t9");
    h.ctl.attach(h.a.w, h.port("w1", () => ({ x: 0, y: 36, width: 800, height: 564 })));
    await nextFrames();
    await nextFrames();
    // One sync (the view, hidden), then nothing.
    expect(h.frames()).toBe(1);
    expect(h.lastSync()?.map((v) => v.rect)).toEqual([null]);
    h.show("t1");
    h.ctl.poke();
    await nextFrames();
    await nextFrames();
    expect(h.frames()).toBeGreaterThan(2);
    expect(h.lastSync()?.[0].rect).toEqual([0, 76, 800, 564]);
    h.done();
  });

  test("a shown browser tab whose page reports no rect (an error) keeps the loop running", async () => {
    const h = await loopHarness("t1");
    h.ctl.attach(h.a.w, h.port("w1", () => null));
    await nextFrames();
    const at = h.frames();
    await nextFrames();
    expect(h.frames()).toBeGreaterThan(at);
    h.done();
  });
});
