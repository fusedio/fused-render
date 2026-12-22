import { expect, test } from "bun:test";
import { stateAgain } from "./browser-chrome";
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
