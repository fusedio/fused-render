// The launcher's shared pure parts (launcher-lib): what the native panel and the in-app search (SPEC §57) both
// draw from one GET /api/launcher reply.
import { describe, expect, test } from "bun:test";
import { initialsOf, tintIndex } from "../platform/ui/appstore/icon-tint";
import {
  canvasTile,
  emptyCopy,
  filterChoices,
  fileGlyphKind,
  filterLabel,
  FILTERS,
  formatAge,
  formatSize,
  GLYPH_SVG,
  highlightParts,
  matchTokens,
  paletteRows,
  parseFilter,
  typeLabel,
  listIsEmpty,
  orderRows,
  webUrlRow,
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
    // Every surface's words (D1691): the Bots page's, not the raw status.
    expect(rowSubtitle({ kind: "bot", path: "b1", status: "error" })).toBe("error");
    expect(rowSubtitle({ kind: "bot", path: "b1", status: "waiting" })).toBe("waiting for you");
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
  test("a page row: its own section and head, its subtitle (the path, or Preferences), a glyph", () => {
    const page = { kind: "page", name: "Preferences", path: "", url: "/preferences", subtitle: "Preferences" } as LauncherRow;
    expect(rowSection(page)).toBe("pages");
    expect(SECTION_TITLE.pages).toBe("Pages");
    expect(rowSubtitle(page)).toBe("Preferences");
    expect(rowSubtitle({ ...page, subtitle: undefined })).toBe("/preferences");
    expect(rowGlyph(page)).toContain("<svg");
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

describe("type filters", () => {
  test("FILTERS is the chip order", () => {
    expect(FILTERS.map((f) => f.type)).toEqual(["app", "canvas", "file", "task", "bot", "s3", "page"]);
    expect(FILTERS.map((f) => f.label)).toEqual(["Apps", "Canvases", "Files", "Tasks", "Bots", "S3", "Pages"]);
  });
  test("`:page` and `:pages` name the Pages filter (Cmd+K's filter), `:p` is its prefix", () => {
    for (const w of ["page", "pages", "Pages", "p", "pa"]) {
      expect(parseFilter(`:${w} foo`)).toEqual({ filter: "page", rest: "foo", pending: null });
    }
    expect(parseFilter(":pa")).toEqual({ filter: null, rest: ":pa", pending: "page" });
    expect(filterChoices(":p")).toEqual(["page"]);
    expect(filterChoices(":pages")).toEqual(["page"]);
    expect(filterLabel("page")).toBe("Pages");
    // A host that does not offer it (the native panel) reads it as text.
    const noPage = FILTERS.map((f) => f.type).filter((t) => t !== "page");
    expect(parseFilter(":pages foo", noPage)).toEqual({ filter: null, rest: ":pages foo", pending: null });
  });
  test("parseFilter consumes a full type or a unique prefix followed by whitespace", () => {
    for (const [word, type] of [["app", "app"], ["a", "app"], ["canvas", "canvas"], ["c", "canvas"], ["file", "file"], ["f", "file"],
      ["fi", "file"], ["task", "task"], ["t", "task"], ["bot", "bot"], ["b", "bot"], ["s3", "s3"], ["s", "s3"]]) {
      expect(parseFilter(`:${word} foo`)).toEqual({ filter: type as never, rest: "foo", pending: null });
    }
    expect(parseFilter(":FILE *.parquet").rest).toBe("*.parquet");
    expect(parseFilter(":file ")).toEqual({ filter: "file", rest: "", pending: null });
  });
  test("a host's offered list decides what a word names: no tasks means `:task` and `:t` are text", () => {
    const noTask = FILTERS.map((f) => f.type).filter((t) => t !== "task");
    for (const t of [":task foo", ":ta", ":t", ":t foo"]) {
      expect(parseFilter(t, noTask)).toEqual({ filter: null, rest: t, pending: null });
    }
    expect(parseFilter(":b foo", noTask).filter).toBe("bot");
  });
  test("a word still being typed is pending, not consumed", () => {
    expect(parseFilter(":fi")).toEqual({ filter: null, rest: ":fi", pending: "file" });
    expect(parseFilter(":c")).toEqual({ filter: null, rest: ":c", pending: "canvas" });
  });
  test("an unknown word, a bare colon and plain text stay text", () => {
    for (const t of [":zzz foo", ":", ": file", "file :f", ":fx ", "foo"]) {
      expect(parseFilter(t)).toEqual({ filter: null, rest: t, pending: null });
    }
  });
});

describe("match highlighting", () => {
  test("matchTokens splits on whitespace and *", () => {
    expect(matchTokens("*.parquet")).toEqual([".parquet"]);
    expect(matchTokens("  Disk  Usage*x ")).toEqual(["disk", "usage", "x"]);
    expect(matchTokens("")).toEqual([]);
  });
  test("highlightParts marks every occurrence, case-blind", () => {
    expect(highlightParts("Disk disk", ["disk"])).toEqual([
      { text: "Disk", hit: true }, { text: " ", hit: false }, { text: "disk", hit: true },
    ]);
    expect(highlightParts("abc", [])).toEqual([{ text: "abc", hit: false }]);
    expect(highlightParts("", ["a"])).toEqual([]);
    expect(highlightParts("abc", ["z"])).toEqual([{ text: "abc", hit: false }]);
  });
  test("overlapping and touching ranges merge; tokens are never markup", () => {
    expect(highlightParts("abcdef", ["abc", "cde"])).toEqual([{ text: "abcde", hit: true }, { text: "f", hit: false }]);
    expect(highlightParts("abcdef", ["ab", "cd"])).toEqual([{ text: "abcd", hit: true }, { text: "ef", hit: false }]);
    expect(highlightParts("a<b>&", ["<b>"])).toEqual([{ text: "a", hit: false }, { text: "<b>", hit: true }, { text: "&", hit: false }]);
  });
});

describe("palette formatting", () => {
  test("formatSize / formatAge", () => {
    expect(formatSize(97 * 1024)).toBe("97 KB");
    expect(formatSize(4.1 * 1024 * 1024)).toBe("4.1 MB");
    expect(formatSize(1024)).toBe("1.0 KB");
    expect(formatSize(12)).toBe("12 B");
    expect(formatSize(null)).toBe("");
    const now = 1_000_000_000;
    expect(formatAge(now / 1000 - 6 * 60, now)).toBe("6m");
    expect(formatAge(now / 1000 - 3 * 3600, now)).toBe("3h");
    expect(formatAge(now / 1000 - 2 * 86400, now)).toBe("2d");
    expect(formatAge(null, now)).toBe("");
    for (const [secs, want] of [[3599, "59m"], [3600, "1h"], [86399, "23h"], [86400, "1d"]] as const) {
      expect(formatAge(now / 1000 - secs, now)).toBe(want);
    }
  });
  test("typeLabel", () => {
    const k = (kind: LauncherRow["kind"], extra: Partial<LauncherRow> = {}) => typeLabel({ kind, path: "x", ...extra });
    expect([k("app"), k("appfile"), k("canvas"), k("task"), k("bot"), k("file"), k("folder"), k("s3"), k("page")]).toEqual([
      "App", "App", "Canvas", "Task", "Bot", "File", "Folder", "S3", "Page"]);
    expect(k("home", { home: true })).toBe("");
  });
  test("fileGlyphKind by extension, and every kind has a glyph", () => {
    expect(fileGlyphKind("x.PARQUET", false)).toBe("table");
    expect(fileGlyphKind("report.constructor", false)).toBe("file");
    expect(fileGlyphKind("a.toString", false)).toBe("file");
    expect(fileGlyphKind("a.ts", false)).toBe("code");
    expect(fileGlyphKind("a.geojson", false)).toBe("geo");
    expect(fileGlyphKind("a.md", false)).toBe("doc");
    expect(fileGlyphKind("a.zzz", false)).toBe("file");
    expect(fileGlyphKind("Makefile", false)).toBe("file");
    expect(fileGlyphKind("a.ts", true)).toBe("folder");
    for (const k of ["folder", "table", "code", "geo", "doc", "file"] as const) expect(GLYPH_SVG[k]).toContain("<svg");
  });
});

describe("paletteRows", () => {
  const r = (name: string, kind: LauncherRow["kind"] = "file"): LauncherRow => ({ kind, path: "/p/" + name, name });
  const data = {
    recents: { canvases: [r("c1", "canvas")], files: [r("f1"), r("f2")], apps: [] as LauncherRow[] },
    mixed: [r("m1"), r("m2", "app")],
    apps: [r("a1", "app")], files: [r("ff")], tasks: [r("t1", "task")],
  };
  test("empty field: canvases, files, apps, with a section at each group's first row", () => {
    const { rows, sections } = paletteRows({ ...data, recents: { ...data.recents, apps: [r("a1", "app")] } }, "", null);
    expect(rows.map((x) => x.name)).toEqual(["c1", "f1", "f2", "a1"]);
    expect([...sections]).toEqual([[0, "Canvases"], [1, "Files"], [3, "Apps"]]);
  });
  test("empty field: the recent tasks are the last section, after Apps", () => {
    const withTasks = { ...data.recents, apps: [r("a1", "app")], tasks: [r("t1", "task"), r("t2", "task")] };
    const { rows, sections } = paletteRows({ ...data, recents: withTasks }, "", null);
    expect(rows.map((x) => x.name)).toEqual(["c1", "f1", "f2", "a1", "t1", "t2"]);
    expect([...sections]).toEqual([[0, "Canvases"], [1, "Files"], [3, "Apps"], [4, "Tasks"]]);
  });
  test("a browser site: under Sites, by its profile, never a path or the extension", () => {
    const site: LauncherRow = { kind: "file", path: "/Users/me/Fused/browser/Personal/reddit.com.fusedsite", name: "reddit.com" };
    const { rows, sections } = paletteRows({ recents: { files: [site, r("f1")] } } as typeof data, "", null);
    expect(rows.map((x) => x.name)).toEqual(["f1", "reddit.com"]);
    expect([...sections]).toEqual([[0, "Files"], [1, "Sites"]]);
    expect(rowSubtitle(site)).toBe("Personal");
    expect(typeLabel(site)).toBe("Site");
    // Browser off: the server keeps the whole name, a plain file.
    expect(rowSubtitle({ ...site, name: "reddit.com.fusedsite" })).toBe("~/Fused/browser/Personal");
  });
  test("an empty group draws no head", () => {
    const { sections } = paletteRows(data, "  ", null);
    expect([...sections]).toEqual([[0, "Canvases"], [1, "Files"]]);
  });
  test("typed: the mixed list, no sections; older server: the grouped order", () => {
    const typed = paletteRows(data, "m", null);
    expect(typed.rows.map((x) => x.name)).toEqual(["m1", "m2"]);
    expect(typed.sections.size).toBe(0);
    expect(paletteRows({ ...data, mixed: undefined }, "m", null).rows.map((x) => x.name)).toEqual(["a1", "t1", "ff"]);
  });
  test("a filter: that group's rows, no sections", () => {
    expect(paletteRows(data, "x", "file").rows.map((x) => x.name)).toEqual(["ff"]);
    expect(paletteRows(data, "x", "task").rows.map((x) => x.name)).toEqual(["t1"]);
    expect(paletteRows(data, "x", "canvas").rows.map((x) => x.name)).toEqual(["a1"]);
    expect(paletteRows(data, "", "file").sections.size).toBe(0);
  });
  test("the Pages filter: the reply's pages, empty field or typed", () => {
    const withPages = { ...data, pages: [r("Home", "page"), r("File index", "page")] };
    expect(paletteRows(withPages, "", "page").rows.map((x) => x.name)).toEqual(["Home", "File index"]);
    expect(paletteRows(withPages, "ind", "page").rows.map((x) => x.name)).toEqual(["Home", "File index"]);
    expect(paletteRows(data, "", "page").rows).toEqual([]);
  });
});

describe("emptyCopy with a filter", () => {
  test("the file filter carries the index tip; other filters none", () => {
    expect(emptyCopy("zz", "scanning", { filter: "file" }).tip).toContain("still scanning");
    expect(emptyCopy("zz", "uncovered", { filter: "file" }).tip).toContain("not indexed yet");
    expect(emptyCopy("zz", "", { filter: "file" }).tip).toBe("");
    expect(emptyCopy("", "scanning", { filter: "file" }).tip).toBe("");
    expect(emptyCopy("zz", "scanning", { filter: "canvas" }).tip).toBe("");
  });
  test("no text: the hint, no tip; text: the singular", () => {
    expect(emptyCopy("", "", { filter: "file" })).toEqual({ line: "Type to search files…", tip: "" });
    expect(emptyCopy("zz", "", { filter: "canvas" }).line).toBe("No canvas matches “zz”");
    expect(emptyCopy("zz", "scanning", { filter: "s3" })).toEqual({ line: "No S3 matches “zz”", tip: "" });
  });
  test("palette, no filter: no match names no type; the plain copy and the filtered copy are unchanged", () => {
    expect(emptyCopy("zz", "", { palette: true }).line).toBe("No matches for “zz”");
    expect(emptyCopy("zz", "", {}).line).toBe("No app, task, bot or file matches “zz”");
    expect(emptyCopy("zz", "", { palette: true, filter: "app" }).line).toBe("No app matches “zz”");
  });
  test("no filter: unchanged", () => {
    expect(emptyCopy("", "", {}).line).toBe("Nothing opened yet");
    expect(emptyCopy("", "", { palette: true })).toEqual({ line: "Nothing opened yet", tip: "" });
  });
});

describe("filterChoices", () => {
  const noTask = ["app", "canvas", "file", "bot", "s3"] as const;
  test("a bare `:` lists every offered type, in order", () => {
    expect(filterChoices(":")).toEqual(["app", "canvas", "file", "task", "bot", "s3", "page"]);
    expect(filterChoices(":", noTask)).toEqual(["app", "canvas", "file", "bot", "s3"]);
  });
  test("a word narrows by prefix, case-insensitively", () => {
    expect(filterChoices(":f")).toEqual(["file"]);
    expect(filterChoices(":A")).toEqual(["app"]);
    expect(filterChoices(":t")).toEqual(["task"]);
    expect(filterChoices(":t", noTask)).toBeNull();
  });
  test("anything else is plain text", () => {
    expect(filterChoices(":zzz")).toBeNull();
    expect(filterChoices(":task", noTask)).toBeNull();
    expect(filterChoices(":fi ")).toBeNull();
    expect(filterChoices("foo")).toBeNull();
    expect(filterChoices(" :f")).toBeNull();
  });
});

describe("webUrlRow (cmd+K paste a URL)", () => {
  test("a bare domain or a full URL becomes a browser row", () => {
    expect(webUrlRow("example.com")?.url).toBe("https://example.com");
    expect(webUrlRow("https://foo.bar/baz?q=1")?.url).toBe("https://foo.bar/baz?q=1");
    expect(webUrlRow("sub.domain.co.uk/path")?.url).toBe("https://sub.domain.co.uk/path");
    const r = webUrlRow("github.com");
    expect(r?.kind).toBe("weburl");
    expect(r?.subtitle).toBe("Open in browser");
  });
  test("a plain word or a phrase is not a URL", () => {
    expect(webUrlRow("hello")).toBeNull();
    expect(webUrlRow("open my tasks")).toBeNull();
    expect(webUrlRow("localhost")).toBeNull(); // no dot, no scheme
    expect(webUrlRow("")).toBeNull();
    expect(webUrlRow("a b.com")).toBeNull(); // has a space
  });
});
