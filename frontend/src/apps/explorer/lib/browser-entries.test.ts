// Profile folders and their sites in the explorer (lib/browser-entries, D1742, D1816).
import { expect, test } from "bun:test";

import type { BrowserProfile } from "@platform/lib/api";
import {
  asksListing,
  siteDeleteAsk,
  browserDirOf,
  inProfileFolder,
  isBrowserDir,
  isSiteName,
  isUnderBrowserDir,
  profileOfFolder,
  recentPages,
  SITE_FOLDER_SEARCH,
  siteChats,
  siteLabel,
  siteOpenUrl,
} from "./browser-entries";

const FUSED = "/Users/a/Fused";
const row = (name: string, extra: Partial<BrowserProfile> = {}): BrowserProfile => ({
  id: "bp_000000000001",
  name,
  colour: "blue",
  letter: name[0],
  path: `${FUSED}/browser/${name}`,
  sites: [],
  site_count: 0,
  missing: false,
  ...extra,
});

test("a site file is anything named <stem>.fusedsite; its label drops the extension", () => {
  expect(isSiteName("en.wikipedia.org.fusedsite")).toBe(true);
  expect(isSiteName("/x/Work/GOOGLE.COM.FUSEDSITE")).toBe(true);
  expect(isSiteName(".fusedsite")).toBe(false);
  expect(isSiteName("notes.md")).toBe(false);
  expect(siteLabel("localhost_3000.fusedsite")).toBe("localhost_3000");
  expect(siteLabel("notes.md")).toBe("notes.md");
});

test("the browser folder is <fused_dir>/browser, unknown until the config is", () => {
  expect(browserDirOf(FUSED + "/")).toBe(FUSED + "/browser");
  expect(browserDirOf(undefined)).toBeNull();
  expect(isBrowserDir(FUSED + "/browser/", FUSED)).toBe(true);
  expect(isBrowserDir(FUSED + "/browserx", FUSED)).toBe(false);
  expect(isUnderBrowserDir(FUSED + "/browser/Work/a.fusedsite", FUSED)).toBe(true);
  expect(isUnderBrowserDir(FUSED + "/notes", FUSED)).toBe(false);
});

test("a profile is a listed, present, direct child of the browser folder", () => {
  const list = [row("Personal"), row("Work", { id: "bp_000000000002" }), row("Gone", { missing: true })];
  expect(profileOfFolder(`${FUSED}/browser/Work`, FUSED, list)?.name).toBe("Work");
  expect(profileOfFolder(`${FUSED}/browser/Work/`, FUSED, list)?.name).toBe("Work");
  // A plain folder made by hand, a missing one, one deeper, one elsewhere.
  expect(profileOfFolder(`${FUSED}/browser/Plain`, FUSED, list)).toBeNull();
  expect(profileOfFolder(`${FUSED}/browser/Gone`, FUSED, list)).toBeNull();
  expect(profileOfFolder(`${FUSED}/browser/Work/sub`, FUSED, [row("sub", { path: `${FUSED}/browser/Work/sub` })])).toBeNull();
  expect(profileOfFolder(`${FUSED}/browser/Work`, undefined, list)).toBeNull();
  // One level down: a site's folder, or one of the person's own.
  expect(inProfileFolder(`${FUSED}/browser/Work/x.com`, FUSED, list)).toBe(true);
  expect(inProfileFolder(`${FUSED}/browser/Work`, FUSED, list)).toBe(false);
  expect(inProfileFolder(`${FUSED}/browser/Work/x.com/sub`, FUSED, list)).toBe(false);
  expect(inProfileFolder(`${FUSED}/notes/x.com`, FUSED, list)).toBe(false);
});

test("a site folder's files are asked for by its listing's address", () => {
  expect(asksListing(SITE_FOLDER_SEARCH)).toBe(true);
  expect(asksListing("")).toBe(false);
  expect(asksListing("?_mode=claude")).toBe(false);
});

test("deleting a site asks, saying what goes; anything else is not asked", () => {
  const row = (path: string, isDir = false) => ({ path, name: path.slice(path.lastIndexOf("/") + 1), isDir });
  const site = row("/ws/browser/Personal/reddit.com.fusedsite");
  expect(siteDeleteAsk([site])).toEqual({
    title: "Delete reddit.com?",
    message: "Its history in Personal and its links to chats go to the Trash.",
  });
  expect(siteDeleteAsk([row("/ws/reddit.com.fusedsite")])?.message).toBe("Its history and its links to chats go to the Trash.");
  expect(siteDeleteAsk([site, row("/ws/browser/Personal/a.txt")])?.title).toBe("Delete 2 items?");
  expect(siteDeleteAsk([site, row("/ws/browser/Personal/a.com.fusedsite"), row("/ws/browser/Work/b.com.fusedsite")])).toEqual({
    title: "Delete 3 sites?",
    message: "The history and the links to chats of 3 sites go to the Trash.",
  });
  expect(siteDeleteAsk([row("/ws/a.txt"), row("/ws/browser", true)])).toBeNull();
});

test("opening a site goes to its last page, else its front page, else nowhere", () => {
  expect(siteOpenUrl({ site: "en.wikipedia.org", last_url: "https://en.wikipedia.org/wiki/Cat" })).toBe("https://en.wikipedia.org/wiki/Cat");
  expect(siteOpenUrl({ site: "en.wikipedia.org", last_url: "" })).toBe("https://en.wikipedia.org/");
  expect(siteOpenUrl({ site: "localhost_3000", last_url: "" })).toBe("http://localhost:3000/");
  expect(siteOpenUrl({ site: "localhost", last_url: "javascript:alert(1)" })).toBe("https://localhost/");
  expect(siteOpenUrl({ site: "ipv6-0-0-0-1", last_url: "" })).toBeNull();
  expect(siteOpenUrl(null, "fused.io")).toBe("https://fused.io/");
  expect(siteOpenUrl(null)).toBeNull();
});

test("a card lists at most ten pages, newest first, and the chats newest first", () => {
  const visits = Array.from({ length: 14 }, (_, i) => ({ url: `https://a.io/${i}`, title: "", count: 1, typed: 0, last: i }));
  const pages = recentPages(visits);
  expect(pages).toHaveLength(10);
  expect(pages[0].url).toBe("https://a.io/13");
  expect(recentPages(undefined)).toEqual([]);
  const chats = siteChats({
    chats: {
      old: { started: 1, origin_url: "https://a.io/", last_url: "", trail: [{ url: "https://a.io/x", title: "X", t: 2 }] },
      new: { started: 5, origin_url: "https://a.io/", last_url: "https://a.io/y", trail: [] },
    },
  });
  expect(chats.map((c) => c.id)).toEqual(["new", "old"]);
  expect(chats[1]).toMatchObject({ lastUrl: "https://a.io/x", title: "X" });
});
