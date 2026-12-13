import { describe, expect, test } from "bun:test";
import { botDot } from "./BotDot";

// D1639: one rule for the dot on every bot icon.
describe("the dot a bot's icon wears", () => {
  test("in progress: the blinking yellow one, unread or not", () => {
    expect(botDot("running", false)).toBe("progress");
    expect(botDot("running", true)).toBe("progress");
  });

  test("blocked: red, for a bot waiting on the reader or stopped on an error", () => {
    expect(botDot("waiting", false)).toBe("blocked");
    expect(botDot("waiting", true)).toBe("blocked");
    expect(botDot("error", false)).toBe("blocked");
    expect(botDot("idle", false, true)).toBe("blocked");
  });

  test("done with something unread: green", () => {
    expect(botDot("idle", true)).toBe("unread");
    expect(botDot("paused", true)).toBe("unread");
  });

  test("done and read: no dot", () => {
    expect(botDot("idle", false)).toBeNull();
    expect(botDot("paused", false)).toBeNull();
    expect(botDot(undefined, false)).toBeNull();
  });
});
