import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import type { CurrentAppEntry } from "@platform/lib/api";
import {
  APP_PAGE_TABS,
  appPageTabFromSearch,
  appPageUrl,
  appPathFromPath,
  currentApps,
  DESK_MEMO_MAX,
  deskMemoText,
  isUnderDir,
  lastUsed,
  parseDeskMemo,
} from "./current-apps-lib";

function entry(path: string, kind: CurrentAppEntry["kind"] = "workspace"): CurrentAppEntry {
  return {
    path,
    name: path.split("/").pop()!,
    kind,
    entry: path + "/index.html",
    exists: true,
    added_at: 0,
  };
}

const A = "/Users/me/Fused/local/a";
const B = "/Users/me/Fused/showcase/b";
const L = "/Users/me/elsewhere/linked";

describe("currentApps", () => {
  it("keeps the store's order and marks running by containment", () => {
    const out = currentApps([entry(A), entry(B), entry(L, "linked")], [B + "/sub"]);
    expect(out.map((a) => a.path)).toEqual([A, B, L]);
    expect(out.map((a) => a.running)).toEqual([false, true, false]);
    expect(out[2].kind).toBe("linked");
  });

  it("counts the tasks WAITING on each folder, and defaults to none", () => {
    // "· 2 queued" on the sidebar row (the project queue). A COUNT and not a
    // flag, because the row prints the number — two tasks waiting on one folder
    // is the ordinary case the moment the queue is on.
    const out = currentApps(
      [entry(A), entry(B)],
      [A],
      new Set(),
      [B + "/sub", B + "/other", A + "/x"],
    );
    expect(out.map((a) => a.queued)).toEqual([1, 2]);
    // Containment is the same test the running dot uses: a task on a subfolder
    // belongs to the app.
    expect(out[1].running).toBe(false);
    // A caller that predates the queue — and every suite — still answers 0
    // rather than being rewritten to say so.
    expect(currentApps([entry(A)], []).map((a) => a.queued)).toEqual([0]);
  });
});

describe("the displayed order", () => {
  it("is the server's array, drawn as it arrives (by recency, server-sorted)", () => {
    // No client numbering: whatever order GET /api/current-apps answers in is
    // the order on screen — the server sorts by newest task activity.
    const out = currentApps([entry(L, "linked"), entry(B), entry(A)], []);
    expect(out.map((a) => a.path)).toEqual([L, B, A]);
  });
});

describe("CurrentAppsSection's half of the order", () => {
  const SECTION = readFileSync(
    new URL("./CurrentAppsSection.tsx", import.meta.url),
    "utf8",
  );

  it("keeps no order of its own — nothing sorts, numbers, drags or imports one", () => {
    // Recency is the server's (owner, 2026-10-23: no user order, no dragging).
    for (const gone of [
      "assignSequences", "bySequence", "reorderTo", "orderedSlugs", "appOrder",
      "setCurrentAppsOrder", "moveSlug", "parseSavedOrder", "LEGACY_ORDER_KEY",
      "onDragStart", "onDrop", "draggable",
    ]) {
      expect(SECTION).not.toContain(gone);
    }
  });

  it("keeps the cross: the row's ✕ hides the app and archives its tasks", () => {
    expect(SECTION).toContain("current-app-archive");
    expect(SECTION).toContain("await removeCurrentApp(app.path);");
  });

  it("keeps the fold in the ui-layout doc, not in localStorage", () => {
    // The accordion store (platform/ui/sidebar/sidebar-accordion.ts) owns the
    // doc's `currentAppsCollapsed` flag; the section only asks it.
    expect(SECTION).toContain('const collapsed = !useSidebarSectionOpen(sectionKey);');
    expect(SECTION).toContain("setSidebarSectionOpen(sectionKey, collapsed)");
    // The old key's import is ui-layout.ts's, with the rest of the layout.
    expect(SECTION).not.toContain("fused-render:current-apps-collapsed");
  });

  it("reads the desk from its own endpoint, not from the pulse", () => {
    expect(SECTION).toContain("getCurrentApps()");
    expect(SECTION).toContain("removeCurrentApp(app.path)");
    expect(SECTION).not.toContain("archiveTask(");
  });
});

