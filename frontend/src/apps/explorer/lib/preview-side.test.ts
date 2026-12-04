import { describe, expect, it } from "bun:test";
import { writeQueryParam } from "@apps/explorer/lib/preview-side";

describe("writeQueryParam", () => {
  it("appends a new param and leaves the others byte-identical", () => {
    expect(writeQueryParam("stretch=2,1471", "_side", "git")).toBe("stretch=2,1471&_side=git");
    expect(writeQueryParam("", "_side", "off")).toBe("_side=off");
  });

  it("replaces every occurrence of the key", () => {
    expect(writeQueryParam("_side=off&a=1&_side=git", "_side", "claude")).toBe(
      "a=1&_side=claude"
    );
  });

  it("deletes on a null value", () => {
    expect(writeQueryParam("a=1&_side=git&b=2", "_side", null)).toBe("a=1&b=2");
    expect(writeQueryParam("_side=git", "_side", null)).toBe("");
    // A valueless param counts as the key.
    expect(writeQueryParam("a=1&_side", "_side", null)).toBe("a=1");
  });

  it("is not fooled by a key that merely starts the same", () => {
    expect(writeQueryParam("_sidebar=1", "_side", null)).toBe("_sidebar=1");
  });
});
