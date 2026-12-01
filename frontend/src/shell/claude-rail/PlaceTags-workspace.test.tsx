// THE PLACE TAG IS A TAB DOOR IN A WORKSPACE (Akshil, 2026-11-29): with tabs
// on, the canvas's or folder's name (top left of the panel's chat and the
// rail's windows) opens its bare page by the host's open rules as a new tab —
// the host switches to a tab already on that page. The where-tag is untouched.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { RailPlace, RailScope } from "./claude-rail-lib";
import type { RailGitRepo } from "@platform/lib/api";

type Open = { url: string; opts?: { newTab?: boolean } };
let host: { openPage: (url: string, opts?: { newTab?: boolean }) => void } | null = null;
// The bridge's own exports, copied BEFORE the mock patches the module in
// place, and put back after: a mocked module outlives this file in its
// worker (workspace-bridge.test.ts ran against this stub).
const real = { ...(await import("@platform/lib/workspace-bridge")) };
mock.module("@platform/lib/workspace-bridge", () => ({ ...real, workspaceHost: () => host }));
afterAll(() => {
  host = null;
  mock.module("@platform/lib/workspace-bridge", () => real);
});

const { PlaceGitDoor, PlaceTags, bareHref, placeGitDir, placeGitFace, withoutSession } = await import("./PlaceTags");
const { resetRailGitCacheForTests } = await import("./rail-git");
type Props = Parameters<typeof PlaceTags>[0];

const canvas: RailPlace = { kind: "canvas", env: "prod", name: "HLS_Data", dir: "/c/HLS_Data" };
const folder: RailPlace = { kind: "folder", dir: "/a/app/" };
const node: RailScope = { kind: "node", name: "hex", file: "hex.py" };

function press(props: Props, label: string, mods: Partial<MouseEvent> = {}): { opened: Open[]; navigated: string[]; prevented: boolean } {
  const opened: Open[] = [];
  const navigated: string[] = [];
  host = { openPage: (url, opts) => opened.push({ url, ...(opts ? { opts } : {}) }) };
  let r!: ReactTestRenderer;
  act(() => {
    r = create(createElement(PlaceTags, { ...props, onNavigate: (href) => navigated.push(href) }));
  });
  const a = r.root.findAll((n) => n.type === "a" && (n.children as unknown[]).some((c) => c === label))[0]!;
  let prevented = false;
  a.props.onClick({ button: 0, detail: 1, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods, preventDefault: () => (prevented = true) });
  act(() => r.unmount());
  host = null;
  return { opened, navigated, prevented };
}

test("bareHref drops the query and hash", () => {
  expect(bareHref("/canvases/prod/X?session_id=s&focus=view")).toBe("/canvases/prod/X");
  expect(bareHref("/explorer/a/app#x")).toBe("/explorer/a/app");
  expect(bareHref("/explorer/a/app")).toBe("/explorer/a/app");
});

test("a canvas's name opens its bare page as a new tab (the host switches to one already open)", () => {
  const out = press({ scope: node, at: canvas, pageRoot: null, sessionId: "s1", part: "place" }, "HLS_Data");
  expect(out.opened).toEqual([{ url: "/canvases/prod/HLS_Data", opts: { newTab: true } }]);
  expect(out.navigated).toEqual([]);
  expect(out.prevented).toBe(true);
});

test("a folder's name too", () => {
  const out = press({ scope: { kind: "whole", word: "Folder" }, at: folder, pageRoot: null }, "app");
  expect(out.opened).toHaveLength(1);
  expect(out.opened[0]!.opts).toEqual({ newTab: true });
  expect(out.navigated).toEqual([]);
});

test("withoutSession drops only the chat's session", () => {
  expect(withoutSession("/canvases/prod/X?node=hex&node_file=hex.py&session_id=s1&focus=node")).toBe("/canvases/prod/X?node=hex&node_file=hex.py&focus=node");
  expect(withoutSession("/canvases/prod/X?session_id=s1")).toBe("/canvases/prod/X");
  expect(withoutSession("/canvases/prod/X?focus=canvas#a")).toBe("/canvases/prod/X?focus=canvas#a");
  expect(withoutSession("/explorer/a/b.py")).toBe("/explorer/a/b.py");
});

