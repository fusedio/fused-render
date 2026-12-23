// Recent chats as a project view (D1819): the cut, the names, the order.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { describe, expect, it } from "bun:test";
import type { Task } from "@platform/lib/api";
import { seedBrowserOn } from "@platform/lib/browser-flag";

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

  it("inside a browser profile: names alone, the place in the hint, no path", () => {
    const profile = `${FUSED}/browser/Profile 1`;
    const web = { profile: "p1", profile_name: "Personal", profile_colour: null } as Task["web"];
    const rows = [chat("p", profile, 1, { web }), chat("s", `${profile}/github.com`, 2, { web })];
    expect(cut(rows, profile).map((s) => [s.label, s.path, s.place])).toEqual([
      ["Personal", "", null],
      ["github.com", "", "Personal/github.com"],
    ]);
    expect(cut(rows, FUSED).map((s) => [s.label, s.path, s.place])).toEqual([
      ["Personal", "", "Personal"],
      ["github.com", "", "Personal/github.com"],
    ]);
    // A plain folder that only looks like one keeps its path.
    expect(heads([chat("x", `${FUSED}/browser/src`, 1)], FUSED)).toEqual(["src /browser"]);
  });
});

describe("recentSections: a web site is its chats' project", () => {
  const profile = `${FUSED}/browser/Personal`;
  const web = (provisional = false) => ({ profile: "p1", profile_name: "Personal", provisional }) as Task["web"];
  const on = (key: string, site: string, ago: number, over: Partial<Task> = {}) =>
    chat(key, profile, ago, { target: `${profile}/${site}.fusedsite`, web: web(), ...over });
  const rows = [
    on("r1", "reddit.com", 1),
    on("g", "google.com", 2, { web: web(true) }),
    on("old", "google.com", 3, { web: null }),
    on("h", "github.com", 4),
    chat("p", profile, 5, { web: web() }),
  ];
  const shape = (got: ReturnType<typeof cut>) => got.map((s) => [s.label, s.path, keys(s.rows)]);

  it("in the profile, from above it, and on one of its web tabs", () => {
    seedBrowserOn({ browser_tabs_enabled: true });
    try {
      expect(shape(cut(rows, profile))).toEqual([
        ["Personal", "", ["g", "old", "p"]],
        ["reddit.com", "", ["r1"]],
        ["github.com", "", ["h"]],
      ]);
      expect(shape(cut(rows, FUSED))).toEqual([
        ["reddit.com", "Personal", ["r1"]],
        ["Personal", "", ["g", "old", "p"]],
        ["github.com", "Personal", ["h"]],
      ]);
      // The rows are the list's own, not copies filed under the site.
      const given = listed(rows);
      expect(recentSections(given, profile, null, NOW)![1]!.rows[0]).toBe(given.find((t) => t.key === "r1")!);
      // On reddit's tab its chats head the list and are not listed again.
      const split = homeSplit({ kind: "folder", dir: profile, file: `${profile}/reddit.com.fusedsite` });
      expect(shape(cut(rows, profile, split))).toEqual([
        ["reddit.com", "", ["r1"]],
        ["Personal", "", ["g", "old", "p"]],
        ["github.com", "", ["h"]],
      ]);
      // On google's tab only a chat that settled there is the site's; one
      // still on the search page stays the profile's.
      const google = homeSplit({ kind: "folder", dir: profile, file: `${profile}/google.com.fusedsite` });
      expect(shape(cut([...rows, on("g2", "google.com", 6)], profile, google))).toEqual([
        ["google.com", "", ["g2"]],
        ["Personal", "", ["g", "old", "p"]],
        ["reddit.com", "", ["r1"]],
        ["github.com", "", ["h"]],
      ]);
    } finally {
      seedBrowserOn(null);
    }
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
