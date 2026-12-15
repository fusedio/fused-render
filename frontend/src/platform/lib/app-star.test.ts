// The app-star normaliser (D1700): one star per app, whichever form it was
// saved in — the app's folder (the explorer's old star), its entry page (the
// gallery's star, and the canonical one) or its app page `/apps/<folder>`.
import { describe, expect, test } from "bun:test";
import { appStarUrl, appStars, isAppStar, plainStarPath, type StarApp } from "./app-star";

const FOLDER = "/Users/me/Fused/local/Pomodoro Timer";
const ENTRY = FOLDER + "/index.html";
const APP: StarApp = { folder: FOLDER, entry: ENTRY };
const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

describe("plainStarPath", () => {
  test("an explorer address with no parameters names its path", () => {
    expect(plainStarPath("/explorer/view" + enc(FOLDER))).toBe(FOLDER);
    expect(plainStarPath("/explorer/view" + enc(FOLDER) + "/")).toBe(FOLDER);
    expect(plainStarPath("/explorer/view" + enc(ENTRY))).toBe(ENTRY);
    expect(plainStarPath("/explorer/embed" + enc(ENTRY))).toBe(ENTRY);
    expect(plainStarPath("/view" + enc(ENTRY))).toBe(ENTRY); // pre-/explorer
    expect(plainStarPath("/explorer/view" + enc(ENTRY) + "?")).toBe(ENTRY);
  });

  test("an app page names the app's folder", () => {
    expect(plainStarPath("/apps" + enc(FOLDER))).toBe(FOLDER);
  });

  test("a saved view, a shell page, a remote place and other pages name nothing", () => {
    expect(plainStarPath("/explorer/view" + enc(FOLDER) + "?_layout=split")).toBeNull();
    expect(plainStarPath("/explorer/view" + enc(ENTRY) + "#top")).toBeNull();
    expect(plainStarPath("/explorer/view/_prefs")).toBeNull();
    expect(plainStarPath("/explorer/view/s3:/bucket/key")).toBeNull();
    expect(plainStarPath("/apps")).toBeNull();
    expect(plainStarPath("/apps/_new")).toBeNull();
    expect(plainStarPath("/tasks")).toBeNull();
    expect(plainStarPath("/explorer/view/%E0%A4%A")).toBeNull(); // bad encoding
  });

  test("a Windows drive path round-trips", () => {
    expect(plainStarPath("/explorer/view/C:/Users/me/app/index.html")).toBe("C:/Users/me/app/index.html");
  });
});

describe("isAppStar / appStars", () => {
  const star = (id: string, url: string) => ({ id, url });
  const items = [
    star("folder", "/explorer/view" + enc(FOLDER)),
    star("entry", "/explorer/view" + enc(ENTRY)),
    star("page", "/apps" + enc(FOLDER)),
    star("view", "/explorer/view" + enc(ENTRY) + "?_mode=code"),
    star("inner", "/explorer/view" + enc(FOLDER + "/notes.md")),
    star("sibling", "/explorer/view" + enc(FOLDER + " 2")),
    star("parent", "/explorer/view" + enc("/Users/me/Fused/local")),
  ];

  test("the folder, the entry page and the app page are all the app's star", () => {
    expect(appStars(items, APP).map((b) => b.id)).toEqual(["folder", "entry", "page"]);
  });

  test("an app with no page is starred on its folder only", () => {
    expect(appStars(items, { folder: FOLDER, entry: null }).map((b) => b.id)).toEqual(["folder", "page"]);
  });

  test("a trailing slash on either side does not matter", () => {
    expect(isAppStar("/explorer/view" + enc(FOLDER) + "/", { folder: FOLDER + "/", entry: null })).toBe(true);
  });
});

describe("appStarUrl", () => {
  test("a new star saves the entry page, spelled as the router spells it", () => {
    expect(appStarUrl(APP)).toBe("/explorer/view/Users/me/Fused/local/Pomodoro%20Timer/index.html");
    expect(isAppStar(appStarUrl(APP), APP)).toBe(true);
  });

  test("an app with no page saves its folder", () => {
    expect(appStarUrl({ folder: FOLDER, entry: null })).toBe("/explorer/view/Users/me/Fused/local/Pomodoro%20Timer");
  });
});
