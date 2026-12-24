import { describe, expect, test } from "bun:test";
import { appLandingUrl } from "@platform/lib/appLanding";
import { chatUrl } from "@platform/lib/queue";
import { owedNow } from "@platform/lib/workspace-bridge";
import {
  panelWebLinkUrl,
  webLinkProfile,
  adoptLegacyRight,
  adoptedRun,
  botsOpenListener,
  asRailPlace,
  buildHostUrl,
  chatHoldKey,
  classifyNav,
  favouritePageUrl,
  encodeRight,
  encodeTabsParam,
  isBotsUrl,
  isNewTabUrl,
  isPlainPath,
  isSpaUrl,
  matchOpenTabs,
  NEW_TAB_URL,
  landPendingArms,
  landingReturn,
  legacyBotsDestination,
  legacyRightUrl,
  oneOwnTabEach,
  liveTabArm,
  neighborAfterClose,
  ownTabKind,
  nextTabArm,
  panelChatOf,
  panelLayout,
  normalizeOpenUrl,
  pageUrlOf,
  hostStateWithWebTab,
  hostUrlWithWebTab,
  parseHostUrl,
  isTabsListUrl,
  isPinnableUrl,
  cleanPins,
  mergePins,
  reconcilePins,
  planReopen,
  hostOnHome,
  deskOpenStamp,
  bootOpenStamp,
  closeAsk,
  navReplay,
  parseRight,
  blankChat,
  homeFollowsTab,
  placeOfUrl,
  withTabChat,
  openMovesTab,
  planOpen,
  annotatePageOf,
  hopStaysInTab,
  sameUrl,
  reloadPendingArms,
  rightSession,
  sameRight,
  samePage,
  sameTab,
  settlePendingArm,
  splitArrival,
  gitSideAsMode,
  tabFit,
  stripFull,
  CHEVRON_TAKE,
  TAB_FULL_AT,
  TAB_CLOSE_MIN,
  TAB_LABEL_MIN,
  searchTabs,
  tabAlreadyOn,
  planModeSwitch,
  modeOnlyHop,
  tabIconOf,
  tabKind,
  tabKindOf,
  tabLabel,
  type RightView,
  pageIsKept,
  BROWSER_URL,
  isBrowserUrl,
  samePath,
  samePin,
  samePinnedPage,
  frameHeldAt,
  framesToSync,
  holdFrameSize,
  releaseFrameSize,
} from "./workspace-lib";
import { browserPageUrl, START_PAGE_URL, startPageUrl } from "./browser/browser-lib";
import { setProfilesStateForTests } from "@platform/lib/browser-profiles";

const FILE = "/explorer/view/Users/me/a.html";
const FOLDER = "/explorer/view/Users/me/dir";

describe("hostUrlWithWebTab (Browser switched on, D1818)", () => {
  test("one web tab more, shown, on the start page; none when one is there or pinned", () => {
    const url = buildHostUrl(["/home", "/tasks"], 1, "chat:abc", 2);
    const next = hostUrlWithWebTab(url)!;
    expect(parseHostUrl(next)).toEqual({ tabs: ["/home", "/tasks", startPageUrl()], active: 2, right: "chat:abc", pinned: 2 });
    expect(hostUrlWithWebTab(next)).toBeNull();
    const state = { idx: 3, wsActive: 1, wsIds: ["a", "b"], wsTitles: ["", "Tasks"], wsPlaces: [null, null], wsPins: [null, null] };
    expect(hostStateWithWebTab(state, url)).toEqual({
      idx: 3, wsActive: 2, wsIds: ["a", "b", expect.any(String)], wsTitles: ["", "Tasks", ""], wsPlaces: [null, null, null], wsPins: [null, null, null],
    });
    expect(hostStateWithWebTab(null, url)).toBeNull();
    expect(hostUrlWithWebTab(url, ["/bots", browserPageUrl("https://a.com/")])).toBeNull();
  });

  test("in the user's default profile, also while profiles wait for the restart (D1830)", () => {
    const P = "bp_000000000002";
    setProfilesStateForTests({ status: "ready", data: { supported: false, restart: true, default: null, preferred: P, profiles: [] } });
    const next = hostUrlWithWebTab(buildHostUrl(["/home"], 0, null, 1))!;
    expect(parseHostUrl(next).tabs[1]).toBe(startPageUrl(P));
    setProfilesStateForTests({});
  });
});

describe("samePage", () => {
  test("pathname only: query and hash do not make another page", () => {
    expect(samePage(FILE + "?_mode=code", FILE)).toBe(true);
    expect(samePage(FILE + "#x", FILE + "?a=1")).toBe(true);
    expect(samePage(FILE, FOLDER)).toBe(false);
  });
  test("/ is Home", () => {
    expect(samePage("/", "/home")).toBe(true);
    expect(samePage("/?a=1", "/home")).toBe(true);
  });
  test("a path reads the way the router reads it: every escape in a segment is decoded", () => {
    expect(samePage("/explorer/view/tmp/a%3Bb.html", "/explorer/view/tmp/a;b.html")).toBe(true);
    expect(samePage("/explorer/view/tmp/a%2Cb%23c.html", "/explorer/view/tmp/a,b%23c.html")).toBe(true);
    // A segment that does not decode is compared as written.
    expect(samePage("/explorer/view/tmp/100%.html", "/explorer/view/tmp/100%.html")).toBe(true);
    expect(samePage("/explorer/view/tmp/100%.html", "/explorer/view/tmp/100.html")).toBe(false);
  });
  test("decoded pathnames compare equal", () => {
    expect(samePage("/explorer/view/Users/me/a%20b", "/explorer/view/Users/me/a b")).toBe(true);
  });
  test("where the query is the page, it counts", () => {
    expect(samePage("/render?path=/a.html", "/render?path=/b.html")).toBe(false);
    expect(samePage("/render?path=/a.html", "/render?path=/a.html")).toBe(true);
    expect(samePage("/explorer/view/_panel?_layout=(a)", "/explorer/view/_panel?_layout=(b)")).toBe(false);
  });
});

describe("openMovesTab (the host's Tasks form and a page hop, WS-49)", () => {
  const COMMUNITY = "/community";
  const tabs = ["/home", "/tasks", COMMUNITY];
  test("a hop that only shows another open tab leaves the asking Tasks tab on its page", () => {
    expect(openMovesTab(tabs, COMMUNITY, 1)).toBe(false);
    expect(openMovesTab(tabs, "/home", 1)).toBe(false);
  });
  test("…nor does one that appends a new tab — every other page now does (D1585)", () => {
    expect(openMovesTab(tabs, FILE, 1)).toBe(false);
    expect(openMovesTab(["/home", FOLDER], "/tasks", 1)).toBe(false);
  });
  test("a hop that navigates the asking tab moves it", () => {
    // Open in Tasks: the Tasks tab navigated to its `?peek=`.
    expect(openMovesTab(tabs, "/tasks?peek=k1", 1)).toBe(true);
    // An app page's scoped Tasks asked: Open in Tasks shows the Tasks tab, the app page stays.
    expect(openMovesTab(["/home", FOLDER, "/tasks"], "/tasks?peek=k1", 1)).toBe(false);
  });
  test("an asking tab no longer in the strip: the form goes, as before", () => {
    expect(openMovesTab(tabs, COMMUNITY, -1)).toBe(true);
  });
});

describe("planOpen (D1585: a new tab, or the tab on exactly that address)", () => {
  test("a bare open of an entry page shows the tab rendering it, whatever its query (D1595)", () => {
    const ENTRY = "/explorer/view/Users/me/Fused/app/pin%20remake/index.html";
    // The app wrote its own state into the address; a chat pane rides along.
    const tabs = ["/home", FOLDER, ENTRY + "?d=01-tokyo&_side=claude"];
    expect(planOpen(tabs, ENTRY)).toEqual({ kind: "activate", index: 2, navigate: false });
    // Its code view is the file's, not the app: a new tab.
    expect(planOpen(["/home", ENTRY + "?_mode=code"], ENTRY)).toEqual({ kind: "append" });
    // An open that carries its own query keeps the exact-address rule.
    expect(planOpen(tabs, ENTRY + "?d=02-osaka")).toEqual({ kind: "append" });
    // Another page, or a non-html file, never matches by path.
    expect(planOpen(tabs, "/explorer/view/Users/me/Fused/app/pin%20remake/other.html")).toEqual({ kind: "append" });
    expect(planOpen(["/home", "/explorer/view/a/notes.md?x=1"], "/explorer/view/a/notes.md")).toEqual({ kind: "append" });
    // A hash open keeps the exact-address rule: navigating the drifted tab
    // to the hash would drop its own query.
    expect(planOpen(tabs, ENTRY + "#details")).toEqual({ kind: "append" });
    // Several tabs on the page: the one on screen, else the newest.
    const two = ["/home", ENTRY + "?d=1", FOLDER, ENTRY + "?d=2"];
    expect(planOpen(two, ENTRY)).toEqual({ kind: "activate", index: 3, navigate: false });
    expect(planOpen(two, ENTRY, 1)).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(two, ENTRY, 2)).toEqual({ kind: "activate", index: 3, navigate: false });
  });

  const tabs = ["/home", FOLDER, "/tasks"];
  test("a page already open at that very address is activated, never opened twice", () => {
    expect(planOpen(tabs, FOLDER)).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(tabs, "/home")).toEqual({ kind: "activate", index: 0, navigate: false });
    expect(planOpen(tabs, "/")).toEqual({ kind: "activate", index: 0, navigate: false });
    // The path read as the router reads it.
    expect(planOpen(["/home", "/explorer/view/a%20b"], "/explorer/view/a b")).toEqual({ kind: "activate", index: 1, navigate: false });
  });
  test("every other page is a NEW tab — never the tab on screen taken over", () => {
    expect(planOpen(tabs, FILE)).toEqual({ kind: "append" });
    expect(planOpen(["/home", FILE], "/preferences")).toEqual({ kind: "append" });
    expect(planOpen(["/home", "/preferences"], "/skills")).toEqual({ kind: "append" });
  });
  test("the same path with other params is another address: a new tab", () => {
    expect(planOpen(tabs, FOLDER + "?sort=name")).toEqual({ kind: "append" });
    expect(planOpen(["/home", FOLDER + "?sort=name"], FOLDER)).toEqual({ kind: "append" });
    expect(planOpen(["/home", FOLDER + "?sort=name"], FOLDER + "?sort=name")).toEqual({ kind: "activate", index: 1, navigate: false });
  });
  test("a hash is no part of the address, but the tab shown goes to it", () => {
    expect(planOpen(tabs, FOLDER + "#top")).toEqual({ kind: "activate", index: 1, navigate: true });
  });
  test("a folder's Git view and its listing are two addresses (the chat head's Git)", () => {
    const git = FOLDER + "?_mode=git";
    expect(planOpen(tabs, git)).toEqual({ kind: "append" });
    expect(planOpen(["/home", FOLDER, git], git)).toEqual({ kind: "activate", index: 2, navigate: false });
    expect(planOpen(["/home", git, FILE], FOLDER)).toEqual({ kind: "append" });
    expect(planOpen(["/home", git, FOLDER], FOLDER)).toEqual({ kind: "activate", index: 2, navigate: false });
  });
  test("Home is tab 0 whatever its address, its own query delivered (WS-7)", () => {
    expect(planOpen(["/home", FOLDER], "/home?q=x")).toEqual({ kind: "activate", index: 0, navigate: true });
  });
  test("a canvas is one tab whatever its query (one canvas, one frame, WS-46)", () => {
    const C = "/canvases/prod/my_canvas";
    expect(planOpen(["/home", C], C)).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(["/home", C], C + "?node=udf_1&focus=node")).toEqual({ kind: "activate", index: 1, navigate: true });
    expect(planOpen(["/home", C + "?node=a"], C)).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(["/home", C], "/canvases/prod/other")).toEqual({ kind: "append" });
    // The catalog is no canvas: by its address.
    expect(planOpen(["/home", "/canvases?env=prod"], "/canvases")).toEqual({ kind: "append" });
  });
  test("the Tasks page is a tab of its own: the Tasks tab, else a new one, never the tab on screen (WS-49)", () => {
    expect(planOpen(["/home", FOLDER], "/tasks")).toEqual({ kind: "append" });
    expect(planOpen(["/home", FOLDER], "/tasks?peek=k1")).toEqual({ kind: "append" });
    expect(planOpen(["/home", FOLDER, "/tasks?view=board"], "/tasks")).toEqual({ kind: "activate", index: 2, navigate: false });
    // Its own query is delivered to it (Open in Tasks, a deep link).
    expect(planOpen(["/home", FOLDER, "/tasks"], "/tasks?peek=k1")).toEqual({ kind: "activate", index: 2, navigate: true });
    expect(planOpen(["/home", "/tasks"], "/tasks?new=1")).toEqual({ kind: "activate", index: 1, navigate: true });
  });
  test("a seed is the Tasks tab's address: another seed, or none, navigates it", () => {
    const seeded = "/tasks?seed=%2Fa";
    expect(planOpen(["/home", seeded], "/tasks")).toEqual({ kind: "activate", index: 1, navigate: true });
    expect(planOpen(["/home", seeded], "/tasks?seed=%2Fb")).toEqual({ kind: "activate", index: 1, navigate: true });
    expect(planOpen(["/home", seeded], seeded)).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(["/home", "/tasks?view=board"], "/tasks")).toEqual({ kind: "activate", index: 1, navigate: false });
  });
  test("the Bots page is ONE tab of its own: never the tab on screen, any of its pages shows it (WS-50)", () => {
    expect(planOpen(["/home", FOLDER], "/bots")).toEqual({ kind: "append" });
    expect(planOpen(["/home", FOLDER], "/bots/b1")).toEqual({ kind: "append" });
    expect(planOpen(["/home", FOLDER], "/bots/apps")).toEqual({ kind: "append" });
    // A Bots tab on any of its pages is the one shown.
    expect(planOpen(["/home", "/bots/b1", FOLDER], "/bots/b1")).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(["/home", FOLDER, "/bots/apps"], "/bots/b2")).toEqual({ kind: "activate", index: 2, navigate: true });
  });
  test("a bot's card Open: the same bot only switches, another bot navigates (owner, 2026-12-01)", () => {
    const tabs = ["/home", FOLDER, "/bots/b1"];
    expect(planOpen(tabs, "/bots/b1")).toEqual({ kind: "activate", index: 2, navigate: false });
    expect(planOpen(["/home", "/bots/b1?x=1"], "/bots/b1")).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(tabs, "/bots/b2")).toEqual({ kind: "activate", index: 2, navigate: true });
    expect(planOpen(tabs, "/bots/b%202")).toEqual({ kind: "activate", index: 2, navigate: true });
  });
  test("a trailing slash names the same page of Bots", () => {
    expect(planOpen(["/home", "/bots/b1"], "/bots/b1/")).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(["/home", "/bots/b1/"], "/bots/b1")).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(["/home", "/bots/b1"], "/bots/")).toEqual({ kind: "activate", index: 1, navigate: false });
  });
  test("a bare /bots (the + menu's row) only switches; its own query is delivered", () => {
    expect(planOpen(["/home", "/bots/b1"], "/bots")).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(["/home", "/bots/b1"], "/bots?new=1")).toEqual({ kind: "activate", index: 1, navigate: true });
  });
});

