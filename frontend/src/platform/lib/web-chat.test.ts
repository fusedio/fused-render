// Chats on web tabs, their labels (D1742, SPEC BT-16): a domain file is named
// by its site key, a profile folder by the profile (from the task's own facts,
// else the store), and a new chat on a web tab's profile folder is a web chat.
import { afterEach, describe, expect, test } from "bun:test";
import type { TaskWeb } from "./api";
import { setProfilesStateForTests, type BrowserProfiles } from "./browser-profiles";
import { isSiteFile, maybeProfileDir, profileFace, profileOfDir, siteLabel, siteOfPath, webPlaceWords, webStartFor, type WebTabStart } from "./web-chat";

const WORK = "/ws/browser/Work";
const data: BrowserProfiles = {
  supported: true,
  default: "bp_000000000001",
  last_used: null,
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
  provisional: false,
  ...over,
});

afterEach(() => setProfilesStateForTests({}));

describe("site labels", () => {
  test("a domain file reads as its site key; anything else as it is", () => {
    expect(isSiteFile(WORK + "/en.wikipedia.org.fusedsite")).toBe(true);
    expect(isSiteFile(WORK + "/notes.md")).toBe(false);
    expect(siteLabel("en.wikipedia.org.fusedsite")).toBe("en.wikipedia.org");
    expect(siteLabel("localhost_3000.fusedsite")).toBe("localhost_3000");
    expect(siteLabel("report.md")).toBe("report.md");
    expect(siteOfPath(WORK + "/github.com.fusedsite")).toBe("github.com");
    expect(siteOfPath(WORK)).toBeNull();
    expect(siteOfPath(null)).toBeNull();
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
