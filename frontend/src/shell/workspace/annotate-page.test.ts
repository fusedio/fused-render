// What the panel's chat is told about the active tab's page (SPEC §56 WS-51):
// the page's identity, its description, and the frames — only the SHOWN tab's.
import { describe, expect, test } from "bun:test";
import {
  annotatePageKey,
  annotatePageOf,
  findTabByPageKey,
  markedFrameIn,
  shownTabFrame,
  tabNoteCounts,
  toolsUnfoldCost,
  TOOLS_FOLD_GUESS,
} from "./workspace-lib";

describe("annotatePageKey — which document the anchors belong to", () => {
  test("the decoded path, so two spellings of one file are one page", () => {
    expect(annotatePageKey("/explorer/view/w/a%3Bb.html")).toBe(annotatePageKey("/explorer/view/w/a;b.html"));
  });

  test("_mode and _snapshot are the document; every other param is not", () => {
    const base = "/explorer/view/w/d.html";
    expect(annotatePageKey(base + "?sort=name")).toBe(base);
    expect(annotatePageKey(base + "?_mode=code")).not.toBe(base);
    expect(annotatePageKey(base + "?_mode=code&sort=x")).toBe(base + "?_mode=code");
    expect(annotatePageKey(base + "?_snapshot=abc&_mode=git")).toBe(base + "?_mode=git&_snapshot=abc");
  });

  test("/ is Home, and the hash is nobody's", () => {
    expect(annotatePageKey("/")).toBe("/home");
    expect(annotatePageKey("/home#x")).toBe("/home");
  });

  test("where the query IS the page (a non-SPA /render) the whole query counts", () => {
    expect(annotatePageKey("/render?path=%2Fa.html")).not.toBe(annotatePageKey("/render?path=%2Fb.html"));
  });
});

describe("annotatePageOf — the page, described", () => {
  test("a file: its published path wins over the place, and its view is named", () => {
    const p = annotatePageOf(
      "/explorer/view/w/d.html",
      "d.html",
      { kind: "file", file: "/w/d.html", dir: "/w" },
      { path: "/w/d.html", mode: "_render" },
    );
    expect(p).toEqual({
      key: "/explorer/view/w/d.html",
      label: "d.html",
      path: "/w/d.html",
      kind: "file",
      url: "/explorer/view/w/d.html",
      mode: "Preview",
    });
  });

  test("a file's view: what the page published, else the url's _mode, else none", () => {
    const place = { kind: "file" as const, file: "/w/d.html", dir: "/w" };
    expect(annotatePageOf("/explorer/view/w/d.html?_mode=code", "d.html", place, { path: "/w/d.html", mode: "code" }).mode).toBe("Code");
    expect(annotatePageOf("/explorer/view/w/d.html?_mode=code", "d.html", place, null).mode).toBe("Code");
    expect(annotatePageOf("/explorer/view/w/d.html", "d.html", place, null).mode).toBeUndefined();
  });

  test("an app page: the folder", () => {
    const p = annotatePageOf("/apps/w/myapp", "myapp", { kind: "folder", dir: "/w/myapp", word: "App" }, null);
    expect([p.kind, p.path]).toEqual(["app", "/w/myapp"]);
  });

  test("a canvas: its local clone folder, and the node its workbench holds selected", () => {
    const p = annotatePageOf(
      "/canvases/prod/sales",
      "sales",
      { kind: "canvas", env: "prod", name: "sales", dir: "/c/canvas/prod/u/sales", file: "load_orders.py" },
      null,
    );
    expect([p.kind, p.path, p.node]).toEqual(["canvas", "/c/canvas/prod/u/sales", "load_orders"]);
    // No clone yet, nothing selected: no folder and no node — never the name
    // dressed up as a path.
    const bare = annotatePageOf("/canvases/prod/sales", "sales", { kind: "canvas", env: "prod", name: "sales", dir: null }, null);
    expect([bare.kind, bare.path, bare.node]).toEqual(["canvas", null, undefined]);
  });

  test("a Git view and a folder listing are pages with nothing to mark", () => {
    const git = annotatePageOf("/explorer/view/w/d.html?_mode=git", "d.html", { kind: "file", file: "/w/d.html", dir: "/w" }, { path: "/w/d.html", mode: "git" });
    expect([git.kind, git.mode]).toEqual(["page", undefined]);
    const folder = annotatePageOf("/explorer/view/w/data.v2", "data.v2", { kind: "folder", dir: "/w/data.v2", word: "Folder" }, null);
    expect(folder.kind).toBe("page");
  });

  test("a shell page with no place: no path, kind page", () => {
    const p = annotatePageOf("/tasks", "Tasks", null, null);
    expect([p.kind, p.path, p.label]).toEqual(["page", null, "Tasks"]);
  });

  test("the host's no-place sentinel is not a path", () => {
    const p = annotatePageOf("/home", "Home", { kind: "folder", dir: "\u0000" }, null);
    expect(p.path).toBeNull();
  });
});

