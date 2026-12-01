// A notification's click in a workspace tab (SPEC §56 WS-50): the host opens
// the Bots tab on that bot — shown first — and the page selects nothing
// itself, so a background tab never moves or marks a bot read unseen.
import { describe, expect, test } from "bun:test";
import { getState } from "../state/store";
import { showBotFromNotice } from "./notify";

describe("showBotFromNotice", () => {
  test("in a workspace frame the host opens the bot's page; the page's own selection is not touched", () => {
    const asked: string[] = [];
    const before = getState().sel;
    showBotFromNotice("ab12 cd", (href) => {
      asked.push(href);
      return true;
    });
    expect(asked).toEqual(["/bots/ab12%20cd"]);
    expect(getState().sel).toBe(before);
  });
});

describe("shownBotIs (a tab shown again marks only the bot on screen, SPEC §56 WS-50)", () => {
  test("the selected bot's own address, page on screen: yes", async () => {
    const { shownBotIs } = await import("./notify");
    expect(shownBotIs("a2ad5f25", "/bots/a2ad5f25", false)).toBe(true);
  });

  test("the address already names ANOTHER bot (the host showed the tab, then moved it): no", async () => {
    const { shownBotIs } = await import("./notify");
    expect(shownBotIs("a2ad5f25", "/bots/47e7319c", false)).toBe(false);
  });

  test("Tasks, Apps or the bare list (the chat is off screen), or a page not on screen: no", async () => {
    const { shownBotIs } = await import("./notify");
    expect(shownBotIs("a2ad5f25", "/bots/tasks", false)).toBe(false);
    expect(shownBotIs("a2ad5f25", "/bots/apps", false)).toBe(false);
    expect(shownBotIs("a2ad5f25", "/bots", false)).toBe(false);
    expect(shownBotIs("a2ad5f25", "/bots/a2ad5f25", true)).toBe(false);
  });
});
