// THE PLACE TAG IS A TAB DOOR IN A WORKSPACE (Akshil, 2026-11-29): with tabs
// on, the canvas's or folder's name (top left of the panel's chat and the
// rail's windows) opens its bare page by the host's open rules as a new tab —
// the host switches to a tab already on that page. The where-tag is untouched.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, describe, expect, mock, test } from "bun:test";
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

const { PlaceTags, bareHref, placeGitFace, withoutSession } = await import("./PlaceTags");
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
  // The label may sit in a `MidName` span (D1689): match the link's whole text.
  const textOf = (n: { children: unknown[] }): string =>
    n.children.map((c) => (typeof c === "string" ? c : textOf(c as { children: unknown[] }))).join("");
  const a = r.root.findAll((n) => n.type === "a" && textOf(n as unknown as { children: unknown[] }) === label)[0]!;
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

// The rail holds its card through the tab change (Akshil, 2026-12-05).
test("a tab door says so first; an in-place select does not", () => {
  const said: string[] = [];
  const out = press({ scope: node, at: canvas, pageRoot: null, part: "place", onTabDoor: () => said.push("tab") }, "HLS_Data");
  expect(out.opened).toHaveLength(1);
  expect(said).toEqual(["tab"]);
  press({ scope: node, at: canvas, pageRoot: "canvas:prod:HLS_Data", sessionId: "s1", onSelectNode: () => {}, onTabDoor: () => said.push("tab") }, "hex");
  expect(said).toEqual(["tab"]);
});

test("a modified press is left to the browser", () => {
  const out = press({ scope: node, at: canvas, pageRoot: null, part: "place" }, "HLS_Data", { metaKey: true });
  expect(out.opened).toEqual([]);
  expect(out.prevented).toBe(false);
});

// THE PLACE'S GIT FACTS (D1551): the dot and words the head's git icon
// wears (shell/TaskGitMenu since 2026-12-02 — its own tests carry the icon
// and the menu).
describe("placeGitFace", () => {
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

  test("no repository read yet: \"Open Git\" and no dot", () => {
    expect(placeGitFace(undefined)).toEqual({ dot: null, title: "Open Git" });
    expect(placeGitFace(null)).toEqual({ dot: null, title: "Open Git" });
  });

  test("read only: a push dot, else a pull dot, else none — never checking or failed", () => {
    expect(placeGitFace(repo({ upstream: { ahead: 1, behind: 3 } })).dot).toBe("push");
    expect(placeGitFace(repo({ upstream: { ahead: 0, behind: 3 } })).dot).toBe("unread");
    expect(placeGitFace(repo()).dot).toBeNull();
    // An unpublished branch's commits ahead of the default branch are to push.
    expect(placeGitFace(repo({ branch: "feat", upstream: null, ahead: 2 })).dot).toBe("push");
    expect(placeGitFace(repo({ upstream: { ahead: 2, behind: 0 } })).title).toBe("Git — on main · 0 ahead · 0 behind main · 2 to push");
  });
});
