// Chats on web tabs, their labels (D1742, SPEC BT-16): a site is named
// by its site key, a profile folder by the profile (from the task's own facts,
// else the store), and a new chat on a web tab's profile folder is a web chat.
import { afterEach, describe, expect, test } from "bun:test";
import type { TaskWeb } from "./api";
import { setProfilesStateForTests, type BrowserProfiles } from "./browser-profiles";
import { isSiteFile, maybeProfileDir, profileFace, profileOfDir, siteLabel, maybeSiteDir, sitePlaceOf, webPlaceWords, webStartFor, type WebTabStart } from "./web-chat";

const WORK = "/ws/browser/Work";
const data: BrowserProfiles = {
  supported: true,
  default: "bp_000000000001",
  preferred: null,
  profiles: [
    { id: "bp_000000000001", name: "Personal", colour: "blue", letter: "P", path: "/ws/browser/Personal", sites: [], site_count: 0, missing: false },
    { id: "bp_000000000002", name: "Work", colour: "green", letter: "W", path: WORK, sites: [], site_count: 0, missing: false },
  ],
};
const web = (over: Partial<TaskWeb> = {}): TaskWeb => ({
  profile: "bp_000000000002",
  profile_name: "Work",
  profile_colour: "green",
  site: "en.wikipedia.org",
  last_url: "https://en.wikipedia.org/wiki/Cat",
  sites: ["en.wikipedia.org"],
  ...over,
});

afterEach(() => setProfilesStateForTests({}));

describe("site labels", () => {
  test("an old site file reads as its site; anything else as it is", () => {
    expect(isSiteFile(WORK + "/en.wikipedia.org.fusedsite")).toBe(true);
    expect(isSiteFile(WORK + "/notes.md")).toBe(false);
    expect(siteLabel("en.wikipedia.org.fusedsite")).toBe("en.wikipedia.org");
    expect(siteLabel("localhost_3000.fusedsite")).toBe("localhost_3000");
    expect(siteLabel("report.md")).toBe("report.md");
  });
});

describe("profile folders", () => {
  test("only a direct child of a browser/ folder can be one", () => {
    expect(maybeProfileDir(WORK)).toBe(true);
    expect(maybeProfileDir(WORK + "/")).toBe(true);
    expect(maybeProfileDir("/ws/Work")).toBe(false);
    expect(maybeProfileDir("/ws/browser")).toBe(false);
    expect(maybeProfileDir("")).toBe(false);
  });

  test("the store names a profile folder; a plain folder of the same name stays plain", () => {
    setProfilesStateForTests({ status: "ready", data });
    expect(profileOfDir(WORK + "/")?.name).toBe("Work");
    expect(profileOfDir("/ws/projects/Work")).toBeNull();
    expect(profileFace(WORK)).toEqual({ name: "Work", colour: "green" });
    expect(profileFace("/ws/projects/Work")).toBeNull();
    expect(webPlaceWords(WORK)).toBe("Work");
    expect(webPlaceWords(WORK + "/reddit.com.fusedsite")).toBe("Work / reddit.com");
    expect(webPlaceWords("/ws/projects/Work")).toBeNull();
    expect(webPlaceWords("/ws/reddit.com.fusedsite")).toBeNull();
    // A site's folder, and anything in it (D1816).
    expect(webPlaceWords(WORK + "/")).toBe("Work");
    expect(webPlaceWords(WORK + "/reddit.com")).toBe("Work / reddit.com");
    expect(webPlaceWords(WORK + "/reddit.com/.fused/site.json")).toBe("Work / reddit.com");
    expect(webPlaceWords(WORK + "shop/reddit.com")).toBeNull();
  });

  test("a folder directly in a profile's is a site's place there (D1816)", () => {
    setProfilesStateForTests({ status: "ready", data });
    const site = WORK + "/github.com";
    expect(maybeSiteDir(site)).toBe(true);
    expect(maybeSiteDir(WORK)).toBe(false);
    expect(maybeSiteDir(site + "/notes")).toBe(false);
    const place = sitePlaceOf(site + "/");
    expect([place?.profile.name, place?.site]).toEqual(["Work", "github.com"]);
    expect(sitePlaceOf(WORK)).toBeNull();
    expect(profileFace(site)).toEqual({ name: "Work", colour: "green" });
  });

  test("before the store has loaded, a folder is plain; a task's own facts still name it", () => {
    setProfilesStateForTests({ status: "loading" });
    expect(profileFace(WORK)).toBeNull();
    expect(profileFace(WORK, web())).toEqual({ name: "Work", colour: "green" });
    // A gone profile keeps the folder's name.
    expect(profileFace(WORK, web({ profile_name: null, profile_colour: null }))).toEqual({ name: "Work", colour: null });
  });
});

describe("webStartFor", () => {
  const start = (folder: string): WebTabStart => ({ folder, profile: "bp_000000000002", name: "Work", site: "en.wikipedia.org", attach: () => {} });

  test("a new chat on the web tab's profile folder is a web chat", () => {
    expect(webStartFor({ webTab: () => start(WORK) }, WORK + "/")?.name).toBe("Work");
  });

  test("a chat on any other folder is not, whatever tab is open", () => {
    expect(webStartFor({ webTab: () => start(WORK) }, "/ws/notes")).toBeNull();
    // …nor one of the profile's, on a tab that stands on a site's (D1816).
    expect(webStartFor({ webTab: () => start(WORK + "/github.com") }, WORK)).toBeNull();
    expect(webStartFor({ webTab: () => null }, WORK)).toBeNull();
    expect(webStartFor(undefined, WORK)).toBeNull();
    expect(
      webStartFor(
        {
          webTab: () => {
            throw new Error("host gone");
          },
        },
        WORK,
      ),
    ).toBeNull();
  });
});
