// The canvas page's two focus questions, on its own page and as a workspace
// tab (SPEC §56 WS-47). Fake documents: the rules read `activeElement`,
// `tagName`, `contentDocument` and `isContentEditable`, nothing else.
import { describe, expect, test } from "bun:test";
import { activeElementIsEditable, canvasHostFocused } from "./canvas-tab-focus";

type FakeEl = { tagName: string; isContentEditable?: boolean; contentDocument?: unknown };
const doc = (activeElement: FakeEl | null) => ({ activeElement }) as unknown as Document;
const frame = (inner: Document | null): FakeEl => ({ tagName: "IFRAME", contentDocument: inner });
/** A frame whose document may not be read (the workbench: another origin). */
const foreignFrame = (): FakeEl => {
  const el = { tagName: "IFRAME" } as FakeEl;
  Object.defineProperty(el, "contentDocument", {
    get() {
      throw new Error("cross-origin");
    },
  });
  return el;
};

describe("activeElementIsEditable", () => {
  test("a text field, a select or a contenteditable is typing; a button or nothing is not", () => {
    expect(activeElementIsEditable(doc({ tagName: "TEXTAREA" }))).toBe(true);
    expect(activeElementIsEditable(doc({ tagName: "INPUT" }))).toBe(true);
    expect(activeElementIsEditable(doc({ tagName: "SELECT" }))).toBe(true);
    expect(activeElementIsEditable(doc({ tagName: "DIV", isContentEditable: true }))).toBe(true);
    expect(activeElementIsEditable(doc({ tagName: "BUTTON" }))).toBe(false);
    expect(activeElementIsEditable(doc({ tagName: "BODY" }))).toBe(false);
    expect(activeElementIsEditable(doc(null))).toBe(false);
  });

  test("the walk goes down through same-origin frames and stops at a foreign one", () => {
    const chat = doc({ tagName: "DIV", isContentEditable: true });
    expect(activeElementIsEditable(doc(frame(doc(frame(chat)))))).toBe(true);
    expect(activeElementIsEditable(doc(foreignFrame()))).toBe(false);
    expect(activeElementIsEditable(doc(frame(null)))).toBe(false);
  });

  test("in a workspace tab the question is the HOST document's", () => {
    // The caret is in the panel's composer, in the host window. The tab's own
    // document has nothing focused — which is what read as "not typing".
    const tabDoc = doc({ tagName: "BODY" });
    const hostTyping = doc({ tagName: "TEXTAREA" });
    expect(activeElementIsEditable(tabDoc)).toBe(false);
    expect(activeElementIsEditable(hostTyping)).toBe(true);
    // The host's active element is this tab's frame: the walk comes back down
    // into the tab — a field of the page's own is typing, the workbench frame
    // (foreign) is not.
    expect(activeElementIsEditable(doc(frame(doc({ tagName: "INPUT" }))))).toBe(true);
    expect(activeElementIsEditable(doc(frame(doc(foreignFrame()))))).toBe(false);
  });
});

describe("canvasHostFocused", () => {
  const on = { visible: true, focused: true };
  const blurred = { visible: true, focused: false };
  const away = { visible: false, focused: false };

  test("on its own page: this document visible and focused, as it always was", () => {
    expect(canvasHostFocused(on, null)).toBe(true);
    expect(canvasHostFocused(blurred, null)).toBe(false);
    expect(canvasHostFocused({ visible: false, focused: true }, null)).toBe(false);
  });

  test("the shown tab is focused while the host window is — wherever the caret sits in it", () => {
    // Caret in the panel's composer: the tab's own document has no focus.
    expect(canvasHostFocused(blurred, { hidden: false, host: on })).toBe(true);
    // Another app took the focus, or the window was minimized.
    expect(canvasHostFocused(blurred, { hidden: false, host: blurred })).toBe(false);
    expect(canvasHostFocused(away, { hidden: false, host: away })).toBe(false);
  });

  test("a hidden tab is never focused, whatever focus its frame was left holding", () => {
    expect(canvasHostFocused(on, { hidden: true, host: on })).toBe(false);
  });
});
