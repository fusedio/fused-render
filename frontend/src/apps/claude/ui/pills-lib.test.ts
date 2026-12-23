import { describe, expect, test } from "bun:test";
import { fadeOf, hasBrowserTools, MAX_HELD, pillsKey, pillsOf, pillsUrl, pillTargetOf, settlePills, type Pill } from "./pills-lib";

const pill = (label: string): Pill => ({ label, icon: "spark", prompt: "do " + label, source: "model" });

describe("suggestion pills (D1780)", () => {
  test("keeps well-formed pills, no repeats, at most five", () => {
    const rows = [pill("A"), { label: 3 }, pill("a"), pill("B"), { label: "C", prompt: "" }, pill("C"), pill("D"), pill("E"), pill("F")];
    expect(pillsOf({ pills: rows }).map((p) => p.label)).toEqual(["A", "B", "C", "D", "E"]);
    expect(pillsOf(null)).toEqual([]);
    expect(pillsOf({ pills: "x" })).toEqual([]);
  });

  test("while held an answer only appends; let go, it replaces", () => {
    const shown = [pill("A"), pill("B")];
    const next = [pill("C"), pill("A"), pill("D")];
    expect(settlePills(shown, next, true).map((p) => p.label)).toEqual(["A", "B", "C", "D"]);
    expect(settlePills(shown, next, false).map((p) => p.label)).toEqual(["C", "A", "D"]);
    const many = Array.from({ length: 12 }, (_, i) => pill("N" + i));
    expect(settlePills(shown, many, true)).toHaveLength(MAX_HELD);
    expect(settlePills(shown, [], true).map((p) => p.label)).toEqual(["A", "B"]);
  });

  test("a page is its profile, site and start mark; a path on the same site is the same page", () => {
    const at = (url: string, site: string | null, start = false) => pillTargetOf({ url, profile: "bp_1", site, start }, false);
    expect(pillsKey(at("https://reddit.com/r/a", "reddit.com"))).toBe(pillsKey(at("https://reddit.com/r/b", "reddit.com")));
    expect(pillsKey(at("https://reddit.com/", "reddit.com"))).not.toBe(pillsKey(at("https://x.com/", "x.com")));
    // A start page asks a new chat's pills, whatever its site.
    expect(at("https://www.google.com/", "google.com", true)?.site).toBeNull();
    expect(pillsKey(null)).toBe("");
    // The site's file arriving after the address does not make a new page.
    expect(pillsKey(at("https://www.reddit.com/r/a", null))).toBe(pillsKey(at("https://reddit.com/r/a", "reddit.com")));
  });

  test("a new chat's home with no web tab asks every profile; a chat with none asks nothing", () => {
    expect(pillTargetOf(null, true)).toEqual({ url: "", profile: null, start: false, site: null });
    expect(pillTargetOf(null, false)).toBeNull();
    expect(pillsUrl({ url: "", profile: null, start: false, site: null }, false)).toBe("/api/browser/pills");
    expect(pillsUrl({ url: "https://a.com/x?q=1", profile: "bp_1", start: true, site: null }, true)).toBe(
      "/api/browser/pills?url=https%3A%2F%2Fa.com%2Fx%3Fq%3D1&profile=bp_1&start=1&live=1",
    );
  });

  test("only agents with the browser tools draw pills (D1765)", () => {
    expect(["claude", "copilot", "cursor", "codex", "gemini", "opencode"].every(hasBrowserTools)).toBe(true);
    expect(hasBrowserTools("something-new")).toBe(false);
  });

  test("only an edge with more beyond it fades", () => {
    expect(fadeOf(0, 300, 300)).toBe("");
    expect(fadeOf(0, 300, 600)).toBe("end");
    expect(fadeOf(150, 300, 600)).toBe("both");
    expect(fadeOf(300, 300, 600)).toBe("start");
  });
});
