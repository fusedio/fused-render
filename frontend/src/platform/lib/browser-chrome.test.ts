import { expect, test } from "bun:test";
import { claimLeft, endedMarks, pagesNobodyWaitsFor, stateAgain } from "./browser-chrome";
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

test("a page left for a tab that was closed ends; one for each tab still waiting stays", () => {
  const u = "https://example.com/";
  const page = (id: string, url: string, profile: string | null = null) => ({ id, url, profile });
  const left = [page("a", u), page("b", u), page("c", "https://other.test/")];
  expect(pagesNobodyWaitsFor(left, [{ url: u, profile: null }]).map((p) => p.id)).toEqual(["b", "c"]);
  expect(pagesNobodyWaitsFor(left, [])).toHaveLength(3);
  expect(pagesNobodyWaitsFor(left, left.map((p) => ({ url: p.url, profile: p.profile })))).toEqual([]);
});

test("a new popup never takes the page another tab left on the same address", () => {
  const u = "https://example.com/";
  const left = [{ id: "p7", url: u, profile: null }];
  expect(claimLeft([{ id: "p8", url: u }], left)).toEqual({ claims: {}, rest: left });
  expect(claimLeft([{ id: "w1", url: u }], left).claims).toEqual({ w1: "p7" });
});