// A canvas URL naming a session is a chat door the host puts in the PANEL — the
// chat already there — so the tags went nowhere (Akshil, 2026-11-29).
test("the node tag opens the canvas tab with its node ask, no session (select + zoom there)", () => {
  const out = press({ scope: node, at: canvas, pageRoot: null, sessionId: "s1" }, "hex");
  expect(out.opened).toEqual([{ url: "/canvases/prod/HLS_Data?node=hex&node_file=hex.py&focus=node", opts: { newTab: true } }]);
  expect(out.navigated).toEqual([]);
});

test("the Canvas tag opens the canvas tab with its fit ask, no session", () => {
  const out = press({ scope: { kind: "whole", word: "Canvas" }, at: canvas, pageRoot: null, sessionId: "s1" }, "Canvas");
  expect(out.opened).toEqual([{ url: "/canvases/prod/HLS_Data?focus=canvas", opts: { newTab: true } }]);
});

test("on its own canvas a tag still acts in place", () => {
  const picked: (string | null)[] = [];
  const out = press({ scope: node, at: canvas, pageRoot: "canvas:prod:HLS_Data", sessionId: "s1", onSelectNode: (u) => picked.push(u) }, "hex");
  expect(out.opened).toEqual([]);
  expect(picked).toEqual(["hex"]);
});

test("a modified press is left to the browser", () => {
  const out = press({ scope: node, at: canvas, pageRoot: null, part: "place" }, "HLS_Data", { metaKey: true });
  expect(out.opened).toEqual([]);
  expect(out.prevented).toBe(false);
});