describe("hopStaysInTab: a page's own hops stay in its tab, another page is a new tab (D1585)", () => {
  const DIR = "/explorer/view/Users/me/proj";
  test("its own page: a param, a mode (Git too), a view, a section of Preferences, a Claude Code tab", () => {
    expect(hopStaysInTab(DIR, DIR + "?sort=name")).toBe(true);
    expect(hopStaysInTab(DIR, DIR + "?_mode=git")).toBe(true);
    expect(hopStaysInTab(DIR + "?_mode=git", DIR)).toBe(true);
    expect(hopStaysInTab(FILE, FILE + "?_mode=code")).toBe(true);
    expect(hopStaysInTab("/apps/Users/me/a", "/apps/Users/me/a?view=x")).toBe(true);
    expect(hopStaysInTab("/preferences", "/preferences?tab=integrations")).toBe(true);
    expect(hopStaysInTab("/claude-config", "/claude-config?tab=mcp")).toBe(true);
    expect(hopStaysInTab("/render?path=/a/index.html", "/render?path=/a/index.html&x=1")).toBe(true);
  });
  test("the Bots page's pages, AI Models' tabs and the Community's pages are one page each", () => {
    expect(hopStaysInTab("/bots/b1", "/bots/apps")).toBe(true);
    expect(hopStaysInTab("/ai-models/local", "/ai-models/engines")).toBe(true);
    expect(hopStaysInTab("/marketplace", "/marketplace/app/x")).toBe(true);
    expect(hopStaysInTab("/ai-models/local", "/marketplace")).toBe(false);
  });
  test("in the explorer a folder and a FILE alike stay in the tab, from its home page too", () => {
    expect(hopStaysInTab(DIR, DIR + "/sub")).toBe(true);
    expect(hopStaysInTab(DIR + "/sub", DIR)).toBe(true);
    expect(hopStaysInTab(DIR + "/a.md", DIR)).toBe(true);
    expect(hopStaysInTab(DIR, DIR + "/a.md")).toBe(true);
    expect(hopStaysInTab(DIR + "/a.md", DIR + "/b.md")).toBe(true);
    expect(hopStaysInTab("/explorer", DIR + "/a.md")).toBe(true);
    expect(hopStaysInTab("/explorer/", DIR + "/a.md")).toBe(true);
    expect(hopStaysInTab(DIR, "/explorer/view/tmp")).toBe(true);
  });
  test("another page: an app, a canvas, another settings page, the explorer from elsewhere", () => {
    expect(hopStaysInTab("/canvases", "/canvases/prod/c1")).toBe(false);
    expect(hopStaysInTab("/canvases/prod/c1", "/canvases/prod/c2")).toBe(false);
    expect(hopStaysInTab("/claude-config", "/skills")).toBe(false);
    expect(hopStaysInTab("/apps/Users/me/a", DIR)).toBe(false);
    expect(hopStaysInTab("/apps/Users/me/a", "/apps/Users/me/b")).toBe(false);
    expect(hopStaysInTab(DIR, "/apps/Users/me/proj")).toBe(false);
    expect(hopStaysInTab(DIR, "/render?path=/a/index.html")).toBe(false);
    expect(hopStaysInTab("/render?path=/a/index.html", "/render?path=/b/index.html")).toBe(false);
  });
  test("a hop replacing its own entry (a deleted canvas's catalog), and the old /new-tab page's pick, stay", () => {
    expect(hopStaysInTab("/canvases/prod/c1", "/canvases?env=prod", { replace: true })).toBe(true);
    expect(hopStaysInTab(NEW_TAB_URL, FILE)).toBe(true);
  });
  test("a pinned tab (Home) keeps only its own page", () => {
    expect(hopStaysInTab("/home", "/home?q=x", undefined, true)).toBe(true);
    expect(hopStaysInTab(DIR, DIR + "/sub", undefined, true)).toBe(false);
    expect(hopStaysInTab(DIR, DIR + "?_mode=git", undefined, true)).toBe(true);
    // AI Models is one tab across its sub-pages: its own hop stays.
    expect(hopStaysInTab("/ai-models/local", "/ai-models/engines", undefined, true)).toBe(true);
    expect(hopStaysInTab("/bots/b1", "/bots/b2", undefined, true)).toBe(true);
  });
});

describe("sameUrl", () => {
  test("path decoded, `/` is Home, query byte for byte, hash aside", () => {
    expect(sameUrl("/", "/home")).toBe(true);
    expect(sameUrl("/explorer/view/a%3Bb", "/explorer/view/a;b")).toBe(true);
    expect(sameUrl(FOLDER, FOLDER + "#x")).toBe(true);
    expect(sameUrl(FOLDER, FOLDER + "?a=1")).toBe(false);
    expect(sameUrl(FOLDER + "?a=1&b=2", FOLDER + "?b=2&a=1")).toBe(false);
  });
});

describe("the pages that are a tab of their own (WS-49, WS-50)", () => {
  test("ownTabKind: Tasks and every page of Bots, nothing else", () => {
    expect(ownTabKind("/tasks?peek=k")).toBe("tasks");
    for (const u of ["/bots", "/bots/b1", "/bots/apps/x", "/bots/tasks?task=k"]) expect(ownTabKind(u)).toBe("bots");
    for (const u of ["/botsy", "/home", FOLDER, "/tasks/x", "/apps/bots"]) expect(ownTabKind(u)).toBeNull();
    expect(isBotsUrl("/bots/b1?x=1")).toBe(true);
    expect(isBotsUrl("/botsy")).toBe(false);
  });
  test("sameTab: one Bots tab whatever it shows; any other page by samePage", () => {
    expect(sameTab("/bots", "/bots/b1")).toBe(true);
    expect(sameTab("/bots/apps", "/bots/b2?x=1")).toBe(true);
    expect(sameTab("/tasks", "/tasks?seed=%2Fa")).toBe(true);
    expect(sameTab(FOLDER, FOLDER + "?_mode=git")).toBe(false);
    expect(sameTab("/bots", "/botsy")).toBe(false);
  });
});

describe("samePage: Git mode is a page of its own", () => {
  const git = FOLDER + "?_mode=git";
  test("<p> and <p>?_mode=git are two pages; read decoded", () => {
    expect(samePage(FOLDER, git)).toBe(false);
    expect(samePage(git, FOLDER + "?sort=name&_mode=%67it")).toBe(true);
    expect(samePage(FILE + "?_mode=git", FILE)).toBe(false);
  });
  test("every other _mode keeps today's rule: the same page", () => {
    expect(samePage(FILE, FILE + "?_mode=code")).toBe(true);
    expect(samePage(FILE + "?_mode=code", FILE + "?_mode=html")).toBe(true);
    expect(samePage(FOLDER, FOLDER + "?_mode=bogus")).toBe(true);
  });
  test("outside the explorer, _mode=git names nothing", () => {
    expect(samePage("/apps/x", "/apps/x?_mode=git")).toBe(true);
  });
});

describe("gitSideAsMode", () => {
  test("_side=git on an explorer view is its _mode=git, in the _side's place", () => {
    expect(gitSideAsMode(FOLDER + "?_side=git")).toBe(FOLDER + "?_mode=git");
    expect(gitSideAsMode(FILE + "?a=%2F&_side=%67it&b=1#h")).toBe(FILE + "?a=%2F&_mode=git&b=1#h");
    // A `_mode` it named goes: the page shows Git.
    expect(gitSideAsMode(FILE + "?_mode=code&_side=git")).toBe(FILE + "?_mode=git");
  });
  test("every other url comes back as it is", () => {
    for (const u of [FOLDER, FOLDER + "?_side=claude", FOLDER + "?_mode=git", FILE + "?_side=off", "/tasks?_side=git", "/apps/x?_side=git"]) {
      expect(gitSideAsMode(u)).toBe(u);
    }
  });
});

describe("normalizeOpenUrl", () => {
  const base = "http://localhost:1777/home";
  test("same origin reduces to path+query+hash", () => {
    expect(normalizeOpenUrl("http://localhost:1777/tasks?a=1#h", base)).toEqual({ kind: "same", url: "/tasks?a=1#h" });
    expect(normalizeOpenUrl("/apps/x", base)).toEqual({ kind: "same", url: "/apps/x" });
  });
  test("a foreign web link goes outside; anything else nowhere", () => {
    expect(normalizeOpenUrl("https://example.com/x", base)).toEqual({ kind: "foreign", href: "https://example.com/x" });
    expect(normalizeOpenUrl("javascript:alert(1)", base)).toBeNull();
  });
});

describe("neighborAfterClose", () => {
  test("the right neighbour, else the left, Home at worst", () => {
    // [Home, a, b, c] close a (1) → b slides into 1.
    expect(neighborAfterClose(1, 4)).toBe(1);
    // close c (3), the last → b (2).
    expect(neighborAfterClose(3, 4)).toBe(2);
    // [Home, a] close a — the last tab of the strip → Home.
    expect(neighborAfterClose(1, 2)).toBe(0);
    // [Home, a, b] close b → a; then a → Home.
    expect(neighborAfterClose(2, 3)).toBe(1);
    expect(neighborAfterClose(1, 2)).toBe(0);
  });
});

describe("a tab moving by itself (WS-46)", () => {
  const CANVAS = "/canvases/unstable/alpha";
  const LIST = "/canvases";
  // [Home, the canvas, the Canvases page]
  const tabs = ["/home", CANVAS, LIST];
  test("a hop to a page another tab shows names that tab", () => {
    expect(tabAlreadyOn(tabs, 2, CANVAS)).toBe(1);
    // …whatever the hop's own params, and under its encoded spelling.
    expect(tabAlreadyOn(tabs, 2, CANVAS + "?focus=a#x")).toBe(1);
    expect(tabAlreadyOn(["/home", "/explorer/view/Users/me/a b.html", LIST], 2, "/explorer/view/Users/me/a%20b.html")).toBe(1);
    // Home is a page like any other: a tab's hop to it shows Home.
    expect(tabAlreadyOn(tabs, 2, "/")).toBe(0);
  });
  test("a page no other tab shows is the tab's own to go to", () => {
    expect(tabAlreadyOn(tabs, 2, "/canvases/unstable/beta")).toBe(-1);
    expect(tabAlreadyOn(tabs, 2, FOLDER)).toBe(-1);
  });
  test("a change on the tab's own page is never a move", () => {
    expect(tabAlreadyOn(tabs, 1, CANVAS + "?node=a")).toBe(-1);
    // Even beside a twin (a strip restored with one): neither is taken off it.
    expect(tabAlreadyOn(["/home", CANVAS, CANVAS], 2, CANVAS + "?node=a")).toBe(-1);
  });
  test("where the query is the page, it counts", () => {
    const apps = ["/home", "/render?path=%2Fa.html", LIST];
    expect(tabAlreadyOn(apps, 2, "/render?path=%2Fa.html")).toBe(1);
    expect(tabAlreadyOn(apps, 2, "/render?path=%2Fb.html")).toBe(-1);
    // …and a /render tab going to another app is moving, not on its own page.
    expect(tabAlreadyOn(["/home", "/render?path=%2Fa.html", "/render?path=%2Fb.html"], 2, "/render?path=%2Fa.html")).toBe(1);
  });
  test("a frame that is no tab of the strip is not asked", () => {
    expect(tabAlreadyOn(tabs, -1, CANVAS)).toBe(-1);
  });
  test("Git: a hop to the folder is not a hop to its Git tab, and vice versa", () => {
    const git = FOLDER + "?_mode=git";
    // A crumb / row / Back hop to the folder from another page, a Git tab open.
    expect(tabAlreadyOn(["/home", git, FILE], 2, FOLDER)).toBe(-1);
    expect(tabAlreadyOn(["/home", git, FILE], 2, FOLDER + "?sort=name")).toBe(-1);
    // …to its Git view, that tab is on it.
    expect(tabAlreadyOn(["/home", git, FILE], 2, git)).toBe(1);
    // A listing tab beside the Git tab is on the folder; Git is not.
    expect(tabAlreadyOn(["/home", git, FOLDER, FILE], 3, FOLDER)).toBe(2);
  });
  test("Git: a tab landing across its own Git view on another tab's page is a move (D1551)", () => {
    const git = FOLDER + "?_mode=git";
    // Back inside the listing tab onto Git while another tab shows Git.
    expect(tabAlreadyOn(["/home", git, FOLDER], 2, git)).toBe(1);
    // …and back onto the listing another tab shows.
    expect(tabAlreadyOn(["/home", FOLDER, git], 2, FOLDER)).toBe(1);
    // A mode that is not Git is the same page: never a move.
    expect(tabAlreadyOn(["/home", FOLDER + "?_mode=graph", FOLDER], 2, FOLDER + "?_mode=graph")).toBe(-1);
    // Nobody else on it: the tab's own.
    expect(tabAlreadyOn(["/home", FILE, FOLDER], 2, git)).toBe(-1);
  });
  describe("a mode switch asked before it is made (planModeSwitch)", () => {
    const git = FOLDER + "?_mode=git";
    const F = "/explorer/view/Users/me/notes.md";
    const FGIT = F + "?_mode=git";
    test("Listing → Git beside a Git tab: that tab is shown, nothing navigated", () => {
      expect(planModeSwitch(["/home", git, FOLDER], 2, git, "_listing")).toEqual({ index: 1, mode: null, navigate: null });
    });
    test("Git → Listing beside a listing tab", () => {
      expect(planModeSwitch(["/home", FOLDER + "?sort=name", git], 2, FOLDER, "_listing")).toEqual({ index: 1, mode: null, navigate: null });
    });
    test("Git → a mode the other tab does not show: shown AND asked to switch to it (an unloaded one: its URL, `view` dropped)", () => {
      const other = F + "?_mode=reader&view=markdown&x=%20y";
      expect(planModeSwitch(["/home", other, FGIT], 2, F + "?_mode=code", "markdown")).toEqual({ index: 1, mode: "code", navigate: F + "?x=%20y&_mode=code" });
      // Picked the default while the other shows another: named, its `_mode` goes.
      expect(planModeSwitch(["/home", F + "?_mode=code", FGIT], 2, F, "markdown")).toEqual({ index: 1, mode: "markdown", navigate: F });
    });
    test("a `view` stays when the mode switched to reads one", () => {
      expect(planModeSwitch(["/home", F + "?_mode=reader&view=layout", FGIT], 2, F + "?_mode=structure", "markdown")).toEqual({
        index: 1,
        mode: "structure",
        navigate: F + "?view=layout&_mode=structure",
      });
    });
    test("an app's page: its own `view` stays across app ⇄ Code ⇄ Git, never into Reader (D1579)", () => {
      // A canvas widget node (default `canvas_widget`) is an app's page too.
      const W = "/explorer/view/Users/me/canvas/widget.html";
      expect(planModeSwitch(["/home", W + "?view=x", W + "?_mode=git"], 2, W + "?_mode=code", "canvas_widget")).toEqual({
        index: 1,
        mode: "code",
        navigate: W + "?view=x&_mode=code",
      });
      const A = "/explorer/view/Users/me/app/index.html";
      expect(planModeSwitch(["/home", A + "?view=calendar", A + "?_mode=git"], 2, A + "?_mode=code", "_render")).toEqual({
        index: 1,
        mode: "code",
        navigate: A + "?view=calendar&_mode=code",
      });
      expect(planModeSwitch(["/home", A + "?view=calendar", A + "?_mode=git"], 2, A + "?_mode=reader", "_render")).toEqual({
        index: 1,
        mode: "reader",
        navigate: A + "?_mode=reader",
      });
    });
    test("the default spelled or not is one mode", () => {
      expect(planModeSwitch(["/home", F + "?_mode=markdown", FGIT], 2, F, "markdown")).toEqual({ index: 1, mode: null, navigate: null });
      expect(planModeSwitch(["/home", F, FGIT], 2, F + "?_mode=markdown", "markdown")).toEqual({ index: 1, mode: null, navigate: null });
    });
    test("no other tab on the target page, or no Git crossed: in place", () => {
      expect(planModeSwitch(["/home", FILE, FOLDER], 2, git, "_listing")).toBeNull();
      expect(planModeSwitch(["/home", F + "?_mode=code", F], 2, F + "?_mode=reader", "markdown")).toBeNull();
      // Another path is a hop, not a mode switch (takeHop's).
      expect(planModeSwitch(["/home", git, FILE], 2, git, "_listing")).toBeNull();
      expect(planModeSwitch(["/home", git, FOLDER], 9, git, "_listing")).toBeNull();
    });
  });
  describe("a hop that only asks another tab for another mode (modeOnlyHop)", () => {
    const F = "/explorer/view/Users/me/notes.md";
    test("names the mode asked ('' — the default)", () => {
      expect(modeOnlyHop(F, F + "?_mode=code")).toBe("code");
      expect(modeOnlyHop(F + "?_mode=code&sort=a", F + "?sort=a")).toBe("");
      // `view` follows the mode; the order of params is no difference.
      expect(modeOnlyHop(F + "?a=1&_mode=reader&view=x&b=2", F + "?b=2&a=1&_mode=code")).toBe("code");
    });
    test("anything else differing, the same mode, or another page: an ordinary open", () => {
      expect(modeOnlyHop(F, F + "?_mode=code&sort=a")).toBeNull();
      expect(modeOnlyHop(F + "?_mode=code", F + "?_mode=code#x")).toBeNull();
      expect(modeOnlyHop(F, F + "?_mode=git")).toBeNull();
      expect(modeOnlyHop(F, "/explorer/view/Users/me/other.md?_mode=code")).toBeNull();
    });
    test("a hop naming a `view` of its own (an app's state) is an ordinary open, so it lands", () => {
      const A = "/explorer/view/Users/me/app/index.html";
      expect(modeOnlyHop(A + "?_mode=code&view=calendar", A + "?view=open")).toBeNull();
      expect(modeOnlyHop(A + "?_mode=code&view=open", A + "?view=open")).toBe("");
      // Same `view` value, but the switch crosses Reader: it would drop it, so an ordinary open (CodeRabbit on #2654).
      expect(modeOnlyHop(A + "?_mode=reader&view=code", A + "?view=code")).toBeNull();
      // A built-in template's page keeps the in-place switch (D1551): `view` follows the mode.
      expect(modeOnlyHop(F + "?_mode=reader&view=markdown", F + "?_mode=code&view=foo")).toBe("code");
    });
  });
  test("Git: a landing goes back to the listing it left beside a Git tab", () => {
    const git = FOLDER + "?_mode=git";
    expect(landingReturn(["/home", git, FOLDER], 2)).toBe(FOLDER);
    expect(landingReturn(["/home", FOLDER, git], 2)).toBe(git);
    expect(landingReturn(["/home", git, git + "&sort=a"], 2)).toBeNull();
  });
  test("a landing goes back where the tab stood, or nowhere", () => {
    expect(landingReturn(tabs, 2)).toBe(LIST);
    expect(landingReturn(["/home", CANVAS, LIST + "?q=a"], 2)).toBe(LIST + "?q=a");
    // It stood on a page another tab shows too, or on none: it closes.
    expect(landingReturn(["/home", LIST, LIST], 2)).toBeNull();
    expect(landingReturn(["/home", CANVAS, ""], 2)).toBeNull();
    expect(landingReturn(tabs, 5)).toBeNull();
  });
});

