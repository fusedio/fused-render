// The browser profiles' client store (D1741): which profile is the default and
// the last used, and that it stays off unless the server lists profiles.
import { afterEach, describe, expect, test } from "bun:test";
import {
  defaultProfileId,
  lastUsedProfileId,
  noteProfileUsed,
  profileById,
  profileErrorText,
  profileList,
  profilesNeedRestart,
  profilesOn,
  setProfilesStateForTests,
  type BrowserProfiles,
} from "./browser-profiles";

const row = (id: string, name: string) => ({ id, name, colour: "blue", letter: name[0], path: "/f/" + name, sites: [], site_count: 0, missing: false });
const data = (over: Partial<BrowserProfiles> = {}): BrowserProfiles => ({
  supported: true,
  default: "bp_000000000001",
  last_used: null,
  profiles: [row("bp_000000000001", "Personal"), row("bp_000000000002", "Work")],
  ...over,
});

afterEach(() => setProfilesStateForTests({}));

describe("browser profiles store", () => {
  test("off until the server lists profiles its engine keeps apart", () => {
    setProfilesStateForTests({ status: "off" });
    expect(profilesOn()).toBe(false);
    expect(defaultProfileId()).toBeNull();
    expect(lastUsedProfileId()).toBeNull();
    expect(profileList()).toEqual([]);
    setProfilesStateForTests({ status: "ready", data: data({ supported: false }) });
    expect(profilesOn()).toBe(false);
    expect(profileById("bp_000000000002")).toBeNull();
    setProfilesStateForTests({ status: "ready", data: data({ profiles: [] }) });
    expect(profilesOn()).toBe(false);
  });

  test("the default: the one the server names, else the first", () => {
    setProfilesStateForTests({ status: "ready", data: data() });
    expect(defaultProfileId()).toBe("bp_000000000001");
    setProfilesStateForTests({ status: "ready", data: data({ default: "bp_00000000dead" }) });
    expect(defaultProfileId()).toBe("bp_000000000001");
  });

  test("the last used: the server's (noted here at once), else the default — only a profile that exists", () => {
    setProfilesStateForTests({ status: "ready", data: data({ last_used: "bp_000000000002" }) });
    expect(lastUsedProfileId()).toBe("bp_000000000002");
    noteProfileUsed("bp_000000000001");
    expect(lastUsedProfileId()).toBe("bp_000000000001");
    setProfilesStateForTests({ status: "ready", data: data({ last_used: "bp_00000000dead" }) });
    expect(lastUsedProfileId()).toBe("bp_000000000001");
  });

  test("a profile whose folder is gone is never offered", () => {
    const gone = { ...row("bp_000000000003", "Old"), missing: true };
    setProfilesStateForTests({ status: "ready", data: data({ profiles: [gone, ...data().profiles] }) });
    expect(profileList().map((p) => p.name)).toEqual(["Personal", "Work"]);
    expect(defaultProfileId()).toBe("bp_000000000001");
    setProfilesStateForTests({ status: "ready", data: data({ default: null, profiles: [gone] }) });
    expect(profilesOn()).toBe(false);
  });

  test("restart: the switch turned on mid-run", () => {
    setProfilesStateForTests({ status: "ready", data: data({ supported: false, restart: true, profiles: [] }) });
    expect(profilesOn()).toBe(false);
    expect(profilesNeedRestart()).toBe(true);
  });

  test("an error reads as the server's own sentence, else the fallback", () => {
    const http = (status: number, message: string, body: unknown) => Object.assign(new Error(message), { status, body });
    expect(profileErrorText(http(400, "A profile with that name already exists.", { error: "A profile with that name already exists." }), "x")).toBe(
      "A profile with that name already exists.",
    );
    expect(profileErrorText(http(400, "HTTP 400", { detail: "Name is too long." }), "x")).toBe("Name is too long.");
    expect(profileErrorText(http(500, "HTTP 500", null), "Couldn't add the profile.")).toBe("Couldn't add the profile.");
    expect(profileErrorText(new TypeError("Failed to fetch"), "Couldn't add the profile.")).toBe("Couldn't add the profile.");
  });
});
