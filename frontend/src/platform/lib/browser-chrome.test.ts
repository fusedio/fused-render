import { expect, test } from "bun:test";
import { claimLeft, stateAgain } from "./browser-chrome";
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

test("after a reload each tab is the page it was: same profile, same address, each once", () => {
  const A = "bp_00000000000a";
  const B = "bp_00000000000b";
  const u = "https://example.com/";
  const left = [
    { id: "w1", url: u, profile: A },
    { id: "w2", url: u, profile: B },
    { id: "w3", url: u, profile: A },
    { id: "p1", url: null, profile: A },
  ];
  const { claims, rest } = claimLeft(
    [{ id: "n1", url: u, profile: B }, { id: "n2", url: u, profile: A }, { id: "n3", url: "https://other.test/", profile: A }, { id: "p1", url: null }],
    left,
  );
  expect(claims).toEqual({ n1: "w2", n2: "w1", p1: "p1" });
  expect(rest.map((p) => p.id)).toEqual(["w3"]);
});
