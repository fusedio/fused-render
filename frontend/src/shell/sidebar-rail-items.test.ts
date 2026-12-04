// railExtras (sidebar-rail-lib.ts): the collapsed rail's app, canvas and
// pinned-bookmark groups — caps, order, the split and the gates. And the
// tabs-mode rail's (a workspace host): Recent's order and cap, every
// favourite, the dots, and the height fit.
import { describe, expect, test } from "bun:test";
import type { Bookmark } from "@platform/lib/bookmarks";
import type { CurrentApp } from "@shell/current-apps-lib";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RAIL_APPS_MAX,
  RAIL_CANVASES_MAX,
  RAIL_GAP_PX,
  RAIL_ICON_PX,
  RAIL_PINS_MAX,
  RAIL_RECENTS_MAX,
  RAIL_SEP_PX,
  botsRailDot,
  fitTabsRail,
  railExtras,
  railFavourites,
  railRecents,
  railStackPx,
  recentAt,
  refitTabsRail,
  shiftClickBookmark,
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
  running: false,
  queued: 0,
  unread: false,
  iconUrl: null,
});

const canvas = (n: number): CurrentApp => ({
  ...app(100 + n),
  path: `/w/canvas${n}`,
  name: `canvas${n}`,
  canvas: { env: "prod", name: `canvas${n}` },
});

const pin = (n: number): Bookmark => ({
  id: `b${n}`,
  name: `b${n}`,
  url: `/explorer/view/b${n}`,
  created_at: 0,
  pinned: true,
});

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

describe("railExtras", () => {
  test("caps apps, canvases and pins at 7 each, keeping the head of each list in order", () => {
    // Seven of each (owner, 2026-11-09: was 5 / 5 / 3).
    const desk = [...range(9).map(app), ...range(9).map(canvas)];
    const out = railExtras({ desk, pins: range(9).map(pin), canvases: true });
    expect(RAIL_APPS_MAX).toBe(7);
    expect(RAIL_CANVASES_MAX).toBe(7);
    expect(RAIL_PINS_MAX).toBe(7);
    expect(out.apps.map((a) => a.name)).toEqual(range(7).map((i) => `app${i}`));
    expect(out.canvases.map((a) => a.name)).toEqual(range(7).map((i) => `canvas${i}`));
    expect(out.pins.map((b) => b.id)).toEqual(range(7).map((i) => `b${i}`));
  });

  test("splits an interleaved desk on `canvas`, each half in its own order", () => {
    const out = railExtras({
      desk: [canvas(2), app(2), app(1), canvas(1)],
      pins: [],
      canvases: true,
    });
    expect(out.apps.map((a) => a.name)).toEqual(["app2", "app1"]);
    expect(out.canvases.map((a) => a.name)).toEqual(["canvas2", "canvas1"]);
    expect(out.pins).toEqual([]);
  });

  test("the Canvases gate off drops the canvases group only", () => {
    const out = railExtras({ desk: [app(1), canvas(1)], pins: [pin(1)], canvases: false });
    expect(out.apps.map((a) => a.name)).toEqual(["app1"]);
    expect(out.canvases).toEqual([]);
    expect(out.pins.map((b) => b.id)).toEqual(["b1"]);
  });
});

// ---- the tabs-mode rail (owner, 2026-12-03) ---------------------------------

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