describe("what a closed tab still owes (WS-46)", () => {
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
  test("nothing owed is null, so the frame is dropped at once", () => {
    expect(owedNow([])).toBeNull();
    expect(owedNow([() => null, () => null])).toBeNull();
    // A hold that throws owes nothing.
    expect(
      owedNow([
        () => {
          throw new Error("broken");
        },
      ]),
    ).toBeNull();
  });
  test("owed work settles once every hold has, a failed one included", async () => {
    let done = false;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const owed = owedNow([() => null, () => slow, () => Promise.reject(new Error("refused"))]);
    expect(owed).not.toBeNull();
    void owed!.then(() => (done = true));
    await tick(5);
    expect(done).toBe(false);
    release();
    await owed;
    expect(done).toBe(true);
  });
});

describe("host URL codec", () => {
  test("Home alone carries no _tabs", () => {
    expect(encodeTabsParam(["/home"], 0)).toBeNull();
    expect(buildHostUrl(["/home"], 0)).toBe("/home");
  });
  test("the active tab's own url, then every tab with the active slot a dot", () => {
    const url = buildHostUrl(["/home", FOLDER + "?sort=name", "/tasks"], 1);
    expect(url).toBe(FOLDER + "?sort=name&_tabs=%2Fhome,.,%2Ftasks");
    expect(parseHostUrl(url)).toEqual({ tabs: ["/home", FOLDER + "?sort=name", "/tasks"], active: 1, right: null, pinned: 1 });
  });
  test("a layout query with literal & survives byte for byte", () => {
    const panel = "/explorer/view/_panel?_layout=(a&b)";
    const url = buildHostUrl(["/home", panel], 1);
    expect(url.startsWith(panel + "&_tabs=")).toBe(true);
    expect(parseHostUrl(url).tabs[1]).toBe(panel);
  });
  test("a non-SPA or embed active tab keeps the host on Home and is named with !", () => {
    const render = "/render?path=/a/b.html";
    const url = buildHostUrl(["/home", render], 1);
    expect(url).toBe("/home?_tabs=%2Fhome,!" + encodeURIComponent(render));
    expect(parseHostUrl(url)).toEqual({ tabs: ["/home", render], active: 1, right: null, pinned: 1 });
    expect(pageUrlOf(url)).toBe(render);
    const embed = "/explorer/embed/a";
    expect(buildHostUrl(["/home", embed], 1).startsWith("/home?")).toBe(true);
  });
  test("_right is carried through, opaque, after _tabs", () => {
    const url = buildHostUrl(["/home", "/tasks"], 1, "chat:abc");
    expect(url).toBe("/tasks?_tabs=%2Fhome,.&_right=chat:abc");
    expect(parseHostUrl(url).right).toBe("chat:abc");
    expect(buildHostUrl(["/home"], 0, "x")).toBe("/home?_right=x");
    expect(pageUrlOf(url)).toBe("/tasks");
  });
  test("a list without Home gets it at 0 (its entry's per-tab arrays then do not line up)", () => {
    expect(parseHostUrl(FILE)).toEqual({ tabs: ["/home", FILE], active: 1, right: null, pinned: 1, reordered: true });
    expect(parseHostUrl("/")).toEqual({ tabs: ["/home"], active: 0, right: null, pinned: 1 });
    expect(parseHostUrl(FILE + "?_tabs=" + encodeURIComponent("/tasks") + ",.,%2Fhome")).toEqual({
      tabs: ["/home", "/tasks", FILE],
      active: 2,
      right: null,
      pinned: 1,
      reordered: true,
    });
  });
  test("junk degrades: foreign items dropped, a missing active slot is the location", () => {
    const url = "/tasks?_tabs=" + encodeURIComponent("https://evil.example/") + ",%E0%A4%A,%2Fhome";
    expect(parseHostUrl(url)).toEqual({ tabs: ["/home", "/tasks"], active: 1, right: null, pinned: 1, reordered: true });
  });
  test("one Home: a second is dropped, the active one kept, `/` spelled `/home`", () => {
    const url = "/?_tabs=%2Fhome%3Fa%3D1," + encodeURIComponent(FILE) + ",.";
    expect(parseHostUrl(url)).toEqual({ tabs: ["/home", FILE], active: 0, right: null, pinned: 1, reordered: true });
  });
});

describe("isSpaUrl", () => {
  test("shell routes and the explorer, not /render or the wizard", () => {
    expect(isSpaUrl("/home")).toBe(true);
    expect(isSpaUrl("/apps/Users/me/app")).toBe(true);
    expect(isSpaUrl(FILE)).toBe(true);
    expect(isSpaUrl("/render?path=/x")).toBe(false);
    expect(isSpaUrl("/onboarding")).toBe(false);
  });
});

describe("tabLabel", () => {
  test("the frame's title minus the brand, else the leaf", () => {
    expect(tabLabel(FILE, "a.html – Fused", "Fused")).toBe("a.html");
    expect(tabLabel(FILE, "", "Fused")).toBe("a.html");
    // A desk app's entry page whose frame has not titled itself: the app's name (D1595)…
    expect(tabLabel(FILE, "", "Fused", "My App")).toBe("My App");
    expect(tabLabel(FILE, "Fused", "Fused", "My App")).toBe("My App");
    // The interim file-name title ("a.html") is not a name while the app's is known.
    expect(tabLabel(FILE, "a.html – Fused", "Fused", "My App")).toBe("My App");
    expect(tabLabel(FILE, "a.html", "Fused", "My App")).toBe("My App");
    // …until the page says its own.
    expect(tabLabel(FILE, "Dashboard – Fused", "Fused", "My App")).toBe("Dashboard");
    expect(tabLabel("/home?x=1", "Something", "Fused")).toBe("Home");
    expect(tabLabel("/render?path=/a/app.html", null, "Fused")).toBe("app.html");
  });
  test("the Bots tab is \"Bots\": the page's title marks stay in the window's title (WS-50)", () => {
    expect(tabLabel("/bots/b1", "(2) Bots – Fused", "Fused")).toBe("Bots");
    expect(tabLabel("/bots", "? Bots – Fused", "Fused")).toBe("Bots");
    expect(tabLabel("/bots/apps", "● Bots – Fused", "Fused")).toBe("Bots");
    expect(tabLabel("/bots/b1", "", "Fused")).toBe("Bots");
    // Another page's title is its own, marks and all.
    expect(tabLabel(FILE, "(2) a.html – Fused", "Fused")).toBe("(2) a.html");
  });
});

describe("a tab that has not loaded yet", () => {
  test("a shell page says its own name, not a path segment", () => {
    expect(tabLabel("/marketplace", "", "Fused")).toBe("Community");
    expect(tabLabel("/marketplace/installed", null, "Fused")).toBe("Community");
    expect(tabLabel("/ai-models/playground?model=x", "", "Fused")).toBe("AI Models");
    expect(tabLabel("/preferences?tab=integrations", "", "Fused")).toBe("Preferences");
    // An app page and a canvas are named by their own last segment.
    expect(tabLabel("/apps/Users/me/My%20App", "", "Fused")).toBe("My App");
    expect(tabLabel("/canvases/prod/sales", "", "Fused")).toBe("sales");
    // A title, once read, still wins.
    expect(tabLabel("/marketplace/app/x", "Poster maker – Fused", "Fused")).toBe("Poster maker");    // A canvas's title loses its "Canvas: " — the glyph says it.
    expect(tabLabel("/canvases/prod/sales", "Canvas: sales · Fused prod – Fused", "Fused")).toBe("sales · Fused prod");
    expect(tabLabel("/apps/x", "Canvas: notes", "Fused")).toBe("Canvas: notes");
  });
  test("its icon is its kind's", () => {
    expect(tabKind("/")).toBe("home");
    expect(tabKind("/home?q=a")).toBe("home");
    expect(tabKind("/ai-models/local")).toBe("models");
    expect(tabKind("/marketplace")).toBe("community");
    expect(tabKind("/preferences")).toBe("settings");
    expect(tabKind("/apps")).toBe("app");
    expect(tabKind("/apps/Users/me/app")).toBe("app");
    expect(tabKind("/canvases/prod/sales")).toBe("canvas");
    expect(tabKind("/explorer/view/Users/me/Downloads?_side=off")).toBe("folder");
    expect(tabKind(FILE)).toBe("file");
    expect(tabKind("/explorer/view/Users/me/.config")).toBe("folder");
    expect(tabKind("/explorer/view/_tab?_layout=(/a,/b)")).toBe("page");
    expect(tabKind("/render?path=/a/app.html")).toBe("page");
  });
});

