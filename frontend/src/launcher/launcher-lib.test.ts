// The launcher's shared pure parts (launcher-lib): what the native panel and the in-app search (SPEC §57) both
// draw from one GET /api/launcher reply.
import { describe, expect, test } from "bun:test";
import { initialsOf, tintIndex } from "../platform/ui/appstore/icon-tint";
import {
  canvasTile,
  emptyCopy,
  listIsEmpty,
  orderRows,
  parentPath,
  rowGlyph,
  rowHint,
  rowModifierSymbol,
  rowModsHeld,
  rowSection,
  rowSubtitle,
  SECTION_TITLE,
  taskStatusWord,
  tildePath,
  type LauncherRow,
} from "./launcher-lib";

const app = (name: string): LauncherRow => ({ kind: "app", path: "/Users/me/Fused/" + name, name });
const home: LauncherRow = { home: true, kind: "home", path: "", url: "/", name: "Fused Render" };
const bots: LauncherRow = { home: true, kind: "bots", path: "", url: "/bots", name: "Fused Bot" };
const file: LauncherRow = { kind: "file", path: "/Users/me/notes/a.md", name: "a.md" };
const s3: LauncherRow = { kind: "s3", path: "s3://bucket/dir/x.parquet", name: "x.parquet" };
const bot: LauncherRow = { kind: "bot", path: "b1", id: "b1", name: "Data bot" };
const task: LauncherRow = { kind: "task", path: "k1", id: "TASK-007", name: "Fix it", status: "in_progress", url: "/tasks?peek=k1" };

describe("orderRows", () => {
  test("empty query: apps, then files, then the bottom rows last", () => {
    const o = orderRows({ apps: [home, app("a"), bots, app("b")], files: [file] }, "");
    expect(o.rows.map((r) => r.name)).toEqual(["a", "b", "a.md", "Fused Render", "Fused Bot"]);
  });
  test("typed query: the server's app order stands (bottom rows ranked in it), then files, then S3", () => {
    const o = orderRows({ apps: [app("a"), home], files: [file], remote: [s3], files_reason: "scanning" }, "fu");
    expect(o.rows.map((r) => r.name)).toEqual(["a", "Fused Render", "a.md", "x.parquet"]);
    expect(o.filesReason).toBe("scanning");
  });
  test("typed query: the bots and the tasks sit between the apps and the files", () => {
    const o = orderRows({ apps: [app("a")], bots: [bot], tasks: [task], files: [file], remote: [s3] }, "fu");
    expect(o.rows.map((r) => r.name)).toEqual(["a", "Data bot", "Fix it", "a.md", "x.parquet"]);
  });
  test("a malformed reply is no rows", () => {
    expect(orderRows({ apps: null as unknown as LauncherRow[] }, "x").rows).toEqual([]);
  });
});

describe("tildePath", () => {
  test("without a home: macOS's /Users/<name> (the native panel's rule) and a Windows C:\\Users\\<name>", () => {
    expect(tildePath("/Users/me/Fused/app")).toBe("~/Fused/app");
    expect(tildePath("C:\\Users\\me\\Fused\\app")).toBe("~\\Fused\\app");
    expect(tildePath("C:/Users/me/Fused/app")).toBe("~/Fused/app");
    expect(tildePath("/opt/thing")).toBe("/opt/thing");
  });
  test("with a home: that folder only, either separator, a drive path case-blind", () => {
    expect(tildePath("/home/me/proj", "/home/me")).toBe("~/proj");
    expect(tildePath("/home/meadow/proj", "/home/me")).toBe("/home/meadow/proj");
    expect(tildePath("/Users/other/x", "/Users/me")).toBe("/Users/other/x");
    expect(tildePath("C:/Users/Me/proj/a.md", "C:\\Users\\me")).toBe("~/proj/a.md");
    expect(tildePath("c:\\users\\me\\proj", "C:\\Users\\me\\")).toBe("~\\proj");
    expect(tildePath("/home/me", "/home/me")).toBe("~");
  });
});

describe("rowSubtitle", () => {
  test("each kind's grey line", () => {
    expect(rowSubtitle(home)).toBe("Open the shell");
    expect(rowSubtitle(bots)).toBe("Open your bots");
    expect(rowSubtitle({ kind: "canvas", path: "/x", env: "prod" })).toBe("Fused prod canvas");
    expect(rowSubtitle({ kind: "bot", path: "b1", status: "idle" })).toBe("");
    expect(rowSubtitle({ kind: "bot", path: "b1", status: "working" })).toBe("working");
    expect(rowSubtitle({ kind: "bot", path: "e1", status: "idle", expert: true })).toBe("Expert");
    expect(rowSubtitle(task)).toBe("TASK-007 · Running");
    expect(rowSubtitle({ kind: "task", path: "k2", status: "archived" })).toBe("Archived");
    expect(rowSubtitle(file)).toBe("~/notes");
    expect(rowSubtitle({ kind: "file", path: "C:/Users/me/notes/a.md" }, "C:\\Users\\me")).toBe("~/notes");
    expect(rowSubtitle(s3)).toBe("s3://bucket/dir/");
    expect(rowSubtitle({ kind: "s3", path: "s3://bucket/", is_dir: true })).toBe("S3 bucket");
    expect(rowSubtitle(app("a"))).toBe("~/Fused/a");
  });
  test("a backslash is a POSIX filename character, not a separator", () => {
    expect(parentPath("/Users/me/a\\b.txt")).toBe("/Users/me");
    expect(parentPath("/a.txt")).toBe("/");
  });
});

