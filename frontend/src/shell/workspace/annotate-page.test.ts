// What the panel's chat is told about the active tab's page (SPEC §56 WS-55):
// the page's identity, its description, and the frames — only the SHOWN tab's.
import { describe, expect, test } from "bun:test";
import {
  annotatePageKey,
  annotatePageOf,
  annotatePlaceKey,
  FRAME_HIDDEN_STYLE,
  findTabByPageKey,
  findTabByPlace,
  markedFrameIn,
  reportSeatNotes,
  shownSeatNotes,
  shownTabFrame,
  tabNoteCounts,
  type SeatNotes,
} from "./workspace-lib";
import { browserPageUrl } from "./browser/browser-lib";
import { setProfilesStateForTests } from "@platform/lib/browser-profiles";

describe("annotatePageKey — which document the anchors belong to", () => {
  test("a browser tab is the web page it shows, never the shared /browser route (D1708)", () => {
    const a = annotatePageKey("/browser?url=" + encodeURIComponent("https://a.example/x?q=1&r=2"));
    const b = annotatePageKey("/browser?url=" + encodeURIComponent("https://b.example/"));
    expect(a).not.toBe(b);
    expect(a).toBe("/browser?url=" + encodeURIComponent("https://a.example/x?q=1&r=2"));
    // The adopted view's id is not the page.
    expect(annotatePageKey(browserPageUrl("https://b.example/", { adopt: "p12" }))).toBe(b);
    expect(annotatePageKey("/browser")).toBe("/browser");
    // The attached chat is no part of it (D1742).
    expect(annotatePageKey(browserPageUrl("https://b.example/", { chat: "s1" }))).toBe(b);
  });

  test("a browser tab's key drops the web page's #hash: a single-page site's route change is the same page", () => {
    const plain = annotatePageKey(browserPageUrl("https://a.example/app?q=1"));
    expect(annotatePageKey(browserPageUrl("https://a.example/app?q=1#/inbox"))).toBe(plain);
    expect(annotatePageKey(browserPageUrl("https://a.example/app?q=1#"))).toBe(plain);
    // The query is still the page.
    expect(annotatePageKey(browserPageUrl("https://a.example/app?q=2#/inbox"))).not.toBe(plain);
  });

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

  test("a file NAMED with a ? is not another file's view: the key's one ? starts its query", () => {
    const named = annotatePageKey("/explorer/view/w/report.html%3F_mode%3Dcode");
    const code = annotatePageKey("/explorer/view/w/report.html?_mode=code");
    expect(named).not.toBe(code);
    expect(named).toBe("/explorer/view/w/report.html%3F_mode=code");
    expect(named.indexOf("?")).toBe(-1);
    // A literal % stays encoded too, so "%3F" in a name cannot pose as a "?".
    expect(annotatePageKey("/explorer/view/w/a%253F")).not.toBe(annotatePageKey("/explorer/view/w/a%3F"));
    // Ordinary names keep the keys notes already carry.
    expect(annotatePageKey("/explorer/view/w/my%20file.html?_mode=code")).toBe("/explorer/view/w/my file.html?_mode=code");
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

function frame(over: { hidden?: boolean; connected?: boolean; doc?: unknown } = {}) {
  return {
    isConnected: over.connected ?? true,
    // The host's own hidden style (TM-5) — a hidden tab KEEPS its layout.
    style: over.hidden ? { ...FRAME_HIDDEN_STYLE } : { visibility: "" },
    contentDocument: (over.doc ?? null) as Document | null,
  };
}

describe("only the SHOWN tab's frame is ever an answer", () => {
  test("a hidden tab (the host's FRAME_HIDDEN_STYLE) or a detached one is none", () => {
    expect(shownTabFrame(frame({ hidden: true }))).toBeNull();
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
    // Hidden: not even asked — though a hidden tab keeps its layout, so the
    // marked frame inside it still has a box of its own.
    asked = "";
    const laidOut = {
      querySelector: (sel: string) => {
        asked = sel;
        return { tagName: "IFRAME", getClientRects: () => ({ length: 1 }), getBoundingClientRect: () => ({ width: 300, height: 300 }) };
      },
    };
    expect(markedFrameIn(frame({ doc: laidOut, hidden: true }))).toBeNull();
    expect(asked).toBe("");
  });

  test("nothing marked, an unreadable document, or a non-frame is none", () => {
    expect(markedFrameIn(frame({ doc: { querySelector: () => null } }))).toBeNull();
    expect(markedFrameIn(frame({ doc: null }))).toBeNull();
    const throwing = {
      isConnected: true,
      style: { visibility: "" },
      get contentDocument(): never {
        throw new Error("cross-origin");
      },
    };
    expect(markedFrameIn(throwing)).toBeNull();
    expect(markedFrameIn(frame({ doc: { querySelector: () => ({ tagName: "DIV" }) } }))).toBeNull();
  });

  test("a marked frame that is not on screen (a kept, hidden section) is never the answer", () => {
    const box = (w: number, rects = 1) => ({
      tagName: "IFRAME",
      getClientRects: () => ({ length: rects }),
      getBoundingClientRect: () => ({ width: w, height: w }),
    });
    const underDisplayNone = box(0, 0);
    const zero = box(0);
    const shown = box(300);
    const all = (...els: unknown[]) => ({ querySelectorAll: () => els, querySelector: () => els[0] ?? null });
    expect(markedFrameIn(frame({ doc: all(underDisplayNone) }))).toBeNull();
    expect(markedFrameIn(frame({ doc: all(zero) }))).toBeNull();
    // Two marks (a kept Overview and the shown one): the one on screen.
    expect(markedFrameIn(frame({ doc: all(zero, shown) }))).toBe(shown as unknown as HTMLIFrameElement);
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

describe("annotatePlaceKey — a page whatever its view", () => {
  test("drops _mode only: a snapshot is another document, a ? in a name is not a query", () => {
    expect(annotatePlaceKey("/explorer/view/w/d.html?_mode=code")).toBe("/explorer/view/w/d.html");
    expect(annotatePlaceKey("/explorer/view/w/d.html?_mode=code&_snapshot=abc")).toBe("/explorer/view/w/d.html?_snapshot=abc");
    expect(annotatePlaceKey(annotatePageKey("/explorer/view/w/r.html%3F_mode%3Dcode"))).toBe("/explorer/view/w/r.html%3F_mode=code");
  });

  test("a tab keeps its count across a view switch, not across a snapshot", () => {
    const counts = { "/explorer/view/w/d.html?_mode=code": 2 };
    expect([...tabNoteCounts([{ id: "t", url: "/explorer/view/w/d.html" }], counts)]).toEqual([["t", 2]]);
    expect(tabNoteCounts([{ id: "t", url: "/explorer/view/w/d.html?_snapshot=abc" }], counts).size).toBe(0);
  });

  test("findTabByPlace: the tab on the same file in another view, the active one first", () => {
    const tabs = [
      { id: "a", url: "/explorer/view/w/d.html" },
      { id: "b", url: "/explorer/view/w/d.html?_mode=code" },
      { id: "c", url: "/explorer/view/w/d.html?_snapshot=abc" },
    ];
    const key = annotatePageKey("/explorer/view/w/d.html?_mode=code");
    expect(findTabByPlace(tabs, key)).toBe("a");
    expect(findTabByPlace(tabs, key, "b")).toBe("b");
    expect(findTabByPlace([tabs[2]], key)).toBeNull();
  });
});

describe("seat notes — only the SHOWN chat's counts reach the tabs", () => {
  test("a kept chat shown again is counted at once with what it last reported", () => {
    // Chat X reports, is hidden behind Y (which reports nothing new: its
    // counts equal its last), then is shown again with the SAME counts — a
    // report it never repeats. The tabs must wear X's, not Y's, not none.
    let all: SeatNotes = {};
    all = reportSeatNotes(all, "x", { "/a": 2 });
    all = reportSeatNotes(all, "y", { "/b": 1 });
    expect(shownSeatNotes(all, "y")).toEqual({ "/b": 1 });
    expect(shownSeatNotes(all, "x")).toEqual({ "/a": 2 });
    // No chat on screen: no counts.
    expect(shownSeatNotes(all, null)).toEqual({});
  });

  test("an unchanged report is the same object; an empty one (or an unmount) drops the mount", () => {
    let all: SeatNotes = reportSeatNotes({}, "x", { "/a": 2 });
    expect(reportSeatNotes(all, "x", { "/a": 2 })).toBe(all);
    all = reportSeatNotes(all, "x", { "/a": 0 });
    expect(all).toEqual({});
    expect(reportSeatNotes(all, "x", {})).toBe(all);
  });
});

describe("annotatePageKey — browser profiles (D1741)", () => {
  const P1 = "bp_000000000001";
  const P2 = "bp_000000000002";
  test("the default profile adds nothing (old notes keep matching); another profile is its own page", () => {
    const row = (id: string, name: string) => ({ id, name, colour: "blue", letter: name[0], path: "/f/" + name, sites: [], site_count: 0, missing: false });
    setProfilesStateForTests({ status: "ready", data: { supported: true, default: P1, last_used: null, profiles: [row(P1, "Personal"), row(P2, "Work")] } });
    try {
      const plain = annotatePageKey(browserPageUrl("https://a.example/x"));
      expect(annotatePageKey(browserPageUrl("https://a.example/x", { profile: P1 }))).toBe(plain);
      const work = annotatePageKey(browserPageUrl("https://a.example/x", { profile: P2 }));
      expect(work).not.toBe(plain);
      expect(work).toBe(browserPageUrl("https://a.example/x", { profile: P2 }));
    } finally {
      setProfilesStateForTests({});
    }
  });
});
