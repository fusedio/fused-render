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
const { crumbMenu, entryMenu, openInRow, canvasCloneOf, canvasScopeOf, appSettingsUrl, appModelsUrl, canRenameBase, appOpenSearch } = await import(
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

// The app menu's eight rows (owner, 2026-12-08), as the kebab and crumb bar
// show them: no Open in ▸, Copy path, create, clipboard or Refresh.
const APP_ROWS = [
  "Open as App",
  "Share…",
  "—",
  "Download app",
  "Duplicate app",
  "Rename app…",
  "Reveal in Finder",
  "Send to bot…",
];
const appBar = () => ({
  open: rows("Open as App"),
  openIn: rows("New Tab", "Finder", "Terminal"),
  reveal: rows("Reveal in Finder"),
  bot: rows("Send to bot…"),
  share: rows("Share…", "Download app"),
  rename: rows("Rename…"),
  duplicate: rows("Duplicate"),
  copyPath: rows("Copy path"),
  refresh: rows("Refresh"),
  settings: rows("App settings"),
});

test("app kebab / crumb: Open as App · Share… | Download … Reveal | Send to bot… · App settings", () => {
  for (const kind of ["app", "appFile"] as const) {
    expect(labels(entryMenu(kind, appBar()))).toEqual([
      "Open as App",
      "Share…",
      "—",
      "Download app",
      "Duplicate app",
      "Rename app…",
      "Reveal in Finder",
      "—",
      "Send to bot…",
      "App settings",
    ]);
  }
});

test("app background: the eight plus New Folder… · New File… · Paste before App settings", () => {
  const items = entryMenu("app", { ...appBar(), create: rows("New Folder…", "New File…"), clipboard: rows("Paste") });
  expect(labels(items)).toEqual([...APP_ROWS, "—", "New Folder…", "New File…", "Paste", "—", "App settings"]);
});

test("app row: the eight plus Cut · Copy · Paste · Compress | Delete before App settings", () => {
  for (const kind of ["app", "appFile"] as const) {
    const items = entryMenu(kind, {
      ...appBar(),
      clipboard: rows("Cut", "Copy", "Paste"),
      compress: rows("Compress"),
      remove: rows("Delete"),
    });
    expect(labels(items)).toEqual([
      ...APP_ROWS,
      "—",
      "Cut",
      "Copy",
      "Paste",
      "Compress",
      "—",
      "Delete",
      "App settings",
    ]);
  }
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

test("canvas: Open as Canvas · Open in Workbench | Download canvas | Reveal · Send to bot, then the surface's groups", () => {
  const bar = { ...appBar(), open: rows("Open as Canvas", "Open in Workbench"), share: rows("Download canvas") };
  const head = ["Open as Canvas", "Open in Workbench", "—", "Download canvas", "—", "Reveal in Finder", "Send to bot…"];
  // One list on every surface (owner, 2026-12-14): the bar's has no other groups.
  expect(labels(entryMenu("canvas", bar))).toEqual(head);
  expect(
    labels(entryMenu("canvas", { ...bar, create: rows("New Folder…", "New File…"), clipboard: rows("Paste") })),
  ).toEqual([...head, "—", "New Folder…", "New File…", "Paste"]);
  expect(
    labels(
      entryMenu("canvas", {
        ...bar,
        clipboard: rows("Cut", "Copy", "Paste"),
        compress: rows("Compress"),
        remove: rows("Delete"),
      }),
    ),
  ).toEqual([...head, "—", "Cut", "Copy", "Paste", "Compress", "—", "Delete"]);
  // On the canvas itself there is no Open as Canvas: Open in Workbench leads.
  expect(labels(entryMenu("canvas", { ...bar, open: rows("Open in Workbench") }))[0]).toBe("Open in Workbench");
});

test("canvas.toml wears its canvas's menu, as index.html wears the app's", () => {
  const bar = { ...appBar(), open: rows("Open as Canvas", "Open in Workbench"), share: rows("Download canvas") };
  expect(labels(entryMenu("canvasFile", bar))).toEqual(labels(entryMenu("canvas", bar)));
  expect(labels(entryMenu("canvasFile", bar))).not.toContain("App settings");
});

test("no menu shows Open in ▸ next to a flat Reveal in Finder", () => {
  const both = { ...full(), reveal: rows("Reveal in Finder") };
  for (const kind of ["plain", "app", "canvas", "file", "appFile"] as const) {
    const l = labels(entryMenu(kind, both));
    expect(l.includes("Open in") && l.includes("Reveal in Finder")).toBe(false);
  }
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

test("site file: its open rows | Copy link | Delete, whatever else a surface passes (D1742)", () => {
  const items = entryMenu("site", {
    ...full(),
    open: rows("Open", "Open in New Tab", "Open in default browser", "New task here"),
    link: rows("Copy link"),
    reveal: rows("Reveal in Finder"),
  });
  expect(labels(items)).toEqual(["Open", "Open in New Tab", "Open in default browser", "New task here", "—", "Copy link", "—", "Delete"]);
});

test("profile folder: Open · New browser tab · Edit profile · Reveal | Delete profile… (D1742)", () => {
  const items = entryMenu("profile", {
    ...full(),
    open: rows("Open", "New browser tab", "Edit profile"),
    reveal: rows("Reveal in Finder"),
    remove: rows("Delete profile…"),
  });
  expect(labels(items)).toEqual(["Open", "New browser tab", "Edit profile", "Reveal in Finder", "—", "Delete profile…"]);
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
  // Reference copies are canvases too.
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/team/alpha", fused)).toEqual({ env: "prod", name: "alpha" });
  expect(canvasCloneOf("/Users/x/Fused/canvas/unstable/public/Beta-1", fused)).toEqual({ env: "unstable", name: "Beta-1" });
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/other/alpha", fused)).toBeNull();
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/user", fused)).toBeNull();
  expect(canvasCloneOf("/Users/x/Other/canvas/prod/user/alpha", fused)).toBeNull();
  // Not known yet: no canvas.
  expect(canvasCloneOf("/Users/x/Fused/canvas/prod/user/alpha", undefined)).toBeNull();
});

test("canvasScopeOf names a canvas folder's scope", () => {
  const fused = "/Users/x/Fused";
  expect(canvasScopeOf("/Users/x/Fused/canvas/prod/user/alpha", fused)).toBe("user");
  expect(canvasScopeOf("/Users/x/Fused/canvas/prod/team/alpha/", fused)).toBe("team");
  expect(canvasScopeOf("/Users/x/Fused/canvas/prod/public/alpha", fused)).toBe("public");
  expect(canvasScopeOf("/Users/x/Fused/canvas/old_canvas", fused)).toBeNull();
  expect(canvasScopeOf("/Users/x/Fused/canvas/prod/team/alpha", undefined)).toBeNull();
});

test("an old canvas straight under canvas/ is a plain folder", () => {
  expect(canvasCloneOf("/Users/x/Fused/canvas/old_canvas", "/Users/x/Fused")).toBeNull();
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

// -- appOpenSearch -------------------------------------------------------------

test("appOpenSearch opens the render mode from Code, keeping the rest byte for byte", () => {
  expect(appOpenSearch("?_mode=code&q=a%20b", "html")).toBe("?q=a%20b&_mode=html");
  expect(appOpenSearch("?q=a%20b", "html")).toBe("?q=a%20b&_mode=html");
  expect(appOpenSearch("", "html")).toBe("?_mode=html");
  expect(appOpenSearch("?_mode=html", "html")).toBe("?_mode=html");
});

test("appModelsUrl opens the app page on the Models tab", () => {
  expect(appModelsUrl("/Users/x/my app")).toBe("/apps/Users/x/my%20app?_tab=models");
});
