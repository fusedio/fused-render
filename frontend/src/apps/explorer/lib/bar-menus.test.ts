// The explorer's menus (lib/bar-menus): one arrangement per kind. No DOM and no React
// renderer in this suite — the builders return plain data, which is the reason
// they are builders (see the module header).
import { afterAll, expect, test } from "bun:test";

import type { MenuEntry, MenuItem } from "@platform/ui/ContextMenu";
import type { AppCheck } from "@platform/lib/api";

// bar-menus now reaches the router (via fs-actions, for dirname/normDir),
// which reads `location` at module scope, so the stub has to precede the
// (therefore dynamic) import — same trade as fs-actions.test.ts.
const realLocation = (globalThis as { location?: unknown }).location;
(globalThis as { location?: unknown }).location = new URL("http://x/");
// Put back when the file is done: bun runs every file in one process, and a
// `location.host` left behind sends every later suite's agent calls down a
// real WebSocket (agentSocket.ts's `socketUsable`) instead of their fetch stub.
afterAll(() => {
  (globalThis as { location?: unknown }).location = realLocation;
});
const { crumbMenu, entryMenu, openInRow, canvasCloneOf, appSettingsUrl, canRenameBase } = await import(
  "@apps/explorer/lib/bar-menus"
);

// Labels in order, with separators spelled out — the whole point of these tests
// is the SHAPE of the list, so a divider is part of the expectation.
const labels = (items: MenuEntry[]): string[] =>
  items.map((i) => (i === "separator" ? "—" : i.label));

const item = (items: MenuEntry[], label: string): MenuItem => {
  const found = items.find((i): i is MenuItem => i !== "separator" && i.label === label);
  if (!found) throw new Error(`no "${label}" item in [${labels(items).join(", ")}]`);
  return found;
};

const row = (label: string): MenuItem => ({ label, icon: null });
const rows = (...ls: string[]): MenuItem[] => ls.map(row);

// Every row a surface may hand the builder, as the listing's row menu fills
// them — so each kind's test is "the same input, that kind's arrangement".
const full = () => ({
  open: rows("Open"),
  openIn: rows("New Tab", "Finder", "Terminal"),
  bot: rows("Send to bot…"),
  share: rows("Share…", "Download app"),
  rename: rows("Rename…"),
  duplicate: rows("Duplicate"),
  create: rows("New Folder…", "New File…"),
  clipboard: rows("Cut", "Copy", "Paste"),
  copyPath: rows("Copy path"),
  refresh: rows("Refresh"),
  compress: rows("Compress"),
  remove: rows("Delete"),
  settings: rows("App settings"),
});

test("openInRow folds the elsewheres into ONE submenu row", async () => {
  const [r] = openInRow(rows("New Tab", "Finder", "Terminal"));
  expect(r).not.toBe("separator");
  const it = r as MenuItem;
  expect(it.label).toBe("Open in");
  expect(labels(await it.submenu!())).toEqual(["New Tab", "Finder", "Terminal"]);
});

test("openInRow flattens a single elsewhere and draws nothing for none", () => {
  const called: string[] = [];
  const one = openInRow([{ label: "New Tab", onClick: () => called.push("tab") }]);
  expect(labels(one)).toEqual(["Open in New Tab"]);
  item(one, "Open in New Tab").onClick?.();
  expect(called).toEqual(["tab"]);
  expect(openInRow([])).toEqual([]);
  expect(openInRow(undefined)).toEqual([]);
});

test("plain folder: open rows, Send to bot, then edit, create/clipboard, tools, Delete", () => {
  const { share: _s, settings: _t, ...plain } = full();
  expect(labels(entryMenu("plain", plain))).toEqual([
    "Open",
    "Open in",
    "Send to bot…",
    "—",
    "Rename…",
    "Duplicate",
    "—",
    "New Folder…",
    "New File…",
    "Cut",
    "Copy",
    "Paste",
    "—",
    "Copy path",
    "Refresh",
    "Compress",
    "—",
    "Delete",
  ]);
});

test("plain folder ignores app-only rows a surface might pass", () => {
  // settings is the app's; share has no group on a plain folder.
  expect(labels(entryMenu("plain", { share: rows("Share…"), settings: rows("App settings") }))).toEqual([]);
});