describe("parseRight / encodeRight", () => {
  const views: RightView[] = [
    { kind: "chat", file: "/Users/me/a b:c.html", query: "" },
    { kind: "chat", file: "/Users/me/dir", query: "session_id=s1&msg=m%3A1" },
    { kind: "mode", mode: "code", file: "/Users/me/a.html" },
  ];
  test("round-trips every view, `:` always escaped in arguments", () => {
    for (const v of views) {
      const raw = encodeRight(v);
      expect(parseRight(raw)).toEqual(v);
      // Query-safe as a param value: nothing that would end it.
      expect(raw).not.toMatch(/[&#?= ]/);
    }
  });
  test("short spellings", () => {
    expect(encodeRight({ kind: "chat", file: "/a", query: "" })).toBe("chat:%2Fa:");
  });
  test("junk is closed", () => {
    for (const raw of [null, "", "nope", "chat", "chat:%2Fa", "chat::x", "git:", "git:%2FUsers%2Fme%2Fdir", "mode:code", "bots", "bots:%2Fbots%2Fb1", "bots:%2Fhome", "tasks", "tasks:k1", "tasks::%2Fa", "tasks:%E0"]) {
      expect(parseRight(raw)).toBeNull();
    }
  });
  test("a leading ? on a chat query is dropped", () => {
    expect(parseRight("chat:%2Fa:%3Fsession_id%3Ds")).toEqual({ kind: "chat", file: "/a", query: "session_id=s" });
  });
  test("sameRight and rightSession", () => {
    expect(sameRight({ kind: "chat", file: "/a", query: "" }, null)).toBe(false);
    expect(sameRight(null, null)).toBe(true);
    // A chat is its file and conversation; its own params are not another chat.
    expect(sameRight({ kind: "chat", file: "/a", query: "session_id=s&split=1" }, { kind: "chat", file: "/a", query: "session_id=s" })).toBe(true);
    expect(sameRight({ kind: "chat", file: "/a", query: "session_id=s" }, { kind: "chat", file: "/a", query: "" })).toBe(false);
    expect(sameRight({ kind: "chat", file: "/a", query: "" }, { kind: "chat", file: "/b", query: "" })).toBe(false);
    // A run the opened view names is another chat to show (a canvas fix).
    expect(sameRight({ kind: "chat", file: "/a", query: "" }, { kind: "chat", file: "/a", query: "run=r1" })).toBe(false);
    expect(sameRight({ kind: "chat", file: "/a", query: "run=r1" }, { kind: "chat", file: "/a", query: "run=r1&split=1" })).toBe(true);
    // A home door naming an agent is another view from a home on another (or none).
    expect(sameRight({ kind: "chat", file: "/a", query: "" }, { kind: "chat", file: "/a", query: "backend=codex" })).toBe(false);
    expect(sameRight({ kind: "chat", file: "/a", query: "backend=claude" }, { kind: "chat", file: "/a", query: "backend=codex" })).toBe(false);
    expect(sameRight({ kind: "chat", file: "/a", query: "backend=codex&split=1" }, { kind: "chat", file: "/a", query: "backend=codex" })).toBe(true);
    // …one naming none is any home; a conversation is its session, agent or not.
    expect(sameRight({ kind: "chat", file: "/a", query: "backend=codex" }, { kind: "chat", file: "/a", query: "" })).toBe(true);
    expect(sameRight({ kind: "chat", file: "/a", query: "session_id=s" }, { kind: "chat", file: "/a", query: "session_id=s&backend=codex" })).toBe(true);
    // A run-only chat on screen is not the home + asks for.
    expect(sameRight({ kind: "chat", file: "/a", query: "run=r1" }, { kind: "chat", file: "/a", query: "" })).toBe(false);
    expect(sameRight({ kind: "chat", file: "/a", query: "session_id=s&run=r1" }, { kind: "chat", file: "/a", query: "session_id=s" })).toBe(true);
    expect(rightSession({ kind: "chat", file: "/a", query: "session_id=s1" })).toBe("s1");
    expect(rightSession({ kind: "chat", file: "/a", query: "" })).toBeNull();
  });
});

describe("classifyNav", () => {
  test("a chat door goes right, with only the door params", () => {
    expect(classifyNav("/explorer/view/Users/me/dir?_side=claude&sort=name&session_id=s1&queued=")).toEqual({
      side: "right",
      view: { kind: "chat", file: "/Users/me/dir", query: "session_id=s1" },
    });
    expect(classifyNav("/explorer/view/Users/me/a%20b.html?_side=claude&backend=codex&session_id=")).toEqual({
      side: "right",
      view: { kind: "chat", file: "/Users/me/a b.html", query: "backend=codex" },
    });
    expect(classifyNav("/explorer/view/Users/me/a.html?_mode=claude&session_id=s2")).toEqual({
      side: "right",
      view: { kind: "chat", file: "/Users/me/a.html", query: "session_id=s2" },
    });
  });
  test("_pane=both marks the door as wanting the file on the left too", () => {
    expect(classifyNav("/explorer/view/Users/me/dir?_side=claude&_pane=both&session_id=s1")).toEqual({
      side: "right",
      both: true,
      view: { kind: "chat", file: "/Users/me/dir", query: "session_id=s1" },
    });
    // The marker is the door's, not the chat's: it never rides the panel query.
    expect(classifyNav("/explorer/view/Users/me/a.html?_mode=claude&_pane=both&session_id=s2")).toEqual({
      side: "right",
      both: true,
      view: { kind: "chat", file: "/Users/me/a.html", query: "session_id=s2" },
    });
    // Any other value is no ask, and the door stays panel-only.
    expect(classifyNav("/explorer/view/Users/me/dir?_side=claude&_pane=one&session_id=s1")).toEqual({
      side: "right",
      view: { kind: "chat", file: "/Users/me/dir", query: "session_id=s1" },
    });
  });
  test("Git is the page's own mode: left (WS-25)", () => {
    expect(classifyNav("/explorer/view/Users/me/dir?_side=git")).toEqual({ side: "left" });
    expect(classifyNav("/explorer/view/Users/me/a.py?_mode=git")).toEqual({ side: "left" });
  });
  test("the Tasks page is a page on the left, whatever it asks for (WS-49)", () => {
    for (const u of ["/tasks", "/tasks?peek=k1", "/tasks?seed=%2FUsers%2Fme%2Fa", "/tasks?new=1", "/tasks?project=%2Fa"]) {
      expect(classifyNav(u)).toEqual({ side: "left" });
    }
  });
  test("the Bots page is a page on the left, whatever it shows (WS-50)", () => {
    for (const u of ["/bots", "/bots/b1?tab=x", "/bots/apps/x", "/bots/tasks?task=k"]) {
      expect(classifyNav(u)).toEqual({ side: "left" });
    }
  });
  test("a canvas task door asks the host by session", () => {
    expect(classifyNav("/canvases/prod/my_canvas?session_id=s9")).toEqual({ side: "session", sessionId: "s9", query: "session_id=s9" });
    // The door's other params ride with the session (a message row's anchor,
    // a run, the model and effort), in the door's own order; the canvas's
    // own params do not.
    expect(classifyNav("/canvases/prod/my_canvas?node=n&msg=m1&session_id=s9&model=opus&effort=high")).toEqual({
      side: "session",
      sessionId: "s9",
      query: "session_id=s9&msg=m1&model=opus&effort=high",
    });
    expect(classifyNav("/canvases/prod/my_canvas")).toEqual({ side: "left" });
    expect(classifyNav("/canvases")).toEqual({ side: "left" });
  });
  test("everything else is left", () => {
    for (const u of [FILE, FOLDER, FOLDER + "?_side=off", FILE + "?_mode=code", "/home", "/apps/x", "/botsy", "/render?path=/a"]) {
      expect(classifyNav(u)).toEqual({ side: "left" });
    }
  });
});

describe("splitArrival", () => {
  test("a chat pane on a folder: right chat, the tab keeps the folder", () => {
    expect(splitArrival(FOLDER + "?sort=name&_side=claude&session_id=s1")).toEqual({
      keep: FOLDER + "?sort=name",
      right: { kind: "chat", file: "/Users/me/dir", query: "session_id=s1" },
    });
  });
  test("_pane=both is spent in the split: the chat goes right, the tab keeps the folder without it", () => {
    expect(splitArrival(FOLDER + "?sort=name&_side=claude&_pane=both&session_id=s1")).toEqual({
      keep: FOLDER + "?sort=name",
      right: { kind: "chat", file: "/Users/me/dir", query: "session_id=s1" },
    });
  });
  test("_mode=git stays the tab's own mode; _side=git becomes it (WS-25)", () => {
    expect(splitArrival(FILE + "?_mode=git")).toEqual({ keep: FILE + "?_mode=git", right: null });
    expect(splitArrival(FOLDER + "?sort=name&_side=git")).toEqual({ keep: FOLDER + "?sort=name&_mode=git", right: null });
    // A chat door that also names Git: the chat goes right, the tab on Git.
    expect(splitArrival(FOLDER + "?_side=claude&_mode=git&session_id=s1")).toEqual({
      keep: FOLDER + "?_mode=git",
      right: { kind: "chat", file: "/Users/me/dir", query: "session_id=s1" },
    });
  });
  test("the pane's params are read decoded; every other param is kept byte for byte", () => {
    expect(splitArrival(FOLDER + "?q=a%20b&_side=%63laude&session%5Fid=s1&x=%2F")).toEqual({
      keep: FOLDER + "?q=a%20b&x=%2F",
      right: { kind: "chat", file: "/Users/me/dir", query: "session_id=s1" },
    });
  });
  test("a canvas task's door: the tab keeps the canvas, the session is the host's to find (WS-34)", () => {
    expect(splitArrival("/canvases/prod/c?session_id=s1")).toEqual({ keep: "/canvases/prod/c", right: null });
    // Every door param leaves the tab URL with the session; the canvas's own stay.
    expect(splitArrival("/canvases/prod/c?node=n&session_id=s1&msg=m1&run=r1&model=opus")).toEqual({
      keep: "/canvases/prod/c?node=n",
      right: null,
    });
    expect(splitArrival("/canvases/prod/c?node=n&session%5Fid=s1&node_file=n.py#h")).toEqual({
      keep: "/canvases/prod/c?node=n&node_file=n.py#h",
      right: null,
    });
    // No session named (or an empty one): the canvas as it is.
    for (const u of ["/canvases/prod/c", "/canvases/prod/c?node=n", "/canvases/prod/c?session_id="]) {
      expect(splitArrival(u)).toEqual({ keep: u, right: null });
    }
  });
  test("no pane: kept as is", () => {
    expect(splitArrival(FILE + "?_mode=code")).toEqual({ keep: FILE + "?_mode=code", right: null });
    expect(splitArrival(FOLDER + "?_side=off")).toEqual({ keep: FOLDER + "?_side=off", right: null });
    expect(splitArrival("/tasks?peek=k")).toEqual({ keep: "/tasks?peek=k", right: null });
  });
});

describe("placeOfUrl (an unloaded tab's rail place, WS-27)", () => {
  test("an app page is its folder", () => {
    expect(placeOfUrl("/apps/Users/me/my%20app?_tab=tasks")).toEqual({ kind: "folder", dir: "/Users/me/my app", word: "App" });
  });
  test("a canvas page is its canvas, its clone not known", () => {
    expect(placeOfUrl("/canvases/prod/demo_1?node=x")).toEqual({ kind: "canvas", env: "prod", name: "demo_1", dir: null });
    // A named deployment's key is an env segment like any other.
    expect(placeOfUrl("/canvases/acme/demo")).toEqual({ kind: "canvas", env: "acme", name: "demo", dir: null });
    // Not a key's shape (one letter, upper case): no canvas page.
    expect(placeOfUrl("/canvases/x/demo")).toBeNull();
    expect(placeOfUrl("/canvases/Nope/demo")).toBeNull();
  });
  test("an explorer folder, or a file in its parent folder", () => {
    expect(placeOfUrl(FOLDER + "?sort=name")).toEqual({ kind: "folder", dir: "/Users/me/dir" });
    expect(placeOfUrl(FILE)).toEqual({ kind: "file", file: "/Users/me/a.html", dir: "/Users/me" });
    expect(placeOfUrl("/explorer/view/Users/me/b%20c.py")).toEqual({ kind: "file", file: "/Users/me/b c.py", dir: "/Users/me" });
  });
  test("anything else has no place", () => {
    for (const u of ["/home", "/tasks", "/ai-models", "/marketplace", "/preferences", "/explorer", "/explorer/view/_panel", "/explorer/view/s3:/bucket/k", "/render?path=/a"]) {
      expect(placeOfUrl(u)).toBeNull();
    }
  });
});

describe("a host booting on Tasks or Bots keeps the tab (WS-49, WS-50)", () => {
  test("a deep link is its own tab, shown; nothing goes to the panel", () => {
    for (const u of ["/tasks?peek=k1", "/bots/x"]) {
      const parsed = parseHostUrl(u);
      expect(parsed).toEqual({ tabs: ["/home", u], active: 1, right: null, pinned: 1, reordered: true });
      expect(adoptLegacyRight(parsed)).toBe(parsed);
    }
  });
});

describe("an old host URL's `_right` naming the panel's Tasks or Bots (WS-49, WS-50)", () => {
  test("its Tasks page, as a tab's address", () => {
    expect(legacyRightUrl("tasks")).toBe("/tasks");
    expect(legacyRightUrl("tasks:pending%3Aabc")).toBe("/tasks?peek=pending%3Aabc");
    expect(legacyRightUrl("tasks::%2FUsers%2Fme%2Fa:%2FUsers%2Fme%2Fb")).toBe("/tasks?seed=%2FUsers%2Fme%2Fa&seed=%2FUsers%2Fme%2Fb");
    expect(legacyRightUrl("tasks:k1:%2Fa")).toBe("/tasks?seed=%2Fa&peek=k1");
  });
  test("its Bots page, as a tab's address", () => {
    expect(legacyRightUrl("bots")).toBe("/bots");
    expect(legacyRightUrl("bots:")).toBe("/bots");
    expect(legacyRightUrl("bots:%2Fbots%2Fb1%3Ftab%3Dlog%26x%3Da%3Ab")).toBe("/bots/b1?tab=log&x=a:b");
    expect(legacyRightUrl("bots:%2Fbots%2Fapps")).toBe("/bots/apps");
  });
  test("anything else, a malformed one included, is none", () => {
    for (const raw of [null, "", "chat:%2Fa:", "tasks:%E0", "tasks::rel", "taskss", "botsy", "bots:%2Fhome", "bots:%2Fbots:x", "bots:%E0", "bots:%2F%2Fevil.example%2Fbots"]) {
      expect(legacyRightUrl(raw)).toBeNull();
    }
  });
  test("a host on one comes up with a Tasks tab at the end, shown, the panel closed", () => {
    const parsed = parseHostUrl(buildHostUrl(["/home", FOLDER], 1, "tasks:k1"));
    expect(adoptLegacyRight(parsed)).toEqual({ tabs: ["/home", FOLDER, "/tasks?peek=k1"], active: 2, right: null, pinned: 1 });
  });
  test("…or on the Tasks tab it already has, which takes that address", () => {
    const parsed = parseHostUrl(buildHostUrl(["/home", "/tasks?view=board", FOLDER], 2, "tasks::%2Fa"));
    expect(adoptLegacyRight(parsed)).toEqual({ tabs: ["/home", "/tasks?seed=%2Fa", FOLDER], active: 1, right: null, pinned: 1 });
  });
  test("a bare `bots` shows the Bots tab standing and keeps the bot it is on", () => {
    const standing = parseHostUrl(buildHostUrl(["/home", "/bots/b1", FOLDER], 2, "bots"));
    expect(adoptLegacyRight(standing)).toEqual({ tabs: ["/home", "/bots/b1", FOLDER], active: 1, right: null, pinned: 1 });
  });
  test("a Bots view comes up as the Bots tab: a new one at the end, or the one standing, on its address", () => {
    const fresh = parseHostUrl(buildHostUrl(["/home", FOLDER], 1, "bots:%2Fbots%2Fb1"));
    expect(adoptLegacyRight(fresh)).toEqual({ tabs: ["/home", FOLDER, "/bots/b1"], active: 2, right: null, pinned: 1 });
    const standing = parseHostUrl(buildHostUrl(["/home", "/bots/apps", FOLDER], 2, "bots:%2Fbots%2Fb2"));
    expect(adoptLegacyRight(standing)).toEqual({ tabs: ["/home", "/bots/b2", FOLDER], active: 1, right: null, pinned: 1 });
  });
  test("any other URL is left as it is (the same object)", () => {
    const parsed = parseHostUrl(buildHostUrl(["/home", FOLDER], 1, "chat:%2Fa:"));
    expect(adoptLegacyRight(parsed)).toBe(parsed);
  });
});

describe("the native bot tile in a host (WS-50)", () => {
  const fire = (detail: unknown) => {
    const opened: string[] = [];
    const target = new EventTarget();
    target.addEventListener("fused:bots-open", botsOpenListener((u) => opened.push(u)));
    // `dispatchEvent` is false once a listener took it: the native side then
    // never rewrites the window's address (mac_window.py `show_bot`).
    const notTaken = target.dispatchEvent(new CustomEvent("fused:bots-open", { detail, cancelable: true }));
    return { opened, notTaken };
  };
  test("taken, and the Bots tab opened on that bot", () => {
    expect(fire({ id: "ab12cd34" })).toEqual({ opened: ["/bots/ab12cd34"], notTaken: false });
    expect(fire({ id: "my bot" })).toEqual({ opened: ["/bots/my%20bot"], notTaken: false });
  });
  test("an id that names no bot is still taken: the Bots page itself, never the host's address rewritten", () => {
    for (const detail of [null, {}, { id: "" }, { id: 7 }, { id: "apps" }, { id: "a/b" }]) {
      expect(fire(detail)).toEqual({ opened: ["/bots"], notTaken: false });
    }
  });
});

test("the panel's task chat, as the tabs hear it (WS-49)", () => {
  expect(panelChatOf(null)).toBeNull();
  expect(panelChatOf({ kind: "mode", mode: "code", file: "/a" })).toBeNull();
  expect(panelChatOf({ kind: "chat", file: "/a", query: "" })).toBeNull();
  expect(panelChatOf({ kind: "chat", file: "/a", query: "session_id=s1&msg=m" })).toEqual({ sessionId: "s1", queued: null });
  expect(panelChatOf({ kind: "chat", file: "/a", query: "queued=e1" })).toEqual({ sessionId: null, queued: "e1" });
});

test("a canvas fix's door opens the clone's chat on its run (WS-35)", () => {
  expect(classifyNav(chatUrl("/Users/me/clone", "") + "&run=r1")).toEqual({
    side: "right",
    view: { kind: "chat", file: "/Users/me/clone", query: "run=r1" },
  });
});

test("an app landing's door carries the run's model and effort into the panel chat", () => {
  // The pills of the panel's chat open on what the turn ran with.
  const door = appLandingUrl("/Users/me/app/index.html", "r1", "opus", "high", "codex");
  expect(door).toBe("/explorer/view/Users/me/app/index.html?_side=claude&run=r1&model=opus&effort=high&backend=codex");
  expect(classifyNav(door)).toEqual({
    side: "right",
    view: { kind: "chat", file: "/Users/me/app/index.html", query: "backend=codex&run=r1&model=opus&effort=high" },
  });
  // …and the tab keeps none of them.
  expect(splitArrival(door).keep).toBe("/explorer/view/Users/me/app/index.html");
  // A page's own `model` is the page's while no door is named.
  expect(splitArrival("/explorer/view/Users/me/app/index.html?model=opus")).toEqual({
    keep: "/explorer/view/Users/me/app/index.html?model=opus",
    right: null,
  });
});

describe("favouritePageUrl (a favourite opens its page)", () => {
  test("a favourite saved on a chat pane opens the page, without the chat", () => {
    const stored = FOLDER + "?sort=name&_side=claude&session_id=s1&msg=m1";
    expect(favouritePageUrl(stored)).toBe(FOLDER + "?sort=name");
    expect(classifyNav(favouritePageUrl(stored))).toEqual({ side: "left" });
    expect(favouritePageUrl(FILE + "?_mode=claude&session_id=s1")).toBe(FILE);
    // The door itself (a task row, a notice) still goes to the panel.
    expect(classifyNav(stored).side).toBe("right");
  });
  test("one saved on the Git pane opens the page's Git mode", () => {
    expect(favouritePageUrl(FOLDER + "?_side=git")).toBe(FOLDER + "?_mode=git");
  });
  test("a canvas saved on a task's door opens the canvas, without that chat", () => {
    expect(favouritePageUrl("/canvases/prod/c?node=n&session_id=s1")).toBe("/canvases/prod/c?node=n");
    expect(classifyNav(favouritePageUrl("/canvases/prod/c?session_id=s1"))).toEqual({ side: "left" });
  });
  test("any other favourite as it is stored", () => {
    for (const u of [FILE, FILE + "?_mode=code&q=a%20b", FOLDER + "?session_id=s1", "/canvases/prod/c?node=n", "/tasks?peek=k", "/apps/x"]) {
      expect(favouritePageUrl(u)).toBe(u);
    }
  });
});

test("a mode view carries the tab's revision (absent = live)", () => {
  const live: RightView = { kind: "mode", mode: "code", file: "/a/b.py" };
  const snap: RightView = { kind: "mode", mode: "code", file: "/a/b.py", rev: "abc123" };
  expect(encodeRight(live)).toBe("mode:code:%2Fa%2Fb.py");
  expect(encodeRight(snap)).toBe("mode:code:%2Fa%2Fb.py:abc123");
  expect(parseRight(encodeRight(snap))).toEqual(snap);
  expect(parseRight(encodeRight(live))).toEqual(live);
  expect(sameRight(live, snap)).toBe(false);
  expect(parseRight("mode:code:%2Fa:r:x")).toBeNull();
});

describe("panelLayout (WS-17)", () => {
  test("side by side while the tabs keep 320 and the panel 380", () => {
    expect(panelLayout(1200, 48, 320, 380)).toEqual({ overlay: false, width: 380 });
    expect(panelLayout(748, 48, 320, 380).overlay).toBe(false);
  });
  test("a narrower row makes it a drawer over the whole row, less the rail", () => {
    expect(panelLayout(747, 48, 320, 380)).toEqual({ overlay: true, width: 699 });
    expect(panelLayout(300, 48, 320, 380)).toEqual({ overlay: true, width: 252 });
  });
});

describe("chatHoldKey (WS-33)", () => {
  const rows = [
    { key: "k-run", session_id: "s1" },
    { key: "pending:e9", session_id: null },
  ];
  test("a session's row key, else the session id", () => {
    expect(chatHoldKey("s1", null, rows)).toBe("k-run");
    expect(chatHoldKey("s2", null, rows)).toBe("s2");
  });
  test("a chat that has not run is its pending row", () => {
    expect(chatHoldKey(null, "e9", rows)).toBe("pending:e9");
  });
  test("a Claude home holds nothing", () => {
    expect(chatHoldKey(null, null, rows)).toBeNull();
  });
});

describe("what a restored tab may be", () => {
  test("a path this origin serves, as a browser would resolve it", () => {
    expect(isPlainPath("/explorer/view/Users/me/a b.html?x=1")).toBe(true);
    expect(isPlainPath("//evil.example/x")).toBe(false);
    // The URL parser reads a backslash as a slash and drops tabs / newlines.
    expect(isPlainPath("/\\evil.example/x")).toBe(false);
    expect(isPlainPath("/\t/evil.example/x")).toBe(false);
    expect(isPlainPath("/\n/evil.example/x")).toBe(false);
    expect(isPlainPath("https://evil.example/")).toBe(false);
  });
  test("such an item in _tabs is dropped, not framed", () => {
    const bad = encodeURIComponent("/\\evil.example/page");
    expect(parseHostUrl("/home?_tabs=.," + bad).tabs).toEqual(["/home"]);
  });
  test("an embed spelling, however it is written, is never the host's own address", () => {
    // `embed=%31` decodes to embed=1 at boot (router IS_QUERY_EMBED).
    expect(buildHostUrl(["/home", "/tasks?embed=%31"], 1)).toMatch(/^\/home\?_tabs=/);
    expect(buildHostUrl(["/home", "/tasks?embed=1"], 1)).toMatch(/^\/home\?_tabs=/);
    expect(buildHostUrl(["/home", "/tasks?embedded=1"], 1)).toMatch(/^\/tasks\?embedded=1&_tabs=/);
  });
});

describe("a run that became its session (the canvas fix chat)", () => {
  const chat = (query: string): RightView => ({ kind: "chat", file: "/clone", query });
  test("the chat's own write from run to session is the pair", () => {
    expect(adoptedRun("run=r1", "session_id=s1")).toEqual(["r1", "s1"]);
    expect(adoptedRun("run=r1&split=1", "session_id=s1&split=1")).toEqual(["r1", "s1"]);
    expect(adoptedRun("run=r1", "run=r1")).toBeNull();
    expect(adoptedRun("session_id=s0&run=r1", "session_id=s1")).toBeNull();
    expect(adoptedRun("", "session_id=s1")).toBeNull();
  });
  test("a door on that run is the chat on screen, not a new view", () => {
    const adopted = (run: string) => (run === "r1" ? "s1" : undefined);
    expect(sameRight(chat("session_id=s1"), chat("run=r1"), adopted)).toBe(true);
    expect(sameRight(chat("run=r1"), chat("run=r1"), adopted)).toBe(true);
    // Another session on the same file, or a run nobody adopted: a new view.
    expect(sameRight(chat("session_id=s2"), chat("run=r1"), adopted)).toBe(false);
    expect(sameRight(chat("session_id=s1"), chat("run=r9"), adopted)).toBe(false);
    expect(sameRight(chat("session_id=s1"), chat("run=r1"))).toBe(false);
    expect(sameRight(chat(""), chat("run=r1"), adopted)).toBe(false);
  });
});

describe("asRailPlace (a place remembered in the history entry)", () => {
  test("a place comes back as itself", () => {
    expect(asRailPlace({ kind: "folder", dir: "/Users/me/data.v2" })).toEqual({ kind: "folder", dir: "/Users/me/data.v2" });
    expect(asRailPlace({ kind: "folder", dir: "/a", word: "App", sessionless: true })).toEqual({ kind: "folder", dir: "/a", word: "App" });
    expect(asRailPlace({ kind: "file", file: "/a/Makefile", dir: "/a" })).toEqual({ kind: "file", file: "/a/Makefile", dir: "/a" });
    expect(asRailPlace({ kind: "canvas", env: "prod", name: "sales", dir: null, file: "hex.py" })).toEqual({
      kind: "canvas",
      env: "prod",
      name: "sales",
      dir: null,
      file: "hex.py",
    });
  });
  test("anything else is no place", () => {
    for (const x of [null, undefined, "folder", 3, {}, { kind: "folder" }, { kind: "folder", dir: "" }, { kind: "file", file: 1 }, { kind: "canvas", env: "x", name: "a", dir: null }]) {
      expect(asRailPlace(x)).toBeNull();
    }
  });
});

describe("a tab's own armed bookmark (WS-38)", () => {
  const docA = { n: "a" };
  const docB = { n: "b" };
  const arm = { id: "b1", url: "/explorer/view/Users/me/a.html?x=1" };

  test("a tab that says what it follows is held with the document that said it", () => {
    expect(nextTabArm(undefined, docA, arm)).toEqual({ doc: docA, arm });
    // Copied out of the frame's realm: never the object it was handed.
    expect((nextTabArm(undefined, docA, arm) as { arm: object }).arm).not.toBe(arm);
  });
  test("the same arm from the same document changes nothing; a new url (Update bookmark) or a new document does", () => {
    const held = { doc: docA, arm };
    expect(nextTabArm(held, docA, { ...arm })).toBe("same");
    expect(nextTabArm(held, docA, { ...arm, url: arm.url + "&y=2" })).toEqual({ doc: docA, arm: { ...arm, url: arm.url + "&y=2" } });
    expect(nextTabArm(held, docB, { ...arm })).toEqual({ doc: docB, arm });
  });
  test("letting go clears it; letting go of nothing changes nothing", () => {
    expect(nextTabArm({ doc: docA, arm }, docA, null)).toBeNull();
    expect(nextTabArm(undefined, docA, null)).toBe("same");
  });
  test("anything that is not an arm reads as letting go", () => {
    for (const said of [undefined, "b1", 3, {}, { id: "b1" }, { id: 1, url: "/x" }, { id: "", url: "/x" }, { id: "b1", url: "" }]) {
      expect(nextTabArm({ doc: docA, arm }, docA, said)).toBeNull();
      expect(nextTabArm(undefined, docA, said)).toBe("same");
    }
  });
  test("the arm is the document's: after a reload, or with no frame, the tab follows nothing", () => {
    const held = { doc: docA, arm };
    expect(liveTabArm(held, docA)).toEqual(arm);
    expect(liveTabArm(held, docB)).toBeNull();
    expect(liveTabArm(held, null)).toBeNull();
    expect(liveTabArm({ doc: null, arm }, null)).toBeNull();
    expect(liveTabArm(undefined, docA)).toBeNull();
  });
});

describe("an arm waiting on its hop (WS-38)", () => {
  const A = { id: "a", url: "/explorer/view/Users/me/a.html?x=1" };
  const B = { id: "b", url: "/explorer/view/Users/me/b.html" };
  const AT_A = "/explorer/view/Users/me/a.html?x=1";
  const AT_A_OTHER_QUERY = "/explorer/view/Users/me/a.html?x=9";
  const ELSEWHERE = "/explorer/view/Users/me/notes.md";
  const routed = (arm: typeof A, hop: number) => ({ arm, hop, load: false });
  const loaded = (arm: typeof A, hop: number) => ({ arm, hop, load: true });
  const riding = (arm: typeof A) => ({ arm, hop: null, load: false });

  test("a hop that went by the router delivers its arm when the tab stands on the bookmark's page", () => {
    expect(settlePendingArm([routed(A, 1)], 1, true, AT_A)).toEqual({ left: [], deliver: A });
    // The page, not the params: the saved params applied, or the page rewrote them.
    expect(settlePendingArm([routed(A, 1)], 1, true, AT_A_OTHER_QUERY)).toEqual({ left: [], deliver: A });
  });
  test("…and spends it without delivering when the tab ended up elsewhere, or cannot be read", () => {
    expect(settlePendingArm([routed(A, 1)], 1, true, ELSEWHERE)).toEqual({ left: [], deliver: null });
    expect(settlePendingArm([routed(A, 1)], 1, true, null)).toEqual({ left: [], deliver: null });
  });
  test("a hop the leave guard refused takes its arm with it, wherever the tab stands", () => {
    expect(settlePendingArm([routed(A, 1)], 1, false, AT_A)).toEqual({ left: [], deliver: null });
  });
  test("a second click dropped while the first is still asked about spends only its own arm", () => {
    // Bookmark A's hop (1) waits on the dialog; bookmark B's (2) is dropped by it.
    const afterDrop = settlePendingArm([routed(A, 1), routed(B, 2)], 2, false, ELSEWHERE);
    expect(afterDrop).toEqual({ left: [routed(A, 1)], deliver: null });
    // The reader then says yes to the first: A is followed.
    expect(settlePendingArm(afterDrop.left, 1, true, AT_A)).toEqual({ left: [], deliver: A });
  });
  test("a number nothing waits on changes nothing (an unarmed hop settling)", () => {
    expect(settlePendingArm([routed(A, 1)], 5, false, AT_A)).toEqual({ left: [routed(A, 1)], deliver: null });
    expect(settlePendingArm([], 5, true, AT_A)).toEqual({ left: [], deliver: null });
  });
  test("a hop that leaves by a full load has gone, not arrived: its arm waits for the new document", () => {
    const gone = settlePendingArm([loaded(A, 3)], 3, true, ELSEWHERE);
    expect(gone).toEqual({ left: [riding(A)], deliver: null });
    expect(landPendingArms(gone.left, AT_A)).toEqual({ left: [], deliver: A });
    // Refused, it never leaves.
    expect(settlePendingArm([loaded(A, 3)], 3, false, ELSEWHERE)).toEqual({ left: [], deliver: null });
  });
  test("a location read spends the arms riding a load: delivered on the bookmark's page, dropped anywhere else", () => {
    expect(landPendingArms([riding(A)], AT_A)).toEqual({ left: [], deliver: A });
    expect(landPendingArms([riding(A)], ELSEWHERE)).toEqual({ left: [], deliver: null });
    expect(landPendingArms([riding(B), riding(A)], AT_A)).toEqual({ left: [], deliver: A });
    expect(landPendingArms([], AT_A)).toEqual({ left: [], deliver: null });
  });
  test("…and leaves a numbered arm alone: a refused hop's arm is never picked up by a later page", () => {
    // The hop is still being asked about; the page changes its own address meanwhile.
    expect(landPendingArms([routed(A, 1)], AT_A_OTHER_QUERY)).toEqual({ left: [routed(A, 1)], deliver: null });
    // Refused: gone. The tab reaching the bookmark's page some other way follows nothing.
    const left = settlePendingArm([routed(A, 1)], 1, false, ELSEWHERE).left;
    expect(landPendingArms(left, AT_A)).toEqual({ left: [], deliver: null });
  });
  test("a new document: numbered arms can no longer settle and go; an arm riding the load stays", () => {
    expect(reloadPendingArms([routed(A, 1), riding(B), loaded(A, 2)])).toEqual([riding(B)]);
  });
});

// THE STRIP IS CHROME'S (owner, 2026-12-04): no scroll; a tab fits its name
// and shrinks with the others when the bar is full. What it shows at a width:
describe("the tab strip: what a tab shows at its width", () => {
  test("Chrome's cutoff: a shrunk inactive tab's × needs 68px of content", () => {
    expect(TAB_CLOSE_MIN).toBe(68);
    expect(tabFit(68, true).tight).toBe(false);
    expect(tabFit(67.9, true).tight).toBe(true);
    // A short name standing whole in its own small tab is not a shrunk tab:
    // its × shows under the pointer as it always did.
    expect(tabFit(30, false)).toEqual({ iconOnly: false, tight: false });
  });
  test("the label goes only when it is cut AND the tab is down to its icon", () => {
    // Icon + gap + less than a letter: one letter's room keeps the label.
    expect(TAB_LABEL_MIN).toBe(26);
    expect(tabFit(26, true).iconOnly).toBe(true);
    expect(tabFit(27, true).iconOnly).toBe(false);
    expect(tabFit(40, true).iconOnly).toBe(false);
    // A short name that fits keeps showing, however narrow its tab.
    expect(tabFit(20, false).iconOnly).toBe(false);
    expect(tabFit(200, true)).toEqual({ iconOnly: false, tight: false });
  });
});

// D1680 (Akshil, 2026-12-14: "when tab size reaches 120px we show the chevron
// … between tab and +"): `shrunk` is every cut tab's width, the bar's share.
describe("the tab strip: full at 120px (the chevron, the icon-only Ask AI)", () => {
  test("no tab shrunk: never full, whatever it was", () => {
    expect(stripFull(false, [])).toBe(false);
    expect(stripFull(true, [])).toBe(false);
  });
  test("comes up once the share is 120px or less (a sub-pixel over still counts)", () => {
    expect(TAB_FULL_AT).toBe(120);
    expect(stripFull(false, [121, 121])).toBe(false);
    expect(stripFull(false, [120.4, 120.4])).toBe(true);
    expect(stripFull(false, [80, 80, 80])).toBe(true);
  });
  test("the chevron's 26px do not flip it back: it holds until the share would still be past the line without it", () => {
    expect(CHEVRON_TAKE).toBe(26);
    // Came up at 120 over two tabs: the chevron took 13 from each.
    expect(stripFull(true, [107, 107])).toBe(true);
    // Room grows: 108 + 13 = 121, still within the slack.
    expect(stripFull(true, [108, 108])).toBe(true);
    // 110 + 13 = 123: without it the tabs would stand past 120 — it goes.
    expect(stripFull(true, [110, 110])).toBe(false);
    // One cut tab carries the whole 26.
    expect(stripFull(true, [96])).toBe(true);
    expect(stripFull(true, [97])).toBe(false);
  });
  test("no flicker: each state, once taken, is the one its own layout reads", () => {
    // Without the chevron at 120 over four tabs; with it, 26 / 4 less each.
    const off = 120;
    const on = off - CHEVRON_TAKE / 4;
    expect(stripFull(false, [off, off, off, off])).toBe(true);
    expect(stripFull(true, [on, on, on, on])).toBe(true);
    // And back: let go at a share whose no-chevron width is past the line.
    const wide = 116;
    expect(stripFull(true, [wide, wide, wide, wide])).toBe(false);
    expect(stripFull(false, [wide + CHEVRON_TAKE / 4, wide + CHEVRON_TAKE / 4, wide + CHEVRON_TAKE / 4, wide + CHEVRON_TAKE / 4])).toBe(false);
  });
});

describe("tab search (the strip's chevron)", () => {
  const T = [
    { id: "h", label: "Home" },
    { id: "a", label: "Sales map" },
    { id: "b", label: "New tab" },
    { id: "c", label: "sales Report" },
  ];
  test("an empty query lists every tab, in strip order, new tabs and Home included", () => {
    expect(searchTabs(T, "").map((t) => t.id)).toEqual(["h", "a", "b", "c"]);
    expect(searchTabs(T, "   ").map((t) => t.id)).toEqual(["h", "a", "b", "c"]);
  });
  test("every word of the query in the label, case aside", () => {
    expect(searchTabs(T, "SALES").map((t) => t.id)).toEqual(["a", "c"]);
    expect(searchTabs(T, "rep sal").map((t) => t.id)).toEqual(["c"]);
    expect(searchTabs(T, "zzz")).toEqual([]);
  });
});

describe("a tab's kind once its page has said where it stands", () => {
  const DOTTED_FOLDER = "/explorer/view/Users/me/data.v2";
  const BARE_FILE = "/explorer/view/Users/me/Makefile";
  test("the URL alone can only guess", () => {
    expect(tabKindOf(DOTTED_FOLDER, null)).toBe("file");
    expect(tabKindOf(BARE_FILE, undefined)).toBe("folder");
  });
  test("the page's own place settles it", () => {
    expect(tabKindOf(DOTTED_FOLDER, { kind: "folder", dir: "/Users/me/data.v2" })).toBe("folder");
    expect(tabKindOf(BARE_FILE, { kind: "file", file: "/Users/me/Makefile", dir: "/Users/me" })).toBe("file");
  });
  test("only for an explorer page: an app or a shell page keeps its own kind", () => {
    expect(tabKindOf("/apps/Users/me/app", { kind: "folder", dir: "/Users/me/app" })).toBe("app");
    expect(tabKindOf("/ai-models", { kind: "folder", dir: "/x" })).toBe("models");
  });
  test("a Git view wears Git, read off its live URL (D1551)", () => {
    const place = { kind: "folder" as const, dir: "/Users/me/repo" };
    expect(tabKindOf("/explorer/view/Users/me/repo?_mode=git", place)).toBe("git");
    expect(tabKindOf("/explorer/view/Users/me/repo?sort=a&_mode=%67it", place)).toBe("git");
    expect(tabKindOf("/explorer/view/Users/me/repo/a.py?_mode=git", null)).toBe("git");
    // Switched back in place: its folder again; another mode is not Git.
    expect(tabKindOf("/explorer/view/Users/me/repo", place)).toBe("folder");
    expect(tabKindOf("/explorer/view/Users/me/a.md?_mode=graph", null)).toBe("file");
    // Only an explorer view's `_mode` says so.
    expect(tabKindOf("/apps/Users/me/app?_mode=git", null)).toBe("app");
    // The title is the page's, unchanged.
    expect(tabLabel("/explorer/view/Users/me/repo?_mode=git", "repo – Fused", "Fused")).toBe("repo");
  });
  test("a Git view's glyph wins over its folder's app icon", () => {
    expect(tabIconOf("git", "/icon.svg")).toBeNull();
    expect(tabIconOf("folder", "/icon.svg")).toBe("/icon.svg");
  });
});

describe("a new tab (WS-44)", () => {
  test("is a page of this SPA the host may sit on, named and drawn as one", () => {
    expect(isSpaUrl(NEW_TAB_URL)).toBe(true);
    expect(isNewTabUrl("/new-tab")).toBe(true);
    expect(isNewTabUrl("/new-tab?x=1")).toBe(true);
    expect(isNewTabUrl("/home")).toBe(false);
    expect(tabLabel(NEW_TAB_URL, "", "Fused")).toBe("New tab");
    expect(tabLabel(NEW_TAB_URL, "New tab – Fused", "Fused")).toBe("New tab");
    expect(tabKind(NEW_TAB_URL)).toBe("newtab");
    expect(placeOfUrl(NEW_TAB_URL)).toBe(null);
  });
  test("several stand at once and the URL keeps each one", () => {
    const urls = ["/home", FILE, NEW_TAB_URL, NEW_TAB_URL];
    const url = buildHostUrl(urls, 3);
    expect(url.startsWith("/new-tab?_tabs=")).toBe(true);
    expect(parseHostUrl(url)).toEqual({ tabs: urls, active: 3, right: null, pinned: 1 });
  });
  test("an open of the page itself would switch to one, so the + does not go through the open rules", () => {
    expect(planOpen(["/home", NEW_TAB_URL], NEW_TAB_URL)).toEqual({ kind: "activate", index: 1, navigate: false });
  });
});

describe("a new tab's Switch to tab rows (WS-44)", () => {
  const tabs = [
    { label: "Home", url: "/home" },
    { label: "Quarterly report.html", url: FILE },
    { label: "dir", url: FOLDER },
    { label: "New tab", url: NEW_TAB_URL },
  ];
  test("every word of the query in the label, case aside, in strip order", () => {
    expect(matchOpenTabs(tabs, "report").map((t) => t.url)).toEqual([FILE]);
    expect(matchOpenTabs(tabs, "QUARTERLY html").map((t) => t.url)).toEqual([FILE]);
    expect(matchOpenTabs(tabs, "report dir")).toEqual([]);
    expect(matchOpenTabs(tabs, "o").map((t) => t.label)).toEqual(["Home", "Quarterly report.html"]);
  });
  test("an empty query names none; another new tab is never one", () => {
    expect(matchOpenTabs(tabs, "  ")).toEqual([]);
    expect(matchOpenTabs(tabs, "new")).toEqual([]);
  });
});

describe("a tab opened on a page a closed tab's kept frame still shows (WS-46)", () => {
  test("waits while a kept frame is on that page, whatever its query", () => {
    expect(pageIsKept("/canvases/prod/a", ["/canvases/prod/a?node=x"])).toBe(true);
    expect(pageIsKept("/canvases/prod/a", ["/home", "/canvases/prod/a"])).toBe(true);
  });
  test("does not wait for another page's kept frame, or with none kept", () => {
    expect(pageIsKept("/canvases/prod/a", ["/canvases/prod/b"])).toBe(false);
    expect(pageIsKept("/canvases/prod/a", [])).toBe(false);
  });
});

describe("one Bots tab, whatever page each is on (WS-46 with WS-50)", () => {
  test("a tab landing on a Bots page while the Bots tab stands on another bot yields to it", () => {
    // The old Bots tab followed a file link; Back in it lands on /bots/b1
    // while a second Bots tab (opened meanwhile) is on b2.
    expect(tabAlreadyOn(["/home", FILE, "/bots/b2"], 1, "/bots/b1")).toBe(2);
    expect(landingReturn(["/home", "/bots/b1", "/bots/b2"], 2)).toBeNull();
    expect(pageIsKept("/bots/b2", ["/bots/b1"])).toBe(true);
  });
  test("the Bots tab moving among its own pages is not moving", () => {
    expect(tabAlreadyOn(["/home", "/bots/b1", FOLDER], 1, "/bots/b2")).toBe(-1);
    expect(tabAlreadyOn(["/home", "/bots/b1", FOLDER], 1, "/bots/apps")).toBe(-1);
  });
});

describe("a restored strip holds one Tasks and one Bots tab (WS-49, WS-50)", () => {
  test("two Bots tabs: the first stays when neither is active, each array index following", () => {
    const parsed = parseHostUrl("/home?_tabs=.,%2Fbots%2Fa," + encodeURIComponent(FOLDER) + ",%2Fbots%2Fb");
    expect(oneOwnTabEach(parsed)).toEqual({ tabs: ["/home", "/bots/a", FOLDER], active: 0, right: null, pinned: 1, kept: [0, 1, 2] });
  });
  test("…the active one when it is one of them", () => {
    const parsed = parseHostUrl(buildHostUrl(["/home", "/bots/a", "/tasks", "/bots/b", "/tasks?seed=%2Fx"], 3));
    expect(oneOwnTabEach(parsed)).toEqual({ tabs: ["/home", "/tasks", "/bots/b"], active: 2, right: null, pinned: 1, kept: [0, 2, 3] });
  });
  test("the active tab dropped is never one: a later active tab keeps its place", () => {
    const parsed = parseHostUrl(buildHostUrl(["/home", "/bots/a", "/bots/b", FOLDER], 3));
    expect(oneOwnTabEach(parsed)).toEqual({ tabs: ["/home", "/bots/a", FOLDER], active: 2, right: null, pinned: 1, kept: [0, 1, 3] });
  });
  test("a strip with one of each comes through untouched", () => {
    const parsed = parseHostUrl(buildHostUrl(["/home", "/bots/a", "/tasks", FOLDER], 1, "chat:%2Fa:"));
    expect(oneOwnTabEach(parsed)).toEqual({ ...parsed, kept: [0, 1, 2, 3] });
  });
});

describe("Back into an old entry naming the panel's Bots, on a live Bots tab (WS-50)", () => {
  test("another bot or sub-page: the tab goes there", () => {
    expect(legacyBotsDestination("/bots/a", "/bots/b")).toBe("/bots/b");
    expect(legacyBotsDestination("/bots/a", "/bots/apps")).toBe("/bots/apps");
  });
  test("a bare `bots`, the same bot, or a tab just made on it: it stays", () => {
    expect(legacyBotsDestination("/bots/a", "/bots")).toBeNull();
    expect(legacyBotsDestination("/bots/a", "/bots/a")).toBeNull();
    expect(legacyBotsDestination("/bots/a/", "/bots/a")).toBeNull();
  });
  test("Tasks keeps the live Tasks tab as it stands (D1554)", () => {
    expect(legacyBotsDestination("/tasks", "/tasks?peek=k1")).toBeNull();
  });
});

describe("pinned tabs in the host URL (`_pinned`, owner 2026-12-02)", () => {
  const F = "/explorer/view/a";
  test("the default strip — Home at 0, it alone pinned — writes nothing new", () => {
    const url = buildHostUrl(["/home", F], 1, null, 1);
    expect(url).not.toContain("_pinned");
    expect(parseHostUrl(url).pinned).toBe(1);
  });
  test("more pins are written, and read back as they were", () => {
    const two = buildHostUrl(["/home", F, "/tasks"], 2, null, 2);
    expect(two).toContain("_pinned=2");
    expect(parseHostUrl(two)).toEqual({ tabs: ["/home", F, "/tasks"], active: 2, right: null, pinned: 2 });
    // …and round trip: what it reads back builds the same URL.
    const p = parseHostUrl(two);
    expect(buildHostUrl(p.tabs, p.active, p.right, p.pinned)).toBe(two);
  });
});

// A host's `_tabs` re-encoded by a query round trip (`,` → `%2C`) is one item
// that decodes to the whole list: no tab, and never a shared pin.
describe("a mangled `_tabs` list is no tab and no pin", () => {
  const strip = ["/home", "/explorer/view/ws/reports", "/explorer/view/ws/Fav%20folder", "/claude-config?tab=plugins"];
  const host = buildHostUrl(strip, 3, null, 4);
  const mangled = (() => {
    const q = host.slice(host.indexOf("?") + 1);
    return "/claude-config?" + new URLSearchParams(q).toString();
  })();
  const junk = "/home,/explorer/view/ws/reports,/explorer/view/ws/Fav%20folder,.";
  test("the list read whole is recognised", () => {
    expect(isTabsListUrl(junk)).toBe(true);
    expect(isTabsListUrl("/,/explorer/view/a,.")).toBe(true);
    expect(isTabsListUrl("/home")).toBe(false);
    // A comma of a page's own — in a path, or in Home's own query — is not one.
    expect(isTabsListUrl("/explorer/view/ws/a,b.txt")).toBe(false);
    expect(isTabsListUrl("/explorer/view/home,/x")).toBe(false);
    expect(isTabsListUrl("/tasks?q=a,b")).toBe(false);
    expect(isTabsListUrl("/homework,x")).toBe(false);
    expect(isTabsListUrl("/home?q=a,b")).toBe(false);
    // Home with a query of its own heads a list as plain Home does (review
    // on #2926): the items after it are still the list's.
    expect(isTabsListUrl("/home?x=1,/explorer/view/a,.")).toBe(true);
    expect(isTabsListUrl("/home?x=1,!/explorer/view/a")).toBe(true);
    expect(isTabsListUrl("/home?x=1")).toBe(false);
    expect(isTabsListUrl("/home,notes")).toBe(false);
  });
  test("parseHostUrl drops it instead of opening it as a tab", () => {
    const parsed = parseHostUrl(mangled);
    expect(parsed.tabs).toEqual(["/home", "/claude-config?tab=plugins"]);
    expect(parsed.tabs.some((u) => u.includes(","))).toBe(false);
    // The host's own spelling still reads back whole.
    expect(parseHostUrl(host).tabs).toEqual(strip);
  });
  test("it is never pinnable, so a stored one leaves the list", () => {
    expect(isPinnableUrl(junk)).toBe(false);
    expect(isPinnableUrl("/explorer/view/ws/a,b.txt")).toBe(true);
    expect(cleanPins(["/explorer/view/ws/reports", junk, "/claude-config?tab=plugins"])).toEqual([
      "/explorer/view/ws/reports",
      "/claude-config?tab=plugins",
    ]);
    expect(mergePins(["/explorer/view/ws/reports"], [junk])).toEqual(["/explorer/view/ws/reports"]);
  });
});

// HOME IS TAB 0 (owner, 2026-12-03): the left sidebar's Fused icon is Home;
// the host keeps it as tab 0, pinned, never closed, moved or unpinned — and
// draws it as the strip's first tab, fixed (owner, 2026-12-04).
describe("Home is tab 0, pinned, always", () => {
  const F = "/explorer/view/a";
  test("an old URL with Home unpinned (`_pinned=0`) reads back with Home pinned", () => {
    expect(parseHostUrl(F + "?_tabs=%2Fhome,.&_pinned=0")).toEqual({ tabs: ["/home", F], active: 1, right: null, pinned: 1 });
  });
  test("an old URL with Home closed gets Home back at 0; no tab is lost", () => {
    expect(parseHostUrl(F + "?_pinned=0")).toEqual({ tabs: ["/home", F], active: 1, right: null, pinned: 1, reordered: true });
    expect(parseHostUrl(F + "?_tabs=.,%2Ftasks&_pinned=1")).toEqual({
      tabs: ["/home", F, "/tasks"],
      active: 1,
      right: null,
      // F was pinned: it still is, after Home.
      pinned: 2,
      reordered: true,
    });
  });
  test("an old URL with Home moved behind a pinned tab: Home first, that tab still pinned", () => {
    const url = F + "?_tabs=.,%2Fhome,%2Ftasks&_pinned=2";
    expect(parseHostUrl(url)).toEqual({ tabs: ["/home", F, "/tasks"], active: 1, right: null, pinned: 2, reordered: true });
    // Home unpinned and moved last: nothing else pinned.
    expect(parseHostUrl(F + "?_tabs=.,%2Ftasks,%2Fhome&_pinned=0")).toEqual({
      tabs: ["/home", F, "/tasks"],
      active: 1,
      right: null,
      pinned: 1,
      reordered: true,
    });
  });
  test("a normalised old URL round-trips from then on", () => {
    const p = parseHostUrl(F + "?_tabs=.,%2Fhome,%2Ftasks&_pinned=2");
    const url = buildHostUrl(p.tabs, p.active, p.right, p.pinned);
    expect(url).toBe(F + "?_tabs=%2Fhome,.,%2Ftasks&_pinned=2");
    expect(parseHostUrl(url)).toEqual({ ...p, reordered: undefined });
  });
  test("a `_pinned` past the list's end pins every tab, Home among them", () => {
    expect(parseHostUrl(F + "?_tabs=%2Fhome,.&_pinned=9").pinned).toBe(2);
  });
  test("the host shows Home (the sidebar's Fused icon lit) only when Home is the page", () => {
    expect(hostOnHome("/home")).toBe(true);
    expect(hostOnHome("/")).toBe(true);
    expect(hostOnHome("/home?_tabs=.,%2Ftasks")).toBe(true);
    expect(hostOnHome("/tasks?_tabs=%2Fhome,.")).toBe(false);
    // A non-SPA page sits the host on Home's path; it is not Home.
    expect(hostOnHome("/home?_tabs=%2Fhome,!" + encodeURIComponent("/render?path=/a.html"))).toBe(false);
  });
  test("an open of Home shows tab 0; from Home any other page is a new tab", () => {
    expect(planOpen(["/home", F], "/home")).toEqual({ kind: "activate", index: 0, navigate: false });
    expect(planOpen(["/home", F], "/tasks2").kind).toBe("append");
  });
});

describe("pinned tabs, the open rules", () => {
  const F = "/explorer/view/a";
  test("a page's own URL never carries `_pinned`", () => {
    expect(pageUrlOf(buildHostUrl(["/home", F], 1, null, 2))).toBe(F);
  });
  test("an open from any tab, pinned or not, appends (D1585)", () => {
    expect(planOpen(["/home", F], "/tasks2").kind).toBe("append");
    expect(planOpen(["/home", F], "/explorer/view/b").kind).toBe("append");
  });
});

// A hidden tab holds its size (2026-12-03): the helpers WorkspaceHost pins
// and releases frames with, and which frames a settled box brings along.
describe("hidden frames hold their size", () => {
  const frame = () => ({ style: { width: "", height: "" } });
  const heldAt = (w: number, h: number) => {
    const f = frame();
    holdFrameSize(f, { w, h });
    return f;
  };

  test("a held frame is pinned to the pixel size, a released one follows its box", () => {
    const f = frame();
    holdFrameSize(f, { w: 740, h: 512.5 });
    expect(f.style).toEqual({ width: "740px", height: "512.5px" });
    expect(frameHeldAt(f, { w: 740, h: 512.5 })).toBe(true);
    expect(frameHeldAt(f, { w: 741, h: 512.5 })).toBe(false);
    releaseFrameSize(f);
    expect(f.style).toEqual({ width: "", height: "" });
    expect(frameHeldAt(f, { w: 740, h: 512.5 })).toBe(false);
  });

  test("a fractional size is held whatever the browser makes of the string", () => {
    const f = frame();
    holdFrameSize(f, { w: 739.515625, h: 842 });
    // The style reads back as the browser serialised it, not as written.
    f.style.width = "739.516px";
    expect(frameHeldAt(f, { w: 739.515625, h: 842 })).toBe(true);
    expect(framesToSync(["a"], "z", new Map([["a", f]]), { w: 739.515625, h: 842 })).toEqual([]);
  });

  test("only hidden frames not already at the box's size follow it, in strip order", () => {
    const size = { w: 800, h: 600 };
    const frames = new Map([
      ["a", heldAt(800, 600)], // already there
      ["b", heldAt(700, 600)], // stale width
      ["c", frame()], // the shown tab: follows the box by itself
      ["d", heldAt(800, 500)], // stale height
    ]);
    // "e" has no frame yet (never shown): nothing to bring along.
    expect(framesToSync(["a", "b", "c", "d", "e"], "c", frames, size)).toEqual(["b", "d"]);
    // The strip's order, not the map's.
    expect(framesToSync(["d", "b"], "c", frames, size)).toEqual(["d", "b"]);
  });

  test("nothing to do once every hidden frame is at the size", () => {
    const size = { w: 800, h: 600 };
    const frames = new Map([
      ["a", heldAt(800, 600)],
      ["b", frame()],
    ]);
    expect(framesToSync(["a", "b"], "b", frames, size)).toEqual([]);
  });
});

// "RECENTLY OPENED" IS THE LAST OPEN (owner, 2026-12-03): what a tab's move
// stamps on the desk — never a switch, a close or a move inside one app.
describe("deskOpenStamp", () => {
  const desk = () => [
    { path: "/Users/me/Fused/canvas/prod/user/demo", canvas: { env: "prod", name: "demo" } },
    { path: "/Users/me/app", canvas: null },
  ];
  const never = () => {
    throw new Error("the desk is read only for a canvas");
  };
  const app = (path: string) => ({ kind: "app" as const, path });
  const entry = (path: string) => ({ kind: "entry" as const, path });
  const PAGE = "/explorer/view/Users/me/app/index.html";
  test("a new tab on an app or a canvas stamps its row", () => {
    expect(deskOpenStamp(null, "/apps/Users/me/app", never)).toEqual(app("/Users/me/app"));
    expect(deskOpenStamp(null, "/canvases/prod/demo?node=x", desk)).toEqual(app("/Users/me/Fused/canvas/prod/user/demo"));
  });
  test("a tab moving onto another app or canvas stamps it", () => {
    expect(deskOpenStamp(FOLDER, "/apps/Users/me/app?_tab=files", never)).toEqual(app("/Users/me/app"));
    expect(deskOpenStamp("/apps/Users/me/other", "/apps/Users/me/app", never)).toEqual(app("/Users/me/app"));
    expect(deskOpenStamp("/apps/Users/me/app", "/canvases/prod/demo", desk)).toEqual(app("/Users/me/Fused/canvas/prod/user/demo"));
  });
  test("a move inside the same app or canvas stamps nothing", () => {
    expect(deskOpenStamp("/apps/Users/me/app", "/apps/Users/me/app?_tab=tasks", never)).toBeNull();
    expect(deskOpenStamp("/canvases/prod/demo", "/canvases/prod/demo?node=y", never)).toBeNull();
  });
  test("no app or canvas, or a canvas with no row: nothing", () => {
    expect(deskOpenStamp(null, FOLDER, never)).toBeNull();
    expect(deskOpenStamp(null, "/home", never)).toBeNull();
    expect(deskOpenStamp(null, "/canvases", never)).toBeNull();
    expect(deskOpenStamp(null, "/canvases/staging/other", desk)).toBeNull();
  });
  // D1595: a quick link opens an app on its ENTRY page, and that is an open
  // too — the server decides whether the page is one (and puts the app on
  // the desk), so any `.html` view asks and nothing else does.
  test("a tab opening an .html page stamps it as a possible entry page", () => {
    expect(deskOpenStamp(null, PAGE, never)).toEqual(entry("/Users/me/app/index.html"));
    expect(deskOpenStamp(null, "/explorer/view/Users/me/my%20app/Page.HTML?q=1", never)).toEqual(
      entry("/Users/me/my app/Page.HTML"),
    );
    expect(deskOpenStamp(null, PAGE + "?_mode=_render", never)).toEqual(entry("/Users/me/app/index.html"));
    expect(deskOpenStamp(FOLDER, PAGE, never)).toEqual(entry("/Users/me/app/index.html"));
    expect(deskOpenStamp("/explorer/view/Users/me/app/other.html", PAGE, never)).toEqual(entry("/Users/me/app/index.html"));
    expect(deskOpenStamp("/apps/Users/me/app", PAGE, never)).toEqual(entry("/Users/me/app/index.html"));
  });
  test("another param of the rendered page, its source or chat, or a page that is no .html, stamps nothing", () => {
    expect(deskOpenStamp(PAGE, PAGE + "?q=1", never)).toBeNull();
    expect(deskOpenStamp(PAGE, PAGE + "?_mode=_render", never)).toBeNull();
    // Reading the app's code (or its chat) is not opening it…
    expect(deskOpenStamp(null, PAGE + "?_mode=code", never)).toBeNull();
    expect(deskOpenStamp(PAGE, PAGE + "?_mode=code", never)).toBeNull();
    expect(deskOpenStamp(null, PAGE + "?_mode=claude", never)).toBeNull();
    expect(deskOpenStamp(FOLDER, PAGE + "?_mode=reader", never)).toBeNull();
    expect(deskOpenStamp(null, "/explorer/view/Users/me/app/data.csv", never)).toBeNull();
    expect(deskOpenStamp(null, "/explorer/view/s3%3A/bucket/index.html", never)).toBeNull();
    expect(deskOpenStamp(null, "/explorer/view/Users/me/%E0%A4%A/index.html", never)).toBeNull();
  });
  test("…and coming back from the code to the rendered page is", () => {
    expect(deskOpenStamp(PAGE + "?_mode=code", PAGE, never)).toEqual(entry("/Users/me/app/index.html"));
  });
  test("leaving the entry page for its app page is an open of the app", () => {
    expect(deskOpenStamp(PAGE, "/apps/Users/me/app", never)).toEqual(app("/Users/me/app"));
  });
});

describe("a close asked for (⌘W, Delete on the strip)", () => {
  test("any tab of the strip closes, the last one too", () => {
    expect(closeAsk(1, 2)).toBe("close");
    expect(closeAsk(3, 4)).toBe("close");
  });
  test("on Home with tabs standing it is answered and does nothing — the window stays", () => {
    expect(closeAsk(0, 2)).toBe("hold");
    expect(closeAsk(0, 6)).toBe("hold");
  });
  test("only on Home alone is it the window's own Close", () => {
    expect(closeAsk(0, 1)).toBe("window");
    expect(closeAsk(-1, 3)).toBe("window");
  });
});

describe("a load that only replays a page is never an open", () => {
  test("Back / Forward and a reload replay; a navigation, or nothing readable, does not", () => {
    expect(navReplay("back_forward")).toBe(true);
    expect(navReplay("reload")).toBe(true);
    expect(navReplay("navigate")).toBe(false);
    expect(navReplay("prerender")).toBe(false);
    expect(navReplay(undefined)).toBe(false);
  });
});

describe("a window opened on an app or a canvas stamps it once (bootOpenStamp)", () => {
  const APP = "/apps/Users/me/app";
  const desk = () => [{ path: "/Users/me/Fused/canvas/prod/user/demo", canvas: { env: "prod", name: "demo" } }];
  test("a bare deep link, freshly navigated, stamps its app or canvas", () => {
    expect(bootOpenStamp(APP, "navigate", desk)).toEqual({ kind: "app", path: "/Users/me/app" });
    expect(bootOpenStamp(APP + "?_tab=files", "navigate", desk)).toEqual({ kind: "app", path: "/Users/me/app" });
    expect(bootOpenStamp("/canvases/prod/demo", "navigate", desk)).toEqual({ kind: "app", path: "/Users/me/Fused/canvas/prod/user/demo" });
  });
  test("a bare deep link to an .html page asks whether it is an app's entry page", () => {
    expect(bootOpenStamp("/explorer/view/Users/me/app/index.html", "navigate", desk)).toEqual({
      kind: "entry",
      path: "/Users/me/app/index.html",
    });
    expect(bootOpenStamp("/explorer/view/Users/me/app/index.html", "reload", desk)).toBeNull();
  });
  test("a reload, Back / Forward or an unreadable navigation does not", () => {
    expect(bootOpenStamp(APP, "reload", desk)).toBeNull();
    expect(bootOpenStamp(APP, "back_forward", desk)).toBeNull();
    expect(bootOpenStamp(APP, undefined, desk)).toBeNull();
  });
  test("a restored strip (`_tabs`) does not — and a window on Home and the app always writes it", () => {
    const url = buildHostUrl(["/home", APP], 1);
    expect(url).toContain("_tabs=");
    expect(bootOpenStamp(url, "navigate", desk)).toBeNull();
  });
  test("Home, Tasks or a folder is no app", () => {
    expect(bootOpenStamp("/home", "navigate", desk)).toBeNull();
    expect(bootOpenStamp("/", "navigate", desk)).toBeNull();
    expect(bootOpenStamp("/tasks", "navigate", desk)).toBeNull();
    expect(bootOpenStamp(FOLDER, "navigate", desk)).toBeNull();
  });
});

describe("browser tabs (SPEC §58)", () => {
  const A = browserPageUrl("https://a.com/x");
  const A2 = browserPageUrl("https://a.com/y");
  const B = browserPageUrl("https://b.org/");

  test("a browser tab's page is a shell route of its own", () => {
    expect(isSpaUrl(A)).toBe(true);
    expect(isBrowserUrl(A)).toBe(true);
    expect(isBrowserUrl(BROWSER_URL)).toBe(true);
    expect(isBrowserUrl("/browserx")).toBe(false);
    expect(isBrowserUrl(FILE)).toBe(false);
  });

  test("its query IS the page: two web pages are two pages, one is itself", () => {
    expect(samePath(A, A)).toBe(true);
    expect(samePage(A, A)).toBe(true);
    expect(samePath(A, A2)).toBe(false);
    expect(samePath(A, BROWSER_URL)).toBe(false);
  });

  test("profiles (D1741): one web page in two profiles is two pages; the chat and an adopted view never count", () => {
    const P1 = "bp_000000000001";
    const P2 = "bp_000000000002";
    const row = (id: string, name: string) => ({ id, name, colour: "blue", letter: name[0], path: "/f/" + name, sites: [], site_count: 0, missing: false });
    setProfilesStateForTests({ status: "ready", data: { supported: true, default: P1, preferred: null, profiles: [row(P1, "Personal"), row(P2, "Work")] } });
    try {
      const inWork = browserPageUrl("https://a.com/x", { profile: P2 });
      expect(samePath(A, inWork)).toBe(false);
      expect(samePath(inWork, browserPageUrl("https://a.com/x", { profile: P2, chat: "s1", adopt: "p4" }))).toBe(true);
      // No profile reads as the default one.
      expect(samePath(A, browserPageUrl("https://a.com/x", { profile: P1 }))).toBe(true);
      expect(samePath(BROWSER_URL, browserPageUrl(null, { profile: P1 }))).toBe(true);
      expect(samePath(BROWSER_URL, browserPageUrl(null, { profile: P2 }))).toBe(false);
      // A pinned browser tab still browses freely, in any profile.
      expect(samePinnedPage(A, inWork)).toBe(true);
      // The start mark (D1740) is not part of the page.
      expect(samePath(startPageUrl(P2), browserPageUrl(START_PAGE_URL, { profile: P2 }))).toBe(true);
      expect(samePath(startPageUrl(null), browserPageUrl(START_PAGE_URL, { profile: P1 }))).toBe(true);
      expect(samePath(startPageUrl(P1), startPageUrl(P2))).toBe(false);
    } finally {
      setProfilesStateForTests({});
    }
  });

  test("a web chat's door (D1742): its attached tab, else the active blank tab of its profile, else a new tab", () => {
    const P1 = "bp_000000000001";
    const P2 = "bp_000000000002";
    const row = (id: string, name: string) => ({ id, name, colour: "blue", letter: name[0], path: "/f/" + name, sites: [], site_count: 0, missing: false });
    setProfilesStateForTests({ status: "ready", data: { supported: true, default: P1, preferred: null, profiles: [row(P1, "Personal"), row(P2, "Work")] } });
    try {
      const door = browserPageUrl("https://b.com/last", { profile: P2, chat: "s1" });
      const attached = browserPageUrl("https://c.com/moved", { profile: P2, chat: "s1" });
      // The tab attached to the chat is shown, wherever it has moved since.
      expect(planOpen(["/home", A, attached], door, 1)).toEqual({ kind: "activate", index: 2, navigate: false });
      // An active blank tab of the same profile takes it; one of another
      // profile, one on a page, or one attached to another chat does not.
      expect(planOpen(["/home", browserPageUrl(null, { profile: P2 })], door, 1)).toEqual({ kind: "activate", index: 1, navigate: true });
      expect(planOpen(["/home", browserPageUrl(null, { profile: P1 })], door, 1)).toEqual({ kind: "append" });
      expect(planOpen(["/home", A], door, 1)).toEqual({ kind: "append" });
      expect(planOpen(["/home", browserPageUrl(null, { profile: P2, chat: "s9" })], door, 1)).toEqual({ kind: "append" });
      // A blank tab that is not the active one is never taken over.
      expect(planOpen(["/home", browserPageUrl(null, { profile: P2 })], door, 0)).toEqual({ kind: "append" });
      // An untouched start page (D1740) is blank here; once the reader moved
      // on (no mark), or in another profile, it is a page like any other.
      expect(planOpen(["/home", startPageUrl(P2)], door, 1)).toEqual({ kind: "activate", index: 1, navigate: true });
      expect(planOpen(["/home", browserPageUrl(START_PAGE_URL, { profile: P2 })], door, 1)).toEqual({ kind: "append" });
      expect(planOpen(["/home", startPageUrl(P1)], door, 1)).toEqual({ kind: "append" });
    } finally {
      setProfilesStateForTests({});
    }
  });

  test("a web tab's place (its profile folder, D1742) is never the page a note is made on", () => {
    const page = annotatePageOf(A, "a.com", { kind: "folder", dir: "/ws/browser/Work", file: "/ws/browser/Work/a.com.fusedsite" }, null);
    expect(page.path).toBeNull();
    expect(page.kind).toBe("page");
  });

  test("a web page always opens a new tab: never the tab on screen, never another browser tab", () => {
    expect(planOpen(["/home", FOLDER], A, 1)).toEqual({ kind: "append" });
    expect(planOpen(["/home", A], A, 1)).toEqual({ kind: "append" });
    expect(planOpen(["/home", A], BROWSER_URL, 0)).toEqual({ kind: "append" });
    expect(planOpen(["/home", BROWSER_URL], BROWSER_URL)).toEqual({ kind: "append" });
    // The + menu's Browser (D1740): every start page reads alike, and each
    // press is still a new tab.
    expect(planOpen(["/home", startPageUrl(null)], startPageUrl(null), 1)).toEqual({ kind: "append" });
    expect(planOpen(["/home", startPageUrl("bp_000000000002")], startPageUrl("bp_000000000002"), 1)).toEqual({ kind: "append" });
  });

  test("a tab going where another browser tab is never yields to it", () => {
    expect(tabAlreadyOn(["/home", A, B], 2, A)).toBe(-1);
    expect(tabAlreadyOn(["/home", A, FOLDER], 2, A)).toBe(-1);
    // Every other page keeps its rule.
    expect(tabAlreadyOn(["/home", FOLDER, A], 2, FOLDER)).toBe(1);
  });

  test("a pinned browser tab browses freely; a pinned page is still left for one", () => {
    expect(samePinnedPage(A, B)).toBe(true);
    expect(samePinnedPage(BROWSER_URL, A)).toBe(true);
    expect(samePinnedPage("/home", A)).toBe(false);
    expect(samePinnedPage(A, "/home")).toBe(false);
  });

  test("each web page is a pin of its own, and a pin that browsed on is still that pin (D1796)", () => {
    const X = browserPageUrl("https://elsewhere.example/");
    expect(samePin(A, B)).toBe(false);
    expect(samePin(A, A)).toBe(true);
    expect(cleanPins([A, B, A])).toEqual([A, B]);
    // The tab pinned on A now shows B, the one pinned on B shows X.
    const tabs = [
      { id: "a", url: B, pinned: true, pin: A },
      { id: "b", url: X, pinned: true, pin: B },
    ];
    expect(reconcilePins(tabs, [A, B]).pins).toEqual([{ id: "a" }, { id: "b" }]);
    expect(reconcilePins(tabs, [B])).toEqual({ pins: [{ id: "b" }], normals: [], orphans: ["a"] });
    // After a reload which pin a tab is, is not known: by page, then in order.
    const fresh = tabs.map(({ id, url, pinned }) => ({ id, url, pinned }));
    expect(reconcilePins([fresh[1]], [A]).pins).toEqual([{ id: "b" }]);
    // …and a browsed-on pin of the URL is no new pin; one more than the list has is.
    expect(mergePins([A, B], [A, X])).toEqual([A, B]);
    expect(mergePins([A], [A, X])).toEqual([A, X]);
    expect(mergePins([], [A, B])).toEqual([A, B]);
    // Reopened by the page it was on: another pin only when that pin shows it.
    const closed = { url: B, index: 2, pinned: true };
    expect(planReopen(["/home", B], 2, closed, ["/home", A])).toEqual({ kind: "insert", at: 2, pinned: true });
    expect(planReopen(["/home", X], 2, closed, ["/home", B])).toEqual({ kind: "insert", at: 2, pinned: false });
    expect(planReopen(["/home", B], 2, closed, ["/home", B])).toEqual({ kind: "activate", index: 1 });
  });

  test("kind and label: the globe, the page's title, else its site, else Browser", () => {
    expect(tabKind(A)).toBe("web");
    expect(tabKind(BROWSER_URL)).toBe("web");
    expect(tabLabel(A, "Example Domain – Fused", "Fused")).toBe("Example Domain");
    expect(tabLabel(browserPageUrl("https://www.example.com/"), "", "Fused")).toBe("example.com");
    expect(tabLabel(BROWSER_URL, "", "Fused")).toBe("Browser");
    expect(tabLabel(BROWSER_URL, "Browser – Fused", "Fused")).toBe("Browser");
  });
});

describe("one tab per settings page and section (owner, 2026-12-04)", () => {
  test("a settings page whose own section moved its address is still its tab", () => {
    const urls = ["/home", "/preferences?s=claude"];
    expect(planOpen(urls, "/preferences")).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(urls, "/preferences?tab=integrations")).toEqual({ kind: "activate", index: 1, navigate: true });
  });
  test("Claude Code, Skills and Templates are one tab each", () => {
    const urls = ["/home", "/claude-config?tab=mcp", "/skills?skill=x", "/templates?t=lib"];
    expect(planOpen(urls, "/claude-config")).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(urls, "/skills")).toEqual({ kind: "activate", index: 2, navigate: false });
    expect(planOpen(urls, "/templates")).toEqual({ kind: "activate", index: 3, navigate: false });
  });
  test("AI Models and the Community are one tab each across their sub-pages", () => {
    const urls = ["/home", "/ai-models/local", "/marketplace/installed"];
    expect(planOpen(urls, "/ai-models/playground")).toEqual({ kind: "activate", index: 1, navigate: true });
    expect(planOpen(urls, "/ai-models/local")).toEqual({ kind: "activate", index: 1, navigate: false });
    expect(planOpen(urls, "/marketplace/app/x")).toEqual({ kind: "activate", index: 2, navigate: true });
  });
});

