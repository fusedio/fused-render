import { afterEach, describe, expect, test } from "bun:test";

import {
  cancelAfterClose,
  deploymentSetupOf,
  closeSettingsModalThen,
  frameHasInnerModal,
  frameHoldsEscape,
  getSettingsInnerModal,
  getSettingsModal,
  setSettingsInnerModal,
  subscribeSettingsInnerModal,
  hideSettingsModal,
  isSettingsModalHref,
  leaveAfterFrameGuard,
  isSettingsModalClosing,
  leaveSettingsModal,
  markSettingsModalClosing,
  onSettingsFrameReady,
  openSettingsModal,
  requestSettingsModalClose,
  settingsEscapeAction,
  settingsFrameHop,
  settingsFrameKey,
  signalSettingsFrameReady,
  settingsFrameSrc,
  settingsPathOf,
  showSettingsModal,
  subscribeSettingsModal,
  type SettingsModalApi,
} from "./settings-modal";

afterEach(() => {
  hideSettingsModal();
  delete (window as Window)._fusedSettingsModal;
});

test("the settings pages are the modal's; Canvases, help and other pages are not", () => {
  for (const href of ["/preferences", "/preferences?tab=integrations", "/skills?skill=x", "/claude-config?tab=mcp", "/templates", "/templates?tab=library"]) {
    expect(isSettingsModalHref(href)).toBe(true);
  }
  // A legacy spelling of one maps first (router rewriteLegacyUrl).
  expect(isSettingsModalHref("/claude-code")).toBe(true);
  for (const href of ["/templates/x", "/canvases", "/onboarding", "/tasks", "/preferencesx", "//preferences", "", "preferences"]) {
    expect(isSettingsModalHref(href)).toBe(false);
  }
  expect(isSettingsModalHref(null)).toBe(false);
});

test("the frame's address is the page, chrome-free, its own query and hash kept", () => {
  // The address a tab shows, never `?embed=1` (IS_EMBED would change the page).
  expect(settingsFrameSrc("/preferences")).toBe("/preferences");
  expect(settingsFrameSrc("/preferences?tab=integrations")).toBe("/preferences?tab=integrations");
  expect(settingsFrameSrc("/preferences?s=x#y")).toBe("/preferences?s=x#y");
});

test("the head names the page the frame is on", () => {
  expect(settingsPathOf("/claude-config?tab=mcp&embed=1")).toBe("/claude-config");
  expect(settingsPathOf("/skills")).toBe("/skills");
  expect(settingsPathOf("/templates?tab=library&embed=1")).toBe("/templates");
  expect(settingsPathOf("/canvases")).toBeNull();
});

test("a hop inside the frame: settings pages stay in it, replacing; anything else leaves", () => {
  // Already embedded and replacing: the router's own push runs.
  expect(settingsFrameHop("/skills", { fn: "navigateUrl", url: "/skills", opts: { replace: true } })).toBe("local");
  // A page's plain link to another settings page (Claude Code's "Open Skills"):
  // made again, embedded and replacing, so the window's Back never steps it.
  expect(settingsFrameHop("/skills", { fn: "navigateUrl", url: "/skills" })).toBe("reissue");
  expect(settingsFrameHop("/skills?skill=x", { fn: "navigateUrl", url: "/skills?skill=x" })).toBe("reissue");
  // Anywhere else closes the modal and runs in the window.
  expect(settingsFrameHop("/canvases", { fn: "navigateUrl", url: "/canvases" })).toBe("leave");
  // Templates' "Open" on a file is a file navigation: the window's.
  expect(settingsFrameHop("/tmp/a.py", { fn: "navigate", fsPath: "/tmp/a.py" } as never)).toBe("leave");
  expect(settingsFrameHop("/onboarding", { fn: "navigateUrl", url: "/onboarding" })).toBe("leave");
  expect(settingsFrameHop("/explorer/view/Users/me", { fn: "navigate", fsPath: "/Users/me", opts: { isDir: true } })).toBe("leave");
});

