// The sidebar's rail (sidebar-rail-lib.ts, GlobalSidebar): Recent's order and
// cap, the dots, the height fit, and no favourites.
import { describe, expect, test } from "bun:test";
import type { CurrentApp } from "@shell/current-apps-lib";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RAIL_GAP_PX,
  RAIL_ICON_PX,
  RAIL_RECENTS_MAX,
  RAIL_SEP_PX,
  botsRailDot,
  fitTabsRail,
  railRecents,
  railStackPx,
  recentAt,
  refitTabsRail,
  tabsRail,
  tasksRailDot,
  type RailSlot,
} from "@shell/sidebar-rail-lib";

const app = (n: number): CurrentApp => ({
  path: `/w/app${n}`,
  name: `app${n}`,
  entry: null,
  kind: "workspace",
  canvas: null,
  exists: true,
  unread: false,
  iconUrl: null,
});

const canvas = (n: number): CurrentApp => ({
  ...app(100 + n),
  path: `/w/canvas${n}`,
  name: `canvas${n}`,
  canvas: { env: "prod", name: `canvas${n}` },
});

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

// ---- the rail (owner, 2026-12-03) -------------------------------------------

const opened = (a: CurrentApp, openedAt: number | null, addedAt: number | null = 1, activeAt = 0): CurrentApp => ({
  ...a,
  openedAt,
  addedAt,
  // `at` is the + menu's clock (open OR task activity); Recent must not read it.
  at: Math.max(openedAt ?? 0, activeAt) || addedAt,
});

describe("railRecents", () => {
  test("ONE list of apps and canvases, last opened first: open app1, canvas1, app2 → app2, canvas1, app1", () => {
    const desk = [opened(app(1), 100), opened(canvas(1), 200), opened(app(2), 300)];
    expect(railRecents(desk, true).map((a) => a.name)).toEqual(["app2", "canvas1", "app1"]);
  });

  test("task activity never reorders it — only the last open", () => {
    // The server's order is by task activity: app1 has the newest task.
    const desk = [opened(app(1), 100, 1, 999), opened(app(2), 300, 1, 0)];
    expect(railRecents(desk, true).map((a) => a.name)).toEqual(["app2", "app1"]);
  });

  test("a row never opened sorts after every opened one, newest added first; equal clocks keep the server's order", () => {
    expect(recentAt({ openedAt: 0, addedAt: 50 })).toBe(50);
    expect(recentAt({ openedAt: null, addedAt: null })).toBe(0);
    expect(recentAt({ openedAt: 70, addedAt: 50 })).toBe(70);
    const desk = [opened(app(1), 0, 150), opened(app(2), 100), opened(app(3), 0, 150), opened(app(4), null, null)];
    // app2 was opened (long before app1 and app3 were added): it still leads.
    // A task that ran in a folder adds its row by itself — never an "open".
    expect(railRecents(desk, true).map((a) => a.name)).toEqual(["app2", "app1", "app3", "app4"]);
  });

  test("caps at 7; with the Canvases feature off, canvases are left out", () => {
    expect(RAIL_RECENTS_MAX).toBe(7);
    const desk = [...range(6).map((i) => opened(app(i), 10 + i)), ...range(6).map((i) => opened(canvas(i), 100 + i))];
    const on = railRecents(desk, true);
    expect(on).toHaveLength(7);
    expect(on.map((a) => a.name)).toEqual(["canvas5", "canvas4", "canvas3", "canvas2", "canvas1", "canvas0", "app5"]);
    expect(railRecents(desk, false).map((a) => a.name)).toEqual(["app5", "app4", "app3", "app2", "app1", "app0"]);
  });
});

describe("the Tasks and Bots dots (the Claude rail's doors' rules)", () => {
  const tp = { attention: 0, blocked: 0, running: 0, unseen: 0 };
  test("Tasks: red waits on the reader, yellow runs, green is unseen news — not on the Tasks page", () => {
    expect(tasksRailDot({ ...tp, blocked: 1, running: 2, unseen: 1 }, false)).toBe("is-attention");
    expect(tasksRailDot({ ...tp, running: 2, unseen: 1 }, false)).toBe("is-running");
    expect(tasksRailDot({ ...tp, unseen: 1 }, false)).toBe("is-unread");
    expect(tasksRailDot({ ...tp, unseen: 1 }, true)).toBeNull();
    expect(tasksRailDot(tp, false)).toBeNull();
  });
  test("Bots: waiting, then running, then unread", () => {
    expect(botsRailDot({ waiting: 1, running: 1, unread: 1 })).toBe("is-attention");
    expect(botsRailDot({ waiting: 0, running: 1, unread: 1 })).toBe("is-running");
    expect(botsRailDot({ waiting: 0, running: 0, unread: 1 })).toBe("is-unread");
    expect(botsRailDot({ waiting: 0, running: 0, unread: 0 })).toBeNull();
  });
});

