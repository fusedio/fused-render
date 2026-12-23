// Recent chats as a project view (D1819): the cut, the names, the order.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { describe, expect, it } from "bun:test";
import type { Task } from "@platform/lib/api";

const { homeSplit } = await import("@shell/claude-rail/claude-rail-lib");
const { sortForList } = await import("@shell/tasks-lib");
const { drawnSections, recentSections } = await import("./recent-sections");

const NOW = Date.parse("2026-12-23T12:00:00Z");
const HOME = "/Users/me";
const FUSED = `${HOME}/Fused`;

/** A chat of `project`, last active `ago` minutes before NOW. */
function chat(key: string, project: string, ago: number, over: Partial<Task> = {}): Task {
  return {
    key,
    task_id: key,
    session_id: key,
    title: key,
    project,
    target: project,
    status: "done",
    unread: 0,
    message_count: 1,
    messages: [],
    last_active: NOW / 1000 - ago * 60,
    ...over,
  } as Task;
}

/** As `useRecentTasks` hands them over: the server's order, then the List's. */
const listed = (rows: Task[]) => sortForList([...rows].sort((a, b) => b.last_active - a.last_active), NOW);
const cut = (rows: Task[], pane: string, split: ReturnType<typeof homeSplit> = null) =>
  recentSections(listed(rows), pane, split, NOW)!;
const heads = (rows: Task[], pane: string) => cut(rows, pane).map((s) => (s.path ? `${s.label} ${s.path}` : s.label));
const keys = (rows: readonly Task[]) => rows.map((t) => t.key);

const TREE = [
  chat("f", FUSED, 50),
  chat("pin", `${FUSED}/apps/pin-remake`, 10),
  chat("app", `${FUSED}/apps/app2`, 20),
  chat("cv", `${FUSED}/canvas/canvas1`, 30),
];

describe("recentSections", () => {
  it("in Fused: its own chats, then each project with its path from here", () => {
    expect(heads(TREE, FUSED)).toEqual(["Fused", "pin-remake /apps", "app2 /apps", "canvas1 /canvas"]);
  });

  it("in the root: the same projects, their paths from the root", () => {
    const rows = [chat("r", HOME, 5), chat("app", `${FUSED}/apps/app2`, 20)];
    expect(heads(rows, HOME)).toEqual(["me", "app2 /Fused/apps"]);
  });

  it("a direct child shows its name alone; a sibling sharing the prefix is not below", () => {
    const rows = [chat("a", `${FUSED}/notes`, 1), chat("b", `${HOME}/Fused-old/x`, 2)];
    expect(heads(rows, FUSED)).toEqual(["notes"]);
  });

  it("the filesystem root is a folder like any other; no folder at all lists nothing", () => {
    const rows = [chat("top", "/", 1), chat("a", "/srv", 2), chat("b", "/srv/app", 3)];
    expect(heads(rows, "/")).toEqual(["/", "srv", "app /srv"]);
    expect(recentSections(rows, "", null, NOW)).toBeNull();
    expect(recentSections(rows, null, null, NOW)).toBeNull();
  });

  it("status first, then newest, inside a section", () => {
    const rows = [
      chat("old", FUSED, 90),
      chat("new", FUSED, 1),
      chat("runs", FUSED, 200, { status: "in_progress" }),
      chat("broke", FUSED, 100, { status: "blocked" }),
    ];
    expect(keys(cut(rows, FUSED)[0]!.rows)).toEqual(["runs", "broke", "new", "old"]);
  });

  it("projects are ordered by their top row under the same rule, ties by name", () => {
    const rows = [
      chat("n", `${FUSED}/newest`, 1),
      chat("r", `${FUSED}/runs`, 300, { status: "in_progress" }),
      chat("b", `${FUSED}/b`, 60),
      chat("a", `${FUSED}/a`, 60),
    ];
    expect(heads(rows, FUSED)).toEqual(["runs", "newest", "a", "b"]);
  });

  it("archived chats are listed last, and never open a project on their own", () => {
    const rows = [
      chat("gone", `${FUSED}/x`, 1, { status: "archived" }),
      chat("live", `${FUSED}/x`, 2),
      chat("all", `${FUSED}/y`, 3, { status: "archived" }),
      chat("own", FUSED, 4, { status: "archived" }),
      chat("late", `${FUSED}/z`, 5, { status: "archived" }),
      chat("old", `${FUSED}/z`, 30 * 24 * 60),
    ];
    expect(cut(rows, FUSED).map((s) => [s.label, keys(s.rows), s.startsOpen])).toEqual([
      ["Fused", ["own"], true],
      ["x", ["live", "gone"], true],
      ["z", ["old", "late"], false],
      ["y", ["all"], false],
    ]);
  });

  it("a file keeps its own first section, then its folder's and the projects below", () => {
    const file = `${FUSED}/index.html`;
    const rows = [...TREE, chat("file", FUSED, 99, { target: file })];
    const got = cut(rows, file, homeSplit({ kind: "file", file, dir: FUSED }));
    expect(got.map((s) => [s.kind, s.label])).toEqual([
      ["ours", "index.html"],
      ["folder", "Fused"],
      ["project", "pin-remake"],
      ["project", "app2"],
      ["project", "canvas1"],
    ]);
    expect(keys(got[0]!.rows)).toEqual(["file"]);
  });

  it("a file's own pane with no split is no project view", () => {
    const file = `${FUSED}/index.html`;
    expect(recentSections([chat("file", FUSED, 1, { target: file })], file, null, NOW)).toBeNull();
  });

  it("a plain folder that only looks like a browser profile keeps its path", () => {
    expect(heads([chat("x", `${FUSED}/browser/src`, 1)], FUSED)).toEqual(["src /browser"]);
  });
});