describe("isUnderDir", () => {
  it("claims the folder and its subfolders, never a sibling with the same prefix", () => {
    expect(isUnderDir(A, A)).toBe(true);
    expect(isUnderDir(A + "/sub", A)).toBe(true);
    expect(isUnderDir(A + "2", A)).toBe(false);
  });
});

describe("app page codec", () => {
  it("round-trips a folder through the URL, escaping what needs it", () => {
    const dir = "/Users/me/Fused/local/my app#1";
    const url = appPageUrl(dir, "tasks");
    expect(url).toBe("/apps/Users/me/Fused/local/my%20app%231?_tab=tasks");
    const [pathname, search] = url.split("?");
    expect(appPathFromPath(pathname)).toBe(dir);
    expect(appPageTabFromSearch("?" + search)).toBe("tasks");
  });

  it("gives the default tab exactly one address — no _tab", () => {
    expect(appPageUrl("/Users/me/a")).toBe("/apps/Users/me/a");
    expect(appPageUrl("/Users/me/a", "overview", "?_tab=tasks&view=board")).toBe(
      "/apps/Users/me/a?view=board",
    );
  });

  it("carries a tab's own params across a switch, rewriting only _tab", () => {
    expect(appPageUrl("/Users/me/a", "files", "?view=board")).toBe(
      "/apps/Users/me/a?view=board&_tab=files",
    );
    expect(appPageUrl("/Users/me/a", "tasks", "?_tab=files&file=x")).toBe(
      "/apps/Users/me/a?_tab=tasks&file=x",
    );
    expect(appPageUrl("/Users/me/a", "api")).toBe("/apps/Users/me/a?_tab=api");
  });

  it("carries a Windows drive as the explorer does", () => {
    const url = appPageUrl("C:\\Users\\me\\Fused\\local\\a", "files");
    expect(url).toBe("/apps/C%3A/Users/me/Fused/local/a?_tab=files");
    expect(appPathFromPath(url.split("?")[0])).toBe("C:/Users/me/Fused/local/a");
  });

  it("treats a folder named like a tab as a folder", () => {
    expect(appPathFromPath("/apps/Users/me/tasks")).toBe("/Users/me/tasks");
    expect(appPathFromPath("/apps/overview")).toBe("/overview");
  });

  it("refuses dot segments, empties and bad escapes", () => {
    expect(appPathFromPath("/apps/")).toBeNull();
    expect(appPathFromPath("/apps/Users/../etc")).toBeNull();
    expect(appPathFromPath("/apps/%E0%A4%A")).toBeNull();
    expect(appPathFromPath("/tasks")).toBeNull();
  });

  it("reads the tab from the query, falling back to the overview", () => {
    expect(appPageTabFromSearch("?_tab=files")).toBe("files");
    expect(appPageTabFromSearch("?_tab=api")).toBe("api");
    expect(appPageTabFromSearch("?view=board")).toBe("overview");
    expect(appPageTabFromSearch("?_tab=bogus")).toBe("overview");
    expect(appPageTabFromSearch("")).toBe("overview");
  });

  it("the Git tab is gone: APP_PAGE_TABS never offers it, and a stale ?_tab=git deep link falls back to the overview like any other unknown tab", () => {
    expect(APP_PAGE_TABS).not.toContain("git");
    expect(appPageTabFromSearch("?_tab=git")).toBe("overview");
  });

  it("Community replaced Proposals: ?_tab=proposals names the community tab", () => {
    expect(APP_PAGE_TABS).toContain("community");
    expect(APP_PAGE_TABS).not.toContain("proposals");
    expect(appPageTabFromSearch("?_tab=community")).toBe("community");
    expect(appPageTabFromSearch("?_tab=proposals")).toBe("community");
  });
});

// bugbot, PR #969: Current Apps read a project as live off `status ===
// "in_progress"` alone, while tasksPulse already counts a needs_attention row
// (a run parked on a card) as running too — the Tasks rail could say work was
// in flight while the same project's Current Apps row sat idle. Source-text
// checked, like the order describe above, since the reading lives
// inline in the component rather than in a pure export.
describe("CurrentAppsSection's running projects", () => {
  const SECTION = readFileSync(
    new URL("./CurrentAppsSection.tsx", import.meta.url),
    "utf8",
  );

  it("counts needs_attention as live, via the same inFlight helper tasks-lib uses", () => {
    expect(SECTION).toContain("inFlight(statusColumn(r.status))");
    expect(SECTION).not.toContain('r.status === "in_progress"');
  });
});

