import { describe, expect, test } from "bun:test";

import { canvasPagePath, commentThreadFromSearch, nodeAfterBareHop } from "./api";

describe("canvas comment links", () => {
  test("a canvas page path can ask to open a comment thread", () => {
    expect(canvasPagePath("prod", "Wildfire", { comment: "thr_1" })).toBe(
      "/canvases/prod/Wildfire?comment=thr_1",
    );
    expect(canvasPagePath("prod", "Wildfire", { focus: "canvas", comment: "a b" })).toBe(
      "/canvases/prod/Wildfire?focus=canvas&comment=a+b",
    );
    expect(canvasPagePath("prod", "Wildfire")).toBe("/canvases/prod/Wildfire");
  });

  test("the thread is read back from the page's search", () => {
    expect(commentThreadFromSearch("?comment=thr_1&node=x")).toBe("thr_1");
    expect(commentThreadFromSearch("?comment=a+b")).toBe("a b");
    expect(commentThreadFromSearch("?comment=%20")).toBeNull();
    expect(commentThreadFromSearch("?comment=")).toBeNull();
    expect(commentThreadFromSearch("?node=x")).toBeNull();
  });

  test("a comment link keeps the page's node; another bare hop drops it", () => {
    const node = { udfName: "roads", file: "roads.py" };
    expect(nodeAfterBareHop(node, "thr_1")).toBe(node);
    expect(nodeAfterBareHop(null, "thr_1")).toBeNull();
    expect(nodeAfterBareHop(node, null)).toBeNull();
  });
});
