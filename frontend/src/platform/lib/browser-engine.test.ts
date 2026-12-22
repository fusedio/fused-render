import { describe, expect, test } from "bun:test";
import type { ChromiumEngineStatus, EngineDownload } from "./api";
import { engineNote, pollDelay } from "./browser-engine";

const dl = (over: Partial<EngineDownload>): EngineDownload => ({
  state: "idle",
  percent: null,
  error: null,
  offline: false,
  restart: false,
  ...over,
});
const missing = (d?: EngineDownload): ChromiumEngineStatus => ({ state: "missing", cef_version: null, path: null, download: d });

describe("the browser engine fetched in the background (D1762)", () => {
  test("nothing to say without a fetch", () => {
    expect(engineNote(null, "App")).toBeNull();
    expect(engineNote(missing(), "App")).toBeNull();
    expect(engineNote(missing(dl({ state: "idle" })), "App")).toBeNull();
  });

  test("progress, then an honest failure", () => {
    expect(engineNote(missing(dl({ state: "downloading", percent: 41.6 })), "App")?.title).toBe("Getting the browser engine… 42%");
    expect(engineNote(missing(dl({ state: "verifying", percent: 100 })), "App")?.title).toBe("Getting the browser engine… 100%");
    const off = engineNote(missing(dl({ state: "failed", offline: true, error: "no connection" })), "App");
    expect(off).toEqual({ title: "You're offline", line: "The browser engine downloads when you're back online.", action: "retry" });
    const bad = engineNote(missing(dl({ state: "failed", error: "The download was damaged." })), "App");
    expect(bad?.action).toBe("retry");
    expect(bad?.line).toBe("The download was damaged.");
  });

  test("ready but this run is not on it: the restart", () => {
    const ready: ChromiumEngineStatus = { state: "ready", cef_version: "150", path: "/x", source: "store", download: dl({ state: "ready", restart: true }) };
    expect(engineNote(ready, "Fused Render")).toEqual({ title: "The browser engine is ready", line: "Restart Fused Render to use browser tabs.", action: "restart" });
    expect(engineNote({ ...ready, download: dl({ state: "ready" }) }, "App")).toBeNull();
  });

  test("polls while it moves, slowly while offline, never once settled", () => {
    expect(pollDelay(dl({ state: "downloading" }))).toBe(1000);
    expect(pollDelay(dl({ state: "failed", offline: true }))).toBe(15_000);
    expect(pollDelay(dl({ state: "failed" }))).toBeNull();
    expect(pollDelay(dl({ state: "ready" }))).toBeNull();
    expect(pollDelay(undefined)).toBeNull();
  });
});
