import { describe, expect, test } from "bun:test";
import { requestSearchFocus, subscribeSearchFocusRequest } from "@apps/explorer/listing/search-focus";

describe("requestSearchFocus", () => {
  test("a seed reaches listeners verbatim, under-home contraction included", () => {
    const seeds: string[] = [];
    const off = subscribeSearchFocusRequest((seed) => seeds.push(seed));
    try {
      requestSearchFocus("~/Downloads");
      expect(seeds).toEqual(["~/Downloads"]);
    } finally {
      off();
    }
  });

  test("an unsubscribed listener is not notified", () => {
    const seeds: string[] = [];
    const off = subscribeSearchFocusRequest((seed) => seeds.push(seed));
    off();
    requestSearchFocus("~/Work");
    expect(seeds).toEqual([]);
  });
});
