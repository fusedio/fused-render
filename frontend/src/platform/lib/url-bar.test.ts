import { describe, expect, test } from "bun:test";
import { addressTarget, furlTarget, isUrl, showUrl } from "./url-bar";

describe("the URL bar", () => {
  test("isUrl: schemes, dotted hosts and localhost are addresses", () => {
    for (const u of ["https://example.com", "chrome://settings", "example.com", "example.com/path?q=1", "localhost", "localhost:3000/x", "a.b:8080"]) expect(isUrl(u)).toBe(true);
  });
  test("isUrl: bare words and phrases go to Google", () => {
    for (const u of ["weather", "best pizza near me", "how to example.com", "foo/bar"]) expect(isUrl(u)).toBe(false);
    expect(furlTarget("best pizza")).toBe("https://www.google.com/search?q=best%20pizza");
    expect(furlTarget("example.com")).toBe("example.com");
  });
  test("showUrl hides blank pages", () => {
    expect(showUrl("about:blank")).toBe("");
    expect(showUrl(undefined)).toBe("");
    expect(showUrl("https://x.y")).toBe("https://x.y");
  });
  test("addressTarget: a full URL to load, or null for blank input", () => {
    expect(addressTarget("example.com")).toBe("https://example.com");
    expect(addressTarget("  example.com/a?b=1 ")).toBe("https://example.com/a?b=1");
    expect(addressTarget("localhost:3000")).toBe("http://localhost:3000");
    expect(addressTarget("http://example.com")).toBe("http://example.com");
    expect(addressTarget("best pizza")).toBe("https://www.google.com/search?q=best%20pizza");
    expect(addressTarget("   ")).toBeNull();
  });
});