const el = (rects: number, shut = false) => ({
  getClientRects: () => ({ length: rects }),
  closest: () => (shut ? {} : null),
});
const docWith = (els: ReturnType<typeof el>[], keepOpen = false) => ({
  querySelectorAll: (sel: string) =>
    (sel.includes("data-settings-keep-open") ? (keepOpen ? [{}] : []) : els) as unknown as NodeListOf<Element>,
});

test("an open popup or dialog in the frame holds Escape; a hidden one does not", () => {
  expect(frameHoldsEscape(docWith([]), false)).toBe(false);
  expect(frameHoldsEscape(docWith([el(1)]), false)).toBe(true);
  expect(frameHoldsEscape(docWith([el(0)]), false)).toBe(false);
  // A shut card left mounted (`inert`): the rail's bot card.
  expect(frameHoldsEscape(docWith([el(1, true)]), false)).toBe(false);
  expect(frameHoldsEscape(docWith([]), true)).toBe(true);
  // A page holding work it must not drop (a live Skills draft) keeps Escape.
  expect(frameHoldsEscape(docWith([], true), false)).toBe(true);
});

test("Escape closes the modal only when nothing inside spent or holds it", () => {
  const base = { key: "Escape", defaultPrevented: false, held: false, target: { tagName: "BUTTON" } };
  expect(settingsEscapeAction(base)).toBe("close");
  expect(settingsEscapeAction({ ...base, key: "Enter" })).toBeNull();
  // The search box clearing its query, a menu, an inner dialog.
  expect(settingsEscapeAction({ ...base, defaultPrevented: true })).toBeNull();
  expect(settingsEscapeAction({ ...base, held: true })).toBeNull();
  expect(settingsEscapeAction({ ...base, isComposing: true })).toBeNull();
  // A text area or editor: the first press leaves it, the next closes.
  expect(settingsEscapeAction({ ...base, target: { tagName: "TEXTAREA" } })).toBe("blur");
  expect(settingsEscapeAction({ ...base, target: { tagName: "DIV", isContentEditable: true } })).toBe("blur");
  // A text field leaves first (a field that saves on blur saves); a checkbox closes.
  expect(settingsEscapeAction({ ...base, target: { tagName: "INPUT" } })).toBe("blur");
  expect(settingsEscapeAction({ ...base, target: { tagName: "INPUT", type: "number" } })).toBe("blur");
  expect(settingsEscapeAction({ ...base, target: { tagName: "INPUT", type: "checkbox" } })).toBe("close");
});

test("the store: open, a second open is a new frame, close asks, hide ends it", () => {
  const seen: (string | null)[] = [];
  const off = subscribeSettingsModal(() => seen.push(getSettingsModal()?.href ?? null));
  showSettingsModal("/preferences");
  const first = getSettingsModal()!;
  expect(first.closeSignal).toBe(0);
  showSettingsModal("/skills");
  const second = getSettingsModal()!;
  expect(second.href).toBe("/skills");
  expect(second.seq).toBeGreaterThan(first.seq);
  requestSettingsModalClose();
  expect(getSettingsModal()!.closeSignal).toBe(1);
  expect(getSettingsModal()!.seq).toBe(second.seq);
  hideSettingsModal();
  expect(getSettingsModal()).toBeNull();
  // Nothing to close once it is gone.
  requestSettingsModalClose();
  expect(getSettingsModal()).toBeNull();
  off();
  expect(seen).toEqual(["/preferences", "/skills", "/skills", null]);
});