test("app folder: Open as App leads, the app's verbs next, App settings LAST", () => {
  const items = entryMenu("app", { ...full(), open: rows("Open", "Open as App") });
  expect(labels(items)).toEqual([
    "Open",
    "Open as App",
    "Open in",
    "Send to bot…",
    "—",
    "Share…",
    "Download app",
    "Duplicate app",
    "Rename app…",
    "—",
    "New Folder…",
    "New File…",
    "Cut",
    "Copy",
    "Paste",
    "—",
    "Copy path",
    "Refresh",
    "Compress",
    "—",
    "Delete",
    "—",
    "App settings",
  ]);
});

test("app folder relabels keep the row's own action", () => {
  const called: string[] = [];
  const items = entryMenu("app", {
    rename: [{ label: "Rename…", onClick: () => called.push("rename") }],
    duplicate: [{ label: "Duplicate", onClick: () => called.push("dup") }],
  });
  item(items, "Rename app…").onClick?.();
  item(items, "Duplicate app").onClick?.();
  expect(called).toEqual(["rename", "dup"]);
});

test("canvas folder: Open as Canvas, Download canvas, then the plain folder's groups", () => {
  const { settings: _t, ...rest } = full();
  const items = entryMenu("canvas", { ...rest, open: rows("Open as Canvas"), share: rows("Download canvas") });
  expect(labels(items)).toEqual([
    "Open as Canvas",
    "Open in",
    "Send to bot…",
    "—",
    "Download canvas",
    "—",
    "Rename…",
    "Duplicate",
    "—",
    "New Folder…",
    "New File…",
    "Cut",
    "Copy",
    "Paste",
    "—",
    "Copy path",
    "Refresh",
    "Compress",
    "—",
    "Delete",
  ]);
});

test("file: open rows, Send to bot, Share…, edit, clipboard + Copy path, Delete", () => {
  const { create: _c, refresh: _r, compress: _x, settings: _t, ...rest } = full();
  const items = entryMenu("file", { ...rest, open: rows("Open", "Open With"), share: rows("Share…") });
  expect(labels(items)).toEqual([
    "Open",
    "Open With",
    "Open in",
    "Send to bot…",
    "—",
    "Share…",
    "—",
    "Rename…",
    "Duplicate",
    "—",
    "Cut",
    "Copy",
    "Paste",
    "Copy path",
    "—",
    "Delete",
  ]);
});

test("an app's entry file: the file's menu with the app's rows and App settings last", () => {
  const items = entryMenu("appFile", {
    open: rows("Open as App"),
    openIn: rows("New Tab", "Finder"),
    share: rows("Share…", "Download app"),
    rename: rows("Rename…"),
    copyPath: rows("Copy path"),
    settings: rows("App settings"),
  });
  expect(labels(items)).toEqual([
    "Open as App",
    "Open in",
    "—",
    "Share…",
    "Download app",
    "—",
    "Rename…",
    "—",
    "Copy path",
    "—",
    "App settings",
  ]);
});

test("S3 (read-only): Open in New Tab flattened, then Copy path / Refresh", () => {
  expect(
    labels(entryMenu("plain", { openIn: rows("New Tab"), copyPath: rows("Copy path"), refresh: rows("Refresh") })),
  ).toEqual(["Open in New Tab", "—", "Copy path", "Refresh"]);
  expect(labels(entryMenu("file", { open: rows("Open"), openIn: rows("New Tab"), copyPath: rows("Copy path") }))).toEqual(
    ["Open", "Open in New Tab", "—", "Copy path"],
  );
});

test("multi-select: batch rows only, Delete last, no open rows", () => {
  const items = entryMenu("plain", {
    duplicate: rows("Duplicate 3 items"),
    clipboard: rows("Cut 3 items", "Copy 3 items", "Paste"),
    copyPath: rows("Copy 3 paths"),
    remove: rows("Delete 3 items"),
  });
  expect(labels(items)).toEqual([
    "Duplicate 3 items",
    "—",
    "Cut 3 items",
    "Copy 3 items",
    "Paste",
    "—",
    "Copy 3 paths",
    "—",
    "Delete 3 items",
  ]);
});