describe("railFavourites", () => {
  test("the first SEVEN favourites — pinned or not — in the sidebar's order; a missing one is left out and costs no seat", () => {
    const all = range(12).map((i) => ({ ...pin(i), pinned: i < 2 }));
    const out = railFavourites(all, (id) => id === "b3");
    expect(out.map((b) => b.id)).toEqual(["b0", "b1", "b2", "b4", "b5", "b6", "b7"]);
    // Fewer than seven: all of them.
    expect(railFavourites(all.slice(0, 4), () => false).map((b) => b.id)).toEqual(["b0", "b1", "b2", "b3"]);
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
const parts = (r: number, f: number) => ({
  top: slots("top", 4),
  recents: slots("r", r),
  favs: slots("f", f),
  foot: slots("foot", 2),
});

describe("tabsRail", () => {
  test("order and seams: top, a hairline, Recent, the favourites pushed to the bottom behind a hairline, the foot", () => {
    const out = tabsRail(parts(2, 2), 2, 2);
    expect(out.map((s) => s.key)).toEqual(["top0", "top1", "top2", "top3", "r0", "r1", "f0", "f1", "foot0", "foot1"]);
    const marks = out.map((s) => `${s.dividerBefore ? "|" : ""}${s.pinBottom ? "v" : ""}`);
    expect(marks).toEqual(["", "", "", "", "|", "", "|v", "", "|", ""]);
  });

  test("no favourites: the foot takes the push and no hairline (today's pinned-favourites rule)", () => {
    const out = tabsRail(parts(1, 0), 1, 0);
    expect(out.find((s) => s.key === "foot0")).toMatchObject({ pinBottom: true, dividerBefore: false });
  });

  test("no Recent: no dangling hairline under Community", () => {
    const out = tabsRail(parts(0, 1), 0, 1);
    expect(out.map((s) => s.key)).toEqual(["top0", "top1", "top2", "top3", "f0", "foot0", "foot1"]);
    expect(out.filter((s) => s.dividerBefore).map((s) => s.key)).toEqual(["f0", "foot0"]);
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

  test("everything fits: all 7 Recent and every favourite", () => {
    const p = parts(7, 12);
    expect(fitTabsRail(p, 10_000)).toEqual({ recents: 7, favs: 12 });
    // Not measured yet: everything (the layout effect corrects it before paint).
    expect(fitTabsRail(p, null)).toEqual({ recents: 7, favs: 12 });
  });

  test("short, Recent the longer list: it alone gives up icons until the two are level", () => {
    const p = parts(7, 3);
    const full = railStackPx(tabsRail(p, 7, 3));
    // Two icons' worth (32px each) short of everything.
    expect(fitTabsRail(p, full - 60)).toEqual({ recents: 5, favs: 3 });
    expect(railStackPx(tabsRail(p, 5, 3))).toBeLessThanOrEqual(full - 60);
  });

  test("the two lists shrink at the SAME RATE, half the room each (owner, 2026-12-03): one icon in turn, Recent first on a tie", () => {
    const p = parts(7, 7);
    const at = (r: number, f: number) => railStackPx(tabsRail(p, r, f));
    expect(fitTabsRail(p, at(7, 7))).toEqual({ recents: 7, favs: 7 });
    expect(fitTabsRail(p, at(7, 7) - 1)).toEqual({ recents: 6, favs: 7 });
    expect(fitTabsRail(p, at(6, 7) - 1)).toEqual({ recents: 6, favs: 6 });
    expect(fitTabsRail(p, at(6, 6) - 1)).toEqual({ recents: 5, favs: 6 });
    expect(fitTabsRail(p, at(3, 3))).toEqual({ recents: 3, favs: 3 });
    expect(fitTabsRail(p, at(1, 1) - 1)).toEqual({ recents: 0, favs: 1 });
    // A list shorter than its half leaves the rest to the other.
    const q = parts(7, 2);
    expect(fitTabsRail(q, railStackPx(tabsRail(q, 4, 2)))).toEqual({ recents: 4, favs: 2 });
    expect(fitTabsRail(q, railStackPx(tabsRail(q, 2, 2)) - 1)).toEqual({ recents: 1, favs: 2 });
  });

  test("shortest: both down to none (Recent's hairline gone with its last icon) — whole icons only", () => {
    const p = parts(7, 3);
    const bare = railStackPx(tabsRail(p, 0, 0));
    expect(fitTabsRail(p, bare)).toEqual({ recents: 0, favs: 0 });
    // Even less room than the fixed icons: nothing more to give, nothing scrolls.
    expect(fitTabsRail(p, 10)).toEqual({ recents: 0, favs: 0 });
  });

  test("the result never overflows the room it was given", () => {
    const p = parts(7, 9);
    for (let space = 300; space < 1000; space += 7) {
      const { recents, favs } = fitTabsRail(p, space);
      const used = railStackPx(tabsRail(p, recents, favs));
      if (recents + favs > 0) expect(used).toBeLessThanOrEqual(space);
      // …level once both have given: a favourite goes only while they are
      // the longer list, a Recent icon only while Recent is not the shorter.
      if (favs < 9) expect(favs).toBeGreaterThanOrEqual(recents);
      if (recents < 7) expect(favs).toBeLessThanOrEqual(recents + 1);
    }
  });
});

describe("refitTabsRail — a resize re-renders only when the fit changes", () => {
  test("the same fit at a new height: null (no render); a different one: the new fit", () => {
    const p = parts(7, 3);
    const full = railStackPx(tabsRail(p, 7, 3));
    const shown = fitTabsRail(p, full + 100);
    expect(shown).toEqual({ recents: 7, favs: 3 });
    // Every height down to the full stack keeps the same fit: no render.
    for (let px = full + 100; px >= full; px--) expect(refitTabsRail(shown, p, px)).toBeNull();
    // One px short of it: Recent loses an icon.
    expect(refitTabsRail(shown, p, full - 1)).toEqual({ recents: 6, favs: 3 });
  });

  test("dragging through every height: a render exactly where fitTabsRail's answer changes, and the result is its answer", () => {
    const p = parts(7, 5);
    let shown = fitTabsRail(p, 900);
    let renders = 0;
    const heights = [...range(700).map((i) => 900 - i), ...range(700).map((i) => 201 + i)];
    for (const px of heights) {
      const next = refitTabsRail(shown, p, px);
      if (next) {
        renders++;
        shown = next;
      }
      expect(shown).toEqual(fitTabsRail(p, px));
    }
    // 12 icons can go and come back: at most one render per icon each way.
    expect(renders).toBeLessThanOrEqual(24);
    expect(shown).toEqual({ recents: 7, favs: 5 });
  });

  test("compared with what is SHOWN: a desk that changed since the last measure is never 'no change'", () => {
    const before = parts(2, 2);
    const shown = fitTabsRail(before, 10_000);
    // The desk grew: at the same height the fit is a new one.
    expect(refitTabsRail(shown, parts(5, 2), 10_000)).toEqual({ recents: 5, favs: 2 });
  });
});

describe("shiftClickBookmark: the favourite a Shift+click landed on", () => {
  type El = { sel: string[]; parent: El | null; attrs?: Record<string, string> };
  const el = (sel: string[], parent: El | null = null, attrs: Record<string, string> = {}): El => ({ sel, parent, attrs });
  const dom = (e: El) => ({
    closest(s: string): unknown {
      for (let at: El | null = e; at; at = at.parent) if (s.split(",").some((one) => at!.sel.includes(one.trim()))) return dom(at);
      return null;
    },
    getAttribute: (n: string) => e.attrs?.[n] ?? null,
  });
  const pins = [{ id: "b1", url: "/explorer/view/a" }];
  test("a Favourites row's id; a rail icon by its address", () => {
    const row = el([".bookmark-row[data-id]"], null, { "data-id": "b9" });
    expect(shiftClickBookmark(dom(el(["a[href]"], row, { href: "/explorer/view/z" })), pins)).toEqual({ id: "b9", url: "/explorer/view/z" });
    const icon = el([".sidebar-rail-btn"], null, { href: "/explorer/view/a" });
    expect(shiftClickBookmark(dom(icon), pins)).toEqual({ id: "b1", url: "/explorer/view/a" });
  });
  test("nothing for another entry, or an address off this server", () => {
    expect(shiftClickBookmark(dom(el([".sidebar-rail-btn"], null, { href: "/marketplace" })), pins)).toBeNull();
    expect(shiftClickBookmark(dom(el(["a"], null, { href: "/explorer/view/a" })), pins)).toBeNull();
    const row = el([".bookmark-row[data-id]"], null, { "data-id": "b9" });
    expect(shiftClickBookmark(dom(el(["a[href]"], row, { href: "https://x.org" })), pins)).toBeNull();
  });
});

describe("GlobalSidebar wires the tabs-mode rail in a workspace host only", () => {
  const SIDEBAR = readFileSync(join(import.meta.dir, "GlobalSidebar.tsx"), "utf8");
  // The tabs-mode block: from its header to the frame.
  const TABS = SIDEBAR.slice(SIDEBAR.indexOf("// ---- THE TABS-MODE RAIL"), SIDEBAR.indexOf("const railItems: SidebarRailItem[]"));

  test("the host gets the fitted tabs rail and a rail-only frame; anywhere else today's rail", () => {
    expect(SIDEBAR).toContain("const railItems: SidebarRailItem[] = workspace\n    ? tabsRail(tabsParts, tabsFit.recents, tabsFit.favs)");
    expect(SIDEBAR).toContain("railOnly={workspace}");
    expect(SIDEBAR).toContain("onRailSpace={workspace ? onRailSpace : undefined}");
    // A resize renders the sidebar again only when the fit on screen changes.
    expect(SIDEBAR).toContain("const tabsFit = fitTabsRail(tabsParts, railPx.current);");
    expect(SIDEBAR).toContain("if (refitTabsRail(fit, parts, px)) setRailRefit((n) => n + 1);");
    // Today's rail keeps its caps and pins-only favourites.
    expect(SIDEBAR).toContain("pins: pinnedBookmarks(loadBookmarks()),");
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
    // Every favourite, not the pinned ones.
    expect(TABS).toContain("railFavourites(allBookmarks(), isBookmarkMissing)");
    expect(TABS).not.toContain("pinnedBookmarks");
  });

  test("the Fused mark lights on Home as the host reads it (hostOnHome), a /render tab on a /home host included", () => {
    expect(TABS).toContain("active: hostOnHome(location.pathname + location.search),");
  });

  test("in a host the sidebar never stamps an open: the host does, once per tab open, never on a switch", () => {
    // A Recent click asks the host for a tab (a click on an open tab's app is a switch).
    const code = TABS.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(/openCurrentApp|stampDeskOpen|stampOpen\(/);
    expect(TABS).not.toContain("onClick: () => void navigateUrl(href),");
    // The expanded section's open stamp (its click and its active-unread
    // effect both go through `onSeen`) is a no-op in a host; outside one it
    // stamps as ever.
    const SECTION = readFileSync(join(import.meta.dir, "CurrentAppsSection.tsx"), "utf8");
    const onSeen = SECTION.slice(SECTION.indexOf("const onSeen = useCallback("));
    expect(onSeen.indexOf("if (isWorkspaceHost()) return;")).toBeGreaterThan(-1);
    expect(onSeen.indexOf("if (isWorkspaceHost()) return;")).toBeLessThan(onSeen.indexOf("openCurrentApp(path)"));
  });

  test("the four page icons open a tab of their own (open or switch), never take over the reader's tab", () => {
    expect(TABS).toContain("if (host) host.openPage(href, { newTab: true });");
    for (const href of ['"/tasks"', '"/bots"', "AI_MODELS_HOME", "marketplaceHref"]) {
      expect(TABS).toContain(`onClick: pageTab(${href}),`);
    }
    // …and every Recent icon and favourite too (owner, 2026-12-03: "from
    // left sidebar don't replace the tab, always a new tab from recents").
    expect(TABS).toContain("onClick: pageTab(href),");
    expect(TABS).toContain("pageTab(b.url)();");
    expect(TABS).not.toContain("void navigateUrl(b.url);");
  });

  test('"Project" appears nowhere on the tabs-mode rail', () => {
    // Comments aside, the block's strings say "app".
    const strings = TABS.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(strings).not.toMatch(/project/i);
  });
});
