import { describe, expect, test } from "bun:test";
import { browserRelaunchHref, restartForProfiles, runningChatsLine, shouldAskRestart, type ProfilesState } from "./browser-profiles";

const waiting = { status: "ready", data: { supported: false, restart: true, default: null, preferred: null, profiles: [] } } as unknown as ProfilesState;
const live = { status: "ready", data: { supported: true, restart: false, default: "bp_1", preferred: null, profiles: [] } } as unknown as ProfilesState;

describe("restart to finish turning on Browser tabs (D1749)", () => {
  test("ask only when switched on and profiles wait for a restart", () => {
    expect(shouldAskRestart(false, true, waiting)).toBe(true);
    expect(shouldAskRestart(false, true, live)).toBe(false);
    expect(shouldAskRestart(true, true, waiting)).toBe(false);
    expect(shouldAskRestart(true, false, waiting)).toBe(false);
    expect(shouldAskRestart(false, true, null)).toBe(false);
  });

  test("Restart now navigates the same-version relaunch link", () => {
    const went: string[] = [];
    restartForProfiles((h) => went.push(h));
    expect(went).toEqual([browserRelaunchHref()]);
    expect(browserRelaunchHref()).toMatch(/:\/\/relaunch\?reason=browser$/);
  });

  test("the running-chats line", () => {
    expect(runningChatsLine(0)).toBe("");
    expect(runningChatsLine(1)).toContain("1 chat is still working");
    expect(runningChatsLine(3)).toContain("3 chats are still working; they continue after the restart.");
  });
});
