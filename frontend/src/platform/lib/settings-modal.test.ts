import { afterEach, expect, test } from "bun:test";

import {
  frameHoldsEscape,
  getSettingsModal,
  hideSettingsModal,
  isSettingsModalHref,
  leaveAfterFrameGuard,
  leaveSettingsModal,
  openSettingsModal,
  requestSettingsModalClose,
  settingsEscapeAction,
  settingsFrameHop,
  settingsFrameSrc,
  settingsPathOf,
  showSettingsModal,
  subscribeSettingsModal,
  withoutEmbed,
  type SettingsModalApi,
} from "./settings-modal";

afterEach(() => {
  hideSettingsModal();
  delete (window as Window)._fusedSettingsModal;
});

test("the settings pages are the modal's; galleries, help and other pages are not", () => {
  for (const href of ["/preferences", "/preferences?tab=integrations", "/skills?skill=x", "/claude-config?tab=mcp"]) {
    expect(isSettingsModalHref(href)).toBe(true);
  }
  // A legacy spelling of one maps first (router rewriteLegacyUrl).
  expect(isSettingsModalHref("/claude-code")).toBe(true);
  for (const href of ["/templates", "/canvases", "/onboarding", "/tasks", "/preferencesx", "//preferences", "", "preferences"]) {
    expect(isSettingsModalHref(href)).toBe(false);
  }
  expect(isSettingsModalHref(null)).toBe(false);
});

test("the frame's address is the page, chrome-free, its own query and hash kept", () => {
  expect(settingsFrameSrc("/preferences")).toBe("/preferences?embed=1");
  expect(settingsFrameSrc("/preferences?tab=integrations")).toBe("/preferences?tab=integrations&embed=1");
  expect(settingsFrameSrc("/skills?embed=1")).toBe("/skills?embed=1");
  expect(settingsFrameSrc("/preferences?s=x#y")).toBe("/preferences?s=x&embed=1#y");
});

test("withoutEmbed gives the page back as a window shows it", () => {
  expect(withoutEmbed("/preferences?embed=1")).toBe("/preferences");
  expect(withoutEmbed("/preferences?tab=lan&embed=1#a")).toBe("/preferences?tab=lan#a");
  expect(withoutEmbed("/skills?skill=x")).toBe("/skills?skill=x");
});

test("the head names the page the frame is on", () => {
  expect(settingsPathOf("/claude-config?tab=mcp&embed=1")).toBe("/claude-config");
  expect(settingsPathOf("/skills")).toBe("/skills");
  expect(settingsPathOf("/canvases")).toBeNull();
});

test("a hop inside the frame: settings pages stay in it, replacing; anything else leaves", () => {
  // Already embedded and replacing: the router's own push runs.
  expect(settingsFrameHop("/skills?embed=1", { fn: "navigateUrl", url: "/skills?embed=1", opts: { replace: true } })).toBe("local");
  // A page's plain link to another settings page (Claude Code's "Open Skills"):
  // made again, embedded and replacing, so the window's Back never steps it.
  expect(settingsFrameHop("/skills", { fn: "navigateUrl", url: "/skills" })).toBe("reissue");
  expect(settingsFrameHop("/skills?embed=1", { fn: "navigateUrl", url: "/skills?embed=1" })).toBe("reissue");
  // Anywhere else closes the modal and runs in the window.
  expect(settingsFrameHop("/canvases", { fn: "navigateUrl", url: "/canvases" })).toBe("leave");
  expect(settingsFrameHop("/onboarding", { fn: "navigateUrl", url: "/onboarding" })).toBe("leave");
  expect(settingsFrameHop("/explorer/view/Users/me", { fn: "navigate", fsPath: "/Users/me", opts: { isDir: true } })).toBe("leave");
});

const el = (rects: number, shut = false) => ({
  getClientRects: () => ({ length: rects }),
  closest: () => (shut ? {} : null),
});
const docWith = (els: ReturnType<typeof el>[]) => ({
  querySelectorAll: () => els as unknown as NodeListOf<Element>,
});

test("an open popup or dialog in the frame holds Escape; a hidden one does not", () => {
  expect(frameHoldsEscape(docWith([]), false)).toBe(false);
  expect(frameHoldsEscape(docWith([el(1)]), false)).toBe(true);
  expect(frameHoldsEscape(docWith([el(0)]), false)).toBe(false);
  // A shut card left mounted (`inert`): the rail's bot card.
  expect(frameHoldsEscape(docWith([el(1, true)]), false)).toBe(false);
  expect(frameHoldsEscape(docWith([]), true)).toBe(true);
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
  expect(settingsEscapeAction({ ...base, target: { tagName: "INPUT" } })).toBe("close");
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
  const api: SettingsModalApi = { open: (h) => opened.push(h), close: () => {}, leave: () => {} };
  window._fusedSettingsModal = api;
  let focused = false;
  const from = { focus: () => (focused = true) } as unknown as HTMLElement;
  expect(openSettingsModal("/preferences?tab=integrations", { from })).toBe(true);
  expect(opened).toEqual(["/preferences?tab=integrations"]);
  expect(focused).toBe(true);
  // Not a settings page: the caller navigates as before.
  expect(openSettingsModal("/templates")).toBe(false);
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
