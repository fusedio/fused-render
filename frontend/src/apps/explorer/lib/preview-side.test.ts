import { describe, expect, it } from "bun:test";
import { writeQueryParam } from "@apps/explorer/lib/preview-side";

// The key its one caller writes is `_snapshot` (lib/snapshot-clear).
describe("writeQueryParam", () => {
  it("appends a new param and leaves the others byte-identical", () => {
    expect(writeQueryParam("stretch=2,1471", "_snapshot", "abc1234")).toBe("stretch=2,1471&_snapshot=abc1234");
    expect(writeQueryParam("", "_snapshot", "abc1234")).toBe("_snapshot=abc1234");
  });

  it("replaces every occurrence of the key", () => {
    expect(writeQueryParam("_snapshot=aaa&a=1&_snapshot=bbb", "_snapshot", "ccc")).toBe(
      "a=1&_snapshot=ccc"
    );
  });

  it("deletes on a null value", () => {
    expect(writeQueryParam("a=1&_snapshot=abc1234&b=2", "_snapshot", null)).toBe("a=1&b=2");
    expect(writeQueryParam("_snapshot=abc1234", "_snapshot", null)).toBe("");
    // A valueless param counts as the key.
    expect(writeQueryParam("a=1&_snapshot", "_snapshot", null)).toBe("a=1");
  });

  it("is not fooled by a key that merely starts the same", () => {
    expect(writeQueryParam("_snapshots=1", "_snapshot", null)).toBe("_snapshots=1");
  });
});
