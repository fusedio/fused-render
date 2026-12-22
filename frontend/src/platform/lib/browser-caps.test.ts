// Which browser controls a document draws (D1810, SPEC BT-36): what native's
// last hello said, the server's word before it, nothing where there is no
// host, and which of the two answers each control follows.
import { afterEach, expect, test } from "bun:test";
import { installDomShim } from "./testDomShim";

installDomShim();

const b = await import("./workspace-bridge");
const { browserCaps, browserGates } = await import("./browser-caps");
const { NO_BROWSER_CAPS, seedServerBrowserCaps, serverBrowserCaps } = await import("./browser-native");

const ALL = { drive: true, listen: true, perm: true, media: true, share: true };
const LINUX = { drive: false, listen: false, perm: false, media: true, share: true };

function boot(browser: boolean) {
  const d = document as unknown as { documentElement?: unknown };
  if (!d.documentElement) d.documentElement = { classList: { add() {} } };
  b.bootWorkspaceHost(() => {}, { browser });
}
const hello = (caps?: unknown) => b.onBrowserNativeEvent({ detail: { type: "hello", v: 1, caps } } as unknown as Event);

afterEach(() => {
  b.resetWorkspaceHostForTests();
  seedServerBrowserCaps(null);
});

test("no host, or a hello that does not say: nothing", () => {
  expect(browserCaps()).toBe(NO_BROWSER_CAPS);
  boot(true);
  seedServerBrowserCaps({ browser_caps: ALL });
  hello();
  expect(browserCaps()).toEqual(NO_BROWSER_CAPS);
});

test("the last hello's word, before any layout registered; a new hello replaces it", () => {
  boot(true);
  hello(LINUX);
  expect(browserCaps()).toEqual(LINUX);
  // One object until native says otherwise (the hook's snapshot).
  expect(browserCaps()).toBe(browserCaps());
  hello({ ...LINUX, drive: true });
  expect(browserCaps().drive).toBe(true);
});

test("before the hello a window with the host stands on the server's word; the hello corrects it", () => {
  seedServerBrowserCaps({ browser_caps: ALL });
  boot(true);
  expect(browserCaps()).toEqual(ALL);
  hello({ ...ALL, listen: false });
  expect(browserCaps()).toEqual({ ...ALL, listen: false });
  // The server's own word stands for the chat's side.
  expect(serverBrowserCaps()).toEqual(ALL);
});

test("a window without the tab host has none, whatever the server or a stray hello says", () => {
  seedServerBrowserCaps({ browser_caps: ALL });
  boot(false);
  hello(ALL);
  expect(browserCaps()).toBe(NO_BROWSER_CAPS);
});

test("an old server's config, or junk, is all false", () => {
  for (const c of [null, {}, { browser_caps: "all" }, { browser_caps: { drive: 1 } }]) {
    seedServerBrowserCaps(c);
    expect(serverBrowserCaps()).toEqual(NO_BROWSER_CAPS);
  }
});

const NOTHING = { chatAsks: false, pills: false, listen: false, sitePermissions: false, inUse: false, sharing: false, driven: false };

test("a window with no host on a server that can drive: the chat's controls, nothing in the bar or strip", () => {
  expect(browserGates(ALL, NO_BROWSER_CAPS)).toEqual({ ...NOTHING, chatAsks: true, pills: true });
});

test("the bar and the strip follow the host alone", () => {
  expect(browserGates(NO_BROWSER_CAPS, ALL)).toEqual({ chatAsks: false, pills: false, listen: true, sitePermissions: true, inUse: true, sharing: true, driven: true });
  const each = { listen: "listen", perm: "sitePermissions", media: "inUse", share: "sharing", drive: "driven" } as const;
  for (const [cap, gate] of Object.entries(each)) {
    expect(browserGates(NO_BROWSER_CAPS, { ...NO_BROWSER_CAPS, [cap]: true })).toEqual({ ...NOTHING, [gate]: true });
  }
});

test("a server that hears calls but cannot drive: the call's questions, no pills", () => {
  expect(browserGates({ ...NO_BROWSER_CAPS, listen: true }, NO_BROWSER_CAPS)).toEqual({ ...NOTHING, chatAsks: true });
  expect(browserGates(NO_BROWSER_CAPS, NO_BROWSER_CAPS)).toEqual(NOTHING);
  expect(browserGates(LINUX, LINUX)).toEqual({ ...NOTHING, inUse: true, sharing: true });
});
