// Where a closed search gives the keyboard back (SPEC §57 IS-4): the frame chain from the window's document down to
// the element the key was pressed in.
import { describe, expect, test } from "bun:test";
import { closeSearch, frameChain, frameHidden, openSearch, takeSearchReturn } from "./search-store";

// Documents and frame elements, duck-typed as the realms make them.
const doc = (frameElement: unknown) => ({ defaultView: { frameElement } });
const frame = (owner: unknown, display = "") => ({ ownerDocument: owner, isConnected: true, style: { display } });

describe("frameChain", () => {
  const top = doc(null);
  const tab = frame(top); // the host's tab frame
  const tabDoc = doc(tab);
  const app = frame(tabDoc); // the app's /render page inside it
  const appDoc = doc(app);
  const field = { ownerDocument: appDoc };

  test("host → tab frame → app frame, outermost first", () => {
    expect(frameChain(field as never, top as never)).toEqual([tab, app] as never);
  });
  test("an element of the top document needs no frame", () => {
    expect(frameChain({ ownerDocument: top } as never, top as never)).toEqual([]);
  });
  test("a hidden tab, a detached frame or a page no longer framed: no way back", () => {
    const hiddenTab = frame(top, "none");
    expect(frameChain({ ownerDocument: doc(hiddenTab) } as never, top as never)).toBeNull();
    const gone = { ...frame(top), isConnected: false };
    expect(frameChain({ ownerDocument: doc(gone) } as never, top as never)).toBeNull();
    expect(frameChain({ ownerDocument: doc(null) } as never, top as never)).toBeNull();
  });
});

describe("openSearch", () => {
  test("keeps the element the key was pressed in, read once", () => {
    const from = { tagName: "INPUT" };
    openSearch(from as never);
    expect(takeSearchReturn()).toBe(from as never);
    expect(takeSearchReturn()).toBeNull();
    closeSearch();
  });
});

describe("frameHidden", () => {
  test("a hidden tab frame (display: none) or one with no box is hidden; a shown one is not", () => {
    const f = (display: string, rects: number) => ({ style: { display }, getClientRects: () => ({ length: rects }) });
    expect(frameHidden(f("none", 1) as never)).toBe(true);
    expect(frameHidden(f("", 0) as never)).toBe(true);
    expect(frameHidden(f("", 1) as never)).toBe(false);
  });
});

describe("an opening's seed text (D1636)", () => {
  test("handed over once, then empty; an opening without one starts empty", async () => {
    const { openSearch, closeSearch, takeSearchSeed } = await import("./search-store");
    closeSearch();
    openSearch(null, "notes");
    expect(takeSearchSeed()).toBe("notes");
    expect(takeSearchSeed()).toBe("");
    closeSearch();
    openSearch(null);
    expect(takeSearchSeed()).toBe("");
    closeSearch();
  });
});
