// The sidebar rail's Recent-icon menu (rail-menu-lib): the explorer's menu for
// the app or canvas, then the rail's own group. Plain data, no renderer.
import { afterAll, expect, test } from "bun:test";

import type { MenuEntry, MenuItem } from "@platform/ui/ContextMenu";

// bar-menus reaches the router, which reads `location` at module scope (as in
// bar-menus.test.ts): stub it before the dynamic import, put it back after.
const realLocation = (globalThis as { location?: unknown }).location;
(globalThis as { location?: unknown }).location = new URL("http://x/");
afterAll(() => {
  (globalThis as { location?: unknown }).location = realLocation;
});
const { railRowMenu } = await import("@shell/rail-menu-lib");
const { entryMenu } = await import("@apps/explorer/lib/bar-menus");

const labels = (items: MenuEntry[]): string[] => items.map((i) => (i === "separator" ? "—" : i.label));
const item = (items: MenuEntry[], label: string): MenuItem => {
  const found = items.find((i): i is MenuItem => i !== "separator" && i.label === label);
  if (!found) throw new Error(`no "${label}" item in [${labels(items).join(", ")}]`);
  return found;
};
const rows = (...ls: string[]): MenuItem[] => ls.map((label) => ({ label, icon: null }));

const appRows = () => ({
  open: rows("Open as App"),
  share: rows("Share…", "Download app"),
  duplicate: rows("Duplicate"),
  rename: rows("Rename…"),
  reveal: rows("Reveal in Finder"),
  bot: rows("Send to bot…"),
  settings: rows("App settings"),
});
const canvasRows = () => ({
  open: rows("Open as Canvas"),
  share: rows("Download canvas"),
  reveal: rows("Reveal in Finder"),
  bot: rows("Send to bot…"),
});
const noop = { onRead: () => {}, onArchive: () => {}, onHide: () => {} };

test("app: the explorer's app kebab and nothing more", () => {
  const items = railRowMenu({ canvas: false, exists: true }, appRows(), noop);
  expect(labels(items)).toEqual(labels(entryMenu("app", appRows())));
  expect(labels(items)).not.toContain("Hide from recents");
  expect(labels(items).slice(0, 10)).toEqual([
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
  expect(labels(items)).not.toContain("Open");
  expect(labels(items)).not.toContain("Open in new tab");
});

test("canvas: the explorer's canvas menu, then Rename… | the task verbs | Hide from canvases", () => {
  const called: string[] = [];
  const items = railRowMenu({ canvas: true, exists: true }, canvasRows(), {
    onRenameCanvas: () => called.push("rename"),
    onRead: () => called.push("read"),
    onArchive: () => called.push("archive"),
    onHide: () => called.push("hide"),
  });
  expect(labels(items)).toEqual([
    "Open as Canvas",
    "—",
    "Download canvas",
    "Reveal in Finder",
    "—",
    "Send to bot…",
    "—",
    "Rename…",
    "—",
    "Mark all tasks as read",
    "Archive all tasks",
    "—",
    "Hide from canvases",
  ]);
  for (const l of ["Rename…", "Mark all tasks as read", "Archive all tasks", "Hide from canvases"]) item(items, l).onClick?.();
  expect(called).toEqual(["rename", "read", "archive", "hide"]);
});

test("a canvas with no editor route keeps Rename… disabled", () => {
  const items = railRowMenu({ canvas: true, exists: true }, canvasRows(), noop);
  expect(item(items, "Rename…").disabled).toBe(true);
});

test("a folder that is gone: the explorer rows disabled, a canvas's rail group live", () => {
  const items = railRowMenu({ canvas: false, exists: false }, appRows(), noop);
  for (const l of ["Open as App", "Download app", "Duplicate app", "Rename app…", "Reveal in Finder", "App settings"]) {
    expect(item(items, l).disabled).toBe(true);
  }
  const canvas = railRowMenu({ canvas: true, exists: false }, canvasRows(), noop);
  for (const l of ["Mark all tasks as read", "Archive all tasks", "Hide from canvases"]) {
    expect(item(canvas, l).disabled).toBeFalsy();
  }
});
