// A return to the page inside the minimum gap is read once the gap passes,
// not dropped.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";
import { useRefreshOnPageReturn } from "@platform/lib/hooks";

const GAP = 150;
const realWindow = (globalThis as { window?: unknown }).window;
let listeners: Record<string, Array<() => void>> = {};
let box: ReactTestRenderer | null = null;

function installWindow() {
  listeners = {};
  (globalThis as { window?: unknown }).window = {
    addEventListener: (t: string, f: () => void) => (listeners[t] ??= []).push(f),
    removeEventListener: (t: string, f: () => void) => {
      listeners[t] = (listeners[t] ?? []).filter((x) => x !== f);
    },
    dispatchEvent() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
}

afterEach(async () => {
  if (box) await act(async () => box!.unmount());
  box = null;
  (globalThis as { window?: unknown }).window = realWindow;
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(() => r(), ms));

test("a return inside the gap from mount reads once the gap has passed", async () => {
  installWindow();
  let reads = 0;
  function Probe() {
    useRefreshOnPageReturn(() => void (reads += 1), GAP);
    return null;
  }
  await act(async () => {
    box = create(createElement(Probe));
  });
  listeners.focus!.forEach((f) => f());
  await act(async () => sleep(30));
  expect(reads).toBe(0);
  await act(async () => sleep(GAP + 60));
  expect(reads).toBe(1);

  // Several returns inside the next gap still make one read.
  listeners.focus!.forEach((f) => f());
  listeners.focus!.forEach((f) => f());
  await act(async () => sleep(GAP + 60));
  expect(reads).toBe(2);
});