test("the door: a settings page goes to this window's modal, focus first on the opener", () => {
  const opened: string[] = [];
  const api: SettingsModalApi = {
    open: (h) => opened.push(h),
    close: () => {},
    leave: () => {},
    ready: () => {},
    forwardKey: () => {},
    prefsChanged: () => {},
    innerModal: () => {},
  };
  window._fusedSettingsModal = api;
  let focused = false;
  const from = { focus: () => (focused = true) } as unknown as HTMLElement;
  expect(openSettingsModal("/preferences?tab=integrations", { from })).toBe(true);
  expect(opened).toEqual(["/preferences?tab=integrations"]);
  expect(focused).toBe(true);
  // Not a settings page: the caller navigates as before.
  expect(openSettingsModal("/canvases")).toBe(false);
  expect(opened.length).toBe(1);
});

test("the door with no modal anywhere answers false, so the caller navigates", () => {
  expect(openSettingsModal("/preferences")).toBe(false);
});

test("a hop out asks the frame's guard first, then the window's; the modal closes only when it went", async () => {
  const log: string[] = [];
  const call = { fn: "navigateUrl", url: "/canvases" } as never;
  const run = (ok: boolean) => async () => {
    log.push("window-guard");
    return ok;
  };
  const close = () => log.push("close");
  const handOver = () => void leaveSettingsModal(call, close, run(true)).then(() => log.push("hop-done"));

  // Frame refuses: nothing reaches the window, the modal stays.
  expect(await leaveAfterFrameGuard(handOver, async () => false)).toBe(false);
  expect(log).toEqual([]);

  // Frame agrees, window refuses: the window was asked, the modal stays.
  const refused = () => leaveSettingsModal(call, close, run(false));
  expect(await leaveAfterFrameGuard(() => void refused(), async () => true)).toBe(true);
  await refused();
  expect(log.filter((l) => l === "close")).toEqual([]);
  log.length = 0;

  // Both agree: frame, then window, then close.
  expect(await leaveSettingsModal(call, close, run(true))).toBe(true);
  expect(log).toEqual(["window-guard", "close"]);
});

test("a throwing frame guard is a yes; a throwing window hop leaves the modal up", async () => {
  let went = false;
  await leaveAfterFrameGuard(() => (went = true), async () => {
    throw new Error("broken");
  });
  expect(went).toBe(true);
  let closed = false;
  const ok = await leaveSettingsModal({ fn: "navigateUrl", url: "/x" } as never, () => (closed = true), async () => {
    throw new Error("x");
  });
  expect(ok).toBe(false);
  expect(closed).toBe(false);
});

const press = (o: Partial<{ key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean }>) => ({
  key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o,
});

test("keys in the frame: the window's chords are the modal's to hand on", () => {
  // The test platform is not a Mac, so the primary modifier is Ctrl there.
  const mod = navigator.platform.toLowerCase().includes("mac") ? { metaKey: true } : { ctrlKey: true };
  expect(settingsFrameKey(press({ key: "w", code: "KeyW", ...mod }), "cmd+k")).toBe("close");
  expect(settingsFrameKey(press({ key: "t", code: "KeyT", ...mod }), "cmd+k")).toBe("newtab");
  expect(settingsFrameKey(press({ key: "k", code: "KeyK", ...mod }), "cmd+k")).toBe("search");
  // The stored shortcut, rebound.
  expect(settingsFrameKey(press({ key: "k", code: "KeyK", ...mod }), "cmd+j")).toBeNull();
  expect(settingsFrameKey(press({ key: "j", code: "KeyJ", ...mod }), "cmd+j")).toBe("search");
  // Plain letters, shifted chords and a held key are not for the window.
  expect(settingsFrameKey(press({ key: "w", code: "KeyW" }), "cmd+k")).toBeNull();
  expect(settingsFrameKey(press({ key: "w", code: "KeyW", shiftKey: true, ...mod }), "cmd+k")).toBeNull();
  expect(settingsFrameKey(press({ key: "w", code: "KeyW", repeat: true, ...mod }), "cmd+k")).toBeNull();
});

