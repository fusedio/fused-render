import { describe, expect, it } from "bun:test";
import { botDot, botFailed, botStatusWords } from "./bot-status";

describe("bot-status (D1691): one model, one wording", () => {
  it("says each status in the Bots page's words; idle says nothing", () => {
    expect(botStatusWords("running")).toBe("running");
    expect(botStatusWords("waiting")).toBe("waiting for you");
    expect(botStatusWords("paused")).toBe("paused");
    expect(botStatusWords("error")).toBe("error");
    expect(botStatusWords("idle")).toBe("");
    expect(botStatusWords(undefined)).toBe("");
    expect(botStatusWords("odd")).toBe("odd");
  });
  it("an error is blocked (red), never in progress", () => {
    expect(botDot("error", false)).toBe("blocked");
    expect(botDot("running", false)).toBe("progress");
    expect(botDot("paused", false)).toBe(null);
  });
  it("only `error` is the state Retry and Ignore act on (D1699)", () => {
    expect(botFailed("error")).toBe(true);
    for (const st of ["waiting", "running", "paused", "idle", "", null, undefined]) expect(botFailed(st)).toBe(false);
  });
});
