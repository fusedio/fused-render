// The Shift-new-tab gesture (SPEC §56 WS-5, WS-44): which clicks and key
// presses open a new tab of the workspace host, and that with no host every
// gesture takes the caller's own path (flag off is unchanged).
import { describe, expect, test } from "bun:test";

import { installDomShim } from "./testDomShim";

// workspace-bridge imports router.ts, which reads `location` at module scope.
installDomShim();

const { isNewTabShift, newTabHost, workspaceHost } = await import("./workspace-bridge");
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
