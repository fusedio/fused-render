// App call sites that used to ask `startsWith("/")` and now accept a Windows
// path. Here, not beside the path helpers in platform/lib: platform may not
// import an app (scripts/check-boundaries.mjs), the shell may.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { noteWindowsHost } from "@platform/lib/path-url";
import { pathFromSelParam } from "@apps/explorer/listing/selection";
import { parseMarketplacePath } from "@apps/marketplace/MarketplacePage";

// Module state shared by every test file in the run: start and end each case
// on the POSIX default, whatever a neighbouring suite decoded.
beforeEach(() => noteWindowsHost(false));
afterEach(() => noteWindowsHost(false));

describe("call sites that asked startsWith('/')", () => {
  test("the Marketplace file page accepts a Windows path", () => {
    const at = (path: string) => parseMarketplacePath("/marketplace/file", "?path=" + encodeURIComponent(path));
    expect(at("C:/Users/u/app.fused")).toEqual({ kind: "file", path: "C:/Users/u/app.fused" });
    expect(at("C:\\Users\\u\\app.fused")).toEqual({ kind: "file", path: "C:\\Users\\u\\app.fused" });
    expect(at("/home/u/app.fused")).toEqual({ kind: "file", path: "/home/u/app.fused" });
    expect(at("app.fused")).toEqual({ kind: "unknown" });
  });
  test("?sel= cannot name an absolute Windows path or climb with a backslash", () => {
    noteWindowsHost(true);
    expect(pathFromSelParam("C:/d", "notes.md")).toBe("C:/d/notes.md");
    for (const bad of ["C:\\x", "C:/x", "D:", "\\\\host\\share", "a\\..\\b", "..\\x", "/x", "../x"]) {
      expect(pathFromSelParam("C:/d", bad)).toBeNull();
    }
  });
  test("?sel= on POSIX keeps a backslash or a colon as an ordinary name", () => {
    expect(pathFromSelParam("/d", "a:notes")).toBe("/d/a:notes");
    expect(pathFromSelParam("/d", "we\\ird")).toBe("/d/we\\ird");
    expect(pathFromSelParam("/d", "/x")).toBeNull();
    expect(pathFromSelParam("/d", "../x")).toBeNull();
  });
});