describe("lastUsed", () => {
  it("the later of the last open and the newest task activity", () => {
    expect(lastUsed({ opened_at: 50, active_at: 20, added_at: 5 })).toBe(50);
    expect(lastUsed({ opened_at: 10, active_at: 90, added_at: 5 })).toBe(90);
  });
  it("neither known: when it was added, else nothing", () => {
    expect(lastUsed({ opened_at: 0, active_at: 0, added_at: 5 })).toBe(5);
    expect(lastUsed({ opened_at: null, added_at: null })).toBe(null);
  });
});

describe("the desk memo (first paint after a reload)", () => {
  it("round-trips the rows a section draws, in the server's order", () => {
    const canvas: CurrentAppEntry = {
      ...entry("/Users/me/Fused/canvas/prod/c"),
      canvas: { env: "prod", name: "c" },
      icon: null,
      unread: true,
      opened_at: 7,
      active_at: 9,
    };
    const icon: CurrentAppEntry = { ...entry(B), icon: B + "/icon.svg", icon_mtime: 12.5 };
    const rows = [entry(L, "linked"), icon, canvas];
    expect(parseDeskMemo(deskMemoText(rows))).toEqual(rows);
  });

  it("keeps only the fields a row draws", () => {
    const extra = { ...entry(A), secret: "x", token: "y" } as CurrentAppEntry;
    const [back] = parseDeskMemo(deskMemoText([extra]));
    expect(Object.keys(back).sort()).toEqual(["added_at", "entry", "exists", "kind", "name", "path"]);
  });

  it("no memo, junk or the wrong shape is an empty desk, never a throw", () => {
    expect(parseDeskMemo(null)).toEqual([]);
    expect(parseDeskMemo("")).toEqual([]);
    expect(parseDeskMemo("{not json")).toEqual([]);
    expect(parseDeskMemo('{"path":"/a"}')).toEqual([]);
    expect(parseDeskMemo("null")).toEqual([]);
  });

  it("drops a bad row alone, and a repeated path after its first", () => {
    const good = entry(A);
    const raw = JSON.stringify([
      { path: "", name: "x", kind: "workspace", entry: null, exists: true },
      { ...good, kind: "other" },
      { ...entry(B), canvas: { env: 3, name: "c" } },
      good,
      { ...good, name: "dup" },
      entry(L, "linked"),
    ]);
    expect(parseDeskMemo(raw).map((e) => e.path)).toEqual([A, L]);
    expect(parseDeskMemo(raw)[0].name).toBe("a");
  });

  it("keeps nothing a URL cannot carry (a lone surrogate would throw in the first render)", () => {
    const raw = JSON.stringify([
      { ...entry(A), icon: "\ud800" },
      { ...entry("/bad/\ud800"), icon: "icon.png" },
      { ...entry(B), icon: "\ud83d\ude00.png" },
    ]);
    const back = parseDeskMemo(raw);
    // The first row stands without its icon, the second goes whole, and a
    // real pair (an emoji) is an ordinary name.
    expect(back.map((e) => e.path)).toEqual([A, B]);
    expect(back[0].icon).toBeUndefined();
    expect(back[1].icon).toBe("\ud83d\ude00.png");
    for (const e of back) expect(() => encodeURIComponent(e.path + (e.icon ?? ""))).not.toThrow();
    // …and through the road the first render takes (CodeRabbit, #2650): the
    // restored rows become the sidebar's rows — icon addresses built — with
    // nothing thrown, and the row that lost its icon has none to draw.
    let rows: ReturnType<typeof currentApps> = [];
    expect(() => {
      rows = currentApps(back, []);
    }).not.toThrow();
    expect(rows.map((r) => r.path)).toEqual([A, B]);
    expect(rows[0].iconUrl ?? null).toBeNull();
    expect(typeof rows[1].iconUrl).toBe("string");
  });

  it("is bounded", () => {
    const many = Array.from({ length: DESK_MEMO_MAX + 5 }, (_, i) => entry(`/x/${i}`));
    expect(parseDeskMemo(deskMemoText(many))).toHaveLength(DESK_MEMO_MAX);
    expect(parseDeskMemo(JSON.stringify(many))).toHaveLength(DESK_MEMO_MAX);
  });
});
