// THE TASK HEAD'S GIT MENU (TaskGitMenu.tsx; Akshil, 2026-12-02): one git icon
// after the folder tag for the branch / worktrees, the task's PRs and Open
// Git — in place of the worktree tag, the worktree hint, the PR tag and the
// place's git door. The icon is drawn closed (its popover's rows are
// `TaskGitMenuBody`, drawn and pressed on their own: the popover portals).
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

const { TaskGitMenu, TaskGitMenuBody, openGitFor, taskGitBranch, taskGitFace, taskGitShown } = await import("./TaskGitMenu");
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

test("Open Git: the folder's Git view in a tab in a workspace, else the Git side pane", () => {
  const opened: Open[] = [];
  host = { openPage: (url, opts) => opened.push({ url, ...(opts ? { opts } : {}) }) };
  openGitFor("/g/repo");
  host = null;
  expect(opened).toEqual([{ url: "/explorer/view/g/repo?_mode=git", opts: { newTab: true } }]);
});

// ---- the rows -----------------------------------------------------------------

const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});
function body(over: Partial<Parameters<typeof TaskGitMenuBody>[0]> = {}) {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(
      createElement(TaskGitMenuBody, {
        hint: null,
        branch: "",
        branchTitle: "",
        worktree: null,
        prs: [],
        gitDir: null,
        onOpenGit: () => {},
        ...over,
      }),
    );
  });
  mounted.push(r);
  return r;
}
const text = (r: ReactTestRenderer) => JSON.stringify(r.toJSON());
const words = (n: ReactTestInstance | string): string =>
  typeof n === "string" ? n : n.children.map((c) => words(c as ReactTestInstance | string)).join("");
const byCls = (r: ReactTestRenderer, c: string) =>
  r.root.findAll((n: ReactTestInstance) => typeof n.type === "string" && String(n.props.className ?? "").split(" ").includes(c));

describe("TaskGitMenuBody — the menu's rows, top to bottom", () => {
  // The PR rows ask GitHub for their state: that answer never comes here.
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    (globalThis as { fetch: unknown }).fetch = () => new Promise(() => {});
  });
  afterEach(() => {
    (globalThis as { fetch: unknown }).fetch = realFetch;
  });
  test("a branch only (an agent without worktrees): the branch, then Open Git", () => {
    const got: string[] = [];
    const r = body({ branch: "main", branchTitle: "/g/repo", gitDir: "/g/repo", onOpenGit: (d) => got.push(d) });
    expect(byCls(r, "task-git-branch")).toHaveLength(1);
    expect(text(r)).toContain("main");
    expect(byCls(r, "chat-worktree-list")).toHaveLength(0);
    expect(byCls(r, "task-git-pr")).toHaveLength(0);
    const open = byCls(r, "task-git-open")[0]!;
    expect(words(open)).toBe("Open Git");
    act(() => open.props.onClick());
    expect(got).toEqual(["/g/repo"]);
  });

  test("a worktree: the branch, then the switcher's rows (every checkout, New worktree…)", () => {
    const r = body({
      branch: "feat",
      gitDir: "/g/repo-wt/feat",
      worktree: {
        rows: [
          { path: "/g/repo", target: "/g/repo", missing: false, name: "repo", branch: "main", dirty: false, maybeDirty: false, current: false, removable: false },
          { path: "/g/repo-wt/feat", target: "/g/repo-wt/feat", missing: false, name: "feat", branch: "feat", dirty: false, maybeDirty: false, current: true, removable: true },
        ],
        onSwitch: () => {},
        creating: null,
        onCreating: () => {},
        onCreate: () => {},
        confirming: false,
        onRemove: () => {},
      },
    });
    const rows = byCls(r, "chat-worktree-row").map(words);
    expect(rows.some((w) => w.includes("repomain"))).toBe(true);
    expect(rows.some((w) => w.includes("New worktree"))).toBe(true);
    expect(byCls(r, "is-current")).toHaveLength(1);
    // The branch comes first, Open Git last.
    const all = text(r);
    expect(all.indexOf("task-git-branch")).toBeLessThan(all.indexOf("chat-worktree-list"));
    expect(all.indexOf("chat-worktree-list")).toBeLessThan(all.indexOf("task-git-open"));
  });

  test("the task's PRs: one row each, each a link to the PR on GitHub", () => {
    const r = body({
      prs: [
        { repo: "a/b", number: 12, url: "https://github.com/a/b/pull/12" },
        { repo: "a/b", number: 9 },
      ],
    });
    const prs = byCls(r, "task-git-pr");
    expect(prs.map((n) => n.props.href)).toEqual(["https://github.com/a/b/pull/12", "https://github.com/a/b/pull/9"]);
    expect(prs.every((n) => n.props.target === "_blank")).toBe(true);
    expect(prs[0]!.props["aria-label"]).toBe("Open pull request a/b #12 on GitHub");
    expect(byCls(r, "task-git-cap")).toHaveLength(1);
    // No repository: no Open Git.
    expect(byCls(r, "task-git-open")).toHaveLength(0);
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
    const r = body({ prs: [{ repo: "a/b", number: 12 }] });
    expect(words(byCls(r, "task-git-pr")[0]!)).toContain("a/b · Fix the strip");
    resetPrStatusForTests();
  });

  test("a live worktree hint: the menu's FIRST row, with its caption", () => {
    const r = body({ hint: hint(), branch: "main", gitDir: "/g/repo" });
    const first = (r.toJSON() as unknown as { children: Array<{ props: { className: string; title?: string } }> }).children[0]!;
    expect(first.props.className).toContain("task-git-hint");
    expect(first.props.title).toContain("Path: /g/repo-wt/feat");
    expect(text(r)).toContain("Work moved into worktree ");
    expect(text(r)).toContain("feat");
  });
});

