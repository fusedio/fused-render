import { describe, expect, test } from "bun:test";
import { openPlusDoor, registerPlusDoor } from "./plus-card-store";

describe("the + door from off the rail", () => {
  test("no rail stands: nothing opens, the caller is told", () => {
    expect(openPlusDoor()).toBe(false);
  });

  test("the newest rail's door answers, and the one before it once that goes", () => {
    const calls: string[] = [];
    const a = {};
    const b = {};
    const offA = registerPlusDoor(a, () => (calls.push("a"), true));
    const offB = registerPlusDoor(b, () => (calls.push("b"), true));
    expect(openPlusDoor()).toBe(true);
    offB();
    expect(openPlusDoor()).toBe(true);
    offA();
    expect(calls).toEqual(["b", "a"]);
  });

  test("a rail registering again replaces its own door", () => {
    const calls: string[] = [];
    const a = {};
    registerPlusDoor(a, () => (calls.push("one"), true));
    const off = registerPlusDoor(a, () => (calls.push("two"), true));
    openPlusDoor();
    off();
    expect(calls).toEqual(["two"]);
    expect(openPlusDoor()).toBe(false);
  });

  test("a rail that refuses the press says so: the caller opens its own form", () => {
    const off = registerPlusDoor({}, () => false);
    expect(openPlusDoor()).toBe(false);
    off();
  });
});