test("an open that lands during the exit is a new dialog; the old close is not the new one's", () => {
  showSettingsModal("/preferences");
  const first = getSettingsModal()!;
  expect(isSettingsModalClosing()).toBe(false);
  // Opened while one is merely up: same dialog, new frame.
  showSettingsModal("/skills");
  expect(getSettingsModal()!.epoch).toBe(first.epoch);
  // Its close agreed, the exit running: the next open is a new epoch.
  markSettingsModalClosing();
  expect(isSettingsModalClosing()).toBe(true);
  showSettingsModal("/templates");
  expect(getSettingsModal()!.epoch).toBe(first.epoch + 1);
  expect(isSettingsModalClosing()).toBe(false);
});

test("close-then runs after the modal is gone, and not when the close was refused", async () => {
  const ran: string[] = [];
  showSettingsModal("/preferences");
  closeSettingsModalThen(() => ran.push("a"));
  expect(getSettingsModal()!.closeSignal).toBe(1);
  expect(ran).toEqual([]);
  hideSettingsModal();
  await new Promise((r) => setTimeout(r, 120));
  expect(ran).toEqual(["a"]);

  showSettingsModal("/preferences");
  closeSettingsModalThen(() => ran.push("b"));
  cancelAfterClose();
  hideSettingsModal();
  await new Promise((r) => setTimeout(r, 120));
  expect(ran).toEqual(["a"]);

  // A new open drops one still waiting.
  showSettingsModal("/preferences");
  closeSettingsModalThen(() => ran.push("c"));
  showSettingsModal("/skills");
  hideSettingsModal();
  await new Promise((r) => setTimeout(r, 120));
  expect(ran).toEqual(["a"]);
});

test("the frame's ready signal reaches whoever waits, with the window it came from", () => {
  const heard: Window[] = [];
  const off = onSettingsFrameReady((w) => heard.push(w));
  const w = {} as Window;
  signalSettingsFrameReady(w);
  off();
  signalSettingsFrameReady({} as Window);
  expect(heard).toEqual([w]);
});

test("the page's own dialog counts when it is a modal, shown and not shut", () => {
  const doc = (els: ReturnType<typeof el>[]) => ({ querySelectorAll: () => els as unknown as NodeListOf<Element> });
  expect(frameHasInnerModal(doc([]))).toBe(false);
  expect(frameHasInnerModal(doc([el(1)]))).toBe(true);
  expect(frameHasInnerModal(doc([el(0)]))).toBe(false);
  expect(frameHasInnerModal(doc([el(1, true)]))).toBe(false);
});

test("an inner dialog flag notifies once per change and clears with the modal", () => {
  let n = 0;
  const off = subscribeSettingsInnerModal(() => n++);
  setSettingsInnerModal(true);
  setSettingsInnerModal(true);
  expect(getSettingsInnerModal()).toBe(true);
  setSettingsInnerModal(false);
  expect(n).toBe(2);
  off();
});

test("a file hop out of the frame opens the address the frame built, never one off the window's own", async () => {
  const seen: { call: unknown; href?: string }[] = [];
  const call = { fn: "navigate", fsPath: "/tmp/a.py", opts: { isDir: false } } as never;
  await leaveSettingsModal(call, () => {}, async (c, href) => {
    seen.push({ call: c, href });
    return true;
  }, "/explorer/view/tmp/a.py");
  expect(seen).toEqual([{ call, href: "/explorer/view/tmp/a.py" }]);
});

describe("deploymentSetupOf", () => {
  test("reads the workbench setup link off a Preferences hand-off", () => {
    const href = "/preferences?tab=integrations&s=workbench-deployments&add-deployment=eyJhIjoxfQ";
    expect(deploymentSetupOf({ href })).toBe("fused-render://open?deployment=eyJhIjoxfQ");
  });
  test("any other settings page, or no page, is not one", () => {
    expect(deploymentSetupOf({ href: "/preferences?tab=integrations" })).toBeNull();
    expect(deploymentSetupOf({ href: "/canvases?add-deployment=x" })).toBeNull();
    expect(deploymentSetupOf(null)).toBeNull();
  });
});
