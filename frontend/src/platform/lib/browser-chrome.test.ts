import { expect, test } from "bun:test";
import { endedMarks, stateAgain } from "./browser-chrome";
import type { BrowserSyncView } from "./browser-native";

const view = (id: string, url: string | null): BrowserSyncView => ({ id, url, rect: null, holes: [], block: false, dim: null });

test("a new connection makes each tab again where it was, not where it opened", () => {
  const last = new Map([["w1", "https://example.com/deep"]]);
  expect(stateAgain([view("w1", "https://example.com/"), view("w2", "https://other.test/"), view("w3", null)], last).map((v) => v.url)).toEqual([
    "https://example.com/deep",
    "https://other.test/",
    null,
  ]);
});

test("a dropped connection takes every mark off: nothing listens or captures behind it", () => {
  expect(endedMarks(["w1", "p2"]).map((e) => [e.type, "id" in e && e.id])).toEqual([
    ["listen", "w1"], ["capture", "w1"], ["drive", "w1"],
    ["listen", "p2"], ["capture", "p2"], ["drive", "p2"],
  ]);
  expect(endedMarks(["w1"])[0]).toMatchObject({ state: "off" });
  expect(endedMarks(["w1"])[1]).toMatchObject({ camera: false, microphone: false });
});
