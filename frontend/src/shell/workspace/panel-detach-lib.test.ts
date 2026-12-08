import { describe, expect, it } from "bun:test";
import {
  MOVE_THRESHOLD_PX,
  PANEL_HEAD_SELECTOR,
  detachGrab,
  detachHeadPress,
  detachPos,
  detachSize,
  detachTaskKey,
  pastThreshold,
} from "./panel-detach-lib";
import { MOVE_CONTROL_SELECTOR } from "@shell/claude-rail/rail-move-lib";

/** A press target whose `closest` answers for the selectors it matches. */
function at(matches: string[]): { closest(sel: string): unknown } {
  return { closest: (sel: string) => (matches.includes(sel) ? {} : null) };
}

describe("detachHeadPress", () => {
  it("grabs on the head's first row, never on a control or off the head", () => {
    expect(detachHeadPress(at([PANEL_HEAD_SELECTOR]))).toBe(true);
    expect(detachHeadPress(at([PANEL_HEAD_SELECTOR, MOVE_CONTROL_SELECTOR]))).toBe(false);
    expect(detachHeadPress(at([]))).toBe(false);
    expect(detachHeadPress(null)).toBe(false);
  });
});

describe("pastThreshold", () => {
  it("is the rail cards' own threshold", () => {
    expect(MOVE_THRESHOLD_PX).toBe(4);
    expect(pastThreshold(3, 0)).toBe(false);
    expect(pastThreshold(4, 0)).toBe(true);
    expect(pastThreshold(3, 3)).toBe(true);
  });
});

describe("detachTaskKey", () => {
  const rows = [
    { key: "k1", session_id: "s1", status: "done" },
    { key: "k2", session_id: "s2", status: "archived" },
  ];
  it("is the pulse key of a started chat", () => {
    expect(detachTaskKey("s1", null, rows)).toBe("k1");
  });
  it("is null for the Claude home, a queued chat, an archived or unlisted task", () => {
    expect(detachTaskKey(null, null, rows)).toBeNull();
    expect(detachTaskKey("s1", "entry-1", rows)).toBeNull();
    expect(detachTaskKey("s2", null, rows)).toBeNull();
    expect(detachTaskKey("s9", null, rows)).toBeNull();
  });
});

describe("detachSize", () => {
  const view = { width: 1440, height: 900 };
  it("is the panel's size the first time", () => {
    expect(detachSize(null, { width: 520.4, height: 860 }, view)).toEqual({ width: 520, height: 860 });
  });
  it("is the remembered size after that", () => {
    expect(detachSize({ width: 400, height: 600 }, { width: 520, height: 860 }, view)).toEqual({ width: 400, height: 600 });
  });
  it("never leaves the viewport", () => {
    expect(detachSize({ width: 600, height: 1200 }, { width: 520, height: 860 }, view)).toEqual({ width: 600, height: 900 });
  });
  it("keeps a card's own width bounds, however wide the panel", () => {
    expect(detachSize(null, { width: 2000, height: 860 }, view)).toEqual({ width: 722, height: 860 });
    expect(detachSize(null, { width: 200, height: 100 }, view)).toEqual({ width: 360, height: 240 });
  });
});

describe("detachGrab", () => {
  const panel = { left: 900, top: 40, width: 500, height: 800 };
  it("keeps the press's spot on the head, its x in proportion", () => {
    expect(detachGrab({ x: 1150, y: 60 }, panel, { width: 500, height: 800 })).toEqual({ x: 250, y: 20 });
    expect(detachGrab({ x: 1150, y: 60 }, panel, { width: 300, height: 600 })).toEqual({ x: 150, y: 20 });
  });
  it("stays inside the window", () => {
    expect(detachGrab({ x: 2000, y: 2000 }, panel, { width: 300, height: 600 })).toEqual({ x: 300, y: 600 });
    expect(detachGrab({ x: 0, y: 0 }, panel, { width: 300, height: 600 })).toEqual({ x: 0, y: 0 });
  });
});

describe("detachPos", () => {
  const view = { width: 1440, height: 900 };
  const size = { width: 400, height: 600 };
  it("puts the grab under the pointer", () => {
    expect(detachPos({ x: 700, y: 300 }, { x: 200, y: 20 }, size, view)).toEqual({ left: 500, top: 280 });
  });
  it("keeps the window fully inside the viewport", () => {
    expect(detachPos({ x: 1430, y: 890 }, { x: 10, y: 10 }, size, view)).toEqual({ left: 1040, top: 300 });
    expect(detachPos({ x: 5, y: 5 }, { x: 200, y: 20 }, size, view)).toEqual({ left: 0, top: 0 });
  });
});