// THE PLACE'S GIT (owner, 2026-12-01): beside the place tag in the panel's
// chat head, only where the folder is in a repository; a press opens the
// folder's Git view in a tab — the one on it, else a new one, never a tab on
// the folder's listing (the host's `samePage`: Git is a page of its own).
describe("PlaceGitDoor", () => {
  // dir-mode caches by folder for 30s: every test its own folder.
  const realFetch = globalThis.fetch;
  let gate: Record<string, boolean> = {};
  // A folder whose gate answer is held until the test releases it.
  let held: Partial<Record<string, Promise<void>>> = {};
  // The rail's git read per folder (`GET /api/git/rail`), and every one made.
  let rail: Record<string, RailGitRepo | null> = {};
  let railReads: string[] = [];
  let railUrls: string[] = [];
  beforeEach(() => {
    railUrls = [];
    gate = {};
    held = {};
    rail = {};
    railReads = [];
    resetRailGitCacheForTests();
    (globalThis as { fetch: unknown }).fetch = async (url: string) => {
      const u = new URL(url, "http://x");
      const path = u.searchParams.get("path")!;
      if (u.pathname === "/api/git/rail") {
        railReads.push(path);
        railUrls.push(String(url));
        return { ok: true, json: async () => ({ ok: true, repo: rail[path] ?? null }) };
      }
      const stat = u.pathname === "/api/fs/stat";
      // Anything else (the tasks pulse) waits forever.
      if (!stat && u.pathname !== "/api/fs/conditions") return new Promise(() => {});
      if (!stat && held[path]) await held[path];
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
  const mount = async (at: RailPlace) => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(createElement(PlaceGitDoor, { at }));
    });
    // The stat, then the gate (then, once it said yes, the git read).
    await settle();
    return r;
  };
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

  test("the folder it is about: a folder's own, a file's parent, none for a canvas", () => {
    expect(placeGitDir({ kind: "folder", dir: "/a/app/" })).toBe("/a/app");
    expect(placeGitDir({ kind: "file", file: "/a/app/x.py" })).toBe("/a/app");
    expect(placeGitDir(canvas)).toBeNull();
  });

  test("in a repository: a Git button that opens the folder's Git view in a tab", async () => {
    gate["/g/repo"] = true;
    const r = await mount({ kind: "folder", dir: "/g/repo/" });
    const btn = r.root.findByType("button");
    const opened: Open[] = [];
    host = { openPage: (url, opts) => opened.push({ url, ...(opts ? { opts } : {}) }) };
    btn.props.onClick();
    host = null;
    expect(opened).toEqual([{ url: "/explorer/view/g/repo?_mode=git", opts: { newTab: true } }]);
    act(() => r.unmount());
  });

  test("it says the rail door's sentence and wears its dot (D1551)", async () => {
    gate["/g/repo"] = true;
    rail["/g/repo"] = repo({ upstream: { ahead: 2, behind: 0 } });
    const r = await mount({ kind: "folder", dir: "/g/repo" });
    const btn = r.root.findByType("button");
    expect(btn.props["aria-label"]).toBe("Git — on main · 0 ahead · 0 behind main · 2 to push");
    expect(btn.props["data-hint"]).toBe(btn.props["aria-label"]);
    expect(r.root.findAll((n) => n.type === "span" && n.props.className === "sidebar-rail-dot is-push")).toHaveLength(1);
    act(() => r.unmount());
  });

  test("nothing to say: no dot; no repository read yet: \"Open Git\"", async () => {
    gate["/g/quiet"] = true;
    rail["/g/quiet"] = repo({ root: "/g/quiet" });
    const r = await mount({ kind: "folder", dir: "/g/quiet" });
    expect(r.root.findAll((n) => n.type === "span" && String(n.props.className).includes("sidebar-rail-dot"))).toHaveLength(0);
    act(() => r.unmount());
    expect(placeGitFace(undefined)).toEqual({ dot: null, title: "Open Git" });
    expect(placeGitFace(null)).toEqual({ dot: null, title: "Open Git" });
  });

  test("read only: a push dot, else a pull dot, else none — never checking or failed", () => {
    expect(placeGitFace(repo({ upstream: { ahead: 1, behind: 3 } })).dot).toBe("push");
    expect(placeGitFace(repo({ upstream: { ahead: 0, behind: 3 } })).dot).toBe("unread");
    expect(placeGitFace(repo()).dot).toBeNull();
    // An unpublished branch's commits ahead of the default branch are to push.
    expect(placeGitFace(repo({ branch: "feat", upstream: null, ahead: 2 })).dot).toBe("push");
  });

  test("its read asks for one commit (counts only), keyed by folder", async () => {
    gate["/g/one"] = true;
    rail["/g/one"] = repo({ root: "/g/one", upstream: { ahead: 1, behind: 0 } });
    gate["/g/two"] = true;
    rail["/g/two"] = repo({ root: "/g/two" });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(createElement(PlaceGitDoor, { at: { kind: "folder", dir: "/g/one" } }));
    });
    await settle();
    expect(railUrls.every((u) => u.includes("limit=1"))).toBe(true);
    expect(r.root.findAll((n) => n.type === "span" && n.props.className === "sidebar-rail-dot is-push")).toHaveLength(1);
    // Another repository: its own button, never the last one's dot meanwhile.
    await act(async () => {
      r.update(createElement(PlaceGitDoor, { at: { kind: "folder", dir: "/g/two" } }));
    });
    expect(r.root.findAll((n) => n.type === "span" && n.props.className === "sidebar-rail-dot is-push")).toHaveLength(0);
    await settle();
    expect(r.root.findByType("button").props["aria-label"]).toContain("Git — on main");
    act(() => r.unmount());
  });

  test("outside a repository, and on a canvas: nothing, and no git read", async () => {
    const r = await mount({ kind: "folder", dir: "/g/plain" });
    expect(r.toJSON()).toBeNull();
    act(() => r.unmount());
    const c = await mount(canvas);
    expect(c.toJSON()).toBeNull();
    act(() => c.unmount());
    expect(railReads).toEqual([]);
  });

  test("while the gate is asked: nothing and no git read, then the button once it says yes", async () => {
    gate["/g/slow"] = true;
    let release!: () => void;
    held["/g/slow"] = new Promise<void>((res) => (release = res));
    // The stat has answered; the gate is still out.
    const r = await mount({ kind: "folder", dir: "/g/slow" });
    expect(r.toJSON()).toBeNull();
    expect(railReads).toEqual([]);
    await act(async () => {
      release();
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    await settle();
    expect(r.root.findByType("button").props["aria-label"]).toBe("Open Git");
    expect(railReads).toEqual(["/g/slow"]);
    act(() => r.unmount());
  });
});