describe("blankChat (D1627: Ask AI is greyed only on the new chat)", () => {
  test("no task named: blank", () => {
    expect(blankChat("")).toBe(true);
    expect(blankChat("backend=codex")).toBe(true);
  });
  test("a session, a queued entry or a run is a task's chat", () => {
    expect(blankChat("session_id=s1")).toBe(false);
    expect(blankChat("queued=q1")).toBe(false);
    expect(blankChat("run=r1")).toBe(false);
    expect(blankChat("?run=r1")).toBe(false);
  });
});

describe("homeFollowsTab (owner, 2026-12-07: the empty home follows the tab)", () => {
  test("an empty home on another file moves to the tab's home, params kept", () => {
    expect(homeFollowsTab("chat:%2Fa:", "/b")).toBe("chat:%2Fb:");
    expect(homeFollowsTab("chat:%2Fa:backend=codex", "/b")).toBe("chat:%2Fb:backend%3Dcodex");
  });
  test("the tab's own home, a task chat, a mode or a closed panel stays", () => {
    expect(homeFollowsTab("chat:%2Fb:", "/b")).toBeNull();
    expect(homeFollowsTab("chat:%2Fa:session_id%3Ds1", "/b")).toBeNull();
    expect(homeFollowsTab("chat:%2Fa:queued%3Dq1", "/b")).toBeNull();
    expect(homeFollowsTab("chat:%2Fa:run%3Dr1", "/b")).toBeNull();
    expect(homeFollowsTab("mode:git:%2Fa", "/b")).toBeNull();
    expect(homeFollowsTab(null, "/b")).toBeNull();
    expect(homeFollowsTab("chat:%2Fa:", "")).toBeNull();
  });
});

