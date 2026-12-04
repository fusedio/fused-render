// railExtras (sidebar-rail-lib.ts): the collapsed rail's app, canvas and
// favourite groups — caps, order, the split and the gates. And the
// tabs-mode rail's (a workspace host): Recent's order and cap, every
// favourite, the two more buttons on overflow, the dots, and the height fit.
import { describe, expect, test } from "bun:test";
import type { Bookmark } from "@platform/lib/bookmarks";
import type { CurrentApp } from "@shell/current-apps-lib";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RAIL_APPS_MAX,
  RAIL_CANVASES_MAX,
  RAIL_FAVS_MAX,
  RAIL_GAP_PX,
  RAIL_ICON_PX,
  RAIL_RECENTS_MAX,
  RAIL_SEP_PX,
  botsRailDot,
  fitTabsRail,
  railExtras,
  railFavSeats,
  railFavourites,
  railFavsShown,
  railRecentSeats,
  railRecents,
  railRecentsAll,
  railRecentsListed,
  railRecentsShown,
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

const fav = (n: number): Bookmark => ({
  id: `b${n}`,
  name: `b${n}`,
  url: `/explorer/view/b${n}`,
  created_at: 0,
});

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

describe("railExtras", () => {
  test("caps apps, canvases and favourites at 7 each, keeping the head of each list in order", () => {
    // Seven of each (owner, 2026-11-09: was 5 / 5 / 3); the favourites are
    // the first seven since the pins went (owner, 2026-12-04), no more button.
    const desk = [...range(9).map(app), ...range(9).map(canvas)];
    const out = railExtras({ desk, favourites: range(9).map(fav), canvases: true });
    expect(RAIL_APPS_MAX).toBe(7);
    expect(RAIL_CANVASES_MAX).toBe(7);
    expect(RAIL_FAVS_MAX).toBe(7);
    expect(out.apps.map((a) => a.name)).toEqual(range(7).map((i) => `app${i}`));
    expect(out.canvases.map((a) => a.name)).toEqual(range(7).map((i) => `canvas${i}`));
    expect(out.favourites.map((b) => b.id)).toEqual(range(7).map((i) => `b${i}`));
  });

  test("splits an interleaved desk on `canvas`, each half in its own order", () => {
    const out = railExtras({
      desk: [canvas(2), app(2), app(1), canvas(1)],
      favourites: [],
      canvases: true,
    });
    expect(out.apps.map((a) => a.name)).toEqual(["app2", "app1"]);
    expect(out.canvases.map((a) => a.name)).toEqual(["canvas2", "canvas1"]);
    expect(out.favourites).toEqual([]);
  });

  test("the Canvases gate off drops the canvases group only", () => {
    const out = railExtras({ desk: [app(1), canvas(1)], favourites: [fav(1)], canvases: false });
    expect(out.apps.map((a) => a.name)).toEqual(["app1"]);
    expect(out.canvases).toEqual([]);
    expect(out.favourites.map((b) => b.id)).toEqual(["b1"]);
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

describe("Recent's more (owner, 2026-12-04: only on overflow, only the OPENED ones)", () => {
  const desk = (o: number, n: number) => [
    ...range(n).map((i) => opened(app(100 + i), 0, 50 + i)),
    ...range(o).map((i) => opened(app(i), 1000 + i)),
  ];
  test("railRecentsAll: the same order as railRecents, uncapped; railRecentsListed: its opened head", () => {
    const d = desk(9, 3);
    const all = railRecentsAll(d, true);
    expect(all).toHaveLength(12);
    expect(all.slice(0, 7)).toEqual(railRecents(d, true));
    expect(railRecentsListed(all).map((a) => a.name)).toEqual(range(9).map((i) => `app${8 - i}`));
    expect(railRecentsListed(railRecentsAll(desk(0, 4), true))).toEqual([]);
    expect(railRecentsListed(railRecentsAll(desk(3, 0), true))).toHaveLength(3);
  });

  test("seats: one per row, at most seven", () => {
    expect(railRecentSeats(0)).toBe(0);
    expect(railRecentSeats(5)).toBe(5);
    expect(railRecentSeats(12)).toBe(7);
  });

  const M = "more";
  const rows = (o: number, n: number) => [...range(o).map((i) => `o${i}`), ...range(n).map((i) => `n${i}`)];
  const shown = (o: number, n: number, seats: number) => railRecentsShown(rows(o, n), M, seats, o);
  test("every opened one drawn: no more — 7 opened in 7 seats; 3 opened + 6 never opened in 7 seats: 7 icons", () => {
    expect(shown(7, 0, 7)).toEqual(rows(7, 0));
    expect(shown(7, 3, 7)).toEqual(rows(7, 0));
    expect(shown(3, 6, 7)).toEqual(rows(3, 4));
    // A hidden never-opened row is no overflow, at any height.
    expect(shown(3, 6, 3)).toEqual(rows(3, 0));
    expect(shown(0, 6, 2)).toEqual(rows(0, 2));
  });

  test("an opened one hidden: the first seats − 1 (all opened) and more LAST — 8 opened → 6 + more; 2 seats, 5 opened → 1 + more", () => {
    expect(shown(8, 0, 7)).toEqual([...rows(6, 0), M]);
    expect(shown(8, 4, 7)).toEqual([...rows(6, 0), M]);
    expect(shown(5, 0, 2)).toEqual(["o0", M]);
    expect(shown(5, 2, 1)).toEqual([M]);
    expect(shown(4, 2, 3)).toEqual(["o0", "o1", M]);
  });

  test("no seat: nothing, not even more; no more offered: it clips", () => {
    expect(shown(5, 0, 0)).toEqual([]);
    expect(railRecentsShown(rows(9, 0), undefined, 7, 9)).toEqual(rows(7, 0));
  });
});

describe("railFavourites / railFavSeats / railFavsShown — the favourites and the more button", () => {
  test("every favourite in the sidebar's order, uncapped; a missing one is left out and costs no seat", () => {
    const all = range(12).map(fav);
    const out = railFavourites(all, (id) => id === "b3");
    expect(out.map((b) => b.id)).toEqual(["b0", "b1", "b2", ...range(8).map((i) => `b${i + 4}`)]);
  });

  test("seats: one per favourite, at most seven (D1577's cap)", () => {
    expect(railFavSeats(0)).toBe(0);
    expect(railFavSeats(4)).toBe(4);
    expect(railFavSeats(7)).toBe(7);
    expect(railFavSeats(12)).toBe(7);
  });

  const M = "more";
  const favs = (n: number) => range(n).map((i) => `f${i}`);
  test("everything fits: every icon, never a more", () => {
    expect(railFavsShown(favs(4), M, 4)).toEqual(favs(4));
    expect(railFavsShown(favs(7), M, 7)).toEqual(favs(7));
    expect(railFavsShown([], M, 0)).toEqual([]);
  });

  test("past the cap: six icons and more, last", () => {
    expect(railFavsShown(favs(8), M, 7)).toEqual([...favs(6), M]);
    expect(railFavsShown(favs(30), M, 7)).toEqual([...favs(6), M]);
    // Seats past the cap are never drawn.
    expect(railFavsShown(favs(30), M, 9)).toEqual([...favs(6), M]);
  });

  test("the height fit left k seats for more favourites than k: k−1 icons and more; k = 0: nothing", () => {
    expect(railFavsShown(favs(5), M, 3)).toEqual(["f0", "f1", M]);
    expect(railFavsShown(favs(5), M, 1)).toEqual([M]);
    expect(railFavsShown(favs(5), M, 0)).toEqual([]);
  });

  test("no more offered: an overflow just clips", () => {
    expect(railFavsShown(favs(9), undefined, 7)).toEqual(favs(7));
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
// Tasks, Bots, AI Models, Community / setup ring, Settings — and the
// favourites' more button (Recent's: `withRecentsMore`).
const parts = (r: number, f: number) => ({
  top: slots("top", 4),
  recents: slots("r", r),
  favs: slots("f", f),
  favsMore: { key: "more" } as Slot,
  foot: slots("foot", 2),
});
// Recent with its more button, the first `o` of its rows opened.
const withRecentsMore = (r: number, f: number, o: number) => ({
  ...parts(r, f),
  recentsOpened: o,
  recentsMore: { key: "rmore" } as Slot,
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

  test("overflow: the more button takes the last favourite seat, and it is the group's last item", () => {
    const out = tabsRail(parts(1, 9), 1, 7);
    expect(out.map((s) => s.key)).toEqual(["top0", "top1", "top2", "top3", "r0", ...range(6).map((i) => `f${i}`), "more", "foot0", "foot1"]);
    // Squeezed to one seat: the more button alone, pushed to the bottom behind the hairline.
    const one = tabsRail(parts(0, 9), 0, 1);
    expect(one.find((s) => s.key === "more")).toMatchObject({ dividerBefore: true, pinBottom: true });
    expect(one.some((s) => /^f\d/.test(s.key))).toBe(false);
    // Everything shown: no more button.
    expect(tabsRail(parts(1, 3), 1, 3).some((s) => s.key === "more")).toBe(false);
  });

  test("Recent's more closes the Recent group, above the favourites' hairline", () => {
    const out = tabsRail(withRecentsMore(10, 2, 10), 7, 2);
    expect(out.map((s) => s.key)).toEqual([
      "top0", "top1", "top2", "top3", ...range(6).map((i) => `r${i}`), "rmore", "f0", "f1", "foot0", "foot1",
    ]);
    expect(out.find((s) => s.key === "f0")).toMatchObject({ dividerBefore: true, pinBottom: true });
    // One seat on overflow: more alone, starting the section under Community.
    expect(tabsRail(withRecentsMore(10, 2, 10), 1, 2).find((s) => s.key === "rmore")).toMatchObject({ dividerBefore: true });
    // Only never-opened rows hidden: no more.
    expect(tabsRail(withRecentsMore(10, 2, 3), 7, 2).some((s) => s.key === "rmore")).toBe(false);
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

  test("everything fits: all 7 Recent and every favourite seat — seven at most, the more button in the last", () => {
    const p = parts(7, 12);
    expect(fitTabsRail(p, 10_000)).toEqual({ recents: 7, favs: 7 });
    // Not measured yet: every seat (the layout effect corrects it before paint).
    expect(fitTabsRail(p, null)).toEqual({ recents: 7, favs: 7 });
    expect(tabsRail(p, 7, 7).filter((s) => /^(f\d|more$)/.test(s.key)).map((s) => s.key)).toEqual([
      ...range(6).map((i) => `f${i}`),
      "more",
    ]);
    const few = parts(7, 4);
    expect(fitTabsRail(few, 10_000)).toEqual({ recents: 7, favs: 4 });
  });

  test("the more button is a seat like an icon: the same height, so the fit's sums are unchanged", () => {
    const p = parts(7, 12);
    const noMore = { ...p, favsMore: undefined };
    for (let f = 0; f <= 7; f++) expect(railStackPx(tabsRail(p, 3, f))).toBe(railStackPx(tabsRail(noMore, 3, f)));
    // Squeezed: Recent and the favourite SEATS still shrink at the same rate, a tie Recent's to pay.
    expect(fitTabsRail(p, railStackPx(tabsRail(p, 7, 7)) - 1)).toEqual({ recents: 6, favs: 7 });
    expect(fitTabsRail(p, railStackPx(tabsRail(p, 6, 7)) - 1)).toEqual({ recents: 6, favs: 6 });
    expect(fitTabsRail(p, railStackPx(tabsRail(p, 3, 3)))).toEqual({ recents: 3, favs: 3 });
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

  test("Recent asks for seven seats at most, whatever its length; its more button changes no sum", () => {
    const p = withRecentsMore(12, 3, 12);
    expect(fitTabsRail(p, 10_000)).toEqual({ recents: 7, favs: 3 });
    expect(fitTabsRail(p, null)).toEqual({ recents: 7, favs: 3 });
    const bare = { ...p, recentsMore: undefined };
    for (let r = 0; r <= 7; r++) expect(railStackPx(tabsRail(p, r, 3))).toBe(railStackPx(tabsRail(bare, r, 3)));
    // Squeezed, the same rate as before: Recent pays the tie.
    expect(fitTabsRail(p, railStackPx(tabsRail(p, 3, 3)) - 1)).toEqual({ recents: 2, favs: 3 });
    // 2 seats for 12 opened: 1 icon and more.
    expect(tabsRail(p, 2, 3).filter((s) => /^(r\d|rmore$)/.test(s.key)).map((s) => s.key)).toEqual(["r0", "rmore"]);
  });

  test("the result never overflows the room it was given", () => {
    const p = parts(7, 9);
    for (let space = 300; space < 1000; space += 7) {
      const { recents, favs } = fitTabsRail(p, space);
      const used = railStackPx(tabsRail(p, recents, favs));
      if (recents + favs > 0) expect(used).toBeLessThanOrEqual(space);
      // …level once both have given: a favourite seat goes only while they
      // are the longer list, a Recent icon only while Recent is not the shorter.
      if (favs < 7) expect(favs).toBeGreaterThanOrEqual(recents);
      if (recents < 7) expect(favs).toBeLessThanOrEqual(recents + 1);
      // Nine favourites never fit in seven seats: the more button is always the last one drawn.
      const drawn = tabsRail(p, recents, favs).filter((s) => /^(f\d|more$)/.test(s.key));
      expect(drawn).toHaveLength(favs);
      if (favs > 0) expect(drawn[drawn.length - 1].key).toBe("more");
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
    // Today's rail keeps its caps; its favourites are the first seven, in the
    // pins' old seat (no pins since owner, 2026-12-04).
    expect(SIDEBAR).toContain("const favourites = railFavourites(allBookmarks(), isBookmarkMissing);");
    expect(SIDEBAR).toContain("    favourites,\n    canvases: canvasesInNav,");
    expect(SIDEBAR).not.toContain("pinnedBookmarks");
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
    // Every favourite (no pins) and all of Recent, each with the more button
    // its seats end in on overflow; Recent's counts only the opened ones.
    expect(TABS).toContain("const tabsFavs: SidebarRailItem[] = favourites.map(");
    expect(TABS).toContain("const tabsRecents: SidebarRailItem[] = recentsAll.slice(0, RAIL_RECENTS_MAX).map(");
    expect(TABS).toContain("const recentsListed = railRecentsListed(recentsAll);");
    expect(TABS).toContain("recentsOpened: recentsListed.length,\n    recentsMore: tabsRecentsMore,");
    expect(TABS).toContain("favsMore: tabsFavsMore,");
    expect(TABS).toContain('const tabsRecentsMore = moreDoor("recents", RAIL_RECENTS_MORE_LABEL);');
    expect(TABS).toContain('const tabsFavsMore = moreDoor("favs", RAIL_FAVS_MORE_LABEL);');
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

  test("the more buttons open their whole list beside the rail, one at a time; a row does what its rail icon does", () => {
    expect(TABS).toContain("menuOpen: menuUp(kind),");
    expect(TABS).toContain("onClick: openRailMenu(kind),");
    // ONE list, a host only, closed with its button gone.
    const USE = SIDEBAR.slice(SIDEBAR.indexOf("<RailListMenu"), SIDEBAR.indexOf("onClose={closeRailMenu}"));
    expect(SIDEBAR).toContain("{workspace && (\n        <RailListMenu");
    expect(USE).toContain("open={railMenuOpen && railMenuShown}");
    const ROWS = SIDEBAR.slice(SIDEBAR.indexOf("const railMenuRows"), SIDEBAR.indexOf("return (\n    <>"));
    // Favourites: every one; off screen armed then its own tab; on screen no pick (closes only).
    expect(ROWS).toContain("favourites.map((b) => ({");
    expect(ROWS).toContain("armBookmark(b.id, b.url);\n                  pageTab(b.url)();");
    expect(ROWS).toContain("...(b.url === here\n            ? {}");
    // Recent: the opened ones only, the Recent icon's own press, its own icon.
    expect(ROWS).toContain("recentsListed.map((app) => ({");
    expect(ROWS).toContain("onPick: pageTab(recentHref(app)),");
    expect(ROWS).toContain("current: recentHere(app),");
    expect(ROWS).toContain("<CanvasTile name={app.canvas.name} size={16} /> : <RailAppIcon app={app} />");
    // The page-blocking cards are down while either list is up.
    expect(SIDEBAR).toContain("setLeftPeekBlocked(prefsPos !== null || railMenuOpen);");
    const MENU = readFileSync(join(import.meta.dir, "RailListMenu.tsx"), "utf8");
    expect(MENU).toContain('export const RAIL_FAVS_MORE_LABEL = "All favourites";');
    expect(MENU).toContain('export const RAIL_RECENTS_MORE_LABEL = "All recent";');
    // Right of the button, its bottom level with the button's.
    expect(MENU).toContain('side="right"\n        align="end"');
    expect(MENU).toContain('aria-current={r.current ? "page" : undefined}');
    // A row with no pick only closes the list.
    expect(MENU).toMatch(/if \(!r\.onPick\) \{\s*how\.current = "here";\s*return;\s*\}/);
  });

  test('"Project" appears nowhere on the tabs-mode rail', () => {
    // Comments aside, the block's strings say "app".
    const strings = TABS.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(strings).not.toMatch(/project/i);
  });
});