describe("recentSections: a web site is a project below its profile (D1816)", () => {
  const profile = `${FUSED}/browser/Profile 1`;
  const web = (site: string | null) => ({ profile: "p1", profile_name: "Personal", profile_colour: null, site }) as Task["web"];
  const on = (key: string, site: string, ago: number) => chat(key, `${profile}/${site}`, ago, { web: web(site) });
  const rows = [on("r1", "reddit.com", 1), on("h", "github.com", 4), on("r2", "reddit.com", 6), chat("p", profile, 5, { web: web(null) })];
  const shape = (got: ReturnType<typeof cut>) => got.map((s) => [s.label, s.path, s.place, keys(s.rows)]);

  it("in the profile: its own chats, then each site by name, no path", () => {
    expect(shape(cut(rows, profile))).toEqual([
      ["Personal", "", null, ["p"]],
      ["reddit.com", "", "Personal / reddit.com", ["r1", "r2"]],
      ["github.com", "", "Personal / github.com", ["h"]],
    ]);
  });

  it("from above it: the profile's name beside the site, never /browser/…", () => {
    expect(shape(cut(rows, FUSED))).toEqual([
      ["reddit.com", "Personal", "Personal / reddit.com", ["r1", "r2"]],
      ["github.com", "Personal", "Personal / github.com", ["h"]],
      ["Personal", "", "Personal", ["p"]],
    ]);
  });

  it("on a site's tab: that site's chats, once", () => {
    expect(shape(cut(rows, `${profile}/reddit.com`))).toEqual([["reddit.com", "", null, ["r1", "r2"]]]);
  });
});

describe("drawnSections", () => {
  const DAY = 24 * 60;
  const drawn = (rows: Task[], more: string[] = [], folds: [string, boolean][] = []) =>
    drawnSections(cut(rows, FUSED), { more: new Set(more), folds: new Map(folds) });
  const many = (tag: string, project: string) => [1, 2, 3, 4, 5, 6, 7].map((i) => chat(`${tag}${i}`, project, i));

  it("with projects below: five rows a section until its own See more, which shows all", () => {
    const rows = [...many("o", FUSED), ...many("p", `${FUSED}/p`)];
    const at = (more: string[]) => drawn(rows, more).map((s) => [s.shown.length, s.more, s.rows.length]);
    expect(at([])).toEqual([[5, true, 7], [5, true, 7]]);
    expect(at([`project:${FUSED}/p`])).toEqual([[5, true, 7], [7, false, 7]]);
  });

  it("the folder's own section alone shows all its rows; a lone project is still capped", () => {
    expect(drawn(many("o", FUSED)).map((s) => [s.shown.length, s.more])).toEqual([[7, false]]);
    expect(drawn(many("p", `${FUSED}/p`)).map((s) => [s.shown.length, s.more])).toEqual([[5, true]]);
  });

  it("a project starts open when active this week, running or waiting; else folded", () => {
    const rows = [
      chat("own", FUSED, 90 * DAY),
      chat("week", `${FUSED}/week`, 6 * DAY),
      chat("old", `${FUSED}/old`, 8 * DAY),
      chat("runs", `${FUSED}/runs`, 30 * DAY, { status: "in_progress" }),
      chat("asks", `${FUSED}/asks`, 30 * DAY, { status: "needs_attention" }),
      chat("broke", `${FUSED}/broke`, 30 * DAY, { status: "blocked" }),
    ];
    const open = Object.fromEntries(drawn(rows).map((s) => [s.label, s.open]));
    expect(open).toEqual({ Fused: true, runs: true, asks: true, broke: false, week: true, old: false });
    expect(drawn(rows).find((s) => s.label === "old")).toMatchObject({ shown: [], more: false });
    // The reader's own fold wins either way.
    const mine = drawn(rows, [], [[`project:${FUSED}/old`, true], [`project:${FUSED}/week`, false]]);
    expect(Object.fromEntries(mine.map((s) => [s.label, s.shown.length]))).toMatchObject({ old: 1, week: 0 });
  });

  it("every project is listed", () => {
    expect(drawn(Array.from({ length: 30 }, (_, i) => chat(`k${i}`, `${FUSED}/p${i}`, i))).length).toBe(30);
  });
});
