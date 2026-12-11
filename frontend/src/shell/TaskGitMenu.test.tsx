// THE TASK HEAD'S GIT BUTTONS (TaskGitMenu.tsx; Akshil, 2026-12-02 / 12-03):
// after the folder tag, the git icon (opens Git), its chevron (the worktree
// switcher) and the PR button (the newest PR's number; the list of them all)
// — in place of the worktree tag, the worktree hint, the PR tag and the
// place's git door. The buttons are drawn closed (the PR list's rows are
// `TaskPrRows`, drawn on their own: the popovers portal).
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer, type ReactTestInstance } from "react-test-renderer";
import type { RailGitRepo, Task } from "@platform/lib/api";
import type { WorktreeHint } from "@apps/claude/protocol/types";

type Open = { url: string; opts?: { newTab?: boolean } };
let host: { openPage: (url: string, opts?: { newTab?: boolean }) => void } | null = null;
// The bridge's own exports, copied BEFORE the mock patches the module in
// place, and put back after (PlaceTags-workspace.test's reason).
const real = { ...(await import("@platform/lib/workspace-bridge")) };
mock.module("@platform/lib/workspace-bridge", () => ({ ...real, workspaceHost: () => host }));
afterAll(() => {
  host = null;
  mock.module("@platform/lib/workspace-bridge", () => real);
});

const { TaskGitMenu, TaskPrRows, openGitFor, taskGitBranch, taskGitFace, taskGitShown } = await import("./TaskGitMenu");
const { resetRailGitCacheForTests } = await import("./claude-rail/rail-git");

const task = (over: Partial<Task> = {}): Task =>
  ({ key: "k", task_id: "TASK-1", title: "A task", project: "/g/repo", session_id: "s", ...over }) as Task;
const hint = (over: Partial<WorktreeHint> = {}): WorktreeHint =>
  ({ via: "bash", path: "/g/repo-wt/feat", branch: "feat", ...over }) as WorktreeHint;
const repo = (over: Partial<RailGitRepo> = {}): RailGitRepo => ({
  root: "/g/repo",
  branch: "main",
  has_remote: true,
  default_branch: "main",
  ahead: 0,
  behind: 0,
  upstream: { ahead: 0, behind: 0 },
  commits: [],
  ...over,
});

// ---- the pure parts -----------------------------------------------------------

describe("taskGitShown — no repository, no PR, no worktree hint: no icon at all", () => {
  test("any one of them is enough", () => {
    expect(taskGitShown({ repo: false, worktrees: false, prs: 0, hint: false })).toBe(false);
    expect(taskGitShown({ repo: true, worktrees: false, prs: 0, hint: false })).toBe(true);
    expect(taskGitShown({ repo: false, worktrees: true, prs: 0, hint: false })).toBe(true);
    expect(taskGitShown({ repo: false, worktrees: false, prs: 2, hint: false })).toBe(true);
    expect(taskGitShown({ repo: false, worktrees: false, prs: 0, hint: true })).toBe(true);
  });
});

describe("taskGitFace — the hint is an alert and outranks the door's dot", () => {
  test("no hint: the door's dot and sentence", () => {
    expect(taskGitFace({ hint: null, repoTitle: "Git — on main", repoDot: "push" })).toEqual({ dot: "push", title: "Git — on main" });
    expect(taskGitFace({ hint: null, repoTitle: "Open Git", repoDot: null })).toEqual({ dot: null, title: "Open Git" });
  });
  test("a live hint: its own dot, and the icon's name says where the work went", () => {
    const f = taskGitFace({ hint: hint(), repoTitle: "Git — on main", repoDot: "push" });
    expect(f.dot).toBe("hint");
    expect(f.title).toBe("Work moved into worktree feat · Git — on main");
  });
});

test("taskGitBranch: the worktree listing's branch, else the rail's read", () => {
  const list = { root: "/g/repo", current: "/g/repo", branch_current: "wt-branch", worktrees: [] };
  expect(taskGitBranch(list, "main")).toBe("wt-branch");
  expect(taskGitBranch(null, "main")).toBe("main");
  expect(taskGitBranch(null, null)).toBe("");
});