describe("samePinnedPage: a pin on the retired split view", () => {
  test("the split's redirect to its first pane is still the pin's page; other pins keep the guard", async () => {
    const { samePinnedPage } = await import("./workspace-lib");
    expect(samePinnedPage("/explorer/view/_panel?_layout=(/a.html,/b)", "/explorer/view/a.html")).toBe(true);
    expect(samePinnedPage("/explorer/view/x", "/explorer/view/y")).toBe(false);
  });
  test("matches only the page it redirects to, never an unrelated one", async () => {
    const { samePinnedPage } = await import("./workspace-lib");
    const panel = "/explorer/view/_panel?_layout=(/a.html,/b)";
    expect(samePinnedPage(panel, "/explorer/view/b")).toBe(false);
    expect(samePinnedPage(panel, "/home")).toBe(false);
    expect(samePinnedPage(panel, "/tasks")).toBe(false);
  });
  test("an unreadable layout matches no page; only the pinned-tab net lets its redirect stand", async () => {
    const { samePinnedPage, panelPinLanding } = await import("./workspace-lib");
    const panel = "/explorer/view/_panel";
    expect(samePinnedPage(panel, "/explorer/view/other")).toBe(false);
    expect(panelPinLanding(panel, "/explorer/view/home/me")).toBe(true);
    expect(panelPinLanding(panel, "/home")).toBe(false);
  });
  test("a root pane lands on the bare view; a literal % in a pane path still matches", async () => {
    const { panelPinLanding, samePinnedPage } = await import("./workspace-lib");
    const { buildSentinelUrl, encodePaneSegment } = await import("@platform/lib/layout-codec");
    const { viewUrlForFsPath } = await import("@platform/lib/router");
    const split = (...paths: string[]) =>
      buildSentinelUrl("/explorer/view/_panel", paths.map((p) => encodePaneSegment(p)).join(","));
    const root = split("/", "/b");
    expect(samePinnedPage(root, "/explorer/view/")).toBe(true);
    expect(samePinnedPage(root.replace("/view/", "/embed/"), "/explorer/embed/")).toBe(true);
    expect(samePinnedPage(root, "/explorer/view/b")).toBe(false);
    expect(panelPinLanding("/explorer/view/_panel", "/explorer/view/")).toBe(true);
    for (const p of ["/tmp/a%20b", "/tmp/a b"]) {
      expect(samePinnedPage(split(p, "/b"), viewUrlForFsPath(p))).toBe(true);
    }
    expect(samePinnedPage(split("/tmp/a%20b", "/b"), viewUrlForFsPath("/tmp/a b"))).toBe(false);
  });
});

