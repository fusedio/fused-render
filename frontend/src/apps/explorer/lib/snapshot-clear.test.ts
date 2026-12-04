// `clearShellSnapshot` is the ONE place every clear-`_snapshot` path routes
// through (Preview.tsx's `backToLive` and its resolve-effect's 404 branch,
// `useSnapshotForFolder`'s own `backToLive` and 404 branch), so every caller is
// covered by construction once this function itself is right.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();
const { setResolvedSnapshot, getResolvedSnapshot } = await import(
  "@platform/lib/snapshot-param"
);
const { clearShellSnapshot } = await import(
  "./snapshot-clear"
);

type FakeLocation = { search: string; pathname: string };
const curLoc = () => (globalThis as unknown as { location: FakeLocation }).location;

describe("clearShellSnapshot", () => {
  const originalLocation = (globalThis as Record<string, unknown>).location;
  const originalHistory = (globalThis as Record<string, unknown>).history;

  beforeEach(() => {
    setResolvedSnapshot(null);
    (globalThis as Record<string, unknown>).location = {
      search: "?_snapshot=abc1234&foo=bar",
      pathname: "/w/myapp/x.py",
    };
    (globalThis as Record<string, unknown>).history = {
      state: null,
      replaceState: (_state: unknown, _title: string, url: string) => {
        const target = curLoc();
        const qIndex = url.indexOf("?");
        target.pathname = qIndex === -1 ? url : url.slice(0, qIndex);
        target.search = qIndex === -1 ? "" : url.slice(qIndex);
      },
    };
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).location = originalLocation;
    (globalThis as Record<string, unknown>).history = originalHistory;
  });

  it("clears the singleton and drops _snapshot from the URL, keeping other params", () => {
    setResolvedSnapshot({ sha: "abc1234", dir: "/x", app_dir: "/w/myapp" });

    clearShellSnapshot();

    expect(getResolvedSnapshot()).toBe(null);
    expect(curLoc().search).toBe("?foo=bar");
  });

  it(
    "ROUND 5 ITEM A: does NOT write the URL (no history.replaceState call) " +
      "when `_snapshot` is already absent — the write is what fires " +
      "fused:urlchange (main.tsx wraps replaceState), and both effect hooks " +
      "that call clearShellSnapshot on their own !isSha early return " +
      "re-run on urlVersion, which that same event bumps. An unconditional " +
      "write here is a same-tick infinite loop on EVERY ordinary page load " +
      "with no `_snapshot` param at all (reproduced as a real " +
      "'history.replaceState more than 100 times per 10 seconds' " +
      "SecurityError and a totally blank explorer).",
    () => {
      (globalThis as Record<string, unknown>).location = {
        search: "?foo=bar",
        pathname: "/w/myapp/x.py",
      };
      let replaceStateCalls = 0;
      (globalThis as Record<string, unknown>).history = {
        state: null,
        replaceState: (_state: unknown, _title: string, url: string) => {
          replaceStateCalls++;
          const target = curLoc();
          const qIndex = url.indexOf("?");
          target.pathname = qIndex === -1 ? url : url.slice(0, qIndex);
          target.search = qIndex === -1 ? "" : url.slice(qIndex);
        },
      };

      clearShellSnapshot();

      expect(replaceStateCalls).toBe(0);
      expect(curLoc().search).toBe("?foo=bar");
    }
  );
});