// ---- the icon -----------------------------------------------------------------

describe("TaskGitMenu — the icon", () => {
  const realFetch = globalThis.fetch;
  let gate: Record<string, boolean> = {};
  let rail: Record<string, RailGitRepo | null> = {};
  let railUrls: string[] = [];
  beforeEach(() => {
    gate = {};
    rail = {};
    railUrls = [];
    resetRailGitCacheForTests();
    (globalThis as { fetch: unknown }).fetch = async (url: string) => {
      const u = new URL(url, "http://x");
      const path = u.searchParams.get("path") ?? "";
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
    const seat = r.root.findByType("button");
    expect(seat.props.style).toEqual({ visibility: "hidden" });
    expect(seat.props.disabled).toBe(true);
    expect(seat.props["aria-hidden"]).toBe("true");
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
    const btn = r.root.findByType("button");
    expect(String(btn.props.className)).toContain("task-git-btn");
    expect(btn.props["aria-label"]).toBe("Git — on main · 0 ahead · 0 behind main · 2 to push");
    expect(dots(r).map((d) => d.props.className)).toEqual(["sidebar-rail-dot is-push"]);
    expect(railUrls.every((u) => u.includes("limit=1"))).toBe(true);
  });

  test("PRs alone (no repository read): the icon still stands", async () => {
    const r = await mount({ task: task({ prs: [{ repo: "a/b", number: 12, url: "u" }] }), dir: null });
    expect(r.root.findAllByType("button")).toHaveLength(1);
  });

  test("a live worktree hint marks the icon with its dot and caption, over the push dot", async () => {
    gate["/g/repo"] = true;
    rail["/g/repo"] = repo({ upstream: { ahead: 2, behind: 0 } });
    const r = await mount({ task: task(), dir: "/g/repo", hint: hint() });
    const dot = dots(r);
    expect(dot.map((d) => d.props.className)).toEqual(["sidebar-rail-dot is-hint"]);
    expect(String(dot[0]!.props.title)).toContain("Branch: feat");
    expect(r.root.findByType("button").props["aria-label"]).toContain("Work moved into worktree feat");
  });
});