describe("panelPinMigration: the stored `_panel` pin takes its landing's spelling", () => {
  test("the landing in at its seat, then the sentinel out (a full list: out first)", async () => {
    const { panelPinMigration, MAX_SHARED_PINS } = await import("./workspace-lib");
    const panel = "/explorer/view/_panel";
    expect(panelPinMigration(["/explorer/view/a", panel], [panel], panel, "/explorer/view/home/me")).toEqual([
      { op: "add", url: "/explorer/view/home/me", index: 1 },
      { op: "remove", urls: [panel] },
    ]);
    const full = [...Array.from({ length: MAX_SHARED_PINS - 1 }, (_, i) => "/explorer/view/p" + i), panel];
    expect(panelPinMigration(full, [], panel, "/explorer/view/home/me")).toEqual([
      { op: "remove", urls: [panel] },
      { op: "add", url: "/explorer/view/home/me", index: MAX_SHARED_PINS - 1 },
    ]);
  });
  test("a restored panel pin beside unrelated pins: they stay stored, and a tab already on the landing takes the pin", async () => {
    const { panelPinMigration, applyPinOp, cleanPins, reconcilePins } = await import("./workspace-lib");
    const panel = "/explorer/view/_panel?_layout=" + encodeURIComponent("(/a.html,/b)");
    const stored = cleanPins([panel, "/tasks", "/explorer/view/c"]);
    expect(stored).toEqual([panel, "/tasks", "/explorer/view/c"]);
    const after = panelPinMigration(stored, [], panel, "/explorer/view/a.html").reduce(applyPinOp, stored);
    expect(cleanPins(after)).toEqual(["/explorer/view/a.html", "/tasks", "/explorer/view/c"]);
    // The redirected tab went (a collision); the unpinned one on the file takes the pin.
    const r = reconcilePins(
      [
        { id: "t", url: "/tasks", pinned: true },
        { id: "c", url: "/explorer/view/c", pinned: true },
        { id: "f", url: "/explorer/view/a.html", pinned: false },
      ],
      cleanPins(after),
    );
    expect(r.pins).toEqual([{ id: "f" }, { id: "t" }, { id: "c" }]);
    expect(r.orphans).toEqual([]);
  });
  test("just out when the landing is pinned already; nothing when the list lacks it or it is no sentinel", async () => {
    const { panelPinMigration } = await import("./workspace-lib");
    const panel = "/explorer/view/_panel";
    expect(panelPinMigration(["/explorer/view/home/me", panel], [], panel, "/explorer/view/home/me")).toEqual([
      { op: "remove", urls: [panel] },
    ]);
    expect(panelPinMigration(["/explorer/view/a"], [], panel, "/explorer/view/home/me")).toEqual([]);
    expect(panelPinMigration(null, [], panel, "/explorer/view/home/me")).toEqual([]);
    expect(panelPinMigration(["/explorer/view/x"], [], "/explorer/view/x", "/explorer/view/y")).toEqual([]);
  });
});