test("Open Git: the folder's Git mode — a tab in a workspace, else this window's page", () => {
  const opened: Open[] = [];
  host = { openPage: (url, opts) => opened.push({ url, ...(opts ? { opts } : {}) }) };
  openGitFor("/g/repo");
  host = null;
  expect(opened).toEqual([{ url: "/explorer/view/g/repo?_mode=git", opts: { newTab: true } }]);
  // No workspace host to ask (a chat in an embed window): the same address,
  // pushed here. Never the retired `_side=git`.
  const hist = globalThis.history as { pushState: (s: unknown, t: string, u: string) => void };
  const push = hist.pushState;
  const pushed: string[] = [];
  hist.pushState = (_s, _t, u) => void pushed.push(u);
  try {
    openGitFor("/g/repo");
  } finally {
    hist.pushState = push;
  }
  expect(pushed).toEqual(["/explorer/view/g/repo?_mode=git"]);
});

// ---- the rows -----------------------------------------------------------------

const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});
function rowsOf(refs: Parameters<typeof TaskPrRows>[0]["refs"]) {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(TaskPrRows, { refs }));
  });
  mounted.push(r);
  return r;
}
const words = (n: ReactTestInstance | string): string =>
  typeof n === "string" ? n : n.children.map((c) => words(c as ReactTestInstance | string)).join("");
const byCls = (r: ReactTestRenderer, c: string) =>
  r.root.findAll((n: ReactTestInstance) => typeof n.type === "string" && String(n.props.className ?? "").split(" ").includes(c));

describe("TaskPrRows — the PR button's list", () => {
  // The rows ask GitHub for their state: that answer never comes here.
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    (globalThis as { fetch: unknown }).fetch = () => new Promise(() => {});
  });
  afterEach(() => {
    (globalThis as { fetch: unknown }).fetch = realFetch;
  });

  test("one row per PR, each a link to the PR on GitHub, the number first and whole", () => {
    const r = rowsOf([
      { repo: "a/b", number: 12, url: "https://github.com/a/b/pull/12" },
      { repo: "a/b", number: 9 },
    ]);
    const prs = byCls(r, "task-git-pr");
    expect(prs.map((n) => n.props.href)).toEqual(["https://github.com/a/b/pull/12", "https://github.com/a/b/pull/9"]);
    expect(prs.every((n) => n.props.target === "_blank")).toBe(true);
    expect(prs[0]!.props["aria-label"]).toBe("Open pull request a/b #12 on GitHub");
    expect(words(byCls(r, "chat-worktree-name")[0]!)).toBe("#12");
    // The state dot leads each row (grey until GitHub answers); no PR glyph.
    expect(byCls(r, "task-pr-dot")).toHaveLength(2);
    expect(r.root.findAll((n) => n.type === "svg")).toHaveLength(0);
  });

  test("a PR GitHub has named shows its title, as the +N list does", async () => {
    const { requestPrStatuses, resetPrStatusForTests } = await import("@platform/lib/prStatus");
    resetPrStatusForTests();
    (globalThis as { fetch: unknown }).fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ "a/b#12": "open", _titles: { "a/b#12": "Fix the strip" } }),
      text: async () => JSON.stringify({ "a/b#12": "open", _titles: { "a/b#12": "Fix the strip" } }),
    });
    await requestPrStatuses(["a/b#12"]);
    const r = rowsOf([{ repo: "a/b", number: 12 }]);
    expect(words(byCls(r, "task-git-pr")[0]!)).toContain("a/b · Fix the strip");
    resetPrStatusForTests();
  });
});

// ---- the icon -----------------------------------------------------------------

