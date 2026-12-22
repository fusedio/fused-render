// What the tab host can do, as the UI reads it (D1810, SPEC BT-36): what
// native's last hello said, kept through a host layout that comes late or
// again, and nothing anywhere there is no host.
import { afterEach, expect, test } from "bun:test";
import { installDomShim } from "./testDomShim";

installDomShim();

const b = await import("./workspace-bridge");
const { browserCaps } = await import("./browser-caps");
const { NO_BROWSER_CAPS } = await import("./browser-native");

const LINUX = { drive: false, listen: false, perm: false, media: true, share: true };

function boot(browser: boolean) {
  const d = document as unknown as { documentElement?: unknown };
  if (!d.documentElement) d.documentElement = { classList: { add() {} } };
  b.bootWorkspaceHost(() => {}, { browser });
}
const hello = (caps?: unknown) => b.onBrowserNativeEvent({ detail: { type: "hello", v: 1, caps } } as unknown as Event);

afterEach(() => b.resetWorkspaceHostForTests());

test("no host, no hello yet, or a hello that does not say: nothing", () => {
  expect(browserCaps()).toBe(NO_BROWSER_CAPS);
  boot(true);
  expect(browserCaps()).toBe(NO_BROWSER_CAPS);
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

test("a window without browser tabs has none", () => {
  boot(false);
  expect(browserCaps()).toBe(NO_BROWSER_CAPS);
});