type Slot = RailSlot & { key: string };
const slots = (prefix: string, n: number): Slot[] => range(n).map((i) => ({ key: `${prefix}${i}` }));
// Tasks, Bots, AI Models, Community / setup ring, Settings.
const parts = (r: number) => ({ top: slots("top", 4), recents: slots("r", r), foot: slots("foot", 2) });

describe("tabsRail", () => {
  test("order and seams: top, a hairline, Recent, the foot pushed to the bottom with no hairline", () => {
    const out = tabsRail(parts(2), 2);
    expect(out.map((s) => s.key)).toEqual(["top0", "top1", "top2", "top3", "r0", "r1", "foot0", "foot1"]);
    const marks = out.map((s) => `${s.dividerBefore ? "|" : ""}${s.pinBottom ? "v" : ""}`);
    expect(marks).toEqual(["", "", "", "", "|", "", "v", ""]);
  });

  test("no Recent: no dangling hairline under Community", () => {
    const out = tabsRail(parts(0), 0);
    expect(out.map((s) => s.key)).toEqual(["top0", "top1", "top2", "top3", "foot0", "foot1"]);
    expect(out.some((s) => s.dividerBefore)).toBe(false);
  });
});

describe("railStackPx / fitTabsRail — the height fit", () => {
  test("the sum is sidebar.css's geometry: 28px icons, 4px gaps, 9px hairlines, a push of no height", () => {
    expect(RAIL_ICON_PX).toBe(28);
    expect(RAIL_GAP_PX).toBe(4);
    expect(RAIL_SEP_PX).toBe(9);
    expect(railStackPx([])).toBe(0);
    expect(railStackPx([{}])).toBe(28);
    expect(railStackPx([{}, {}])).toBe(60);
    // A hairline: 9 + one more gap. A push: one more gap.
    expect(railStackPx([{}, { dividerBefore: true }])).toBe(28 + 4 + 9 + 4 + 28);
    expect(railStackPx([{}, { dividerBefore: true, pinBottom: true }])).toBe(28 + 4 + 4 + 9 + 4 + 28);
  });

  test("everything fits: every Recent icon; not measured yet, every icon too", () => {
    expect(fitTabsRail(parts(7), 10_000)).toBe(7);
    expect(fitTabsRail(parts(7), null)).toBe(7);
  });

  test("short: Recent gives up whole icons, down to none (its hairline gone with its last icon)", () => {
    const p = parts(7);
    const full = railStackPx(tabsRail(p, 7));
    expect(fitTabsRail(p, full)).toBe(7);
    expect(fitTabsRail(p, full - 1)).toBe(6);
    // Two icons' worth (32px each) short of everything.
    expect(fitTabsRail(p, full - 60)).toBe(5);
    expect(fitTabsRail(p, railStackPx(tabsRail(p, 0)))).toBe(0);
    // Even less room than the fixed icons: nothing more to give, nothing scrolls.
    expect(fitTabsRail(p, 10)).toBe(0);
  });

  test("the result never overflows the room it was given", () => {
    const p = parts(7);
    for (let space = 200; space < 800; space += 7) {
      const r = fitTabsRail(p, space);
      if (r > 0) expect(railStackPx(tabsRail(p, r))).toBeLessThanOrEqual(space);
      if (r < 7) expect(railStackPx(tabsRail(p, r + 1))).toBeGreaterThan(space);
    }
  });
});

describe("refitTabsRail — a resize re-renders only when the fit changes", () => {
  test("the same fit at a new height: null (no render); a different one: the new fit", () => {
    const p = parts(7);
    const full = railStackPx(tabsRail(p, 7));
    const shown = fitTabsRail(p, full + 100);
    expect(shown).toBe(7);
    for (let px = full + 100; px >= full; px--) expect(refitTabsRail(shown, p, px)).toBeNull();
    expect(refitTabsRail(shown, p, full - 1)).toBe(6);
    // Down to no Recent icon: 0 is an answer, not "no change".
    expect(refitTabsRail(shown, p, railStackPx(tabsRail(p, 0)))).toBe(0);
  });

  test("dragging through every height: a render exactly where fitTabsRail's answer changes, and the result is its answer", () => {
    const p = parts(7);
    let shown = fitTabsRail(p, 900);
    let renders = 0;
    const heights = [...range(700).map((i) => 900 - i), ...range(700).map((i) => 201 + i)];
    for (const px of heights) {
      const next = refitTabsRail(shown, p, px);
      if (next !== null) {
        renders++;
        shown = next;
      }
      expect(shown).toBe(fitTabsRail(p, px));
    }
    // 7 icons can go and come back: at most one render per icon each way.
    expect(renders).toBeLessThanOrEqual(14);
    expect(shown).toBe(7);
  });

  test("compared with what is SHOWN: a desk that changed since the last measure is never 'no change'", () => {
    const shown = fitTabsRail(parts(2), 10_000);
    expect(refitTabsRail(shown, parts(5), 10_000)).toBe(5);
  });
});