test("entryMenu never starts or ends on a divider, and is empty for nothing", () => {
  for (const kind of ["plain", "app", "canvas", "file", "appFile"] as const) {
    const items = entryMenu(kind, full());
    expect(items[0]).not.toBe("separator");
    expect(items[items.length - 1]).not.toBe("separator");
    expect(entryMenu(kind, {})).toEqual([]);
  }
});

test("crumbMenu is one Open in ▸ row holding New Tab and Finder", async () => {
  const called: string[] = [];
  const items = crumbMenu({
    onReveal: () => called.push("reveal"),
    onOpenInNewTab: () => called.push("newtab"),
  });
  expect(labels(items)).toEqual(["Open in"]);
  const sub = (await item(items, "Open in").submenu?.()) ?? [];
  expect(labels(sub)).toEqual(["New Tab", "Finder"]);
  item(sub, "New Tab").onClick?.();
  item(sub, "Finder").onClick?.();
  expect(called).toEqual(["newtab", "reveal"]);
});

// -- canvasCloneOf -------------------------------------------------------------

test("canvasCloneOf knows a clone by its path's shape only", () => {
  const fused = "/Users/x/Fused";
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/user/alpha", fused)).toEqual({ env: "prod", name: "alpha" });
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/user/alpha/", fused + "/")).toEqual({ env: "prod", name: "alpha" });
  // A file inside it, a reference copy's scope folder, the env root: none is the clone.
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/user/alpha/canvas.toml", fused)).toBeNull();
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/team/alpha", fused)).toBeNull();
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/user", fused)).toBeNull();
  expect(canvasCloneOf("/Users/x/Other/canvas/prod/user/alpha", fused)).toBeNull();
  // Not known yet: no canvas.
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/user/alpha", undefined)).toBeNull();
});

// -- appSettingsUrl ------------------------------------------------------------

const check = (severity: "critical" | "warning" | "info", state: "fail" | "pass" = "fail") =>
  ({ id: "c", title: "c", state, severity }) as unknown as AppCheck;

test("appSettingsUrl opens the Doctor tab on a warning or worse, else Overview", () => {
  expect(appSettingsUrl("/Users/x/my app", null)).toBe("/apps/Users/x/my%20app");
  expect(appSettingsUrl("/a/b", [check("info")])).toBe("/apps/a/b");
  expect(appSettingsUrl("/a/b", [check("critical", "pass")])).toBe("/apps/a/b");
  expect(appSettingsUrl("/a/b", [check("warning")])).toBe("/apps/a/b?_tab=doctor");
  expect(appSettingsUrl("/a/b", [check("critical")])).toBe("/apps/a/b?_tab=doctor");
});

// -- canRenameBase -------------------------------------------------------------
// The folder menu's Rename… and Duplicate on the folder on screen — this pins
// the guard that decides when.

test("canRenameBase allows an ordinary folder anywhere", () => {
  const guard = { home: "/Users/x" };
  expect(canRenameBase("/Users/x/Projects", guard)).toBe(true);
  expect(canRenameBase("/Users/x/Projects/sub", guard)).toBe(true);
});

test("canRenameBase refuses the filesystem root", () => {
  const guard = {};
  expect(canRenameBase("/", guard)).toBe(false);
  expect(canRenameBase("", guard)).toBe(false); // "" normalizes to "/"
});

test("canRenameBase refuses the home folder", () => {
  const guard = { home: "/Users/x" };
  expect(canRenameBase("/Users/x", guard)).toBe(false);
  expect(canRenameBase("/Users/x/Documents", guard)).toBe(true);
});

test("canRenameBase tolerates a trailing slash on the configured home", () => {
  const slashed = { home: "/Users/x/" };
  expect(canRenameBase("/Users/x", slashed)).toBe(false);
  expect(canRenameBase("/Users/x/Projects", slashed)).toBe(true);
});

test("canRenameBase fails closed while config hasn't loaded (home undefined)", () => {
  // Nothing is renameable until home is known (bugbot, PR #1049): an empty
  // guard used to allow the home folder through.
  expect(canRenameBase("/", {})).toBe(false);
  expect(canRenameBase("/Users/x", {})).toBe(false);
  expect(canRenameBase("/Users/x/Projects", {})).toBe(false);
  expect(canRenameBase("/Users/x/Projects", { home: "/Users/x" })).toBe(true);
});