describe("a web link in the right panel's chat (D1742)", () => {
  const click = (over: Partial<Parameters<typeof panelWebLinkUrl>[0]> = {}) => ({
    type: "click",
    button: 0,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    defaultPrevented: false,
    href: "https://en.wikipedia.org/wiki/Cat",
    resolved: "https://en.wikipedia.org/wiki/Cat",
    download: false,
    ...over,
  });
  test("a plain click, a modified click or the middle button opens it by the open rule", () => {
    expect(panelWebLinkUrl(click())).toBe("https://en.wikipedia.org/wiki/Cat");
    expect(panelWebLinkUrl(click({ metaKey: true }))).toBe("https://en.wikipedia.org/wiki/Cat");
    expect(panelWebLinkUrl(click({ type: "auxclick", button: 1 }))).toBe("https://en.wikipedia.org/wiki/Cat");
  });
  test("left alone: taken by a component, Alt, a download, not http(s), the right button", () => {
    expect(panelWebLinkUrl(click({ defaultPrevented: true }))).toBeNull();
    expect(panelWebLinkUrl(click({ altKey: true }))).toBeNull();
    expect(panelWebLinkUrl(click({ download: true }))).toBeNull();
    expect(panelWebLinkUrl(click({ href: "file:///tmp/x", resolved: "file:///tmp/x" }))).toBeNull();
    expect(panelWebLinkUrl(click({ href: "mailto:a@b.c", resolved: "mailto:a@b.c" }))).toBeNull();
    expect(panelWebLinkUrl(click({ type: "auxclick", button: 2 }))).toBeNull();
  });
  test("its profile: the panel's web chat's from the host's own document, else none (the default)", () => {
    expect(webLinkProfile(true, "bp_000000000002")).toBe("bp_000000000002");
    expect(webLinkProfile(true, null)).toBeNull();
    expect(webLinkProfile(false, "bp_000000000002")).toBeNull();
  });
});

describe("a browser tab's place (D1816)", () => {
  const dir = "/ws/browser/Personal/reddit.com";
  const url = "/browser?url=" + encodeURIComponent("https://www.reddit.com/r/x");

  test("carries the chat its address is attached to; any other tab's as it is", () => {
    const place = { kind: "folder" as const, dir };
    expect(withTabChat(url + "&chat=s1", place)).toEqual({ ...place, chat: "s1" });
    expect(withTabChat(url, place)).toBe(place);
    expect(withTabChat(FOLDER, place)).toBe(place);
    expect(withTabChat(url + "&chat=s1", null)).toBeNull();
  });

  test("one kept from before, its site a file, reads as the site's folder", () => {
    expect(asRailPlace({ kind: "folder", dir: "/ws/browser/Personal", file: dir + ".fusedsite" })).toEqual({ kind: "folder", dir });
    expect(asRailPlace({ kind: "folder", dir: "/ws/a", file: "/ws/a/b.md" })).toEqual({ kind: "folder", dir: "/ws/a", file: "/ws/a/b.md" });
  });
});