describe("GlobalSidebar draws the rail and nothing else", () => {
  const SIDEBAR = readFileSync(join(import.meta.dir, "GlobalSidebar.tsx"), "utf8");
  // The rail's block: from its header to the frame.
  const TABS = SIDEBAR.slice(SIDEBAR.indexOf("// ---- THE RAIL (owner"), SIDEBAR.indexOf("const railItems = tabsRail("));

  test("the fitted rail in a rail-only frame; no expanded sidebar, no second rail", () => {
    expect(TABS.length).toBeGreaterThan(0);
    expect(SIDEBAR).toContain("const railItems = tabsRail(tabsParts, tabsFit);");
    expect(SIDEBAR).toContain("<SidebarFrame rail={railItems} railHead={railHead} onRailSpace={onRailSpace} />");
    // A resize renders the sidebar again only when the fit on screen changes.
    expect(SIDEBAR).toContain("const tabsFit = fitTabsRail(tabsParts, railPx.current);");
    // `!== null`: a fit of 0 (no Recent icon) is a change too.
    expect(SIDEBAR).toContain("if (refitTabsRail(fit, parts, px) !== null) setRailRefit((n) => n + 1);");
    // Nothing of the expanded sidebar or the rail outside a host is left.
    expect(SIDEBAR).not.toMatch(/isWorkspaceHost|NavItem|BookmarksSection|<CurrentAppsSection|pinnedBookmarks|railExtras/);
    // No favourites on the rail (owner, 2026-12-05: "bookmarks need to be
    // removed from bottom left sidebar rail"): no bookmarks read, no more list.
    expect(SIDEBAR).not.toMatch(/@platform\/lib\/bookmarks|RailFavsMenu|tabsFavs|IconPicker/);
  });

  test("order: Tasks, Bots, AI Models, Community; the Fused mark is Home; no Search and no + doors", () => {
    const at = (k: string) => TABS.indexOf(`key: "${k}"`);
    expect(at("tasks")).toBeGreaterThan(-1);
    expect(at("tasks")).toBeLessThan(at("bots"));
    expect(at("bots")).toBeLessThan(at("ai-models"));
    expect(at("ai-models")).toBeLessThan(at("marketplace"));
    expect(TABS).toContain("<FusedMark size={20} />");
    expect(TABS).toContain('label: "Home"');
    expect(TABS).not.toContain('key: "search"');
    expect(TABS).not.toContain('key: "new-app"');
    expect(TABS).not.toContain('key: "new-canvas"');
    expect(TABS).not.toContain("scrolls: true");
    expect(TABS).toContain("const tabsParts = { top: tabsTop, recents: tabsRecents, foot: tabsFoot };");
  });

  test("the Fused mark lights on Home as the host reads it (hostOnHome), a /render tab on a /home host included", () => {
    expect(TABS).toContain("active: hostOnHome(location.pathname + location.search),");
  });

  test("a Recent app opens THE APP (its entry page), lit only where its click lands (D1595)", () => {
    expect(TABS).toContain("const href = app.canvas ? (canvasRowHref(app) ?? appPageUrl(app.path)) : appOpenUrl(app);");
    expect(TABS).toContain(": isAppHere(herePath, app),");
    // …and the + menu's Apps ▸ and the `/new-tab` page's desk rows the same.
    const ROWS = readFileSync(join(import.meta.dir, "workspace", "newtab-rows.tsx"), "utf8");
    expect(ROWS).toContain("href: a.canvas ? (canvasRowHref(a) ?? appPageUrl(a.path)) : appOpenUrl(a),");
  });

  test("in a host the sidebar never stamps an open: the host does, once per tab open, never on a switch", () => {
    // A Recent click asks the host for a tab (a click on an open tab's app is a switch).
    const code = TABS.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(/openCurrentApp|stampDeskOpen|stampOpen\(/);
    expect(TABS).not.toContain("onClick: () => void navigateUrl(href),");
    // …and the desk's module stamps nothing either: no `openCurrentApp`.
    const SECTION = readFileSync(join(import.meta.dir, "CurrentAppsSection.tsx"), "utf8");
    expect(SECTION).not.toContain("openCurrentApp");
  });

  test("the four page icons open a tab of their own (open or switch), never take over the reader's tab", () => {
    expect(TABS).toContain("if (host) host.openPage(href, { newTab: true });");
    for (const href of ['"/tasks"', '"/bots"', "AI_MODELS_HOME", "marketplaceHref"]) {
      expect(TABS).toContain(`onClick: pageTab(${href}),`);
    }
    // …and every Recent icon too (owner, 2026-12-03: "from left sidebar
    // don't replace the tab, always a new tab from recents").
    expect(TABS).toContain("onClick: pageTab(href),");
  });

  test('"Project" appears nowhere on the rail', () => {
    // Comments aside, the block's strings say "app".
    const strings = TABS.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(strings).not.toMatch(/project/i);
  });
});
