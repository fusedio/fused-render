import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, describe, expect, test } from "bun:test";
import {
  callBreakoutsOf,
  callIdFromHref,
  closeCallBreakout,
  getCallBreakouts,
  openCallBreakout,
  openCallBreakoutsFor,
  resetCallBreakouts,
  stepCallBreakout,
  subscribeCallBreakouts,
} from "./call-breakouts";

afterEach(() => resetCallBreakouts());

const A = { session: "s-a", file: "/w/a" };
const B = { session: "s-b", file: "/w/b" };

describe("call breakout windows (D1800)", () => {
  test("open, raise the same set instead of a second window, close", () => {
    let told = 0;
    const off = subscribeCallBreakouts(() => (told += 1));
    const id = openCallBreakout({ items: [A], index: 0 });
    const other = openCallBreakout({ items: [B] });
    expect(getCallBreakouts().map((w) => w.id)).toEqual([id, other]);
    // Same breakout again: the same window, now on top, with the new handoff.
    const handoff = () => undefined;
    expect(openCallBreakout({ items: [A], handoff })).toBe(id);
    expect(getCallBreakouts().map((w) => w.id)).toEqual([other, id]);
    expect(getCallBreakouts()[1].handoff).toBe(handoff);
    closeCallBreakout(id);
    expect(getCallBreakouts().map((w) => w.id)).toEqual([other]);
    expect(told).toBe(4);
    off();
  });

  test("nothing valid opens nothing; the pager clamps", () => {
    expect(openCallBreakout({ items: [{ session: "", file: "/w" }] })).toBe("");
    const id = openCallBreakout({ items: [A, B], index: 9 });
    expect(getCallBreakouts()[0].index).toBe(1);
    stepCallBreakout(id, 1);
    expect(getCallBreakouts()[0].index).toBe(1);
    stepCallBreakout(id, -1);
    expect(getCallBreakouts()[0].index).toBe(0);
    stepCallBreakout(id, -1);
    expect(getCallBreakouts()[0].index).toBe(0);
  });
});

describe("the call-end line's link (D1800)", () => {
  test("only the call-breakouts href names a call", () => {
    expect(callIdFromHref("fused:call-breakouts/call%2F42")).toBe("call/42");
    expect(callIdFromHref("fused:call-breakouts/")).toBe(null);
    expect(callIdFromHref("https://x.y/fused:call-breakouts/1")).toBe(null);
    expect(callIdFromHref(null)).toBe(null);
  });

  test("the list is checked; Open fetches it and opens one window with every breakout", async () => {
    expect(callBreakoutsOf({ breakouts: [A, { session: "x" }, null, B] })).toEqual([A, B]);
    expect(callBreakoutsOf(null)).toEqual([]);
    const urls: string[] = [];
    const ok = await openCallBreakoutsFor("c 1", {}, (u) => (urls.push(u), Promise.resolve({ breakouts: [A, B] })));
    expect(ok).toBe(true);
    expect(urls).toEqual(["/api/browser/call-breakouts?call=c%201"]);
    expect(getCallBreakouts()[0].items).toEqual([A, B]);
    expect(await openCallBreakoutsFor("c", {}, () => Promise.resolve({ breakouts: [] }))).toBe(false);
    expect(await openCallBreakoutsFor("c", {}, () => Promise.reject(new Error("x")))).toBe(false);
    expect(getCallBreakouts().length).toBe(1);
  });
});
