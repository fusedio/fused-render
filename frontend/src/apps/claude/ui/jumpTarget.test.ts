import { describe, expect, test } from "bun:test";

import { downShown, downToMsg, extraWakeCount, landingSide, markWakeSeen, sideOf, unseenWake, upShown, wakeBeatsTarget } from "./jumpTarget";

const port = (scrollTop: number) => ({ clientHeight: 500, scrollHeight: 3000, scrollTop });

describe("two buttons, one direction each", () => {
  test("↑ once your message's top has scrolled off, not before", () => {
    expect(upShown(-300)).toBe(true);
    expect(upShown(-10)).toBe(false);
    expect(upShown(40)).toBe(false);
    expect(upShown(900)).toBe(false);
    expect(upShown(null)).toBe(false);
  });
  test("↓ away from the end, not at it", () => {
    expect(downShown(port(0))).toBe(true);
    expect(downShown(port(1500))).toBe(true);
    expect(downShown(port(2450))).toBe(false);
    expect(downShown(port(2500))).toBe(false);
  });
  test("↓ goes to your message while it is below you, else the end", () => {
    expect(downToMsg(900, port(0))).toBe(true);
    expect(downToMsg(300, port(0))).toBe(false);
    expect(downToMsg(-300, port(1500))).toBe(false);
    expect(downToMsg(null, port(0))).toBe(false);
    // Cannot scroll further toward it: at the end, nothing to do.
    expect(downToMsg(900, port(2500))).toBe(false);
  });
});

describe("the pill goes on the side its target is", () => {
  test("above, below, or on screen", () => {
    expect(sideOf(-200, -150, 500)).toBe("above");
    expect(sideOf(700, 750, 500)).toBe("below");
    expect(sideOf(100, 130, 500)).toBe("on");
    expect(sideOf(-200, 40, 500)).toBe("on");
  });
});

describe("a pill for a target partly on screen points where the click lands", () => {
  test("its top above the view is up, otherwise down", () => {
    expect(landingSide(-1000)).toBe("above");
    expect(landingSide(0)).toBe("below");
    expect(landingSide(300)).toBe("below");
  });
});

describe("wake rules: which later reply the pill lands on", () => {
  // Boxes are relative to the port's top; the port is 500 tall.
  const rule = (key: string, top: number) => ({ key, top, bottom: top + 20 });
  const H = 500;

  test("opening: every rule already in the log counts as seen", () => {
    const seen = new Set<string>();
    markWakeSeen([rule("a:2", 900), rule("b:1", 2000)], seen, { height: H, atEnd: false, first: true });
    expect([...seen]).toEqual(["a:2", "b:1"]);
    expect(unseenWake([rule("a:2", 900), rule("b:1", 2000)], seen, H)).toBeNull();
  });
  test("a rule that crosses the port is seen; one below it is not", () => {
    const seen = new Set<string>();
    markWakeSeen([rule("a:2", 100), rule("b:1", 900)], seen, { height: H, atEnd: false, first: false });
    expect([...seen]).toEqual(["a:2"]);
  });
  test("at the end, rules at or above the port are seen at once", () => {
    const seen = new Set<string>();
    markWakeSeen([rule("a:2", -800), rule("b:1", 300)], seen, { height: H, atEnd: true, first: false });
    expect([...seen].sort()).toEqual(["a:2", "b:1"]);
  });
  test("not at the end, a rule above the port is not marked seen", () => {
    const seen = new Set<string>();
    markWakeSeen([rule("a:2", -800)], seen, { height: H, atEnd: false, first: false });
    expect(seen.size).toBe(0);
  });
  test("the first unseen rule below the view is the target, with the unseen count", () => {
    const seen = new Set(["a:2"]);
    const r = unseenWake([rule("a:2", 900), rule("b:1", 1200), rule("c:4", 2000)], seen, H);
    expect(r).toMatchObject({ key: "b:1", count: 2, top: 1200 });
  });
  test("an unseen rule above the view never blocks one below", () => {
    const r = unseenWake([rule("a:2", -900), rule("b:1", 1200)], new Set(), H);
    expect(r).toMatchObject({ key: "b:1", count: 1, top: 1200 });
  });
  test("no pill when the first unseen rule is above or on screen", () => {
    expect(unseenWake([rule("a:2", -900)], new Set(), H)).toBeNull();
    expect(unseenWake([rule("a:2", 200)], new Set(), H)).toBeNull();
  });
  test("an unread turn above the rule keeps the target; a rule above it takes over", () => {
    expect(wakeBeatsTarget(800, 1200)).toBe(false);
    expect(wakeBeatsTarget(null, 1200)).toBe(true);
    expect(wakeBeatsTarget(1500, 1200)).toBe(true);
  });
});

describe("extraWakeCount: wake replies the turn count cannot see", () => {
  const H = 500;
  const rule = (key: string, top: number, o: { lead?: boolean; turn?: number } = {}) => ({ key, top, bottom: top + 20, ...o });
  const none = new Set<number>();

  test("one unread turn [answer, wake, later reply]: the turn counts 1, the wake adds 1", () => {
    const turnBased = 1;
    expect(turnBased + extraWakeCount([rule("a:1", 900, { turn: 0 })], new Set(), H, new Set([0]))).toBe(2);
  });
  test("a wake that starts an unread turn is that turn, so it adds 0", () => {
    expect(extraWakeCount([rule("a:0", 900, { lead: true, turn: 0 })], new Set(), H, new Set([0]))).toBe(0);
  });
  test("a lead wake in a turn the turn count did not take adds 1", () => {
    expect(extraWakeCount([rule("a:0", 900, { lead: true, turn: 0 })], new Set(), H, none)).toBe(1);
    expect(extraWakeCount([rule("a:0", 900, { lead: true, turn: 1 })], new Set(), H, new Set([0]))).toBe(1);
  });
  test("seen rules and rules at or above the view add 0", () => {
    expect(extraWakeCount([rule("a:1", 900)], new Set(["a:1"]), H, none)).toBe(0);
    expect(extraWakeCount([rule("a:1", -900), rule("b:1", 200)], new Set(), H, none)).toBe(0);
  });
});
