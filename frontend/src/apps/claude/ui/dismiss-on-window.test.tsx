// The window-level dismissals every composer popover takes (`useDismissOnWindow`):
// a click into the preview iframe blurs this window without reaching this
// document, and a resize leaves an open popup pointing at a button that has
// moved. Kept from the calendar's confirm suite when the calendar went (Akshil,
// 2026-11-29); the pills and the When menu are the hook's callers now.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, expect, test } from "bun:test";
import { createElement, useCallback } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { useDismissOnWindow } = await import("./useDismissOnWindow");

/** A REAL LISTENER REGISTRY on the shim's `window`, which otherwise no-ops. The
 *  gestures under test ARE window-level bindings, so a test that cannot fire
 *  them can only assert the hook compiled. Installed and removed around this
 *  file: `bun test` runs every suite in one process and this is a global. */
const winListeners: Record<string, ((ev: unknown) => void)[]> = {};
const win = window as unknown as {
  addEventListener(t: string, fn: (ev: unknown) => void): void;
  removeEventListener(t: string, fn: (ev: unknown) => void): void;
};
const realWin = { add: win.addEventListener, remove: win.removeEventListener };
win.addEventListener = (t, fn) => {
  (winListeners[t] ||= []).push(fn);
};
win.removeEventListener = (t, fn) => {
  winListeners[t] = (winListeners[t] || []).filter((f) => f !== fn);
};
async function fireWindow(type: string): Promise<void> {
  await act(async () => {
    for (const fn of [...(winListeners[type] || [])]) fn({ type });
  });
}
const bound = (type: string): number => (winListeners[type] || []).length;

const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});

// ── the hook, on its own ─────────────────────────────────────────────────────

test("blur and resize close an open overlay, and nothing is bound while it is shut", async () => {
  const closes: number[] = [];
  function Probe({ open }: { open: boolean }) {
    const close = useCallback(() => closes.push(1), []);
    useDismissOnWindow(open, close);
    return null;
  }
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(createElement(Probe, { open: false }));
  });
  mounted.push(r);
  // A LISTENER THAT LIVES FOR THE LIFE OF THE COMPOSER is a listener that fires
  // on every click into the pane for the whole session.
  expect(bound("blur")).toBe(0);
  expect(bound("resize")).toBe(0);

  await act(async () => r.update(createElement(Probe, { open: true })));
  expect(bound("blur")).toBe(1);
  expect(bound("resize")).toBe(1);

  // A click into the preview iframe never reaches this document but does blur
  // this window (T:12145-12146).
  await fireWindow("blur");
  expect(closes.length).toBe(1);
  // Nothing repositions an open popup, so a resize under it takes it away
  // rather than leaving it pointing at a button that has moved (T:12147-12149).
  await fireWindow("resize");
  expect(closes.length).toBe(2);

  // And the bindings come off with the overlay.
  await act(async () => r.update(createElement(Probe, { open: false })));
  expect(bound("blur")).toBe(0);
  expect(bound("resize")).toBe(0);
});

afterAll(() => {
  win.addEventListener = realWin.add;
  win.removeEventListener = realWin.remove;
});