describe("rowHint", () => {
  const rows = [app("a"), app("b"), home, bots];
  test("empty query: positions 1–9, Home is +0, Bots has none", () => {
    expect(rowHint(rows, 0, "", "⌥")).toBe("⌥1");
    expect(rowHint(rows, 2, "", "⌥")).toBe("⌥0");
    expect(rowHint(rows, 3, "", "⌥")).toBe("");
  });
  test("typed query: every row is its position, the bottom rows too", () => {
    expect(rowHint(rows, 2, "x", "Alt+")).toBe("Alt+3");
    expect(rowHint(Array(12).fill(app("z")), 9, "x", "⌥")).toBe("");
  });
});

describe("sections, glyphs and the empty list", () => {
  test("rowSection", () => {
    expect([home, app("a"), file, s3, { kind: "folder", path: "/x" } as LauncherRow, bot, task].map(rowSection))
      .toEqual(["", "apps", "files", "remote", "files", "bots", "tasks"]);
    expect([SECTION_TITLE.apps, SECTION_TITLE.bots, SECTION_TITLE.tasks]).toEqual(["", "Bots", "Tasks"]);
    expect([taskStatusWord("needs_attention"), taskStatusWord("done"), taskStatusWord(undefined)]).toEqual(["Needs attention", "Done", ""]);
  });
  test("rowGlyph: files, folders and S3 draw a glyph; apps, bots and canvases do not", () => {
    expect(rowGlyph(file)).toContain("M14 3H7");
    expect(rowGlyph({ kind: "folder", path: "/x" })).toContain("M3 7a2");
    expect(rowGlyph({ kind: "s3", path: "s3://b/d/", is_dir: true })).toContain("M3 7a2");
    expect(rowGlyph({ kind: "canvas", path: "/c" })).toBeNull();
    expect(rowGlyph({ kind: "new-canvas", path: "prod/x" })).toContain("M12 5v14");
    expect(rowGlyph(app("a"))).toBeNull();
    expect(rowGlyph({ kind: "bot", path: "b" })).toBeNull();
    expect(rowGlyph(task)).toContain("M21 12a8");
  });
  test("canvasTile: a canvas wears CanvasTile's initials and tint, from its name", () => {
    const t = canvasTile({ kind: "canvas", path: "/c", name: "sentinel_mosaic" });
    expect(t).toEqual({ initials: initialsOf("sentinel_mosaic"), tint: tintIndex("sentinel_mosaic") });
    expect(t!.initials).toBe("SM");
    expect(canvasTile(app("a"))).toBeNull();
  });
  test("listIsEmpty / emptyCopy", () => {
    expect(listIsEmpty([home, bots], "")).toBe(true);
    expect(listIsEmpty([home], "fu")).toBe(false);
    expect(listIsEmpty([], "fu")).toBe(true);
    expect(emptyCopy("", "").line).toBe("Nothing opened yet");
    expect(emptyCopy("zz", "scanning").tip).toContain("still scanning");
    expect(emptyCopy("zz", "uncovered").tip).toContain("not indexed yet");
  });
});

describe("the row modifier", () => {
  const ev = (o: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>>) => ({
    ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...o,
  });
  test("symbols on a Mac, words with a joiner off it", () => {
    expect(rowModifierSymbol(["alt"], "⌥", true)).toBe("⌥");
    expect(rowModifierSymbol(["alt", "cmd"], undefined, true)).toBe("⌥⌘");
    expect(rowModifierSymbol(["alt"], "⌥", false)).toBe("Alt+");
    expect(rowModifierSymbol(["alt", "cmd"], "⌥⌘", false)).toBe("Alt+Ctrl+");
  });
  test("exactly its keys held; cmd reads as Ctrl off a Mac", () => {
    expect(rowModsHeld(ev({ altKey: true }), ["alt"])).toBe(true);
    expect(rowModsHeld(ev({ altKey: true, shiftKey: true }), ["alt"])).toBe(false);
    expect(rowModsHeld(ev({ ctrlKey: true }), ["cmd"], false)).toBe(true);
    expect(rowModsHeld(ev({ metaKey: true }), ["cmd"], false)).toBe(false);
    expect(rowModsHeld(ev({ metaKey: true }), ["cmd"], true)).toBe(true);
  });
});
