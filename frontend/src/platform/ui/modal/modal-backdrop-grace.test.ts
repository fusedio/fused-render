// The backdrop grace: a press on the scrim in the dialog's first moments is the
// second half of a double-click on whatever opened it, not a dismissal
// (dirty-guard.ts `backdropPressCloses`; Sina, 2026-09-19).
import { describe, expect, test } from "bun:test";
import { BACKDROP_GRACE_MS, backdropPressCloses } from "./dirty-guard";

describe("backdropPressCloses", () => {
  test("a press inside the grace window is ignored", () => {
    expect(backdropPressCloses(1000, 1000)).toBe(false);
    expect(backdropPressCloses(1000, 1000 + 150)).toBe(false);
    expect(backdropPressCloses(1000, 1000 + BACKDROP_GRACE_MS - 1)).toBe(false);
  });

  test("a press at or after the grace window closes", () => {
    expect(backdropPressCloses(1000, 1000 + BACKDROP_GRACE_MS)).toBe(true);
    expect(backdropPressCloses(1000, 1000 + 5000)).toBe(true);
  });

  test("the window outlasts any double-click", () => {
    // macOS's slowest double-click setting is about half a second; a second
    // press inside that is the habit this exists for, never a dismissal.
    expect(BACKDROP_GRACE_MS).toBeGreaterThanOrEqual(500);
    // …and is short enough that a deliberate press-out after reading the
    // dialog still works without the user noticing a dead zone.
    expect(BACKDROP_GRACE_MS).toBeLessThanOrEqual(800);
  });
});
