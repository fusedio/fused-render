// The dirty guard's rules (dirty-guard.ts): first close attempt arms, the next
// one discards (QA, 2026-08-18).
import { describe, expect, test } from "bun:test";
import { decideClose, isDisarmingInteraction } from "./dirty-guard";

// The guard's RULES (dirty-guard.ts). Nothing below touches the clock, because
// the fix is precisely that the guard no longer consults one.
describe("the discard latch", () => {
  test("a first press on a dirty form arms instead of closing", () => {
    expect(decideClose({ busy: false, dirty: true, armed: false })).toBe("arm");
  });

  test("the next press discards — however long the user took over it", () => {
    // THE DEFECT THIS FIXES. The old guard disarmed on a 2s timer, so a press
    // arriving later than that re-armed and the modal never closed: QA measured
    // presses at 2.6s, 5.2s, 7.8s and 10.4s all leaving the dialog open. The
    // decision takes no elapsed time at all now, so there is no interval — long
    // or short — at which a second press fails to close.
    expect(decideClose({ busy: false, dirty: true, armed: true })).toBe("close");
  });

  test("a clean form closes on the first press", () => {
    expect(decideClose({ busy: false, dirty: false, armed: false })).toBe("close");
  });

  test("busy blocks the close outright, armed or not", () => {
    // `busy` outranks the guard: an action is running that must not be abandoned.
    expect(decideClose({ busy: true, dirty: true, armed: false })).toBe("block");
    expect(decideClose({ busy: true, dirty: true, armed: true })).toBe("block");
    expect(decideClose({ busy: true, dirty: false, armed: false })).toBe("block");
  });
});

describe("what disarms the guard", () => {
  test("going back to the form disarms it", () => {
    // Typing, or a pointer press on something that is not the ✕. This is the
    // user answering the question the other way — after it, the next ✕ press
    // arms again rather than discarding.
    expect(isDisarmingInteraction("a", false)).toBe(true);
    expect(isDisarmingInteraction(null, false)).toBe(true);
  });

  test("pressing the ✕ again does not disarm it", () => {
    // pointerdown on the ✕ arrives BEFORE its click. If that disarmed, the
    // second press would re-arm and we would be back in the same loop.
    expect(isDisarmingInteraction(null, true)).toBe(false);
    expect(isDisarmingInteraction("Enter", true)).toBe(false);
  });

  test("Escape does not disarm — it IS the second press", () => {
    expect(isDisarmingInteraction("Escape", false)).toBe(false);
  });

  test("tabbing back to the ✕ does not disarm en route", () => {
    // A keyboard user arms with Esc, then Tabs to the ✕ to press it. Treating
    // that navigation as "still editing" would make the keyboard path loop the
    // way the timer used to.
    expect(isDisarmingInteraction("Tab", false)).toBe(false);
    expect(isDisarmingInteraction("Shift", false)).toBe(false);
  });
});
