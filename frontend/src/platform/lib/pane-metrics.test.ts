// The right-hand chat pane's floor (pane-metrics.ts): the band it was set in.
import { describe, expect, it } from "bun:test";
import { SIDE_PANE_MIN_WIDTH } from "./pane-metrics";

describe("the right-hand chat pane's floor", () => {
  it("is the composer row's width, not a round number someone liked", () => {
    // The derivation is in pane-metrics.ts; what is pinned here is the band
    // Akshil set from looking at the pane (380-420) and the fact that it is no
    // longer 220, which was the figure from before the composer row carried
    // three selects.
    expect(SIDE_PANE_MIN_WIDTH).toBeGreaterThanOrEqual(380);
    expect(SIDE_PANE_MIN_WIDTH).toBeLessThanOrEqual(420);
    expect(SIDE_PANE_MIN_WIDTH).not.toBe(220);
  });
});
