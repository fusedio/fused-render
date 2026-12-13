// A tab's mode switch onto another tab's page, the host's half (SPEC §56
// WS-46; D1551), against stub frames: the other tab is shown; when it must
// change mode its PAGE is asked (and switches by its own path, its edits
// flushed first); only a frame with no page to ask is loaded on the mode.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { describe, expect, test } from "bun:test";

const { WS_SWITCH_MODE_EVENT } = await import("@platform/lib/workspace-bridge");
const { returnToCatalog, askPageModeSwitch, showOnMode, takeModeSwitch } = await import("./mode-switch-host");
type ModeSwitchHost = import("./mode-switch-host").ModeSwitchHost;

const F = "/explorer/view/Users/me/notes.md";
const FGIT = F + "?_mode=git";

/** A tab frame's window; `answers`: a page is there and takes the ask. */
function frameWin(answers: boolean) {
  const t = new EventTarget() as EventTarget & { CustomEvent: typeof CustomEvent; asked: string[] };
  t.CustomEvent = CustomEvent;
  t.asked = [];
  if (answers)
    t.addEventListener(WS_SWITCH_MODE_EVENT, (e) => {
      const d = (e as CustomEvent<{ mode: string; taken: boolean }>).detail;
      d.taken = true;
      t.asked.push(d.mode);
    });
  return t;
}

function host(urls: string[], frames: Record<string, { win: ReturnType<typeof frameWin> | null; loaded: boolean } | null>, active = "t2") {
  const ids = urls.map((_, i) => "t" + i);
  const log: string[] = [];
  const asker = frameWin(false);
  const h: ModeSwitchHost = {
    ids: () => ids,
    urls: () => urls,
    selfOf: (win) => (win === (asker as unknown as Window) ? 2 : -1),
    activeId: () => active,
    frame: (id) => {
      const f = frames[id];
      return f ? { win: f.win as unknown as Window | null, loaded: f.loaded } : null;
    },
    navigateTab: (id, url, replace) => log.push(`navigate ${id} ${url}${replace ? " (replace)" : ""}`),
    activate: (id, how) => log.push(`activate ${id} ${how}`),
    close: (id) => log.push(`close ${id}`),
  };
  return { h, log, asker: asker as unknown as Window };
}

describe("takeModeSwitch", () => {
  test("no other tab on the target page: false, nothing done", () => {
    const { h, log, asker } = host(["/home", "/explorer/view/Users/me/x.py", FGIT], {});
    expect(takeModeSwitch(h, asker, F + "?_mode=code", "markdown")).toBe(false);
    expect(log).toEqual([]);
  });
  test("dry: answered, nothing shown", () => {
    const { h, log, asker } = host(["/home", F, FGIT], {});
    expect(takeModeSwitch(h, asker, F, "markdown", "dry")).toBe(true);
    expect(log).toEqual([]);
  });
  test("the other tab on the picked mode already: shown only", () => {
    const win = frameWin(true);
    const { h, log, asker } = host(["/home", F, FGIT], { t1: { win, loaded: true } });
    expect(takeModeSwitch(h, asker, F, "markdown")).toBe(true);
    expect(log).toEqual(["activate t1 push"]);
    expect(win.asked).toEqual([]);
  });
  test("another mode, its page loaded: shown, and its page asked (no navigation)", () => {
    const win = frameWin(true);
    const { h, log, asker } = host(["/home", F, FGIT], { t1: { win, loaded: true } });
    expect(takeModeSwitch(h, asker, F + "?_mode=code", "markdown")).toBe(true);
    expect(log).toEqual(["activate t1 push"]);
    expect(win.asked).toEqual(["code"]);
  });
  test("…and nobody there takes the ask: loaded on the mode by a replace", () => {
    const win = frameWin(false);
    const { h, log, asker } = host(["/home", F, FGIT], { t1: { win, loaded: true } });
    takeModeSwitch(h, asker, F + "?_mode=code", "markdown");
    expect(log).toEqual(["activate t1 push", `navigate t1 ${F}?_mode=code (replace)`]);
  });
  test("a frame not loaded yet, or none mounted: navigated there, then shown", () => {
    const loading = host(["/home", F, FGIT], { t1: { win: frameWin(true), loaded: false } });
    takeModeSwitch(loading.h, loading.asker, F + "?_mode=code", "markdown");
    expect(loading.log).toEqual([`navigate t1 ${F}?_mode=code`, "activate t1 push"]);
    const unmounted = host(["/home", F, FGIT], { t1: null });
    takeModeSwitch(unmounted.h, unmounted.asker, F + "?_mode=code", "markdown");
    expect(unmounted.log).toEqual([`navigate t1 ${F}?_mode=code`, "activate t1 push"]);
  });
  test("settle: a stale `_mode` whose drop lands on another tab's page — that tab shown, this one closes", () => {
    const { h, log, asker } = host(["/home", F, FGIT], {});
    expect(takeModeSwitch(h, asker, F, "markdown", "settle")).toBe(true);
    expect(log).toEqual(["activate t1 none", "close t2"]);
    // A hidden tab only closes.
    const hidden = host(["/home", F, FGIT], {}, "t1");
    takeModeSwitch(hidden.h, hidden.asker, F, "markdown", "settle");
    expect(hidden.log).toEqual(["close t2"]);
  });
  test("a frame that is no tab is not asked", () => {
    const { h, log } = host(["/home", F, FGIT], {});
    expect(takeModeSwitch(h, frameWin(true) as unknown as Window, F, "markdown")).toBe(false);
    expect(log).toEqual([]);
  });
});

describe("askPageModeSwitch / showOnMode", () => {
  test("taken only when a page answered", () => {
    expect(askPageModeSwitch(frameWin(true) as unknown as Window, "code")).toBe(true);
    expect(askPageModeSwitch(frameWin(false) as unknown as Window, "code")).toBe(false);
    expect(askPageModeSwitch(null, "code")).toBe(false);
  });
  test("a hop asking only for a mode: the default is asked as ''", () => {
    const win = frameWin(true);
    const { h, log } = host(["/home", F + "?_mode=code", "/x"], { t1: { win, loaded: true } });
    showOnMode(h, "t1", "", F);
    expect(log).toEqual(["activate t1 push"]);
    expect(win.asked).toEqual([""]);
  });
});

describe("returnToCatalog", () => {
  const editor = "/canvases/unstable/example?node=foo";
  test("focuses the matching catalog without reloading and closes only the sender", () => {
    const { h, log, asker } = host(["/home", "/canvases?env=prod", editor, "/canvases?env=unstable&tab=team"], {});
    expect(returnToCatalog(h, asker)).toBe(true);
    expect(log).toEqual(["activate t3 none", "close t2"]);
  });
  test("recognizes a bare catalog", () => {
    const { h, log, asker } = host(["/home", "/canvases", editor], {});
    expect(returnToCatalog(h, asker)).toBe(true);
    expect(log).toEqual(["activate t1 none", "close t2"]);
  });
  test("leaves navigation in place to the editor when there is no catalog", () => {
    const { h, log, asker } = host(["/home", "/canvases/unstable/other", editor], {});
    expect(returnToCatalog(h, asker)).toBe(false);
    expect(log).toEqual([]);
  });
});
