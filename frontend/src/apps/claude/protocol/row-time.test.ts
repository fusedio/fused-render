import { describe, expect, test } from "bun:test";

import { rowTime } from "./row-time";

describe("rowTime", () => {
  const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo, d, h, mi);
  test("today is just the clock", () => {
    const now = at(2026, 10, 30, 18, 0);
    expect(rowTime(at(2026, 10, 30, 9, 57).getTime() / 1000, now)).toBe("9:57 am");
    expect(rowTime(at(2026, 10, 30, 0, 5).getTime() / 1000, now)).toBe("12:05 am");
    expect(rowTime(at(2026, 10, 30, 13, 0).getTime() / 1000, now)).toBe("1:00 pm");
  });
  test("another day gets a date prefix", () => {
    const now = at(2026, 10, 30, 18, 0);
    expect(rowTime(at(2026, 10, 28, 17, 29).getTime() / 1000, now)).toBe("Nov 28, 5:29 pm");
  });
  test("no clock, no text", () => {
    expect(rowTime(undefined)).toBe("");
    expect(rowTime(0)).toBe("");
  });
});
