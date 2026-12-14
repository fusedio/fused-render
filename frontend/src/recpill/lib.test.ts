import { describe, expect, test } from "bun:test";
import { BAR_COUNT, BAR_REST, bars, combineStates, formatElapsed, groupByApp, iconFor, MAX_ICONS, shapeLevel, smoothLevel, visibleApps } from "./lib";

describe("bars", () => {
  test("silence rests as five 2px dots of a 24px max", () => {
    const r = bars(0);
    expect(r).toEqual(BAR_REST);
    expect(r).toHaveLength(BAR_COUNT);
    r.forEach((w) => expect(w).toBeCloseTo(2 / 24));
  });
  test("normal speech brings the middle bar to full width", () => {
    const b = bars(0.6);
    expect(b[2]).toBeCloseTo(1);
    expect(b[2]).toBeGreaterThan(b[0]);
    expect(b[0]).toBeLessThan(1);
  });
  test("pause rests regardless of level", () => {
    expect(bars(1, true)).toEqual(BAR_REST);
  });
  test("widths grow monotonically with level, never shrink below rest, and the middle leads", () => {
    let prev = bars(0);
    for (const lv of [0.1, 0.3, 0.5, 0.8, 1]) {
      const b = bars(lv);
      b.forEach((w, i) => { expect(w).toBeGreaterThanOrEqual(prev[i]); expect(w).toBeGreaterThanOrEqual(BAR_REST[i]); expect(w).toBeLessThanOrEqual(1); });
      prev = b;
    }
    const loud = bars(1);
    expect(loud[2]).toBeCloseTo(1);
    expect(loud[2]).toBeGreaterThanOrEqual(loud[0]);
    expect(loud[2]).toBeGreaterThanOrEqual(loud[4]);
  });
  test("garbage and out-of-range levels clamp", () => {
    expect(bars(NaN)).toEqual(bars(0));
    expect(bars(-3)).toEqual(bars(0));
    expect(bars(Infinity)).toEqual(bars(0));
    expect(bars(5)).toEqual(bars(1));
  });
});

describe("shapeLevel", () => {
  test("sqrt curve lifts quiet speech and clamps", () => {
    expect(shapeLevel(0.1)).toBeCloseTo(0.316, 2);
    expect(shapeLevel(0.3)).toBeCloseTo(0.548, 2);
    expect(shapeLevel(NaN)).toBe(0);
    expect(shapeLevel(-1)).toBe(0);
    expect(shapeLevel(9)).toBe(1);
  });
});

describe("smoothLevel", () => {
  test("fast attack, slow release", () => {
    expect(smoothLevel(0.8, 0.2)).toBe(0.8);
    expect(smoothLevel(0, 1)).toBeCloseTo(0.85);
    expect(smoothLevel(0.9, 0.5)).toBe(0.9);
  });
});

describe("formatElapsed", () => {
  test("minutes, hours, garbage", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(65.9)).toBe("1:05");
    expect(formatElapsed(3600)).toBe("1:00:00");
    expect(formatElapsed(3725)).toBe("1:02:05");
    expect(formatElapsed(-4)).toBe("0:00");
    expect(formatElapsed(NaN)).toBe("0:00");
  });
});

describe("iconFor", () => {
  test("the app's icon wins, else the home card", () => {
    expect(iconFor({ icon: "/x.svg" })).toEqual({ kind: "app", src: "/x.svg", scale: "100%" });
    expect(iconFor({ icon: null }).scale).toBe("113.7%");
  });
});

const pi = (id: string) => ({ id, name: id, app: "", icon: null, canPause: true, mode: "audio" });

const pa = (id: string, app: string) => ({ ...pi(id), app });
const ids = (gs: { ids: string[] }[]) => gs.map((g) => g.ids);

describe("groupByApp", () => {
  test("two captures of one app become one group with both ids; the newest supplies the info", () => {
    const g = groupByApp([pa("a1", "/apps/a"), pa("a2", "/apps/a")]);
    expect(g).toHaveLength(1);
    expect(g[0].key).toBe("/apps/a");
    expect(g[0].ids).toEqual(["a2", "a1"]);
    expect(g[0].info.id).toBe("a2");
  });
  test("captures with no app are never merged; they key by id", () => {
    const g = groupByApp([pi("x"), pi("y")]);
    expect(ids(g)).toEqual([["y"], ["x"]]);
    expect(g.map((x) => x.key)).toEqual(["y", "x"]);
  });
  test("groups order newest-first by each group's newest capture", () => {
    const g = groupByApp([pa("a1", "/a"), pa("b1", "/b"), pa("a2", "/a")]);
    expect(ids(g)).toEqual([["a2", "a1"], ["b1"]]);
  });
});

describe("visibleApps", () => {
  const g = (...s: string[]) => groupByApp(s.map(pi));
  test("up to MAX_ICONS show all, newest first", () => {
    expect(visibleApps(g("a")).extra).toBe(0);
    expect(visibleApps(g("a", "b", "c")).shown.map((x) => x.info.id)).toEqual(["c", "b", "a"]);
    expect(visibleApps(g("a", "b", "c")).extra).toBe(0);
  });
  test("over MAX_ICONS the last slot becomes a +N chip", () => {
    const r4 = visibleApps(g("a", "b", "c", "d"));
    expect(r4.shown.map((x) => x.info.id)).toEqual(["d", "c"]);
    expect(r4.extra).toBe(2);
    expect(r4.hidden.map((x) => x.info.id)).toEqual(["b", "a"]);
    const r6 = visibleApps(g("a", "b", "c", "d", "e", "f"));
    expect(r6.extra).toBe(4);
    expect(MAX_ICONS).toBe(3);
  });
  test("the chip counts groups, not captures", () => {
    const six = [pa("a1", "/a"), pa("a2", "/a"), pa("b1", "/b"), pa("b2", "/b"), pa("c1", "/c"), pa("c2", "/c")];
    const r = visibleApps(groupByApp(six));
    expect(r.shown).toHaveLength(3);
    expect(r.extra).toBe(0);
  });
});

describe("combineStates", () => {
  const m = (o: Record<string, { level?: number; paused?: boolean; seconds?: number }>) => new Map(Object.entries(o));
  test("level is the max over non-paused states", () => {
    expect(combineStates(["a", "b", "c"], m({ a: { level: 0.2, seconds: 3 }, b: { level: 0.7, paused: true, seconds: 9 }, c: { level: 0.5, seconds: 1 } })))
      .toEqual({ level: 0.5, paused: false, seconds: 9 });
  });
  test("all paused", () => {
    expect(combineStates(["a", "b"], m({ a: { level: 0.4, paused: true, seconds: 2 }, b: { paused: true, seconds: 5 } })))
      .toEqual({ level: 0, paused: true, seconds: 5 });
  });
  test("a recording with no state yet counts as live", () => {
    expect(combineStates(["a", "b"], m({ a: { paused: true } })).paused).toBe(false);
    expect(combineStates(["a", "b"], m({})).paused).toBe(false);
    expect(combineStates(["a", "b"], m({ b: { level: 0.3 } })).level).toBe(0.3);
  });
  test("empty", () => {
    expect(combineStates([], m({}))).toEqual({ level: 0, paused: false, seconds: 0 });
  });
  test("states of removed ids are ignored", () => {
    expect(combineStates(["a"], m({ a: { level: 0.1 }, z: { level: 0.9 } })).level).toBe(0.1);
  });
});
