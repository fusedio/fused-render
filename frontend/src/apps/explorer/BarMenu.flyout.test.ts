// The kebab flyout's key map (BarMenu's useFlyout). The flyout opens to the
// LEFT, so ← goes into it and → comes back out; Escape closes it alone.
import { describe, expect, test } from "bun:test";

import { flyoutPopupKey, flyoutTriggerKey } from "./BarMenu";

describe("flyoutTriggerKey", () => {
  test("toward the flyout enters it; away closes it; the rest pass", () => {
    for (const k of ["ArrowLeft", "Enter", " "]) expect(flyoutTriggerKey(k)).toBe("enter");
    expect(flyoutTriggerKey("ArrowRight")).toBe("close");
    for (const k of ["ArrowDown", "ArrowUp", "Escape", "Tab", "a"]) expect(flyoutTriggerKey(k)).toBeNull();
  });
});

describe("flyoutPopupKey", () => {
  test("Escape and → close the flyout alone", () => {
    expect(flyoutPopupKey("Escape", 0, 3)).toBe("close");
    expect(flyoutPopupKey("ArrowRight", 1, 3)).toBe("close");
    expect(flyoutPopupKey("Escape", -1, 0)).toBe("close");
  });

  test("arrows wrap; Home/End jump", () => {
    expect(flyoutPopupKey("ArrowDown", 2, 3)).toEqual({ focus: 0 });
    expect(flyoutPopupKey("ArrowDown", -1, 3)).toEqual({ focus: 0 });
    expect(flyoutPopupKey("ArrowUp", 0, 3)).toEqual({ focus: 2 });
    expect(flyoutPopupKey("ArrowUp", -1, 3)).toEqual({ focus: 2 });
    expect(flyoutPopupKey("Home", 2, 3)).toEqual({ focus: 0 });
    expect(flyoutPopupKey("End", 0, 3)).toEqual({ focus: 2 });
  });

  test("nothing to move to, or an unrelated key: pass", () => {
    expect(flyoutPopupKey("ArrowDown", -1, 0)).toBeNull();
    expect(flyoutPopupKey("ArrowLeft", 0, 3)).toBeNull();
    expect(flyoutPopupKey("Enter", 0, 3)).toBeNull();
  });
});