describe("TaskGitMenu — the icon", () => {
  const realFetch = globalThis.fetch;
  let gate: Record<string, boolean> = {};
  let rail: Record<string, RailGitRepo | null> = {};
  let railUrls: string[] = [];
  let worktrees: Record<string, unknown> = {};
  beforeEach(() => {
    gate = {};
    rail = {};
    railUrls = [];
    worktrees = {};
    resetRailGitCacheForTests();
    (globalThis as { fetch: unknown }).fetch = async (url: string, init?: { body?: string }) => {
      const u = new URL(url, "http://x");
      const path = u.searchParams.get("path") ?? "";
      if (u.pathname === "/api/claude/worktrees") {
        const file = (JSON.parse(init?.body ?? "{}") as { file?: string }).file ?? "";
        const out = worktrees[file] ?? { error: "not a repository" };
        return { ok: true, status: 200, json: async () => out, text: async () => JSON.stringify(out) };
      }
      if (u.pathname === "/api/git/rail") {
        railUrls.push(String(url));
        return { ok: true, json: async () => ({ ok: true, repo: rail[path] ?? null }) };
      }
      const stat = u.pathname === "/api/fs/stat";
      if (!stat && u.pathname !== "/api/fs/conditions") return new Promise(() => {});
      const body = stat
        ? { path, name: path, is_dir: true, size: null, mtime: null, templates: [{ mode: "git", path: "/t/git", icon: null, conditional: true }] }
        : { path, conditions: { git: gate[path] ?? false } };
      return { ok: true, json: async () => body };
    };
  });
  afterEach(() => {
    (globalThis as { fetch: unknown }).fetch = realFetch;
  });
  const settle = async () => {
    await act(async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
  };
  const mount = async (props: Parameters<typeof TaskGitMenu>[0]) => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(createElement(TaskGitMenu, props));
    });
    await settle();
    mounted.push(r);
    return r;
  };
  const dots = (r: ReactTestRenderer) =>
    r.root.findAll((n) => n.type === "span" && String(n.props.className ?? "").includes("sidebar-rail-dot"));

  test("no repository, no PR, no hint: nothing at all, and no git read", async () => {
    const r = await mount({ task: task(), dir: "/g/plain" });
    expect(r.toJSON()).toBeNull();
    expect(railUrls).toEqual([]);
  });

  test("while the gate is still asking: the icon's seat is held, unseen and inert; a 'no' gives it back", async () => {
    const held: Array<() => void> = [];
    const settled = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = (url: string) =>
      new Promise((done) => {
        held.push(() => done((settled as (u: string) => Promise<unknown>)(url)));
      });
    const r = await mount({ task: task(), dir: "/g/asking" });
    const seat = r.root.findByProps({ className: "task-git-split" });
    expect(seat.props["aria-hidden"]).toBe("true");
    const btns = r.root.findAllByType("button");
    expect(btns).toHaveLength(1);
    expect(btns.every((b) => b.props.disabled && b.props.tabIndex === -1 && b.props.style?.visibility === "hidden")).toBe(true);
    // The gate's "no" — every read it asked for, answered.
    for (let i = 0; i < 4 && held.length; i++) {
      await act(async () => held.splice(0).forEach((go) => go()));
      await settle();
    }
    expect(r.toJSON()).toBeNull();
  });

  test("in a repository: the git glyph, named by the door's sentence and wearing its push dot (one-commit read)", async () => {
    gate["/g/repo"] = true;
    rail["/g/repo"] = repo({ upstream: { ahead: 2, behind: 0 } });
    const r = await mount({ task: task(), dir: "/g/repo" });
    const btns = r.root.findAllByType("button");
    expect(String(btns[0]!.props.className)).toContain("task-git-btn");
    expect(btns[0]!.props["aria-label"]).toBe("Open Git — Git — on main · 0 ahead · 0 behind main · 2 to push");
    // An agent without worktrees has nothing to switch: no chevron, no PR.
    expect(btns).toHaveLength(1);
    expect(dots(r).map((d) => d.props.className)).toEqual(["sidebar-rail-dot is-push"]);
    expect(railUrls.every((u) => u.includes("limit=1"))).toBe(true);
  });

  test("the icon opens the folder's Git in a new tab, without opening the menu", async () => {
    gate["/g/repo"] = true;
    rail["/g/repo"] = repo();
    const opened: Open[] = [];
    host = { openPage: (url, opts) => opened.push({ url, ...(opts ? { opts } : {}) }) };
    const r = await mount({ task: task(), dir: "/g/repo" });
    const btn = r.root.findAllByType("button")[0]!;
    act(() => btn.props.onClick());
    host = null;
    expect(opened).toEqual([{ url: "/explorer/view/g/repo?_mode=git", opts: { newTab: true } }]);
  });

  test("PRs alone (no repository read): only the PR button — the newest PR's glyph and number", async () => {
    const r = await mount({
      // Oldest first, as the task records them: the newest is #12.
      task: task({ prs: [{ repo: "a/b", number: 9, url: "v" }, { repo: "a/b", number: 12, url: "u" }] }),
      dir: null,
    });
    const btns = r.root.findAllByType("button");
    expect(btns).toHaveLength(1);
    expect(String(btns[0]!.props.className)).toContain("task-git-prbtn");
    expect(btns[0]!.props["aria-label"]).toBe("Pull request a/b #12 and 1 more");
    // Its state dot where the glyph stood, the number, then "+1": it opens.
    expect(words(btns[0]!)).toBe("#121");
    expect(btns[0]!.findAll((n) => n.props.className === "task-git-prmore").map(words)).toEqual(["1"]);
    expect(btns[0]!.findAll((n) => n.props.className === "task-pr-dot")).toHaveLength(1);
  });

  test("PRs while the gate is still asking: the icon's seat is held before the PR button, so it never shifts", async () => {
    (globalThis as { fetch: unknown }).fetch = () => new Promise(() => {});
    const r = await mount({ task: task({ prs: [{ repo: "a/b", number: 12, url: "u" }] }), dir: "/g/asking-prs" });
    const btns = r.root.findAll((n) => n.type === "button" || (n.type === "a" && /task-git-prbtn/.test(String(n.props.className))));
    expect(btns.map((b) => String(b.props.className).split(" ").pop())).toEqual(["task-git-btn", "task-git-prbtn"]);
    expect(btns[0]!.props.style).toEqual({ visibility: "hidden" });
  });

  test("in a repository with PRs: the git icon, then the PR button", async () => {
    gate["/g/repo"] = true;
    rail["/g/repo"] = repo();
    const r = await mount({ task: task({ prs: [{ repo: "a/b", number: 12, url: "u" }] }), dir: "/g/repo" });
    const btns = r.root.findAllByType("button").map((b) => String(b.props.className));
    expect(btns).toHaveLength(1);
    expect(btns[0]).toContain("task-git-btn");
    expect(r.root.findAll((n) => n.type === "a" && /task-git-prbtn/.test(String(n.props.className)))).toHaveLength(1);
  });

  test("ONE PR is a link straight to GitHub: no count pill, no menu (Akshil, 2026-12-11)", async () => {
    const r = await mount({ task: task({ prs: [{ repo: "a/b", number: 12, url: "https://github.com/a/b/pull/12" }] }), dir: "/g/one-pr" });
    expect(r.root.findAll((n) => n.type === "button" && /task-git-prbtn/.test(String(n.props.className)))).toHaveLength(0);
    const link = r.root.find((n) => n.type === "a" && /task-git-prbtn/.test(String(n.props.className)));
    expect(link.props.href).toBe("https://github.com/a/b/pull/12");
    expect(link.props.target).toBe("_blank");
    expect(words(link)).toBe("#12");
    expect(link.findAll((n) => n.props.className === "task-git-prmore")).toHaveLength(0);
  });

  test("with the worktree switcher: the chevron beside the icon opens it", async () => {
    gate["/g/repo"] = true;
    rail["/g/repo"] = repo();
    worktrees["/g/repo"] = {
      root: "/g/repo",
      current: "/g/repo",
      branch_current: "main",
      worktrees: [{ path: "/g/repo", branch: "main", is_main: true, name: "repo" }],
    };
    const r = await mount({ task: task(), dir: "/g/repo", worktree: { file: "/g/repo", onSwitch: () => {} } });
    const btns = r.root.findAllByType("button");
    expect(btns.map((b) => String(b.props.className).split(" ").pop())).toEqual(["task-git-btn", "task-git-chev"]);
    expect(btns[1]!.props["aria-label"]).toBe("Worktree: main");
    expect(btns[1]!.props.hidden).toBe(false);
  });

  test("not a repository, but the work moved into a worktree: the icon opens THAT checkout's Git", async () => {
    const opened: Open[] = [];
    host = { openPage: (url, opts) => opened.push({ url, ...(opts ? { opts } : {}) }) };
    const r = await mount({ task: task(), dir: "/g/plain", hint: hint() });
    const btn = r.root.findAllByType("button")[0]!;
    expect(dots(r).map((d) => d.props.className)).toEqual(["sidebar-rail-dot is-hint"]);
    act(() => btn.props.onClick());
    host = null;
    expect(opened).toEqual([{ url: "/explorer/view/g/repo-wt/feat?_mode=git", opts: { newTab: true } }]);
  });

  test("a hint about a removed worktree: its mark only, nothing to open", async () => {
    const r = await mount({ task: task(), dir: null, hint: hint({ via: "exit" }) });
    expect(r.root.findAllByType("button")).toHaveLength(0);
    expect(dots(r).map((d) => d.props.className)).toEqual(["sidebar-rail-dot is-hint"]);
  });

  test("a live worktree hint marks the icon with its dot and caption, over the push dot", async () => {
    gate["/g/repo"] = true;
    rail["/g/repo"] = repo({ upstream: { ahead: 2, behind: 0 } });
    const r = await mount({ task: task(), dir: "/g/repo", hint: hint() });
    const dot = dots(r);
    expect(dot.map((d) => d.props.className)).toEqual(["sidebar-rail-dot is-hint"]);
    expect(String(dot[0]!.props.title)).toContain("Branch: feat");
    expect(r.root.findAllByType("button")[0]!.props["aria-label"]).toContain("Work moved into worktree feat");
  });
});
