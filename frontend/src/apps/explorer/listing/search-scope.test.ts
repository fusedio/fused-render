import { describe, expect, test } from "bun:test";
import { globalScopeLabel, scopeSwitchOffered, searchRoot } from "@apps/explorer/listing/search-scope";

describe("search scope", () => {
  test("global searches from home, folder from the folder", () => {
    expect(searchRoot("/home/a/proj", "/home/a", "global")).toBe("/home/a");
    expect(searchRoot("/home/a/proj", "/home/a", "folder")).toBe("/home/a/proj");
    expect(searchRoot("/home/a/proj", undefined, "global")).toBe("/home/a/proj");
  });
  test("remote locations and home itself get no switch", () => {
    expect(scopeSwitchOffered("/home/a/proj", "/home/a")).toBe(true);
    expect(scopeSwitchOffered("/home/a", "/home/a")).toBe(false);
    expect(scopeSwitchOffered("/home/a/", "/home/a")).toBe(false);
    expect(scopeSwitchOffered("s3://bucket/x", "/home/a")).toBe(false);
    expect(scopeSwitchOffered("/home/a/proj", undefined)).toBe(false);
  });
  test("label follows the platform", () => {
    expect(globalScopeLabel(true)).toBe("This Mac");
    expect(globalScopeLabel(false)).toBe("This computer");
  });
});