function frame(over: { display?: string; connected?: boolean; doc?: unknown } = {}) {
  return {
    isConnected: over.connected ?? true,
    style: { display: over.display ?? "" },
    contentDocument: (over.doc ?? null) as Document | null,
  };
}

describe("only the SHOWN tab's frame is ever an answer", () => {
  test("a hidden tab (display:none) or a detached one is none", () => {
    expect(shownTabFrame(frame({ display: "none" }))).toBeNull();
    expect(shownTabFrame(frame({ connected: false }))).toBeNull();
    expect(shownTabFrame(undefined)).toBeNull();
    const f = frame();
    expect(shownTabFrame(f)).toBe(f);
  });

  test("the marked content frame inside the shown tab, by the mark", () => {
    const marked = { tagName: "IFRAME" };
    let asked = "";
    const doc = {
      querySelector: (sel: string) => {
        asked = sel;
        return marked;
      },
    };
    expect(markedFrameIn(frame({ doc }))).toBe(marked as unknown as HTMLIFrameElement);
    expect(asked).toBe("iframe[data-fused-annotate-target]");
    // Hidden: not even asked.
    asked = "";
    expect(markedFrameIn(frame({ doc, display: "none" }))).toBeNull();
    expect(asked).toBe("");
  });

  test("nothing marked, an unreadable document, or a non-frame is none", () => {
    expect(markedFrameIn(frame({ doc: { querySelector: () => null } }))).toBeNull();
    expect(markedFrameIn(frame({ doc: null }))).toBeNull();
    const throwing = {
      isConnected: true,
      style: { display: "" },
      get contentDocument(): never {
        throw new Error("cross-origin");
      },
    };
    expect(markedFrameIn(throwing)).toBeNull();
    expect(markedFrameIn(frame({ doc: { querySelector: () => ({ tagName: "DIV" }) } }))).toBeNull();
  });
});

describe("findTabByPageKey — a chip of another page's door", () => {
  const tabs = [
    { id: "a", url: "/explorer/view/w/a.html" },
    { id: "b", url: "/explorer/view/w/b.html?sort=name" },
    { id: "c", url: "/explorer/view/w/b.html" },
  ];

  test("finds the open tab by the page's key, ignoring non-document params", () => {
    expect(findTabByPageKey(tabs, annotatePageKey("/explorer/view/w/b.html"))).toBe("b");
  });

  test("two tabs on one page: the active one wins, else the first", () => {
    const key = annotatePageKey("/explorer/view/w/b.html");
    expect(findTabByPageKey(tabs, key, "c")).toBe("c");
    expect(findTabByPageKey(tabs, key, "a")).toBe("b");
  });

  test("no tab shows it: null, so the host opens the note's url instead", () => {
    expect(findTabByPageKey(tabs, "/explorer/view/w/zzz.html")).toBeNull();
    expect(findTabByPageKey([], "/x")).toBeNull();
  });
});

describe("tabNoteCounts — which tabs wear a count", () => {
  test("maps the chat's per-page counts onto tabs by their current page", () => {
    const tabs = [
      { id: "a", url: "/explorer/view/w/a.html" },
      { id: "b", url: "/explorer/view/w/b.html?sort=name" },
      { id: "c", url: "/explorer/view/w/b.html" },
    ];
    const m = tabNoteCounts(tabs, { "/explorer/view/w/b.html": 2, "/explorer/view/w/a.html": 0 });
    expect([...m]).toEqual([
      ["b", 2],
      ["c", 2],
    ]);
  });

  test("no counts, no entries", () => {
    expect(tabNoteCounts([{ id: "a", url: "/home" }], {}).size).toBe(0);
  });
});

describe("toolsUnfoldCost — the strip leaves its folded state only with room for the tools' words", () => {
  test("no tools, no cost", () => {
    expect(toolsUnfoldCost(null, 0)).toBe(0);
    expect(toolsUnfoldCost(300, 0)).toBe(0);
  });

  test("the words' width, as last seen unfolded", () => {
    expect(toolsUnfoldCost(260, 120)).toBe(140);
    // A stale wide reading narrower than now never goes negative.
    expect(toolsUnfoldCost(100, 120)).toBe(0);
  });

  test("never seen unfolded: a generous guess, so it cannot flip back and forth", () => {
    expect(toolsUnfoldCost(null, 90)).toBe(TOOLS_FOLD_GUESS);
  });
});
