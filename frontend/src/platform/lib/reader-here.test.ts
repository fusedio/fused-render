// The one rule every automatic read mark asks (reader-here.ts, D1631).
import { afterEach, describe, expect, test } from "bun:test";
import { appFocused, readerHere, readerMoved, subscribeReaderHere } from "./reader-here";

const realHasFocus = document.hasFocus;
const realVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");

function setFocus(on: boolean): void {
  (document as { hasFocus: () => boolean }).hasFocus = () => on;
}
function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

afterEach(() => {
  (document as { hasFocus: () => boolean }).hasFocus = realHasFocus;
  if (realVisibility) Object.defineProperty(document, "visibilityState", realVisibility);
  else delete (document as { visibilityState?: unknown }).visibilityState;
});

describe("readerHere", () => {
  test("visible and focused: here", () => {
    setVisibility("visible");
    setFocus(true);
    expect(appFocused()).toBe(true);
    expect(readerHere()).toBe(true);
  });

  test("visible but the app behind another window: away", () => {
    setVisibility("visible");
    setFocus(false);
    expect(readerHere()).toBe(false);
  });

  test("focused but hidden: away", () => {
    setVisibility("hidden");
    setFocus(true);
    expect(readerHere()).toBe(false);
  });
});

describe("subscribeReaderHere", () => {
  test("readerMoved asks every listener again", () => {
    let calls = 0;
    const off = subscribeReaderHere(() => {
      calls += 1;
    });
    readerMoved();
    expect(calls).toBe(1);
    off();
    // Let go: no further word.
    readerMoved();
    expect(calls).toBe(1);
  });
});
