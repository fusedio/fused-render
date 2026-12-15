import { describe, expect, test } from "bun:test";
import {
  agentName,
  anyTaskGranted,
  browserTabLabel,
  CLAIM_ANY_EXTRA_MS,
  CLAIM_FOCUSED_MS,
  claimPlans,
  driverView,
  everyExpertGranted,
  expertGranted,
  grantsWith,
  hostOf,
  loadErrorLine,
  newTabPlan,
  pollBackoffMs,
  PROFILE_GONE_REASON,
  reopenPlan,
  tabsOpenLine,
  type ClaimContext,
} from "./browser-lib";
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
  const task = { kind: "task" as const, id: "sess-1" };
  test("every driver with every agent: Take over while an agent drives, Hand back whenever the user does", () => {
    // driver "agent"
    expect(driverView({ driver: "agent", agent })).toEqual({ kind: "agent", agent });
    expect(driverView({ driver: "agent", agent: task })).toEqual({ kind: "agent", agent: task });
    expect(driverView({ driver: "agent", agent: null })).toEqual({ kind: "agent", agent: null });
    // driver "user": the agent stays named after a take-over; Hand back is offered with or without one
    expect(driverView({ driver: "user", agent })).toEqual({ kind: "user", agent });
    expect(driverView({ driver: "user", agent: task })).toEqual({ kind: "user", agent: task });
    expect(driverView({ driver: "user", agent: null })).toEqual({ kind: "user", agent: null });
    // driver "none": nothing to say, whoever drove last
    expect(driverView({ driver: "none", agent })).toBeNull();
    expect(driverView({ driver: "none", agent: task })).toBeNull();
    expect(driverView({ driver: "none", agent: null })).toBeNull();
    expect(driverView(null)).toBeNull();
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

describe("a profile's open tabs", () => {
  test("none, one, several", () => {
    expect(tabsOpenLine(0)).toBe("No tabs open");
    expect(tabsOpenLine(1)).toBe("1 tab open");
    expect(tabsOpenLine(3)).toBe("3 tabs open");
  });
});

describe("a load that failed", () => {
  test("the page's host and the reason; nothing once cleared", () => {
    expect(loadErrorLine({ url: "https://www.example.com/a/b?c=1", error: "Name not resolved" })).toBe("example.com did not load: Name not resolved");
    expect(loadErrorLine({ url: "about:blank", error: "Refused" })).toBe("This page did not load: Refused");
    expect(loadErrorLine({ url: "https://example.com/", error: null })).toBeNull();
    expect(loadErrorLine({ url: "https://example.com/", error: "  " })).toBeNull();
    expect(loadErrorLine(null)).toBeNull();
  });
});

describe("which unsurfaced tabs this window claims", () => {
  const ctx = (over: Partial<ClaimContext> = {}): ClaimContext => ({
    hosted: new Set<string>(),
    focused: false,
    now: 10_000,
    seen: new Map<string, number>(),
    asked: new Set<string>(),
    ...over,
  });
  const popup = { id: "bt_popup", source: "bt_src", surfaced: false };
  const agentTab = { id: "bt_agent", source: null, surfaced: false };

  test("only unsurfaced tabs, never one asked for or already in the strip", () => {
    const tabs = [
      { id: "bt_a", source: null, surfaced: true },
      { id: "bt_b", source: null },
      agentTab,
    ];
    expect(claimPlans(tabs, ctx({ focused: true })).claim).toEqual([{ id: "bt_agent", after: null, active: false }]);
    expect(claimPlans(tabs, ctx({ focused: true, asked: new Set(["bt_agent"]) })).claim).toEqual([]);
    expect(claimPlans(tabs, ctx({ focused: true, hosted: new Set(["bt_agent"]) })).claim).toEqual([]);
  });

  test("a popup: the window hosting its source, at once, next to it and shown", () => {
    expect(claimPlans([popup], ctx({ hosted: new Set(["bt_src"]) })).claim).toEqual([{ id: "bt_popup", after: "bt_src", active: true }]);
  });

  test("a popup whose source is elsewhere: the focused window after a wait, any window after a longer one", () => {
    const seen = new Map([["bt_popup", 10_000]]);
    const early = claimPlans([popup], ctx({ focused: true, seen }));
    expect(early.claim).toEqual([]);
    expect(early.recheckIn).toBe(CLAIM_FOCUSED_MS.popup);
    expect(claimPlans([popup], ctx({ focused: true, seen, now: 10_000 + CLAIM_FOCUSED_MS.popup })).claim).toEqual([
      { id: "bt_popup", after: null, active: true },
    ]);
    const unfocused = claimPlans([popup], ctx({ seen, now: 10_000 + CLAIM_FOCUSED_MS.popup }));
    expect(unfocused.claim).toEqual([]);
    expect(unfocused.recheckIn).toBe(CLAIM_ANY_EXTRA_MS);
    expect(claimPlans([popup], ctx({ seen, now: 10_000 + CLAIM_FOCUSED_MS.popup + CLAIM_ANY_EXTRA_MS })).claim).toEqual([
      { id: "bt_popup", after: null, active: false },
    ]);
  });

  test("an agent's tab: the focused window at once, in the background; any window after the wait", () => {
    expect(claimPlans([agentTab], ctx({ focused: true })).claim).toEqual([{ id: "bt_agent", after: null, active: false }]);
    const seen = new Map([["bt_agent", 10_000]]);
    const later = claimPlans([agentTab], ctx({ seen, now: 10_500 }));
    expect(later.claim).toEqual([]);
    expect(later.recheckIn).toBe(CLAIM_FOCUSED_MS.agent + CLAIM_ANY_EXTRA_MS - 500);
    expect(claimPlans([agentTab], ctx({ seen, now: 10_000 + CLAIM_ANY_EXTRA_MS })).claim).toEqual([{ id: "bt_agent", after: null, active: false }]);
  });

  test("nothing pending: no recheck", () => {
    expect(claimPlans([], ctx()).recheckIn).toBeNull();
  });
});

describe("a page for a tab the server does not know", () => {
  const seen = { profile: "bp_a", url: "https://example.com/" };
  const profiles = [{ id: "bp_a" }];
  const base = { seen, watched: false, profiles, canShow: true, tried: false };
  test("made again once, on its address and profile, when the page never saw it alive", () => {
    expect(reopenPlan(base)).toEqual({ kind: "recreate", profile: "bp_a", url: "https://example.com/" });
  });
  test("closed while shown here, or the recreate failed: Open again by hand", () => {
    expect(reopenPlan({ ...base, watched: true })).toEqual({ kind: "closed", reason: null, openAgain: true });
    expect(reopenPlan({ ...base, tried: true })).toEqual({ kind: "closed", reason: null, openAgain: true });
  });
  test("nothing remembered, its profile deleted, no engine here, or profiles not read yet", () => {
    expect(reopenPlan({ ...base, seen: undefined })).toEqual({ kind: "closed", reason: null, openAgain: false });
    expect(reopenPlan({ ...base, profiles: [{ id: "bp_b" }] })).toEqual({ kind: "closed", reason: PROFILE_GONE_REASON, openAgain: false });
    expect(reopenPlan({ ...base, canShow: false })).toEqual({ kind: "closed", reason: null, openAgain: false });
    expect(reopenPlan({ ...base, profiles: null })).toEqual({ kind: "wait" });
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
  test("Every expert: one switch for the wildcard, which turning off removes", () => {
    const every = { kind: "expert" as const, id: "*" };
    const g = [every, { kind: "task" as const, id: "*" }];
    expect(everyExpertGranted(g)).toBe(true);
    expect(expertGranted(g, "anyone")).toBe(true);
    const off = grantsWith(g, { anyExpert: false });
    expect(off).toEqual([{ kind: "task", id: "*" }]);
    expect(everyExpertGranted(off)).toBe(false);
    expect(grantsWith(off, { anyExpert: true })).toEqual([{ kind: "task", id: "*" }, every]);
    // An expert's own tick does not remove the wildcard (which is why the row shows the switch instead).
    expect(everyExpertGranted(grantsWith(g, { expert: "researcher", on: false }))).toBe(true);
  });
});
