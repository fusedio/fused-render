import { describe, expect, test } from "bun:test";
import { agentName, anyTaskGranted, browserTabLabel, driverView, expertGranted, grantsWith, hostOf, newTabPlan, pollBackoffMs } from "./browser-lib";
import { browserRouteOf, browserTabUrl, isBrowserTabId } from "./routes";

describe("routes", () => {
  test("a tab, the new-tab page, or nothing we know", () => {
    expect(browserRouteOf("/browser/bt_0123456789ab")).toEqual({ kind: "tab", id: "bt_0123456789ab" });
    expect(browserRouteOf("/browser/new")).toEqual({ kind: "new", profile: null });
    expect(browserRouteOf("/browser/new", "?profile=bp_0123456789ab")).toEqual({ kind: "new", profile: "bp_0123456789ab" });
    expect(browserRouteOf("/browser/new", "?profile=../x")).toEqual({ kind: "new", profile: null });
    expect(browserRouteOf("/browser/bt_XYZ")).toEqual({ kind: "unknown" });
    expect(browserRouteOf("/browser/bt_0123456789ab/x")).toEqual({ kind: "unknown" });
    expect(browserRouteOf("/home")).toBeNull();
    expect(browserTabUrl("bt_0123456789ab")).toBe("/browser/bt_0123456789ab");
    expect(isBrowserTabId("bt_0123456789abc")).toBe(false);
  });
});

describe("the tab's label", () => {
  test("the page's title, else its host, else Browser", () => {
    expect(browserTabLabel({ title: " Example Domain ", url: "https://example.com/" })).toBe("Example Domain");
    expect(browserTabLabel({ title: "", url: "https://www.example.com/a" })).toBe("example.com");
    expect(browserTabLabel({ title: "", url: "about:blank" })).toBe("Browser");
    expect(browserTabLabel(null)).toBe("Browser");
    expect(hostOf("not a url")).toBe("");
  });
});

describe("who drives", () => {
  const agent = { kind: "expert" as const, id: "researcher" };
  test("an agent drives, the user took over, or nothing to say", () => {
    expect(driverView({ driver: "agent", agent })).toEqual({ kind: "agent", agent });
    expect(driverView({ driver: "user", agent })).toEqual({ kind: "user", agent });
    expect(driverView({ driver: "user", agent: null })).toBeNull();
    expect(driverView({ driver: "none", agent })).toBeNull();
  });
  test("agents by name", () => {
    expect(agentName(agent, [{ id: "researcher", name: "Researcher" }])).toBe("Researcher");
    expect(agentName(agent, [])).toBe("researcher");
    expect(agentName({ kind: "task", id: "s1" }, [])).toBe("A task");
    expect(agentName({ kind: "task", id: "*" }, [])).toBe("Any task");
  });
});

describe("a new tab's profile", () => {
  const p = (id: string) => ({ id });
  test("the asked one, the only one, the first to make, or a pick", () => {
    expect(newTabPlan([p("bp_a"), p("bp_b")], "bp_b")).toEqual({ kind: "use", profile: "bp_b" });
    expect(newTabPlan([], null)).toEqual({ kind: "make-first" });
    expect(newTabPlan([p("bp_a")], null)).toEqual({ kind: "use", profile: "bp_a" });
    expect(newTabPlan([p("bp_a")], "bp_gone")).toEqual({ kind: "use", profile: "bp_a" });
    expect(newTabPlan([p("bp_a"), p("bp_b")], null)).toEqual({ kind: "pick" });
  });
});

describe("the poll's backoff", () => {
  test("doubles from 1 s up to 15 s", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(pollBackoffMs)).toEqual([0, 1000, 2000, 4000, 8000, 15000, 15000]);
  });
});

describe("grants", () => {
  test("an expert on and off, Any task on and off, other grants kept", () => {
    const one = { kind: "task" as const, id: "sess-1" };
    let g = grantsWith([one], { expert: "researcher", on: true });
    expect(g).toEqual([one, { kind: "expert", id: "researcher" }]);
    expect(grantsWith(g, { expert: "researcher", on: true })).toEqual(g);
    g = grantsWith(g, { anyTask: true });
    expect(anyTaskGranted(g)).toBe(true);
    expect(expertGranted(g, "researcher")).toBe(true);
    g = grantsWith(grantsWith(g, { anyTask: false }), { expert: "researcher", on: false });
    expect(g).toEqual([one]);
  });
});
