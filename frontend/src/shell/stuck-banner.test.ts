// The red task's banner above its composer (D1654): which rows offer it.
import { describe, expect, it } from "bun:test";
import { showsStuckBanner } from "./tasks-lib";

describe("showsStuckBanner", () => {
  it("a run that broke (the Blocked lane) offers it", () => {
    expect(showsStuckBanner({ status: "blocked", blocked_reason: "failed" })).toBe(true);
    // An older server sends no reason: the lane alone says it broke.
    expect(showsStuckBanner({ status: "blocked" })).toBe(true);
  });
  it("a run parked on a card has the card instead", () => {
    expect(showsStuckBanner({ status: "needs_attention", blocked_reason: "permission" })).toBe(false);
    expect(showsStuckBanner({ status: "needs_attention", blocked_reason: "question" })).toBe(false);
  });
  it("the plan's usage limit is not a failure: it comes back by itself", () => {
    expect(showsStuckBanner({ status: "blocked", blocked_reason: "usage_limit" })).toBe(false);
  });
  it("nothing else is red enough", () => {
    for (const status of ["upcoming", "queued", "in_progress", "done", "archived"] as const)
      expect(showsStuckBanner({ status, blocked_reason: "" })).toBe(false);
    // A draft wears `upcoming`; its kind is what says draft.
    expect(showsStuckBanner({ status: "upcoming", kind: "draft" })).toBe(false);
  });
});
